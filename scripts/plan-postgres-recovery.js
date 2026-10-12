// Read-only comparison. This command never inserts, updates, applies schema or migrates.
import { createHash } from 'node:crypto';
import { existsSync, statSync, openSync, closeSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import pg from 'pg';
import { REQUIRED_COLUMNS } from '../src/databaseSchema.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const canonical = value => {
  if (Buffer.isBuffer(value)) return { hex: value.toString('hex') };
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonical(value[key])])
  );
  return value;
};
const encode = value => JSON.stringify(canonical(value));
const keysFor = table => table === 'sessions' ? ['sid']
  : table === 'sso_identities' ? ['issuer', 'sub']
    : table === 'ticket_attachments' ? ['ticket_id'] : ['id'];

export function compareRows(table, columns, source, target) {
  const keys = keysFor(table);
  const key = row => encode(keys.map(column => row[column]));
  const label = row => keys.length === 1 && keys[0] !== 'sid'
    ? row[keys[0]] : `sha256:${hash(key(row))}`;
  const projected = row => Object.fromEntries(columns.map(column => [column, row[column]]));
  const existing = new Map(target.map(row => [key(row), row]));
  const sourceKeys = new Set(source.map(key));
  const missing = [], conflicting = [];
  for (const row of source) {
    const found = existing.get(key(row));
    if (!found) missing.push(label(row));
    else if (encode(projected(found)) !== encode(projected(row))) conflicting.push(label(row));
  }
  const digest = rows => hash(encode(rows.map(projected).sort((a, b) => key(a).localeCompare(key(b)))));
  return {
    sourceCount: source.length, targetCount: target.length,
    missingKeys: missing, conflictingKeys: conflicting,
    targetOnlyKeys: target.filter(row => !sourceKeys.has(key(row))).map(label),
    sourceRecordsSha256: digest(source), targetRecordsSha256: digest(target),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const option = name => { const index = args.indexOf(name); return index < 0 ? null : args[index + 1]; };
  const sourceArg = option('--source'), scope = option('--scope');
  if (!sourceArg || !['workspace', 'verified-production'].includes(scope) || !process.env.TARGET_DATABASE_URL) {
    throw Object.assign(new Error(), { code: 'USAGE: TARGET_DATABASE_URL must be explicitly set; use --source <consistent-sqlite-backup> --scope workspace|verified-production [--out <new-json-file>]' });
  }
  const sourcePath = resolve(sourceArg);
  if (existsSync(`${sourcePath}-wal`) && statSync(`${sourcePath}-wal`).size > 0) {
    throw Object.assign(new Error(), { code: 'SOURCE_HAS_WAL: supply a consistent SQLite backup, not a live main file' });
  }
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  const client = new pg.Client({ connectionString: process.env.TARGET_DATABASE_URL, connectionTimeoutMillis: 5000 });
  pg.types.setTypeParser(20, value => {
    const n = Number(value);
    if (!Number.isSafeInteger(n)) throw Object.assign(new Error(), { code: 'UNSAFE_INTEGER' });
    return n;
  });
  let connected = false;
  try {
    source.pragma('query_only = ON'); source.exec('BEGIN');
    if (encode(source.pragma('integrity_check')) !== encode([{ integrity_check: 'ok' }])
        || source.pragma('foreign_key_check').length) {
      throw Object.assign(new Error(), { code: 'SOURCE_INTEGRITY_FAILED' });
    }
    await client.connect(); connected = true;
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '5s'");
    const identity = (await client.query('SELECT current_database() AS database, current_schema() AS schema')).rows[0];
    const metadata = (await client.query('SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema()')).rows;
    const tables = {}, missingSchema = [];
    for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
      const sourceColumns = source.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
      if (!sourceColumns.length) { tables[table] = { sourceTableAbsent: true }; continue; }
      const columns = required.filter(column => sourceColumns.includes(column));
      if (columns.length !== sourceColumns.length) {
        throw Object.assign(new Error(), { code: `UNREVIEWED_SOURCE_COLUMNS:${table}` });
      }
      if (columns.some(column => !metadata.some(row => row.table_name === table && row.column_name === column))) {
        missingSchema.push(table); continue;
      }
      const sql = `SELECT ${columns.map(c => `"${c}"`).join(',')} FROM "${table}"`;
      tables[table] = compareRows(table, columns, source.prepare(sql).all(), (await client.query(sql)).rows);
    }
    const url = new URL(process.env.TARGET_DATABASE_URL);
    const report = {
      capturedAt: new Date().toISOString(), source: sourcePath, sourceScope: scope,
      target: { host: url.hostname, ...identity }, targetScopeVerifiedByOperator: false,
      readonly: true, migrationExecuted: false, tables, missingSchema,
      productionIdentityNote: 'A workspace URL or hostname does not prove this is the published app database. Confirm through deployment metadata and production configuration.',
      disposition: missingSchema.length || Object.values(tables).some(t => t.conflictingKeys?.length)
        ? 'Review required; do not apply migration' : 'Read-only comparison complete; any migration still requires approval',
    };
    await client.query('ROLLBACK');
    const out = option('--out');
    if (out) {
      const fd = openSync(resolve(out), 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(report, null, 2) + '\n'); } finally { closeSync(fd); }
    }
    console.log(JSON.stringify(report));
    if (missingSchema.length || Object.values(tables).some(t => t.conflictingKeys?.length)) process.exitCode = 2;
  } finally {
    if (source.inTransaction) source.exec('ROLLBACK');
    source.close();
    if (connected) await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`Comparison refused: ${error.code || error.name}`); process.exitCode = 1; });
}
