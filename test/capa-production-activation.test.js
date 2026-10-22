import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { verifyCapaProductionTarget } from '../src/capa/productionTarget.js';
import { createCapaRuntime } from '../src/integrations/capa/runtime.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { freePort } from './mockLenog.js';
import { isolatedApp } from './isolatedApp.js';
import { sessionFixture } from './fixtureSession.js';

const primary = { kind: 'postgres', prepare() { assert.fail('CAPA startup must not query the primary pool'); } };
const config = url => ({ NODE_ENV: 'production', REPLIT_DEPLOYMENT: '1', DATABASE_BACKEND: 'postgres',
  DATABASE_URL: url, CAPA_DATABASE_URL: url, LENOG_CAPA_NATIVE_ENABLED: '1' });

test('Production native activation is explicit, uses Management database and rejects DEV settings', async () => {
  const url = 'postgresql://unused@127.0.0.1:1/management';
  assert.equal(verifyCapaProductionTarget(config(url), primary).connectionString, url);
  assert.equal(verifyCapaProductionTarget({ ...config(url), CAPA_DATABASE_URL: undefined }, primary).connectionString, url);
  for (const changes of [{ LENOG_CAPA_NATIVE_ENABLED: undefined },
    { CAPA_DATABASE_URL: 'postgresql://unused@127.0.0.1:1/other' }, { TICKETING_DEV_CAPA_NATIVE: '1' },
    { CAPA_DEV_POSTGRES_TARGET_ID: 'stale' }, { DATABASE_BACKEND: 'sqlite' }]) {
    assert.throws(() => verifyCapaProductionTarget({ ...config(url), ...changes }, primary));
  }
  // Legacy OPS settings cannot select an adapter, connect or activate native CAPA.
  const runtime = await createCapaRuntime({ database: primary, root: '/unused', env: {
    ...config(url), LENOG_CAPA_NATIVE_ENABLED: undefined, LENOG_CAPA_ENABLED: 'true',
    LENOG_OPS_CAPA_BASE_URL: 'https://unused.invalid', CAPA_DATABASE_URL: 'invalid' } });
  assert.equal(runtime.native, undefined);
  await assert.rejects(runtime.adapter.list({}), { code: 'CAPA_NOT_CONNECTED' });
});

test('focused release: Production gate, grants, sessions and data preservation in disposable local PostgreSQL', { timeout: 60000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'capa-production-gate-')), data = join(root, 'pg'), port = await freePort();
  const env = isolatedTestEnvironment(); let running = false, pool;
  const run = (cmd, args) => { const r = spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 20000 }); assert.equal(r.status, 0, r.stderr); };
  t.after(async () => { await pool?.end(); if (running) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); rmSync(root, { recursive: true, force: true }); });
  run('initdb', ['-D', data, '--auth=trust', '-U', 'gateowner', '--no-locale']);
  run('pg_ctl', ['-D', data, '-l', join(root, 'pg.log'), '-o', `-p ${port} -h 127.0.0.1 -k ${root}`, '-w', 'start']); running = true;
  const url = `postgresql://gateowner@127.0.0.1:${port}/postgres`;
  pool = new pg.Pool({ connectionString: url });
  await pool.query(readFileSync(new URL('../schema/postgres.sql', import.meta.url), 'utf8'));
  await pool.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (101,'Existing user','existing@gate.invalid','preserved-hash','user'); INSERT INTO tickets(id,title,description,created_by) VALUES (42,'Preserved ticket','Existing',101)");
  await pool.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (42,'original.png','image/png',3,$1)", [Buffer.from([1,2,3])]);
  const snapshot = async () => Object.fromEntries(await Promise.all(['users','tickets','ticket_attachments','sessions','sso_identities'].map(async table => [table, (await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows])));
  const before = await snapshot();
  // New gate must fail closed for CAPA while preserving primary startup readiness.
  let runtime = await createCapaRuntime({ root, database: primary, env: config(url) });
  assert.equal(runtime.native, undefined); assert.deepEqual(await snapshot(), before);
  await pool.query(readFileSync(new URL('../schema/capa-postgres.sql', import.meta.url), 'utf8'));
  await pool.query('CREATE ROLE caparuntime LOGIN; GRANT USAGE ON SCHEMA public TO caparuntime; GRANT SELECT ON users TO caparuntime');
  const runtimeUrl = url.replace('gateowner@', 'caparuntime@');
  runtime = await createCapaRuntime({ root, database: primary, env: { ...config(url), CAPA_DATABASE_URL: runtimeUrl } });
  assert.equal(runtime.native, undefined);
  await pool.query('GRANT SELECT ON capa_records,capa_actions,capa_comments,capa_events,capa_receipts,capa_counter TO caparuntime; GRANT INSERT ON capa_records,capa_actions,capa_comments,capa_events,capa_receipts TO caparuntime; GRANT UPDATE ON capa_records,capa_actions,capa_counter TO caparuntime; GRANT USAGE ON SEQUENCE capa_records_id_seq,capa_actions_id_seq,capa_comments_id_seq,capa_events_id_seq TO caparuntime');
  runtime = await createCapaRuntime({ root, database: primary, env: { ...config(url), CAPA_DATABASE_URL: runtimeUrl } });
  assert.equal(runtime.native, true); assert.equal(runtime.resolveUser, undefined, 'Existing Management IDs are used directly');
  assert.equal((await runtime.database.prepare('SELECT count(*)::int AS n FROM capa_records').get()).n, 0);
  await runtime.close(); assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);
  assert.deepEqual(await snapshot(), before);
  // Actual Production-mode HTTP startup uses the preserved existing session.
  const app = await isolatedApp(t), session = sessionFixture(101, app.secret);
  await pool.query('INSERT INTO sessions(sid,expires,data) VALUES ($1,$2,$3)', [session.sid,session.expires,session.data]);
  await app.start({ ...config(url), CAPA_DATABASE_URL: runtimeUrl });
  const request = path => fetch(app.origin + path, { headers: { Cookie: session.cookie } });
  assert.equal((await request('/api/auth/me').then(r => r.json())).user.id, 101);
  assert.equal((await request('/api/capa/config').then(r => r.json())).mode, 'native');
  const response = await request('/api/capa/dashboard'); assert.equal(response.status, 200);
  assert.equal((await response.json()).counts.total, 0);
  assert.equal((await request('/api/tickets/42')).status, 200);
  assert.deepEqual((await pool.query('SELECT data FROM ticket_attachments WHERE ticket_id=42')).rows[0].data, Buffer.from([1,2,3]));
  assert.equal((await pool.query('SELECT data FROM sessions WHERE sid=$1',[session.sid])).rows[0].data, session.data);
  const after = await snapshot(); delete before.sessions; delete after.sessions; assert.deepEqual(after, before);
  // Only tests new activation, no creation/approval/reopening workflow reruns.
});
