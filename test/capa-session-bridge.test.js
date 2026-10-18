import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createCapaSessionBridgeFixture } from './capaSessionBridgeFixture.js';
import { isolatedApp } from './isolatedApp.js';
import { createCapaRouter } from '../src/routes/capa.js';
import { createCapaRuntime } from '../src/integrations/capa/runtime.js';
import { createCapaAdapter } from '../src/integrations/capa/adapter.js';

const identity = userId => ({ userId, issuer: 'urn:test-data:management', subject: `test-data-management-${userId}` });
const options = app => ({ root: app.root, database: { kind: 'sqlite', storageMode: 'sqlite' },
  env: { NODE_ENV: 'development', REPLIT_DEPLOYMENT: '0', TICKETING_DEV_PREVIEW: '1',
    TICKETING_DEV_CAPA_SIMULATOR: '1', DATABASE_BACKEND: 'sqlite', DATABASE_PATH: app.db.name } });
const context = userId => ({ identity: identity(userId) });
const denied = code => error => error.code === code;
const link = (bridge, userId) => {
  const management = bridge.managementSession(identity(userId));
  const ops = bridge.opsSession(`TEST DATA — OPS reader ${userId}`);
  bridge.link(identity(userId), management, ops);
  return { management, ops };
};

test('fixture bridge requires temporary isolated development storage and never installs itself in the application', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  const base = options(app);
  for (const patch of [{ NODE_ENV: 'production' }, { REPLIT_DEPLOYMENT: '1' }, { TICKETING_DEV_PREVIEW: undefined },
    { TICKETING_DEV_CAPA_SIMULATOR: undefined }, { DATABASE_BACKEND: 'postgres' }, { DATABASE_URL: 'postgresql://forbidden.invalid/db' }]) {
    assert.throws(() => createCapaSessionBridgeFixture({ ...base, env: { ...base.env, ...patch } }), /temporary isolated/);
  }
  assert.throws(() => createCapaSessionBridgeFixture({ ...base, root: process.cwd() }), /temporary isolated/);
  const runtime = await createCapaRuntime({ ...base, env: { ...base.env, NODE_ENV: 'production' } });
  assert.equal(runtime.simulation, null);
  await assert.rejects(runtime.adapter.list(context(1)), denied('CAPA_NOT_CONNECTED'));
  await assert.rejects(createCapaAdapter().list(context(1)), denied('CAPA_NOT_CONNECTED'));
});

test('fixture session bridge reuses all 60 TEST DATA records, adapter queries, details and counts without external fetch or database writes', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  const bridge = createCapaSessionBridgeFixture(options(app)); link(bridge, 1);
  const tables = app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);
  const snapshot = () => JSON.stringify(tables.map(table => [table, app.db.prepare(`SELECT * FROM "${table}"`).all()]));
  const before = snapshot();
  const previous = globalThis.fetch; let calls = 0;
  globalThis.fetch = () => { calls++; throw new Error('External network forbidden'); };
  t.after(() => { globalThis.fetch = previous; });
  const reports = await bridge.adapter.list(context(1));
  assert.equal(reports.pagination.total, 60); assert.match(reports.integration.label, /TEST DATA/);
  const query = await bridge.adapter.list(context(1), new URLSearchParams({ q: 'TEST-CAPA-0001' }));
  assert.equal(query.data.length, 1); assert.equal(query.data[0].capaNo, 'TEST-CAPA-0001');
  const open = await bridge.adapter.list(context(1), new URLSearchParams({ status: 'Open', page: '2' }));
  assert.equal(open.pagination.total, 40); assert.equal(open.data.length, 15);
  const closed = await bridge.adapter.list(context(1), new URLSearchParams({ status: 'Closed' }));
  assert.equal(closed.pagination.total, 20);
  assert.equal((await bridge.adapter.detail(context(1), '900001')).data.capaNo, 'TEST-CAPA-0001');
  const dashboard = await bridge.adapter.dashboard(context(1));
  assert.deepEqual(dashboard.counts, { total: 60, open: 40, closed: 20 });
  assert.match(dashboard.source, /TEST DATA/);
  assert.equal(calls, 0); assert.equal(snapshot(), before);
  assert.ok(bridge.requests.every(request => request.method === 'GET'));
});

