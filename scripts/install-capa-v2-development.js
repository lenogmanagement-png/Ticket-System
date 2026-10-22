import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import pg from 'pg';

// Explicit Development operation. Never imported by server/startup/deployment.
if (process.env.NODE_ENV === 'production' || ['1','true'].includes(process.env.REPLIT_DEPLOYMENT)) throw new Error('Development only.');
const root = resolve(new URL('..', import.meta.url).pathname);
const archive = resolve(root, 'backups/capa-v2-phase1'); mkdirSync(archive, { recursive:true, mode:0o700 });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote = name => `"${name.replaceAll('"','""')}"`;
const sqlite = new Database(resolve(root,'data/development/ticketing.db'), { fileMustExist:true });
await sqlite.backup(resolve(archive, 'development-before-v2.db'));
const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'capa_v2_%' ORDER BY name").all().map(row => row.name);
const snapshot = () => Object.fromEntries(tables.map(name => [name, hash(sqlite.prepare(`SELECT * FROM ${quote(name)} ORDER BY rowid`).all())]));
const before = snapshot();
sqlite.transaction(() => {
  sqlite.exec(readFileSync(new URL('../schema/capa-v2-development.sql',import.meta.url),'utf8'));
  if (JSON.stringify(before) !== JSON.stringify(snapshot())) throw new Error('Existing data changed; rolling back.');
})(); sqlite.close();
const evidence = { checkpoint:'capa-v2-phase1-before-20261022', sqlite: { preservedTables:before }, productionAccessed:false };
if (process.argv.includes('--managed-postgres')) {
  const env = process.env;
  if (!env.REPL_ID || !env.REPLIT_DEV_DOMAIN?.endsWith('.replit.dev') || env.REPLIT_HELIUM_ENABLED !== 'true'
      || env.LENOG_DATABASE_URL || new URL(env.DATABASE_URL).hostname !== 'helium') throw new Error('Verified Editor Helium Development database required.');
  const client = new pg.Client({ connectionString:env.DATABASE_URL, connectionTimeoutMillis:10000 });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await client.query("SET LOCAL lock_timeout='5s'");
    const names = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT LIKE 'capa_v2_%' ORDER BY tablename")).rows.map(row => row.tablename);
    if (!['users','tickets','sessions'].every(name => names.includes(name))) throw new Error('Existing Management schema required.');
    const snap = async () => {
      const rows = {};
      for (const name of names) rows[name] = hash((await client.query(`SELECT to_jsonb(t)::text AS value FROM public.${quote(name)} t ORDER BY to_jsonb(t)::text`)).rows);
      return rows;
    };
    const prior = await snap();
    await client.query(readFileSync(new URL('../schema/capa-v2-postgres.sql',import.meta.url),'utf8'));
    if (JSON.stringify(prior) !== JSON.stringify(await snap())) throw new Error('Existing data changed; rolling back.');
    await client.query('COMMIT'); evidence.managedDevelopmentPostgres = { preservedTables:prior, schemaInstalled:true };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { await client.end(); }
}
writeFileSync(resolve(archive,'preservation-evidence.json'),JSON.stringify(evidence,null,2),{mode:0o600});
console.log('CAPA V2 Development schema installed; all pre-existing table contents verified unchanged. No Production access.');
