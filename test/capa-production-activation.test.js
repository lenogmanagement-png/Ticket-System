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
import { randomUUID } from 'node:crypto';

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
  await pool.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (101,'Existing user','existing@gate.invalid','preserved-hash','user'),(102,'Manager','manager@gate.invalid','preserved-hash','personnel'),(103,'Reviewer','reviewer@gate.invalid','preserved-hash','admin'),(104,'Outsider','outsider@gate.invalid','preserved-hash','user'); INSERT INTO tickets(id,title,description,created_by) VALUES (42,'Preserved ticket','Existing',101)");
  await pool.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (42,'original.png','image/png',3,$1)", [Buffer.from([1,2,3])]);
  const snapshot = async () => Object.fromEntries(await Promise.all(['users','tickets','ticket_attachments','sessions','sso_identities'].map(async table => [table, (await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows])));
  const before = await snapshot();
  // New gate must fail closed for CAPA while preserving primary startup readiness.
  let runtime = await createCapaRuntime({ root, database: primary, env: config(url) });
  assert.equal(runtime.native, undefined); assert.deepEqual(await snapshot(), before);
  // Existing tables/identities and protections, but NO initialized counter row.
  await pool.query(readFileSync(new URL('../schema/capa-postgres.sql', import.meta.url), 'utf8')
    .replace(/INSERT INTO public.capa_counter[^;]+;/, ''));
  await pool.query('DROP TRIGGER capa_no_delete ON capa_counter; DROP TRIGGER capa_no_truncate ON capa_counter');
  await pool.query('CREATE ROLE caparuntime LOGIN; GRANT USAGE ON SCHEMA public TO caparuntime; GRANT SELECT ON users TO caparuntime');
  const runtimeUrl = url.replace('gateowner@', 'caparuntime@');
  runtime = await createCapaRuntime({ root, database: primary, env: { ...config(url), CAPA_DATABASE_URL: runtimeUrl } });
  assert.equal(runtime.native, undefined);
  await pool.query('GRANT SELECT ON capa_records,capa_actions,capa_comments,capa_events,capa_receipts TO caparuntime; GRANT INSERT ON capa_records,capa_actions,capa_comments,capa_events,capa_receipts TO caparuntime; GRANT UPDATE ON capa_records,capa_actions TO caparuntime; GRANT USAGE ON SEQUENCE capa_records_id_seq,capa_actions_id_seq,capa_comments_id_seq,capa_events_id_seq TO caparuntime');
  await pool.query('ALTER TABLE capa_events DISABLE TRIGGER capa_events_append_only');
  runtime = await createCapaRuntime({ root, database: primary, env: { ...config(url), CAPA_DATABASE_URL: runtimeUrl } });
  assert.equal(runtime.native, undefined, 'Identity numbering never bypasses required audit protections');
  await pool.query('ALTER TABLE capa_events ENABLE TRIGGER capa_events_append_only');
  await pool.query('ALTER TABLE capa_records DROP CONSTRAINT capa_records_capa_no_key');
  runtime = await createCapaRuntime({ root, database: primary, env: { ...config(url), CAPA_DATABASE_URL: runtimeUrl } });
  assert.equal(runtime.native, undefined, 'Unique reference enforcement is required before activation');
  await pool.query('ALTER TABLE capa_records ADD CONSTRAINT capa_records_capa_no_key UNIQUE(capa_no)');
  await pool.query('REVOKE USAGE ON SEQUENCE capa_records_id_seq FROM caparuntime');
  runtime = await createCapaRuntime({ root, database: primary, env: { ...config(url), CAPA_DATABASE_URL: runtimeUrl } });
  assert.equal(runtime.native, undefined, 'The effective identity permission is required');
  await pool.query('GRANT USAGE ON SEQUENCE capa_records_id_seq TO caparuntime');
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
  await t.test('identity release: concurrent numbering, retry receipts, audit rollback, workflow and restart without counter privileges', async () => {
    const cookies = { owner: session.cookie };
    for (const [actor, userId] of [['manager',102],['reviewer',103],['outsider',104]]) {
      const fixture = sessionFixture(userId, app.secret); cookies[actor] = fixture.cookie;
      await pool.query('INSERT INTO sessions(sid,expires,data) VALUES ($1,$2,$3)', [fixture.sid,fixture.expires,fixture.data]);
    }
    const ask = async (path, { actor='owner', method='GET', body, key } = {}) => {
      const response = await fetch(app.origin+'/api/capa'+path, { method, headers: {
        Cookie:cookies[actor], ...(body ? {'Content-Type':'application/json'} : {}), ...(key ? {'Idempotency-Key':key} : {})
      }, body: body ? JSON.stringify(body) : undefined });
      return {status:response.status, body:await response.json()};
    };
    const fields = {title:'Identity release fixture',description:'Isolated database only',department:'Test',capaType:'Corrective',dateIssued:'2026-10-22',dueDate:'2026-11-22',rootCause:'Recorded'};
    const key = randomUUID();
    const retries = await Promise.all(Array.from({length:8}, () => ask('/reports', {method:'POST',body:fields,key})));
    assert.ok(retries.every(r=>r.status===201), JSON.stringify(retries));
    let record = retries[0].body.data;
    assert.equal(new Set(retries.map(r=>r.body.data.id)).size,1);
    assert.equal(record.capaNo,'CAPA-000001');
    const fresh = await Promise.all(Array.from({length:8},()=>ask('/reports',{method:'POST',body:fields,key:randomUUID()})));
    assert.ok(fresh.every(r=>r.status===201));
    assert.equal(new Set(fresh.map(r=>r.body.data.capaNo)).size,8);
    assert.equal((await ask('/reports',{method:'POST',key,body:{...fields,title:'Changed'}})).status,409);
    const count = async table => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    const beforeFailure = await Promise.all(['capa_records','capa_events','capa_receipts'].map(count));
    await pool.query('REVOKE INSERT ON capa_events FROM caparuntime');
    const failedKey = randomUUID();
    assert.equal((await ask('/reports',{method:'POST',body:fields,key:failedKey})).status,500);
    assert.deepEqual(await Promise.all(['capa_records','capa_events','capa_receipts'].map(count)),beforeFailure);
    await pool.query('GRANT INSERT ON capa_events TO caparuntime');
    const recovered = await ask('/reports',{method:'POST',body:fields,key:failedKey});
    assert.equal(recovered.status,201);
    assert.equal(recovered.body.data.capaNo,`CAPA-${String(recovered.body.data.id).padStart(6,'0')}`);
    assert.ok(recovered.body.data.id > 10, 'Failed transaction consumes an identity without reusing its number');
    assert.equal((await ask(`/reports/${record.id}`,{actor:'outsider'})).status,404);
    let result = await ask(`/reports/${record.id}/actions`,{actor:'manager',method:'POST',key:randomUUID(),body:{version:record.version,description:'Follow up',assignedTo:101,dueDate:'2026-11-01'}});
    assert.equal(result.status,201); record=result.body.data;
    result = await ask(`/reports/${record.id}/actions/${record.nativeActions[0].id}`,{method:'PATCH',body:{version:record.version,status:'Completed',progress:100,note:'Done'}});
    assert.equal(result.status,200); record=result.body.data;
    result = await ask(`/reports/${record.id}/comments`,{method:'POST',key:randomUUID(),body:{body:'Permanent comment'}});
    assert.equal(result.status,201); record=result.body.data;
    result = await ask(`/reports/${record.id}/workflow`,{method:'PATCH',body:{version:record.version,action:'submitReview'}});
    assert.equal(result.status,200); record=result.body.data;
    assert.equal((await ask(`/reports/${record.id}/workflow`,{method:'PATCH',body:{version:record.version,action:'approve'}})).status,403);
    result = await ask(`/reports/${record.id}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:record.version,action:'approve'}});
    assert.equal(result.status,200); record=result.body.data;
    assert.ok(record.history.some(event=>event.action==='approve'));
    assert.equal((await ask('/dashboard')).body.counts.total,10);
    assert.equal((await ask('/reports')).body.pagination.total,10);
    await assert.rejects(pool.query("UPDATE capa_records SET capa_no='changed' WHERE id=$1",[record.id]),e=>e.code==='23514');
    await assert.rejects(pool.query("UPDATE capa_events SET note='changed'"),e=>e.code==='23514');
    record=(await ask(`/reports/${record.id}`)).body.data;
    await app.stop();
    await pool.end();
    run('pg_ctl', ['-D',data,'-m','fast','-w','stop']); running=false;
    run('pg_ctl', ['-D',data,'-l',join(root,'pg.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']); running=true;
    pool=new pg.Pool({connectionString:url});
    await app.start({ ...config(url), CAPA_DATABASE_URL:runtimeUrl });
    assert.deepEqual((await ask(`/reports/${record.id}`)).body.data,record);
    assert.equal((await ask('/reports',{method:'POST',body:fields,key})).body.data.id,record.id);
    assert.equal(await count('capa_counter'),0);
    assert.equal((await request('/api/tickets/42')).status,200);
    assert.deepEqual((await pool.query('SELECT data FROM ticket_attachments WHERE ticket_id=42')).rows[0].data,Buffer.from([1,2,3]));
    const final=await snapshot(); delete final.sessions; assert.deepEqual(final,before);
  });
});