test('explicit issuer/subject/account mapping is required; local Admin roles, email and caller cookies cannot establish OPS identity', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  const bridge = createCapaSessionBridgeFixture(options(app)); const bound = link(bridge, 1);
  for (const attempted of [identity(2), { ...identity(1), issuer: 'urn:other' }, { ...identity(1), subject: 'other' },
    { ...identity(1), userId: 2, email: 'same@test.invalid', role: 'admin', cookie: bound.ops }]) {
    await assert.rejects(bridge.adapter.list({ identity: attempted }), denied('CAPA_OPS_AUTH_REQUIRED'));
  }
  assert.throws(() => bridge.link(identity(2), bound.management, bound.ops), denied('CAPA_OPS_AUTH_REQUIRED'));
  const other = bridge.managementSession(identity(2));
  assert.throws(() => bridge.link(identity(2), other, bound.ops), denied('CAPA_OPS_AUTH_REQUIRED'), 'OPS sessions cannot be pooled across Management identities');
  assert.equal(bridge.requests.length, 0);
  await bridge.adapter.list(context(1));
});

test('logout, expiry, account approval and OEBT read permission changes revoke fixture authorization on every request', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  for (const [change, expected] of [
    [(b, s) => { b.managementSessions.get(s.management).active = false; }, 'CAPA_OPS_AUTH_REQUIRED'],
    [(b, s) => { b.managementSessions.get(s.management).expiresAt = Date.now() - 1; }, 'CAPA_OPS_AUTH_REQUIRED'],
    [(b, s) => { b.managementSessions.get(s.management).expiresAt = undefined; }, 'CAPA_OPS_AUTH_REQUIRED'],
    [(b, s) => { b.opsSessions.get(s.ops).active = false; }, 'CAPA_OPS_AUTH_REQUIRED'],
    [(b, s) => { b.opsSessions.get(s.ops).expiresAt = Date.now() - 1; }, 'CAPA_OPS_AUTH_REQUIRED'],
    [(b, s) => { b.opsSessions.get(s.ops).expiresAt = undefined; }, 'CAPA_OPS_AUTH_REQUIRED'],
    [(b, s) => { b.opsSessions.get(s.ops).approved = false; }, 'CAPA_FORBIDDEN'],
    [(b, s) => { b.opsSessions.get(s.ops).canReadCapa = false; }, 'CAPA_FORBIDDEN'],
  ]) {
    const bridge = createCapaSessionBridgeFixture(options(app)); const sessions = link(bridge, 1);
    await bridge.adapter.list(context(1));
    const credential = await bridge.credentialProvider(identity(1));
    change(bridge, sessions);
    await assert.rejects(bridge.adapter.list(context(1)), denied(expected));
    const response = await bridge.transport(`${bridge.configuration.baseUrl}/reports`, {
      method: 'GET', headers: { Authorization: `Bearer ${credential.accessToken}` },
    });
    assert.equal(response.status, expected === 'CAPA_FORBIDDEN' ? 403 : 401, 'resource independently rechecks authorization');
    assert.equal(bridge.requests.length, 1, 'no successful read after revocation');
  }
});

