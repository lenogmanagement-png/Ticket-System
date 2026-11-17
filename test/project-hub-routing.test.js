import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedApp } from './isolatedApp.js';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';
import { postgresSql } from '../src/postgresSql.js';
import { issueFixtureSession, sessionFixture } from './fixtureSession.js';
import { startMockLenog } from './mockLenog.js';
import { readFileSync } from 'node:fs';

for (const postgres of [false, true]) test(`${postgres ? 'PostgreSQL' : 'SQLite'} Project Hub rejects wrong identities and retains audited Admin Triage tickets`,
  { skip: postgres && !postgresAvailable, timeout: 60000 }, async t => {
    const app = postgres ? await performanceApp(t) : await isolatedApp(t);
    const run = async (sql, ...args) => postgres ? app.pool.query(postgresSql(sql), args) : app.db.prepare(sql).run(...args);
    const get = async (sql, ...args) => postgres ? (await app.pool.query(postgresSql(sql), args)).rows[0] : app.db.prepare(sql).get(...args);
    if (!postgres) await run("INSERT INTO users(id,name,email,password_hash,role) VALUES(1,'Admin','admin@test.invalid','unused','admin'),(2,'Requester','requester@test.invalid','unused','user')");
    await run("INSERT INTO users(id,name,email,password_hash,role) VALUES(21,'Renamed focal','isaac@lenog.com.my','unused','user'),(22,'Isaac','wrong@test.invalid','unused','user')");
    let cookie;
    if (postgres) {
      const s = sessionFixture(2, 'isolated-ticket-performance-secret');
      await run('INSERT INTO sessions(sid,expires,data) VALUES(?,?,?)', s.sid, s.expires, s.data); cookie = s.cookie;
    } else { cookie = issueFixtureSession(app.db, 2, app.secret); await app.start(); }
    const request = async (path, body, key) => {
      const r = await fetch(app.origin + '/api' + path, { method: body ? 'POST' : 'GET', headers: {
        Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}),
      }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, data: await r.json() };
    };
    const fields = { title: 'Synthetic Project Hub', description: 'Routing safety', department: 'Project', category: 'Bug Fix', priority: 'High', system_category_id: 'project-hub' };
    assert.equal((await request('/tickets', { ...fields, system_category_id: '' })).status, 400);
    assert.equal((await request('/tickets', { ...fields, system_category_id: 'unknown-system' })).status, 400);
    const cases = [
      ['wrong-primary', "UPDATE system_categories SET primary_focal_id=22,backup_focal_id=21,default_queue='oebt_admin' WHERE id='project-hub'"],
      ['missing-mapping', "UPDATE system_categories SET primary_focal_id=NULL WHERE id='project-hub'"],
      ['inactive-isaac', "UPDATE system_categories SET primary_focal_id=21,backup_focal_id=22 WHERE id='project-hub'; UPDATE users SET status='rejected' WHERE id=21"],
      ['deleted-isaac', "UPDATE users SET status='active',deleted_at='2020-01-01' WHERE id=21"],
      ['missing-isaac', "UPDATE users SET deleted_at=NULL,email='renamed@test.invalid' WHERE id=21"],
      ['ambiguous-isaac', "UPDATE users SET email='isaac@lenog.com.my' WHERE id=21; UPDATE users SET email='ISAAC@lenog.com.my' WHERE id=22"],
    ];
    for (const [name, sql] of cases) {
      // Each statement is confined to this test's temporary synthetic database.
      for (const statement of sql.split(';').filter(s => s.trim())) await run(statement);
      const preview = await request('/system-categories');
      const category = preview.data.categories.find(c => c.id === 'project-hub');
      assert.equal(category.assigned_to, null, name); assert.equal(category.routing_queue, 'admin_triage', name);
      assert.ok(category.routing_issue, name);
      const key = 'project-hub-fallback-' + name;
      const result = await request('/tickets', fields, key);
      assert.equal(result.status, 201, JSON.stringify(result));
      assert.equal(result.data.ticket.assigned_to, null); assert.equal(result.data.ticket.routing_queue, 'admin_triage');
      assert.equal(result.data.routing_warning, category.routing_issue);
      const event = await get("SELECT note FROM ticket_events WHERE ticket_id=? AND action='assignment'", result.data.ticket.id);
      assert.equal(JSON.parse(event.note).routing_issue, category.routing_issue);
      assert.match(JSON.parse(event.note).reason, /Automatic category routing/);
      const retry = await request('/tickets', fields, key);
      assert.equal(retry.status, 200); assert.equal(retry.data.ticket.id, result.data.ticket.id);
      assert.equal(retry.data.routing_warning, result.data.routing_warning);
    }
    await run("UPDATE users SET email='wrong@test.invalid' WHERE id=22");
    await run("UPDATE system_categories SET primary_focal_id=21 WHERE id='project-hub'");
    const result = await request('/tickets', fields);
    assert.equal(result.status, 201); assert.equal(result.data.ticket.assigned_to, 21);
    assert.equal(result.data.routing_warning, null);
    assert.equal((await get('SELECT role FROM users WHERE id=21')).role, 'user', 'routing never promotes Isaac');
    await run("UPDATE system_categories SET primary_focal_id=22,backup_focal_id=1 WHERE id='hr'");
    assert.equal((await request('/tickets', { ...fields, system_category_id: 'hr' })).data.ticket.assigned_to, 22);
    await run("UPDATE users SET status='rejected' WHERE id=22");
    assert.equal((await request('/tickets', { ...fields, system_category_id: 'hr' })).data.ticket.assigned_to, 1,
      'other systems retain their configured backup routing');
    if (postgres) {
      const before = (await app.pool.query('SELECT * FROM tickets ORDER BY id')).rows;
      const results = await app.pool.query(readFileSync(new URL('../ops/tms-project-hub-readiness.sql', import.meta.url), 'utf8'));
      assert.equal(results.find(r => r.rows?.[0]?.primary_matches_active_isaac !== undefined).rows[0].primary_matches_active_isaac, true);
      assert.deepEqual((await app.pool.query('SELECT * FROM tickets ORDER BY id')).rows, before);
    }
  });

