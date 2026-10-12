import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { REQUIRED_COLUMNS } from '../src/databaseSchema.js';
import { targetId } from '../src/launchTarget.js';

// Explicit offline maintenance only. Startup never runs this tool.
const identity = targetId(process.env.LENOG_DATABASE_URL);
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
if (!args.includes('--execute')) {
  console.log(JSON.stringify({ mode: 'offline-plan', targetId: identity, connected: false, preservesAllApplicationRows: true }));
  process.exit(0);
}
if (option('--target-id') !== identity || !process.env.LENOG_LAUNCH_ID || !option('--backup-file')
    || !option('--backup-sha256') || !['verified-production', 'development'].includes(option('--scope'))) {
  throw new Error('Explicit target, launch identity, verified pre-upgrade backup and database scope are required.');
}
if (createHash('sha256').update(await readFile(option('--backup-file'))).digest('hex') !== option('--backup-sha256')) {
  throw new Error('Backup checksum mismatch. No database connection attempted.');
}
const pool = new pg.Pool({ connectionString: process.env.LENOG_DATABASE_URL, connectionTimeoutMillis: 10000 });
const client = await pool.connect();
const digest = async table => {
  const key = table === 'sessions' ? 'sid' : table === 'sso_identities' ? 'issuer, sub' : table === 'ticket_attachments' ? 'ticket_id' : 'id';
  const { rows } = await client.query(`SELECT * FROM public.${table} ORDER BY ${key}`);
  return { count: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
};
try {
  await client.query('BEGIN');
  await client.query("SET LOCAL lock_timeout = '10s'; SET LOCAL search_path = public");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('lenog-preservation-upgrade'))");
  const columns = (await client.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public'")).rows;
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    if (required.some(column => !columns.some(row => row.table_name === table && row.column_name === column))) {
      throw new Error('Existing application schema is incompatible. No changes committed.');
    }
  }
  await client.query(`LOCK TABLE ${Object.keys(REQUIRED_COLUMNS).map(table => `public.${table}`).join(',')} IN ACCESS EXCLUSIVE MODE`);
  const before = {};
  for (const table of Object.keys(REQUIRED_COLUMNS)) before[table] = await digest(table);
  const safeguards = ['lenog_launch', 'audit_history', 'backup_runs'];
  const present = safeguards.filter(table => columns.some(row => row.table_name === table));
  if (present.length && present.length !== safeguards.length) throw new Error('Partial safeguard installation requires manual review.');
  await client.query(await readFile(new URL('../schema/postgres.sql', import.meta.url), 'utf8'));
  if (!present.length) {
    const conflicts = await client.query("SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN ('lenog_record_audit','lenog_protect_audit','lenog_retain_ticket') LIMIT 1");
    if (conflicts.rowCount) throw new Error('Existing safeguard functions require manual review.');
    await client.query(await readFile(new URL('../schema/launch-safeguards.sql', import.meta.url), 'utf8'));
    await client.query('INSERT INTO public.lenog_launch(launch_id, target_id) VALUES ($1,$2)', [process.env.LENOG_LAUNCH_ID, identity]);
  } else {
    const { rows } = await client.query('SELECT launch_id,target_id FROM public.lenog_launch WHERE singleton');
    if (rows[0]?.launch_id !== process.env.LENOG_LAUNCH_ID || rows[0]?.target_id !== identity) throw new Error('Existing launch identity mismatch.');
    // Older guarded launches can gain retention without replacing audit functions.
    const functionExists = await client.query("SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='lenog_retain_ticket'");
    if (!functionExists.rowCount) await client.query("CREATE FUNCTION public.lenog_retain_ticket() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LENOG ticket records are retained; close tickets instead'; END; $$");
    for (const table of ['tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'submission_receipts']) {
      const result = await client.query("SELECT 1 FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = 'lenog_retain'", [`public.${table}`]);
      if (!result.rowCount) await client.query(`CREATE TRIGGER lenog_retain BEFORE DELETE OR TRUNCATE ON public.${table} FOR EACH STATEMENT EXECUTE FUNCTION public.lenog_retain_ticket()`);
    }
  }
  await client.query('ALTER FUNCTION public.lenog_record_audit() SECURITY DEFINER');
  await client.query('ALTER FUNCTION public.lenog_record_audit() SET search_path = pg_catalog, public');
  await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const table of Object.keys(REQUIRED_COLUMNS)) {
    const after = await digest(table);
    if (before[table].sha256 !== after.sha256 || before[table].count !== after.count) throw new Error('Application data changed unexpectedly. Upgrade rolled back.');
  }
  await client.query('COMMIT');
  console.log(JSON.stringify({ upgraded: true, targetId: identity, scope: option('--scope'), allApplicationRowsPreserved: true, tables: before }));
} catch (error) {
  await client.query('ROLLBACK');
  console.error('Preservation upgrade refused or rolled back:', error.code || error.message);
  process.exitCode = 1;
} finally { client.release(); await pool.end(); }