test('fixture credentials are short-lived, per-user, server-only, refreshed per read and rejected after expiry, revocation or relinking', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  const bridge = createCapaSessionBridgeFixture(options(app)); const first = link(bridge, 1); link(bridge, 2);
  const a = await bridge.credentialProvider(identity(1)), b = await bridge.credentialProvider(identity(2));
  assert.notEqual(a.accessToken, b.accessToken); assert.notEqual(a.resourceSubject, b.resourceSubject);
  assert.deepEqual(a.scopes, ['test:capa:read']); assert.ok(a.expiresAt - Date.now() <= 60000);
  bridge.credentials.set(a.accessToken, { ...bridge.credentials.get(a.accessToken), credential: { ...a, expiresAt: Date.now() - 1 } });
  const read = token => bridge.transport(`${bridge.configuration.baseUrl}/reports`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await read(a.accessToken)).status, 401);
  await bridge.adapter.list(context(1));
  assert.equal(bridge.managementSessions.get(first.management).active, true);
  bridge.credentials.delete(b.accessToken); assert.equal((await read(b.accessToken)).status, 401);
  const old = await bridge.credentialProvider(identity(1));
  link(bridge, 1); assert.equal((await read(old.accessToken)).status, 401);
  const result = await bridge.adapter.list(context(1));
  const responseText = JSON.stringify(result);
  for (const credential of bridge.credentials.values()) assert.ok(!responseText.includes(credential.credential.accessToken));
});

test('fixture resource rejects cookies, writes, legacy namespaces and unknown credentials even for an authorized reader', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  const bridge = createCapaSessionBridgeFixture(options(app)); link(bridge, 1);
  const credential = await bridge.credentialProvider(identity(1));
  const headers = { Authorization: `Bearer ${credential.accessToken}` };
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
    assert.equal((await bridge.transport(`${bridge.configuration.baseUrl}/reports`, { method, headers })).status, 405);
  }
  for (const path of ['/api/oebt/capa', '/api/tickets', '/api/integrations/capa/v1/reports/900001/approve']) {
    assert.equal((await bridge.transport('https://ops-session-bridge-fixture.invalid' + path, { method: 'GET', headers })).status, 404);
  }
  assert.equal((await bridge.transport(`${bridge.configuration.baseUrl}/reports`, { method: 'GET', headers: { ...headers, Cookie: 'browser-ops-cookie' } })).status, 403);
  assert.equal((await bridge.transport(`${bridge.configuration.baseUrl}/reports`, { method: 'GET', headers: { Authorization: 'Bearer caller-supplied' } })).status, 401);
});

test('existing CAPA routes bind fixture bridge reads to the Management session, retain TEST DATA labels and separate OPS denial from login expiry', async t => {
  const fixture = await isolatedApp(t, { developmentPreview: true });
  const bridge = createCapaSessionBridgeFixture(options(fixture)); const linked = link(bridge, 1);
  let actor = { id: 1, role: 'user' };
  const app = express();
  app.use((req, _res, next) => {
    if (actor) {
      req.user = actor;
      req.session = { userId: actor.id, portal: { issuer: identity(actor.id).issuer, sub: identity(actor.id).subject, expiresAt: Date.now() + 60000 } };
    }
    next();
  });
  app.use('/api/capa', createCapaRouter({ adapter: bridge.adapter }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}/api/capa`;
  const reports = await fetch(origin + '/reports', { headers: { Authorization: 'Bearer forged', 'X-User-Id': '2', Cookie: 'ops=forged' } });
  assert.equal(reports.status, 200); const result = await reports.json();
  assert.equal(result.pagination.total, 60); assert.match(result.integration.label, /TEST DATA/);
  assert.equal(reports.headers.get('cache-control'), 'private, no-store');
  for (const credential of bridge.credentials.keys()) assert.ok(!JSON.stringify(result).includes(credential));
  assert.equal((await fetch(origin + '/reports', { method: 'POST' })).status, 405);
  actor = { id: 2, role: 'admin' };
  assert.equal((await fetch(origin + '/reports')).status, 403, 'Management Admin has no OPS fallback');
  actor = { id: 1, role: 'user' }; bridge.opsSessions.get(linked.ops).active = false;
  assert.equal((await fetch(origin + '/reports')).status, 403);
  assert.equal(bridge.managementSessions.get(linked.management).active, true);
  bridge.opsSessions.get(linked.ops).active = true;
  const recovered = await fetch(origin + '/dashboard');
  assert.equal(recovered.status, 200);
  assert.deepEqual((await recovered.json()).counts, { total: 60, open: 40, closed: 20 });
  actor = null; assert.equal((await fetch(origin + '/reports')).status, 401);
});
