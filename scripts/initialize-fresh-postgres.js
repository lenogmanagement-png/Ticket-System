import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import pg from 'pg';
import { REQUIRED_COLUMNS, validateDatabaseSchema } from '../src/databaseSchema.js';
import { targetId } from '../src/launchTarget.js';
import { assertProtectedAdminAccess } from '../src/protectedAdmin.js';

// Never fall back to DATABASE_URL: it can be a previous production database.
const raw = process.env.LENOG_DATABASE_URL;
const identity = targetId(raw);
const args = process.argv.slice(2);
if (!args.includes('--execute')) {
  console.log(JSON.stringify({ mode: 'offline-plan', targetId: identity, connected: false,
    copies: ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'sso_identities'], ticketsCopied: true }));
  process.exit(0);
}
const option = name => args[args.indexOf(name) + 1];
if (!args.includes('--target-id') || option('--target-id') !== identity || !process.env.LENOG_LAUNCH_ID
    || !args.includes('--data-from') || !args.includes('--source-sha256')
    || !['workspace', 'verified-production'].includes(option('--source-scope'))) {
  throw new Error('Execution requires matching --target-id, LENOG_LAUNCH_ID, --data-from <consistent SQLite snapshot>, --source-sha256 and --source-scope workspace|verified-production.');
}
// Open an existing source read-only; no migrations, vacuum, or journal mode changes.
const sourcePath = resolve(option('--data-from'));
if (createHash('sha256').update(await readFile(sourcePath)).digest('hex') !== option('--source-sha256')) throw new Error('Source checksum mismatch. No target connection attempted.');
try { if ((await readFile(`${sourcePath}-wal`)).length) throw new Error('Use a consistent snapshot without pending WAL writes.'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
source.pragma('query_only = ON');
validateDatabaseSchema(source);
if (source.pragma('quick_check')[0]?.quick_check !== 'ok' || source.pragma('foreign_key_check').length) {
  source.close(); throw new Error('Source integrity check failed. Source preserved.');
}
// Preserve every ticket and its ownership, history, comments and images.
const copyTables = ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'sso_identities'];
const accounts = source.transaction(() => {
  const rows = Object.fromEntries(copyTables.map(table => [table,
    source.prepare(`SELECT ${REQUIRED_COLUMNS[table].join(',')} FROM ${table}`).all()]));
  rows.sequences = Object.fromEntries(source.prepare('SELECT name, seq FROM sqlite_sequence').all().map(row => [row.name, row.seq]));
  rows.receipts = source.prepare("SELECT 1 FROM sqlite_master WHERE name = 'submission_receipts'").get()
    ? source.prepare('SELECT user_id, submission_key, payload_hash, ticket_id FROM submission_receipts').all() : [];
  return rows;
})();
source.close();
assertProtectedAdminAccess(accounts.users);
const pool = new pg.Pool({ connectionString: raw, connectionTimeoutMillis: 10000 });
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query("SELECT pg_advisory_xact_lock(hashtext('lenog-fresh-initialize'))");
  // Refuse ANY existing user table/view/sequence/function, across all user schemas.
  const occupied = await client.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%' AND c.relkind IN ('r','p','v','m','S','f')
    UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') LIMIT 1`);
  if (occupied.rowCount) throw new Error('Target is not a new empty database. Nothing initialized or overwritten.');
  await client.query("SET LOCAL search_path = public; SET LOCAL synchronous_commit = on");
  await client.query(await readFile(new URL('../schema/postgres.sql', import.meta.url), 'utf8'));
  await client.query(await readFile(new URL('../schema/launch-safeguards.sql', import.meta.url), 'utf8'));
  for (const table of copyTables) {
    const columns = REQUIRED_COLUMNS[table];
    for (const row of accounts[table]) {
      await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')})`,
        columns.map(column => row[column]));
    }
  }
  for (const table of ['users', 'tickets', 'ticket_events', 'ticket_comments']) {
    const highest = Math.max(accounts.sequences[table] || 0, 0, ...accounts[table].map(row => row.id));
    await client.query("SELECT setval(pg_get_serial_sequence($1, 'id'), $2, $3)", [table, Math.max(1, highest), highest > 0]);
  }
  for (const row of accounts.receipts) await client.query('INSERT INTO submission_receipts(user_id, submission_key, payload_hash, ticket_id) VALUES ($1,$2,$3,$4)', [row.user_id, row.submission_key, row.payload_hash, row.ticket_id]);
  // Verify exact data including binary attachments before committing.
  for (const table of copyTables) {
    const columns = REQUIRED_COLUMNS[table];
    const order = table === 'sso_identities' ? 'issuer, sub' : table === 'ticket_attachments' ? 'ticket_id' : 'id';
    const expected = accounts[table].slice().sort((a, b) => table === 'sso_identities'
      ? a.issuer.localeCompare(b.issuer) || a.sub.localeCompare(b.sub) : a[order] - b[order]);
    const actual = (await client.query(`SELECT ${columns.join(',')} FROM ${table} ORDER BY ${order}`)).rows;
    if (table === 'sso_identities') actual.sort((a, b) => a.issuer.localeCompare(b.issuer) || a.sub.localeCompare(b.sub));
    assert.deepEqual(actual, expected, `Preserved ${table} must match exactly`);
  }
  await client.query('INSERT INTO lenog_launch(launch_id, target_id) VALUES ($1, $2)', [process.env.LENOG_LAUNCH_ID, identity]);
  await client.query('COMMIT');
  console.log(JSON.stringify({ initialized: true, accountsPreserved: accounts.users.length,
    identitiesPreserved: accounts.sso_identities.length, tickets: accounts.tickets.length,
    events: accounts.ticket_events.length, comments: accounts.ticket_comments.length, attachments: accounts.ticket_attachments.length,
    sourceScope: option('--source-scope'), sessionsCopied: false, targetId: identity }));
} catch (error) {
  await client.query('ROLLBACK');
  console.error('Fresh initialization refused or rolled back:', error.code || (error.message.includes('Target is not') ? error.message : error.name));
  process.exitCode = 1;
} finally { client.release(); await pool.end(); }
