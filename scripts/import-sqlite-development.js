import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import Database from 'better-sqlite3';
import pg from 'pg';
import { REQUIRED_COLUMNS, validateDatabaseSchema } from '../src/databaseSchema.js';
import { assertProtectedAdminAccess } from '../src/protectedAdmin.js';

// This tool populates DEVELOPMENT only. Production schema/data transfer is
// controlled through Publishing, not a custom production migration script.
if (process.env.NODE_ENV === 'production' || ['1', 'true'].includes(process.env.REPLIT_DEPLOYMENT)) {
  throw new Error('SQLite import is development-only. Refusing a production import.');
}
const sourcePath = process.argv[2];
const scope = process.argv.includes('--verified-production-backup') ? 'verified-production-backup'
  : process.argv.includes('--workspace-source') ? 'workspace-only' : null;
if (!sourcePath || !scope) {
  throw new Error('Usage: npm run db:import -- <sqlite-file> --workspace-source OR --verified-production-backup. A workspace copy is not a production backup.');
}
const source = new Database(resolve(sourcePath), { readonly: true, fileMustExist: true });
source.pragma('query_only = ON');
validateDatabaseSchema(source);
assert.deepEqual(source.pragma('quick_check'), [{ quick_check: 'ok' }]);
assert.deepEqual(source.pragma('foreign_key_check'), []);
assertProtectedAdminAccess(source.prepare('SELECT id, created_at, role, status, deleted_at FROM users').all());
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = resolve('backups', `postgres-import-${stamp}`);
mkdirSync(backupDir, { recursive: true, mode: 0o700 });
const backupFile = join(backupDir, 'source-consistent.db');
await source.backup(backupFile);
const snapshot = new Database(backupFile, { readonly: true, fileMustExist: true });
pg.types.setTypeParser(20, Number);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();
const counts = {};
try {
  await client.query('BEGIN');
  // Never merge or overwrite a nonempty target without a separately reviewed plan.
  for (const table of Object.keys(REQUIRED_COLUMNS)) {
    const result = await client.query(`SELECT COUNT(*) AS n FROM ${table}`);
    if (Number(result.rows[0].n)) throw new Error(`Development target is not empty: ${table}. Nothing was overwritten.`);
  }
  const serialTables = ['users', 'tickets', 'ticket_events', 'ticket_comments'];
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const order = table === 'sessions' ? 'sid' : table === 'sso_identities' ? 'issuer, sub'
      : table === 'ticket_attachments' ? 'ticket_id' : 'id';
    const rows = snapshot.prepare(`SELECT ${columns.join(',')} FROM ${table} ORDER BY ${order}`).all();
    for (const row of rows) {
      await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')})`,
        columns.map(column => row[column]));
    }
    const verified = await client.query(`SELECT ${columns.join(',')} FROM ${table} ORDER BY ${order}`);
    assert.deepEqual(verified.rows, rows, `Imported ${table} must exactly match the backup.`);
    counts[table] = rows.length;
    if (serialTables.includes(table)) {
      const allocated = snapshot.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table)?.seq || 0;
      const highest = Math.max(allocated, ...rows.map(row => row.id), 0);
      await client.query("SELECT setval(pg_get_serial_sequence($1, 'id'), $2, $3)", [table, Math.max(highest, 1), highest > 0]);
    }
  }
  await client.query('COMMIT');
  const report = { sourceScope: scope, environment: 'development', counts,
    verifiedExactRowsAndBinaryAttachments: true,
    backupSha256: createHash('sha256').update(readFileSync(backupFile)).digest('hex'),
    productionModified: false };
  writeFileSync(join(backupDir, 'verification.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
  snapshot.close();
  source.close();
}
