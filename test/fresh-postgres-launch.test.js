import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, symlinkSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createHash, createDecipheriv } from 'node:crypto';
import pg from 'pg';
import { pdfFixture } from './attachmentFixtures.js';
import { sessionFixture } from './fixtureSession.js';
import { targetId } from '../src/launchTarget.js';
import { restoreDrill } from '../scripts/restore-drill.js';
import { backupOnce } from '../scripts/backup-worker.js';

const available = spawnSync('initdb', ['--version']).status === 0;
if (process.env.REQUIRE_POSTGRES_TESTS === '1' && !available) {
  throw new Error('Release checks require the PostgreSQL client/server binaries on PATH.');
}
async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(r => server.close(r)); return port;
}
const cwd = resolve('.');
function run(command, args, env = process.env) {
  const r = spawnSync(command, args, { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `${command}: ${r.stderr || r.stdout}`); return r;
}

test('preserved PostgreSQL: historical tickets, API, retention, backups, outages and clean deployment',
  { skip: available ? false : 'Local PostgreSQL binaries unavailable', timeout: 120000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'lenog-fresh-test-'));
  const pgData = join(root, 'postgres');
  const pgPort = await freePort(); const appPort = await freePort();
  let server;
  let managedServer;
  let managedPool;
  let running = false;
  let pool;
  const pgStart = () => { run('pg_ctl', ['-D', pgData, '-l', join(root, 'postgres.log'), '-o', `-p ${pgPort} -h 127.0.0.1 -k ${root}`, '-w', 'start']); running = true; };
  const pgStop = (mode = 'fast') => { run('pg_ctl', ['-D', pgData, '-m', mode, '-w', 'stop']); running = false; };
  t.after(async () => {
    if (managedServer && managedServer.exitCode === null) {
      const exited = once(managedServer, 'exit'); managedServer.kill(); await exited;
    }
    await managedPool?.end();
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await pool?.end();
    if (running) pgStop();
    rmSync(root, { recursive: true, force: true });
  });
  run('initdb', ['-D', pgData, '--auth=trust', '-U', 'lenogtest', '--no-locale']);
  pgStart();
  const baseUrl = `postgresql://lenogtest@127.0.0.1:${pgPort}/`;
  const admin = new pg.Pool({ connectionString: baseUrl + 'postgres' });
   try { await admin.query('CREATE DATABASE lenog_fresh'); await admin.query('CREATE DATABASE lenog_restore'); await admin.query('CREATE DATABASE lenog_drill'); await admin.query('CREATE DATABASE lenog_upgrade'); await admin.query('CREATE DATABASE lenog_managed'); } finally { await admin.end(); }
  const url = baseUrl + 'lenog_fresh';
  // Replit supplies DATABASE_URL and synchronizes the base schema. This path
  // must start with a platform-owned role and without custom launch/audit tables.
  const managedUrl = baseUrl + 'lenog_managed';
  managedPool = new pg.Pool({ connectionString: managedUrl });
  await managedPool.query(readFileSync(join(cwd, 'schema/postgres.sql'), 'utf8'));
  await managedPool.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (1,'Managed Admin','managed@example.test','!sso','admin'); INSERT INTO tickets(id,title,description,created_by) VALUES (42,'Keep managed history','Preserve fields',1)");
  // Reproduce the legacy image-only constraint and widen it without touching rows.
  await managedPool.query("ALTER TABLE ticket_attachments DROP CONSTRAINT ticket_attachments_mime_type_check, ADD CONSTRAINT ticket_attachments_mime_type_check CHECK (mime_type IN ('image/jpeg', 'image/png'))");
  const retainedImage = Buffer.from('ffd8ffe000112233ffd9', 'hex');
  await managedPool.query("INSERT INTO ticket_attachments VALUES (42,'retained.jpg','image/jpeg',$1,$2)", [retainedImage.length, retainedImage]);
  const retainedAttachment = (await managedPool.query('SELECT * FROM ticket_attachments')).rows;
  const upgradeEnv = { ...process.env, NODE_ENV: 'test', REPLIT_DEPLOYMENT: '0', DATABASE_URL: managedUrl, LENOG_DATABASE_URL: '' };
  const plan = run(process.execPath, ['scripts/upgrade-attachment-types.js'], upgradeEnv);
  assert.equal(JSON.parse(plan.stdout).connected, false);
  const invalidTarget = spawnSync(process.execPath, ['scripts/upgrade-attachment-types.js', '--execute', '--scope', 'development', '--target-id', 'wrong'], { env: upgradeEnv, encoding: 'utf8' });
  assert.equal(invalidTarget.status, 1);
  run(process.execPath, ['scripts/upgrade-attachment-types.js', '--execute', '--scope', 'development', '--target-id', targetId(managedUrl)], upgradeEnv);
  assert.deepEqual((await managedPool.query('SELECT * FROM ticket_attachments')).rows, retainedAttachment);
  const managedRows = (await managedPool.query('SELECT * FROM tickets')).rows;
  const managedSchema = (await managedPool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name")).rows;
  const managedCookie = sessionFixture(1, 'managed-test-session-secret');
  await managedPool.query('INSERT INTO sessions(sid,expires,data) VALUES ($1,$2,$3)', [managedCookie.sid, managedCookie.expires, managedCookie.data]);
  const managedPort = await freePort();
  const managedEnv = { ...process.env, NODE_ENV: 'production', REPLIT_DEPLOYMENT: '1',
    DATABASE_BACKEND: 'postgres', DATABASE_URL: managedUrl,
    LENOG_DATABASE_URL: '', LENOG_LAUNCH_ID: '', DATABASE_PATH: '', SQLITE_STORAGE_MODE: '',
    PORT: String(managedPort), SESSION_SECRET: 'managed-test-session-secret',
    SSO_ISSUER: 'https://unavailable-portal.invalid', SSO_CLIENT_ID: 'test', SSO_CLIENT_SECRET: 'test' };
  const managedRun = readFileSync(join(cwd, '.replit'), 'utf8').split('[deployment]')[1].match(/^run = "([^"]+)"/m)[1].split(' ');
  // A compatible schema must still refuse crash-unsafe unlogged business tables.
  await managedPool.query('ALTER TABLE ticket_comments SET UNLOGGED');
  const unsafe = spawnSync(managedRun[0], managedRun.slice(1), { cwd, env: managedEnv, encoding: 'utf8', timeout: 15000 });
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /Database startup failed/);
  await managedPool.query('ALTER TABLE ticket_comments SET LOGGED');
  managedServer = spawn(managedRun[0], managedRun.slice(1), { cwd, env: managedEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let managedErrors = '';
  managedServer.stderr.on('data', chunk => { managedErrors += chunk; });
  await new Promise((accept, reject) => {
    managedServer.stdout.once('data', accept);
    managedServer.once('error', reject);
    managedServer.once('exit', code => reject(new Error(`Managed startup failed ${code}: ${managedErrors}`)));
  });
  for (const path of ['/', '/livez', '/healthz']) {
    const response = await fetch(`http://127.0.0.1:${managedPort}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200); assert.equal(response.headers.get('location'), null);
  }
  const noDelete = await fetch(`http://127.0.0.1:${managedPort}/api/tickets/42`, {
    method: 'DELETE', headers: { Cookie: managedCookie.cookie }, signal: AbortSignal.timeout(5000) });
  assert.equal(noDelete.status, 409);
  run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'; import db from './src/runtimeDb.js';
    await db.ready(); assert.equal(db.storageMode, 'replit-managed');
    await assert.rejects(db.prepare('DELETE FROM public.tickets WHERE id = ?').run(42), {code:'TICKET_RETENTION'});
    await db.close();`], managedEnv);
  assert.deepEqual((await managedPool.query('SELECT * FROM tickets')).rows, managedRows);
  assert.deepEqual((await managedPool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name")).rows, managedSchema);
  const managedRemoval = await fetch(`http://127.0.0.1:${managedPort}/api/tickets/42`, {
    method: 'DELETE', headers: { Cookie: managedCookie.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true, reason: 'Managed retention verification' }), signal: AbortSignal.timeout(5000) });
  assert.equal(managedRemoval.status, 200);
  assert.deepEqual((await managedPool.query('SELECT * FROM tickets')).rows, managedRows);
  assert.equal((await managedPool.query("SELECT actor_id FROM ticket_events WHERE ticket_id=42 AND action='admin_delete'")).rows[0].actor_id, 1);
  const managedExited = once(managedServer, 'exit'); managedServer.kill(); await managedExited;
  managedServer = undefined;
  await managedPool.end(); managedPool = undefined;
  // Existing PostgreSQL upgrades preserve exact rows and are repeatable.
  const upgradeUrl = baseUrl + 'lenog_upgrade';
  const existing = new pg.Pool({ connectionString: upgradeUrl });
  try {
    await existing.query(readFileSync(join(cwd, 'schema/postgres.sql'), 'utf8'));
    await existing.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (1,'Preserved','preserved@example.test','keep-hash','user'); INSERT INTO tickets(id,title,description,created_by) VALUES (42,'Existing production-style ticket','Keep all fields',1)");
    const original = (await existing.query('SELECT * FROM tickets')).rows;
    const upgradeBackup = join(root, 'before-upgrade.dump');
    run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--dbname', upgradeUrl, '--file', upgradeBackup]);
    const upgradeArgs = ['scripts/upgrade-preserved-postgres.js', '--execute', '--target-id', targetId(upgradeUrl), '--backup-file', upgradeBackup, '--backup-sha256', createHash('sha256').update(readFileSync(upgradeBackup)).digest('hex'), '--scope', 'development'];
    const upgradeEnv = { ...process.env, LENOG_DATABASE_URL: upgradeUrl, LENOG_LAUNCH_ID: 'isolated-upgrade' };
    run(process.execPath, upgradeArgs, upgradeEnv);
    run(process.execPath, upgradeArgs, upgradeEnv);
    assert.deepEqual((await existing.query('SELECT * FROM tickets')).rows, original);
    await assert.rejects(existing.query('DELETE FROM tickets'), /retained/);
  } finally { await existing.end(); }

  const source = join(root, 'accounts.db');
  const fixture = run(process.execPath, ['--input-type=module', '-e', `
    import db from './src/db.js'; import bcrypt from 'bcryptjs';
    const hash = bcrypt.hashSync('test-password', 4);
    db.prepare("INSERT INTO users (id,name,email,password_hash,role) VALUES (1,'Test Admin','admin@example.test',?,'admin'),(2,'Test User','user@example.test',?,'user')").run(hash,hash);
    db.prepare("INSERT INTO tickets (title,description,created_by) VALUES ('OLD TICKET MUST NOT COPY','old',2)").run();
    db.prepare("INSERT INTO sso_identities (issuer,sub,user_id) VALUES ('https://portal.example.test','user-sub',2)").run();
    db.close();`], { ...process.env, NODE_ENV: 'test', REPLIT_DEPLOYMENT: '0', DATABASE_PATH: source });
  assert.equal(fixture.status, 0);
  const sourceHash = createHash('sha256').update(readFileSync(source)).digest('hex');
  const env = { ...process.env, NODE_ENV: 'production', REPLIT_DEPLOYMENT: '1', DATABASE_BACKEND: 'postgres',
    LENOG_DATABASE_URL: url, LENOG_LAUNCH_ID: 'isolated-test-launch', SESSION_SECRET: 'persistent-isolated-signing-secret',
    PORT: String(appPort), SSO_ISSUER: 'https://unavailable-portal.invalid', SSO_CLIENT_ID: 'test', SSO_CLIENT_SECRET: 'test',
    BACKUP_S3_BUCKET: 'isolated-backup', BACKUP_ENCRYPTION_KEY: 'ab'.repeat(32) };
  const initialize = ['scripts/initialize-fresh-postgres.js', '--execute', '--target-id', targetId(url), '--data-from', source, '--source-sha256', sourceHash, '--source-scope', 'workspace'];
  run(process.execPath, initialize, env);
  pool = new pg.Pool({ connectionString: url });
  pool.on('error', () => {});
  assert.equal((await pool.query('SELECT count(*) FROM tickets')).rows[0].count, '1');
  assert.equal((await pool.query('SELECT count(*) FROM users')).rows[0].count, '2');
  assert.equal((await pool.query('SELECT count(*) FROM sso_identities')).rows[0].count, '1');
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), sourceHash);
  const refused = spawnSync(process.execPath, initialize, { env, encoding: 'utf8' });
  assert.equal(refused.status, 1); assert.match(refused.stderr, /not a new empty database/);
  const wrong = spawnSync(process.execPath, ['server.js'], { env: { ...env, LENOG_LAUNCH_ID: 'wrong-launch' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(wrong.status, 1); assert.match(wrong.stderr, /Database startup failed/);
  await pool.query('CREATE ROLE lenog_app LOGIN; CREATE ROLE lenog_backup LOGIN');
  await pool.query(readFileSync(join(cwd, 'schema/runtime-grants.sql'), 'utf8'));
  env.LENOG_DATABASE_URL = url.replace('lenogtest@', 'lenog_app@');
  const start = async directory => {
    const deploymentRun = readFileSync(join(cwd, '.replit'), 'utf8').split('[deployment]')[1].match(/^run = "([^"]+)"/m)[1];
    const [binary, ...args] = deploymentRun.split(' ');
    server = spawn(binary, args, { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = ''; server.stderr.on('data', c => { errors += c; });
    await new Promise((accept, reject) => {
      server.stdout.once('data', accept); server.once('error', reject);
      server.once('exit', code => reject(new Error(`App exited ${code}: ${errors}`)));
    });
  };
  const stop = async () => { server.kill('SIGTERM'); const [code] = await once(server, 'exit'); assert.equal(code, 0); };
  await start(cwd);
  const request = (path, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(`http://127.0.0.1:${appPort}${path}`, {
    method, headers: { Connection: 'close', ...headers, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000), redirect: 'manual' });
  for (const path of ['/', '/healthz', '/livez']) {
    const r = await request(path); assert.equal(r.status, 200); assert.equal(r.headers.get('location'), null);
  }
  const login = async email => {
    const r = await request('/api/auth/login', { method: 'POST', body: { email, password: 'test-password' } });
    assert.equal(r.status, 200); return r.headers.get('set-cookie').split(';')[0];
  };
  const userFixture = sessionFixture(2, env.SESSION_SECRET);
  await pool.query('INSERT INTO sessions(sid, expires, data) VALUES ($1,$2,$3)', [userFixture.sid, userFixture.expires, userFixture.data]);
  const cookie = userFixture.cookie; const adminCookie = await login('admin@example.test');
  const submitted = await request('/api/tickets', { method: 'POST', cookie, body: {
    title: 'Fresh ticket', description: 'Must persist', department: 'HR', category: 'System Failure', system_category_id: 'general-it', priority: 'High' } });
  assert.equal(submitted.status, 201); const ticket = (await submitted.json()).ticket;
  // Concurrent client retries commit one ticket and one history entry.
  const retryFields = { title: 'Retry-safe ticket', description: 'One committed record', department: 'HR', category: 'System Failure', system_category_id: 'general-it' };
  const retries = await Promise.all([1, 2].map(() => request('/api/tickets', { method: 'POST', cookie, body: retryFields, headers: { 'Idempotency-Key': 'postgres-retry-key-123' } })));
  assert.deepEqual(retries.map(r => r.status).sort(), [200, 201]);
  const retryTickets = await Promise.all(retries.map(r => r.json()));
  assert.equal(retryTickets[0].ticket.id, retryTickets[1].ticket.id);
  assert.equal((await pool.query('SELECT count(*) FROM ticket_events WHERE ticket_id = $1', [retryTickets[0].ticket.id])).rows[0].count, '2');

  const adminQueue = async () => (await (await request('/api/tickets', { cookie: adminCookie })).json()).tickets;
  assert.ok((await adminQueue()).some(row => row.id === ticket.id && row.status === 'New'), 'new submission immediately reaches the admin queue');
  // A failed history write must roll back the ticket AND its audit row.
  const countBeforeFailure = (await pool.query('SELECT count(*) FROM tickets')).rows[0].count;
  const auditBeforeFailure = (await pool.query('SELECT count(*) FROM audit_history')).rows[0].count;
  await pool.query(`CREATE FUNCTION test_reject_submission() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test history unavailable'; END; $$;
    CREATE TRIGGER test_reject_submission BEFORE INSERT ON ticket_events FOR EACH ROW EXECUTE FUNCTION test_reject_submission()`);
  try {
    const failed = await request('/api/tickets', { method: 'POST', cookie, body: {
      title: 'Must not claim saved', description: 'Rollback test', department: 'HR', category: 'System Failure', system_category_id: 'general-it' } });
    assert.equal(failed.status, 500, 'failed commit never returns successful submission');
    assert.equal((await pool.query('SELECT count(*) FROM tickets')).rows[0].count, countBeforeFailure);
    assert.equal((await pool.query('SELECT count(*) FROM audit_history')).rows[0].count, auditBeforeFailure);
  } finally { await pool.query('DROP TRIGGER test_reject_submission ON ticket_events; DROP FUNCTION test_reject_submission()'); }

  assert.equal((await (await request(`/api/tickets/${ticket.id}`, { cookie })).json()).ticket.title, 'Fresh ticket');
  await pool.query("UPDATE tickets SET created_at='2020-01-01 00:00:00' WHERE id=$1", [ticket.id]);
  const transitions = await Promise.all([1, 2].map(() => request(`/api/tickets/${ticket.id}/acknowledge`, { method: 'POST', cookie: adminCookie })));
  assert.deepEqual(transitions.map(r => r.status).sort(), [200, 409]);
  for (const action of ['start', 'complete']) assert.equal((await request(`/api/tickets/${ticket.id}/${action}`, {
    method: 'POST', cookie: adminCookie, body: { note: 'Verified resolution' } })).status, 200);
  const history = (await (await request(`/api/tickets/${ticket.id}/history`, { cookie })).json()).events;
  assert.deepEqual(history.map(e => e.action), ['submit', 'assignment', 'acknowledge', 'assignment', 'start', 'complete']);
  assert.equal((await request('/api/dashboard', { cookie: adminCookie })).status, 200);
  assert.equal((await request('/api/tickets?q=Fresh&from=2020-01-01', { cookie })).status, 200);
  assert.equal((await request('/api/tickets/export.csv', { cookie: adminCookie })).status, 200);
  assert.equal((await request(`/api/tickets/${ticket.id}/comments`, { method: 'POST', cookie,
    body: { body: 'Persistent comment' } })).status, 201);
  const image = Buffer.from('ffd8ffe000112233ffd9', 'hex');
  const form = new FormData();
  for (const [key, value] of Object.entries({ title: 'Persistent image ticket', description: 'Image must survive',
    department: 'HR', category: 'System Failure', system_category_id: 'general-it', priority: 'Medium' })) form.set(key, value);
  form.set('attachment', new Blob([image], { type: 'image/jpeg' }), 'test.jpg');
  const uploaded = await fetch(`http://127.0.0.1:${appPort}/api/tickets`, { method: 'POST', headers: { Cookie: cookie }, body: form });
  assert.equal(uploaded.status, 201);
  const imageId = (await uploaded.json()).ticket.id;
  assert.deepEqual(Buffer.from(await (await request(`/api/tickets/${imageId}/attachment`, { cookie })).arrayBuffer()), image);
  const pdf = pdfFixture();
  const documentForm = new FormData();
  for (const [key, value] of Object.entries({ title: 'Persistent PDF ticket', description: 'Document must survive',
    department: 'HR', category: 'System Failure', system_category_id: 'general-it', priority: 'Medium' })) documentForm.set(key, value);
  documentForm.set('attachment', new Blob([pdf], { type: 'application/pdf' }), 'document.pdf');
  const pdfUpload = await fetch(`http://127.0.0.1:${appPort}/api/tickets`, { method: 'POST', headers: { Cookie: cookie }, body: documentForm });
  assert.equal(pdfUpload.status, 400, await pdfUpload.clone().text());
  assert.match((await pdfUpload.json()).error, /Unsupported attachment format.*JPEG or PNG/);
  // A historical PDF remains readable through restarts and backup/restore.
  const legacyPdf = await pool.query(`INSERT INTO tickets(title,description,department,category,priority,created_by)
    SELECT 'Historical PDF ticket','Document must survive','HR','System Failure','Medium',created_by
    FROM tickets WHERE id=$1 RETURNING id`, [ticket.id]);
  const pdfId = legacyPdf.rows[0].id;
  await pool.query('INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES ($1,$2,$3,$4,$5)',
    [pdfId, 'document.pdf', 'application/pdf', pdf.length, pdf]);
  assert.deepEqual(Buffer.from(await (await request(`/api/tickets/${pdfId}/attachment`, { cookie })).arrayBuffer()), pdf);
  const actor = await pool.query("SELECT actor_id FROM audit_history WHERE table_name='tickets' AND operation='INSERT' AND record_id = $1", [String(ticket.id)]);
  assert.equal(actor.rows[0].actor_id, 2);
  assert.equal((await pool.query("SELECT count(*) FROM audit_history WHERE table_name='ticket_attachments' AND new_record ? 'data'")).rows[0].count, '0');
  await assert.rejects(pool.query('DELETE FROM audit_history'), /append-only/);
  await assert.rejects(pool.query('TRUNCATE tickets CASCADE'), /append-only/);
  // Web restart, including the same signed session cookie.
  await stop(); await start(cwd);
  assert.deepEqual(Buffer.from(await (await request(`/api/tickets/${pdfId}/attachment`, { cookie })).arrayBuffer()), pdf);
  assert.equal((await (await request(`/api/tickets/${ticket.id}`, { cookie })).json()).ticket.status, 'Done');
  assert.equal((await request('/api/auth/me', { cookie })).status, 200);
  assert.ok((await adminQueue()).some(row => row.id === ticket.id && row.status === 'Done'), 'admin queue survives app restart');
  // Abrupt database crash is visible as 503. Committed business rows and bytes
  // must survive WAL recovery, without an application restart or reset.
  const retainedTables = ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'sso_identities', 'submission_receipts'];
  const beforeCrash = await Promise.all(retainedTables.map(async table => (await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows));
  pgStop('immediate');
  assert.equal((await request('/healthz')).status, 503);
  assert.equal((await request('/livez')).status, 200);
  assert.equal((await request('/')).status, 200);
  pgStart();
  assert.equal((await request('/healthz')).status, 200);
  for (let index = 0; index < retainedTables.length; index++) {
    assert.deepEqual((await pool.query(`SELECT * FROM ${retainedTables[index]} ORDER BY 1`)).rows, beforeCrash[index], `${retainedTables[index]} survives database crash recovery`);
  }
  assert.equal((await (await request(`/api/tickets/${ticket.id}`, { cookie })).json()).ticket.status, 'Done');
  // Fresh filesystem simulates replacement of the published container.
  await stop(); const deployment = join(root, 'clean-deployment');
  for (const file of ['server.js', 'src', 'public', 'package.json']) cpSync(join(cwd, file), join(deployment, file), { recursive: true });
  symlinkSync(join(cwd, 'node_modules'), join(deployment, 'node_modules'), 'dir');
  await start(deployment);
  assert.equal((await (await request(`/api/tickets/${ticket.id}`, { cookie })).json()).ticket.resolution_note, 'Verified resolution');
  assert.equal((await (await request(`/api/tickets/${ticket.id}/history`, { cookie })).json()).events.length, 7);
  assert.equal((await (await request(`/api/tickets/${ticket.id}/comments`, { cookie })).json()).comments[0].body, 'Persistent comment');
  assert.deepEqual(Buffer.from(await (await request(`/api/tickets/${imageId}/attachment`, { cookie })).arrayBuffer()), image);
  assert.ok((await adminQueue()).some(row => row.id === ticket.id && row.status === 'Done'), 'admin queue survives replacement deployment');
  assert.deepEqual(Buffer.from(await (await request(`/api/tickets/${pdfId}/attachment`, { cookie })).arrayBuffer()), pdf);
  // Real pg_dump + encryption + remote API contract + restore into another DB.
  const objects = new Map();
  const remote = { send: async command => {
    if (command.constructor.name === 'PutObjectCommand') { objects.set(command.input.Key, Buffer.from(command.input.Body)); return {}; }
    return { Body: { transformToByteArray: async () => objects.get(command.input.Key) } };
  } };
  const backup = await backupOnce({ ...env, LENOG_DATABASE_URL: url.replace('lenogtest@', 'lenog_backup@') }, remote);
  const second = await backupOnce({ ...env, LENOG_DATABASE_URL: url.replace('lenogtest@', 'lenog_backup@') }, remote); assert.notEqual(backup.objectKey, second.objectKey);
  const drillEnv = { ...env, RESTORE_DATABASE_URL: baseUrl + 'lenog_drill', RESTORE_TARGET_ID: targetId(baseUrl + 'lenog_drill'), BACKUP_OBJECT_KEY: backup.objectKey };
  const drill = await restoreDrill(drillEnv, remote);
  assert.equal(drill.restored, true);
  assert.equal(drill.productionModified, false);
  assert.ok(drill.tableCounts.tickets >= 4, 'historical and newly submitted tickets are included');
  await assert.rejects(restoreDrill(drillEnv, remote), /not empty/);
  await assert.rejects(restoreDrill({ ...drillEnv, RESTORE_DATABASE_URL: env.LENOG_DATABASE_URL, RESTORE_TARGET_ID: targetId(env.LENOG_DATABASE_URL) }, remote), /separately confirmed/);
  const encrypted = objects.get(backup.objectKey);
  assert.equal(encrypted.subarray(0, 8).toString(), 'LNGBK001');
  const decrypt = createDecipheriv('aes-256-gcm', Buffer.from(env.BACKUP_ENCRYPTION_KEY, 'hex'), encrypted.subarray(8, 20));
  decrypt.setAuthTag(encrypted.subarray(20, 36));
  const dump = join(root, 'restore.dump'); writeFileSync(dump, Buffer.concat([decrypt.update(encrypted.subarray(36)), decrypt.final()]));
  run('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', baseUrl + 'lenog_restore', dump]);
  const restored = new pg.Pool({ connectionString: baseUrl + 'lenog_restore' });
  try {
    for (const table of ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'sso_identities', 'sessions', 'audit_history', 'submission_receipts', 'login_attempts']) {
      assert.deepEqual((await restored.query(`SELECT * FROM ${table} ORDER BY 1`)).rows,
        (await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows, table);
    }
  } finally { await restored.end(); }
  run(process.execPath, ['scripts/check-fresh-launch.js'], env);
  const corruptRemote = { send: async command => command.constructor.name === 'PutObjectCommand' ? {} : { Body: { transformToByteArray: async () => Buffer.from('corrupt') } } };
  await assert.rejects(backupOnce({ ...env, LENOG_DATABASE_URL: url.replace('lenogtest@', 'lenog_backup@') }, corruptRemote), /checksum mismatch/);
  assert.equal((await pool.query('SELECT count(*) FROM backup_runs')).rows[0].count, '2');
  assert.equal((await request(`/api/tickets/${ticket.id}/reopen`, { method: 'POST', cookie: adminCookie })).status, 200, 'admin can continue work after restart and replacement deployment');
  assert.ok((await adminQueue()).some(row => row.id === ticket.id && row.status === 'In Progress'));
  const deleted = await request(`/api/tickets/${ticket.id}`, { method: 'DELETE', cookie: adminCookie });
  assert.equal(deleted.status, 409);
  await assert.rejects(pool.query('DELETE FROM tickets WHERE id = $1', [ticket.id]), /retained/);
  assert.ok((await adminQueue()).some(row => row.id === ticket.id));
  assert.equal((await pool.query("SELECT count(*) FROM audit_history WHERE table_name='tickets' AND operation='DELETE'")).rows[0].count, '0');
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), sourceHash);
  const confirmed = await request(`/api/tickets/${ticket.id}`, { method: 'DELETE', cookie: adminCookie, body: { confirm: true, reason: 'Isolated verification removal' } });
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json()).retained, true);
  assert.ok(!(await adminQueue()).some(row => row.id === ticket.id));
  const retained = (await pool.query('SELECT * FROM tickets WHERE id=$1', [ticket.id])).rows[0];
  assert.equal(retained.created_at, '2020-01-01 00:00:00');
  const removedEvents = (await (await request(`/api/tickets/${ticket.id}/history`, { cookie: adminCookie })).json()).events;
  assert.equal(removedEvents.at(-1).action, 'admin_delete');
  await stop(); await start(deployment);
  assert.ok(!(await adminQueue()).some(row => row.id === ticket.id));
  assert.equal((await (await request(`/api/tickets/${ticket.id}`, { cookie: adminCookie })).json()).ticket.removed, true);
  assert.equal((await request(`/api/tickets/${ticket.id}`, { cookie })).status, 404);
  assert.equal((await (await request(`/api/tickets/${ticket.id}/comments`, { cookie: adminCookie })).json()).comments[0].body, 'Persistent comment');
  // A queued account mutation must recheck Admin authorization after its lock
  // is acquired. Revocation while waiting must not grant an attacker privileges.
  const revokedAdmin = (await pool.query("INSERT INTO users(name,email,password_hash,role) VALUES ('Queued Admin','queued-admin@example.test','!sso','admin') RETURNING id")).rows[0].id;
  const ordinary = (await pool.query("INSERT INTO users(name,email,password_hash,role) VALUES ('Queued Target','queued-target@example.test','!sso','user') RETURNING id")).rows[0].id;
  const queuedFixture = sessionFixture(revokedAdmin, env.SESSION_SECRET);
  await pool.query('INSERT INTO sessions(sid,expires,data) VALUES ($1,$2,$3)', [queuedFixture.sid, queuedFixture.expires, queuedFixture.data]);
  const blocker = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query("SELECT id FROM users WHERE role='admin' ORDER BY id FOR UPDATE");
  let mutation;
  try {
    mutation = request(`/api/users/${ordinary}/role`, { method: 'PATCH', cookie: queuedFixture.cookie, body: { role: 'admin' } });
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const locks = await pool.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%ORDER BY id FOR UPDATE%'");
      if (Number(locks.rows[0].count) > 0) { waiting = true; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(waiting, 'account request is queued behind the Admin lock');
    await blocker.query("UPDATE users SET role='user' WHERE id=$1", [revokedAdmin]);
    await blocker.query('COMMIT');
    assert.equal((await mutation).status, 403);
    assert.equal((await pool.query('SELECT role FROM users WHERE id=$1', [ordinary])).rows[0].role, 'user');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    if (mutation) await mutation;
  }
});
