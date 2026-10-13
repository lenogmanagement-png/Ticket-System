import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { targetId } from '../src/launchTarget.js';

const connectionString = process.env.LENOG_DATABASE_URL || process.env.DATABASE_URL;
const identity = targetId(connectionString);
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
if (!args.includes('--execute')) {
  console.log(JSON.stringify({ mode: 'offline-plan', targetId: identity, connected: false,
    change: 'Allow PDF alongside existing JPEG/PNG; no row updates', scope: 'development-only' }));
  process.exit(0);
}
if (option('--target-id') !== identity || option('--scope') !== 'development'
    || process.env.NODE_ENV === 'production' || ['1', 'true'].includes(process.env.REPLIT_DEPLOYMENT)) {
  throw new Error('A matching target ID and development scope are required. Production upgrades use the reviewed attachment-types.sql through the database owner/Publish synchronization.');
}
const tables = ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'submission_receipts'];
const keys = { ticket_attachments: 'ticket_id', submission_receipts: 'user_id, submission_key' };
const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 10000 });
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'");
  await client.query(`LOCK TABLE ${tables.map(t => `public.${t}`).join(',')} IN SHARE MODE`);
  const digest = async () => {
    const result = {};
    for (const table of tables) {
      const { rows } = await client.query(`SELECT * FROM public.${table} ORDER BY ${keys[table] || 'id'}`);
      result[table] = { count: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
    }
    return result;
  };
  const before = await digest();
  const { rows } = await client.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid='public.ticket_attachments'::regclass AND conname='ticket_attachments_mime_type_check'`);
  if (rows.length !== 1 || !rows[0].definition.includes('image/jpeg') || !rows[0].definition.includes('image/png')) {
    throw new Error('Unexpected attachment constraint. No changes committed.');
  }
  await client.query(await readFile(new URL('../schema/attachment-types.sql', import.meta.url), 'utf8'));
  const after = await digest();
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Record preservation check failed. Rolling back.');
  await client.query('COMMIT');
  console.log(JSON.stringify({ status: 'ok', targetId: identity, scope: 'development',
    attachmentTypes: ['image/jpeg', 'image/png', 'application/pdf'], preserved: after }));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally { client.release(); await pool.end(); }