test('Isaac signs in through mock Portal as existing ordinary user and manages all classified Project Hub records', { timeout: 45000 }, async t => {
  const app = await isolatedApp(t);
  const provider = await startMockLenog(app.root, { clientId: 'project-hub-test', clientSecret: 'synthetic-secret' });
  t.after(() => provider.close());
  app.db.exec(`INSERT INTO users(id,name,email,password_hash,role,ticketing_scope) VALUES
    (1,'Admin','admin@test.invalid','unused','admin','super_admin'),
    (2,'Requester','requester@test.invalid','unused','user','legacy'),
    (21,'Existing focal','isaac@lenog.com.my','unused','user','system_focal');
    UPDATE system_categories SET primary_focal_id=21 WHERE id='project-hub';
    INSERT INTO tickets(id,title,description,created_by,assigned_to,status,system_category_id) VALUES
    (50,'Classified history','Preserve assignee',2,1,'New','project-hub'),
    (51,'Another creator','Preserve creator',1,NULL,'New','project-hub'),
    (52,'Unrelated','Restricted',2,21,'New','hr'),
    (58,'Add Ticket Submission by System Category','Project Hub mentioned only',2,NULL,'New',NULL);`);
  const history = app.db.prepare('SELECT * FROM tickets WHERE id=58').get();
  await app.start({ SSO_ISSUER: provider.issuer, SSO_CLIENT_ID: 'project-hub-test', SSO_CLIENT_SECRET: 'synthetic-secret',
    NODE_TLS_REJECT_UNAUTHORIZED: '0' }); // Only this mock child uses a self-signed provider certificate.
  const start = await fetch(app.origin + '/api/auth/lenog/login', { redirect: 'manual' });
  assert.equal(start.status, 302);
  const callback = await fetch(app.origin + '/api/auth/lenog/callback?' + provider.authorize(start.headers.get('location'), {
    sub: 'synthetic-isaac', email: 'isaac@lenog.com.my', name: 'Authenticated Isaac', email_verified: true,
  }), { redirect: 'manual', headers: { Cookie: start.headers.get('set-cookie').split(';')[0] } });
  assert.equal(callback.status, 302); assert.ok(!callback.headers.get('location').includes('sso_error'));
  const cookie = callback.headers.get('set-cookie').split(';')[0];
  const request = async (path, body) => {
    const r = await fetch(app.origin + '/api' + path, { method: body ? 'POST' : 'GET', headers: {
      Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}),
    }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  const me = await request('/auth/me');
  assert.equal(me.data.user.id, 21); assert.equal(me.data.user.role, 'user');
  assert.deepEqual(me.data.user.ticketing_access.system_ids, ['project-hub']);
  assert.equal(me.data.user.ticketing_access.can_reassign, false);
  const listed = await request('/tickets');
  assert.deepEqual(listed.data.tickets.map(row => row.id).sort(), [50, 51]);
  assert.equal((await request('/tickets/52')).status, 403);
  assert.equal((await request('/tickets/58')).status, 403);
  assert.equal((await request('/system-categories?manage=1')).status, 403);
  assert.equal((await request('/tickets/50/comments', { body: 'Synthetic progress remark' })).status, 201);
  for (const action of ['acknowledge', 'start', 'complete', 'close'])
    assert.equal((await request('/tickets/50/' + action, { note: 'Synthetic resolution' })).status, 200, action);
  assert.equal((await request('/tickets/50')).data.ticket.status, 'Closed');
  assert.equal(app.db.prepare('SELECT assigned_to FROM tickets WHERE id=50').get().assigned_to, 1);
  assert.equal((await request('/tickets/50/history')).status, 200);
  assert.deepEqual(app.db.prepare('SELECT * FROM tickets WHERE id=58').get(), history);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM users WHERE lower(email)='isaac@lenog.com.my'").get().n, 1);
});
