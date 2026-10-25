import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createCapaRouter } from '../src/routes/capa.js';
import { createCapaAdapter } from '../src/integrations/capa/adapter.js';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { fixture, capaEnvironment, fixtureCredential, jsonResponse } from './capaFixtures.js';

test('CAPA application routes require a real Management session, stay disconnected even with flags, and retain all existing tables/records', async t => {
  const app = await isolatedApp(t);
  const ids = ['user', 'personnel', 'admin'].map(role => app.db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)')
    .run(role, `${role}@capa.test`, 'unused', role).lastInsertRowid);
  const ticket = app.db.prepare("INSERT INTO tickets(title,description,created_by) VALUES ('Preserve original','Original ticket',?)").run(ids[0]).lastInsertRowid;
  app.db.prepare("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES (?,?,'Original comment')").run(ticket, ids[0]);
  app.db.prepare("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (?,'original.png','image/png',3,?)").run(ticket, Buffer.from([1, 2, 3]));
  const tables = app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
  const snapshot = () => Object.fromEntries(tables.filter(name => name !== 'sessions').map(name => [name, app.db.prepare(`SELECT * FROM ${name}`).all()]));
  const original = snapshot();
  await app.start(capaEnvironment()); // Approved-looking fixture settings still cannot install a provider.
  const unauth = await fetch(`${app.origin}/api/capa/reports`, { headers: { Authorization: 'Bearer asserted-admin', Cookie: 'session=asserted-ops-session', 'x-user-role': 'admin' } });
  assert.equal(unauth.status, 401);
  for (const id of ids) {
    const Cookie = issueFixtureSession(app.db, id, app.secret);
    for (const path of ['/reports', '/dashboard', '/reports/42']) {
      const response = await fetch(`${app.origin}/api/capa${path}`, { headers: { Cookie } });
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      const body = await response.json();
      assert.equal(body.code, 'CAPA_NOT_CONNECTED');
      assert.equal(body.error, 'LENOG CAPA is awaiting Production activation.');
      assert.equal(Object.hasOwn(body, 'data'), false); assert.equal(Object.hasOwn(body, 'counts'), false);
    }
    const head = await fetch(`${app.origin}/api/capa/reports`, { method: 'HEAD', headers: { Cookie } });
    assert.equal(head.status, 503); assert.equal(await head.text(), '');
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      for (const path of ['/reports', '/reports/42', '/reports/42/approve', '/reports/42/attachments']) {
        const response = await fetch(`${app.origin}/api/capa${path}`, { method, headers: { Cookie } });
        assert.equal(response.status, 405); assert.equal(response.headers.get('allow'), 'GET, HEAD');
      }
    }
    assert.equal((await fetch(`${app.origin}/api/capa/arbitrary-proxy`, { headers: { Cookie } })).status, 404);
  }
  assert.deepEqual(snapshot(), original);
  assert.deepEqual(app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name), tables);
  assert.ok(tables.every(name => !/capa/i.test(name)));
});

test('CAPA routes bind the adapter to server session identity, enforce live fixture OPS permissions and redact upstream details', async t => {
  let actor = null;
  const seen = [];
  const allowed = new Set([1]);
  const adapter = createCapaAdapter({ env: capaEnvironment(), credentialProvider: async identity => {
    seen.push(identity); return fixtureCredential(identity);
  }, fetchImpl: async (url, init) => {
    const user = Number(init.headers.Authorization.split('-').at(-1));
    if (!allowed.has(user)) return jsonResponse({ error: 'sensitive internal OPS denial' }, 403);
    return jsonResponse(fixture(url.includes('/42') ? 'detail-response' : 'list-response'));
  } });
  const app = express();
  app.use((req, _res, next) => {
    if (actor) {
      req.user = { id: actor.id, role: actor.role };
      req.session = { userId: actor.id, portal: actor.portal && { issuer: 'https://management-identity.test/api', sub: `management-${actor.id}`, expiresAt: Date.now() + 60000 } };
    }
    next();
  });
  app.use('/api/capa', createCapaRouter({ adapter }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}/api/capa`;
  assert.equal((await fetch(origin + '/reports')).status, 401);
  actor = { id: 1, role: 'user', portal: true };
  const reports = await fetch(origin + '/reports', { headers: { 'x-user-id': '2', 'x-user-role': 'admin', Authorization: 'Bearer attacker' } });
  assert.equal(reports.status, 200); assert.deepEqual(await reports.json(), fixture('list-response'));
  assert.equal(seen[0].userId, 1); assert.equal(seen[0].subject, 'management-1');
  assert.equal((await fetch(origin + '/reports/42')).status, 200);
  assert.equal((await fetch(origin + '/reports/42?q=x')).status, 400);
  assert.equal((await fetch(origin + '/dashboard?url=https://evil.test')).status, 400);
  assert.equal((await fetch(origin + '/reports?userId=2')).status, 400);
  actor = { id: 2, role: 'admin', portal: true };
  const forbidden = await fetch(origin + '/reports');
  assert.equal(forbidden.status, 403); assert.equal((await forbidden.json()).code, 'CAPA_FORBIDDEN');
  actor = { id: 1, role: 'user', portal: true }; allowed.delete(1);
  assert.equal((await fetch(origin + '/reports')).status, 403);
  actor = { id: 1, role: 'admin', portal: false };
  const unlinked = await fetch(origin + '/reports');
  assert.equal(unlinked.status, 403); assert.equal((await unlinked.json()).code, 'CAPA_OPS_AUTH_REQUIRED');
});
