import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';

test('logout storage failures return an error; successful retry revokes the session', { timeout: 15000 }, async t => {
  const app = await isolatedApp(t);
  const id = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Test Admin','logout@audit.test','!sso','admin')").run().lastInsertRowid;
  const cookie = issueFixtureSession(app.db, id, app.secret);
  await app.start();
  app.db.exec("CREATE TRIGGER reject_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'Simulated storage failure'); END;");
  const failure = await fetch(app.origin + '/api/auth/logout', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(failure.status, 500);
  assert.ok(!(await failure.json()).ok, 'failed session deletion must not claim successful logout');
  assert.match(failure.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM sessions').get().n, 1);
  app.db.exec('DROP TRIGGER reject_session_delete');
  const success = await fetch(app.origin + '/api/auth/logout', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(success.status, 200);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
  assert.equal((await fetch(app.origin + '/api/users', { headers: { Cookie: cookie } })).status, 401);
});

test('permission and input checks retain records; failed comment and status history writes roll back', { timeout: 15000 }, async t => {
  const app = await isolatedApp(t);
  app.db.exec("INSERT INTO users(id,name,email,password_hash,role) VALUES (1,'Admin','admin@audit.test','!sso','admin'),(2,'Requester','requester@audit.test','!sso','user'),(3,'Stranger','stranger@audit.test','!sso','user')");
  const admin = issueFixtureSession(app.db, 1, app.secret);
  const user = issueFixtureSession(app.db, 2, app.secret);
  const stranger = issueFixtureSession(app.db, 3, app.secret);
  await app.start();
  const request = async (path, cookie = user, method = 'GET', body, extra = {}) => {
    const response = await fetch(app.origin + path, { method,
      headers: { Cookie: cookie, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await request('/api/tickets', user, 'POST', { title: 'Manipulated assignment', description: 'Must reject', category: 'System Failure', department: 'HR', system_category_id: 'general-it', assigned_to: 1 })).status, 400);
  const created = await request('/api/tickets', user, 'POST', { title: "Bound SQL '; DROP TABLE tickets; --", description: 'Retain every row',
    category: 'System Failure', department: 'HR', system_category_id: 'general-it', created_by: 1, status: 'Closed' });
  assert.equal(created.status, 201);
  const ticket = created.body.ticket;
  assert.equal(ticket.created_by, 2);
  assert.equal(ticket.status, 'New');
  assert.equal(ticket.assigned_to, null);
  for (const suffix of ['', '/history', '/comments', '/attachment']) {
    assert.equal((await request(`/api/tickets/${ticket.id}${suffix}`, stranger)).status, 403);
  }
  for (const query of ['q[x]=bad', 'status=unknown', 'from=2026-02-30', 'limit=0', 'page=1e9']) {
    assert.equal((await request(`/api/tickets?${query}`)).status, 400);
  }
  assert.equal((await request(`/api/tickets?q=${encodeURIComponent("'; DROP TABLE tickets; --")}`)).body.tickets.length, 1);
  assert.equal((await request('/api/users/3/role', user, 'PATCH', { role: 'admin' })).status, 403);
  assert.equal((await request(`/api/tickets/${ticket.id}/acknowledge`, user, 'POST', {})).status, 403);
  assert.equal((await request(`/api/tickets/${ticket.id}/comments`, user, 'POST', { body: 'CSRF attempt' }, { Origin: 'https://attacker.invalid' })).status, 403);
  const before = app.db.prepare('SELECT * FROM tickets WHERE id=?').get(ticket.id);
  app.db.exec("CREATE TRIGGER reject_history_insert BEFORE INSERT ON ticket_events BEGIN SELECT RAISE(ABORT,'Simulated history failure'); END;");
  assert.equal((await request(`/api/tickets/${ticket.id}/comments`, user, 'POST', { body: 'Must roll back' })).status, 500);
  assert.equal((await request(`/api/tickets/${ticket.id}/acknowledge`, admin, 'POST', {})).status, 500);
  assert.deepEqual(app.db.prepare('SELECT * FROM tickets WHERE id=?').get(ticket.id), before);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM ticket_comments').get().n, 0);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM ticket_events').get().n, 2);
  app.db.exec('DROP TRIGGER reject_history_insert');
  const comment = await request(`/api/tickets/${ticket.id}/comments`, user, 'POST', { body: 'Confirmed comment', author_id: 1 });
  assert.equal(comment.status, 201);
  assert.equal(comment.body.comment.author_id, 2);
  assert.equal((await request(`/api/tickets/${ticket.id}/acknowledge`, admin, 'POST', {})).status, 200);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n, 1);
  assert.deepEqual(app.db.pragma('foreign_key_check'), []);
});
