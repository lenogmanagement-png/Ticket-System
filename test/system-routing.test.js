import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession, sessionFixture } from './fixtureSession.js';
import { SYSTEM_CATEGORY_SQL } from '../src/systemCategorySchema.js';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';
import { postgresSql } from '../src/postgresSql.js';

for (const postgres of [false, true]) test(`${postgres ? 'PostgreSQL' : 'SQLite'}: system routing, permissions, assignment audit, preservation and notification deduplication`,
  { skip: postgres && !postgresAvailable, timeout: 60000 }, async t => {
  const app = postgres ? await performanceApp(t) : await isolatedApp(t);
  const run = async (sql, ...args) => postgres ? app.pool.query(postgresSql(sql), args) : app.db.prepare(sql).run(...args);
  const get = async (sql, ...args) => postgres ? (await app.pool.query(postgresSql(sql), args)).rows[0] : app.db.prepare(sql).get(...args);
  const all = async (sql, ...args) => postgres ? (await app.pool.query(postgresSql(sql), args)).rows : app.db.prepare(sql).all(...args);
  if (!postgres) {
    await run("INSERT INTO users(id,name,email,password_hash,role) VALUES(1,'Test Admin','admin@fixture.invalid','unused','admin'),(2,'Requester','requester@fixture.invalid','unused','user')");
  }
  for (const [id, name] of [[21,'Isaac'],[22,'Backup Focal'],[23,'Other User']]) await run("INSERT INTO users(id,name,email,password_hash,role) VALUES(?,?,?,'unused','user')", id, name, id === 21 ? 'isaac@lenog.com.my' : `user${id}@fixture.invalid`);
  const sessions = {};
  for (const id of [1,2,21,22,23]) {
    if (postgres) {
      const fixture = sessionFixture(id, 'isolated-ticket-performance-secret');
      await run('INSERT INTO sessions(sid,expires,data) VALUES(?,?,?)', fixture.sid, fixture.expires, fixture.data); sessions[id] = fixture.cookie;
    } else sessions[id] = issueFixtureSession(app.db, id, app.secret);
  }
  if (!postgres) await app.start();
  const request = (path, user = 1, method = 'GET', body, key) => fetch(app.origin + '/api' + path, { method,
    headers: { Cookie: sessions[user], ...(body ? { 'Content-Type':'application/json' } : {}), ...(key ? { 'Idempotency-Key':key } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const json = async (path, user, method, body, key, status = 200) => {
    const response = await request(path, user, method, body, key); const data = await response.json(); assert.equal(response.status, status, JSON.stringify(data)); return data;
  };
  const config = (name, primary = null, backup = null, active = true, queue = 'admin_triage') => ({ name, primary_focal_id: primary, backup_focal_id:backup, active, default_queue:queue });
  const fields = { title:'Synthetic bug fix', description:'Non-production routing fixture', department:'HR', category:'Bug Fix', priority:'Medium', system_category_id:'project-hub' };
  const legacy = await get("INSERT INTO tickets(title,description,status,created_by) VALUES ('Legacy category fixture','Preserve all original fields','Closed',2) RETURNING id");
  await run("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id,note) VALUES (?,'submit','Closed',2,'Preserved historical note')",legacy.id);
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
  await run("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (?,'legacy.png','image/png',?,?)",legacy.id,image.length,image);
  await run("INSERT INTO submission_receipts(user_id,submission_key,payload_hash,ticket_id) VALUES (2,'preserved-legacy-key','preserved-legacy-hash',?)",legacy.id);
  const beforeReceipts = await all('SELECT * FROM submission_receipts ORDER BY user_id,submission_key');
  const beforeTickets = await all('SELECT * FROM tickets ORDER BY id');
  const beforeEvents = await all('SELECT * FROM ticket_events ORDER BY id');
  const beforeAttachments = await all('SELECT * FROM ticket_attachments ORDER BY ticket_id');
  assert.equal((await json('/system-categories',2)).categories.length, 8);
  assert.equal((await request('/system-categories?manage=1',2)).status,403);
  assert.equal((await request('/system-categories/project-hub',2,'PATCH',config('Project Hub',23))).status,403);
  assert.equal((await request('/tickets',2,'POST',{...fields, system_category_id:undefined})).status,400);
  for (const malicious of [{ assigned_to:23 },{routing_queue:'oebt_admin'},{primary_focal_id:23}]) assert.equal((await request('/tickets',2,'POST',{...fields,...malicious})).status,400);
  await json('/system-categories/project-hub',1,'PATCH',config('Project Hub',21,22));
  const preview = (await json('/system-categories',2)).categories.find(c=>c.id==='project-hub');
  assert.equal(preview.assigned_to,21); assert.equal(preview.assignment_preview,'Isaac');
  const first = await json('/tickets',2,'POST',fields,'synthetic-routing-key-001',201);
  const ticket = first.ticket; assert.equal(ticket.assigned_to,21); assert.equal(ticket.system_category_id,'project-hub'); assert.equal(ticket.routing_queue,null);
  assert.equal((await json('/tickets',2,'POST',fields,'synthetic-routing-key-001')).ticket.id,ticket.id);
  assert.equal((await request('/tickets',2,'POST',{...fields,system_category_id:'hr'},'synthetic-routing-key-001')).status,409);
  const countNotifications = async id => Number((await get('SELECT count(*) AS n FROM ticket_notifications WHERE ticket_id = ?',id)).n);
  assert.equal(await countNotifications(ticket.id),1);
  assert.equal((await json('/notifications',21)).notifications.length,1);
  assert.equal((await json(`/tickets/${ticket.id}`,21)).ticket.id,ticket.id);
  await run("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (?,'focal.png','image/png',?,?)",ticket.id,image.length,image);
  const focalAttachment = await request(`/tickets/${ticket.id}/attachment`,21);
  assert.equal(focalAttachment.status,200); assert.deepEqual(Buffer.from(await focalAttachment.arrayBuffer()),image);

  assert.ok((await json('/tickets?assigned=1',21)).tickets.some(t=>t.id===ticket.id));
  assert.ok(!(await json('/tickets?mine=1',21)).tickets.some(t=>t.id===ticket.id));
  for (const suffix of ['', '/history','/comments','/attachment']) assert.equal((await request(`/tickets/${ticket.id}${suffix}`,23)).status,403);
  assert.equal((await request(`/tickets/${ticket.id}/comments`,23,'POST',{body:'Unauthorized'})).status,403);
  assert.equal((await request(`/tickets/${ticket.id}/acknowledge`,23,'POST',{})).status,403);
  assert.equal((await request(`/tickets/${ticket.id}/assign`,21,'POST',{assigned_to:23,reason:'Unauthorized'})).status,403);
  assert.equal((await request('/tickets?queue=admin_triage',21)).status,403);
  assert.ok(!(await json('/tickets',23)).tickets.some(t=>t.id===ticket.id));
  assert.ok(!(await (await request('/tickets/export.csv',23)).text()).includes('Synthetic bug fix'));
  await json(`/tickets/${ticket.id}/comments`,21,'POST',{body:'Focal remark'},undefined,201);
  for (const action of ['acknowledge','start','complete']) await json(`/tickets/${ticket.id}/${action}`,21,'POST',{note:'Synthetic resolution'});
  assert.equal(await countNotifications(ticket.id),4);
  assert.equal((await request(`/tickets/${ticket.id}/complete`,21,'POST',{})).status,409);
  assert.equal(await countNotifications(ticket.id),4);
  assert.equal((await json(`/tickets/${ticket.id}`,2)).ticket.status,'Done');
  await json('/notifications/preferences',2,'PATCH',{assignment:true,status:false});
  assert.equal((await request(`/tickets/${ticket.id}/close`,2,'POST',{})).status,403,'a requester is not a system authorizer');
  await json(`/tickets/${ticket.id}/close`,21,'POST',{});
  assert.equal(await countNotifications(ticket.id),4,'creator opt-out suppresses notification');
  const statusInbox = (await json('/notifications',2)).notifications;
  assert.equal(statusInbox.length,3); await json(`/notifications/${statusInbox[0].id}/read`,2,'PATCH');
  assert.ok((await json('/notifications',2)).notifications.find(n=>n.id===statusInbox[0].id).read_at);
  await json('/system-categories/hr',1,'PATCH',config('HR Management System',22));
  const hr = (await json('/tickets',2,'POST',{...fields,system_category_id:'hr'},undefined,201)).ticket; assert.equal(hr.assigned_to,22);
  const triage = (await json('/tickets',2,'POST',{...fields,system_category_id:'hse'},undefined,201)).ticket;
  assert.equal(triage.assigned_to,null); assert.equal(triage.routing_queue,'admin_triage');
  const general = (await json('/tickets',2,'POST',{...fields,system_category_id:'general-it'},undefined,201)).ticket;
  assert.equal(general.assigned_to,null); assert.equal(general.routing_queue,'oebt_admin');
  assert.ok((await json('/tickets?queue=admin_triage',1)).tickets.some(t=>t.id===triage.id));
  await json('/system-categories/hse',1,'PATCH',config('HSE Management System',22));
  const assignment = { assigned_to:22, reason:'Administrator escalation' };
  await json(`/tickets/${triage.id}/assign`,1,'POST',assignment);
  await json(`/tickets/${triage.id}/assign`,1,'POST',assignment);
  assert.equal(await countNotifications(triage.id),1,'no duplicate notification for unchanged assignment');
  const history = (await json(`/tickets/${triage.id}/history`,1)).events.filter(e=>e.action==='assignment');
  assert.equal(history.length,2); assert.equal(JSON.parse(history.at(-1).note).before.routing_queue,'admin_triage');
  await json('/system-categories/hse',1,'PATCH',config('HSE Management System',23));
  await json(`/tickets/${triage.id}/assign`,1,'POST',{assigned_to:23,reason:'Second escalation'});
  assert.equal((await request(`/tickets/${triage.id}`,22)).status,403);
  assert.ok(!(await json('/notifications',22)).notifications.some(n=>n.ticket_id===triage.id),'stale notification does not disclose reassigned ticket');
  // Failure to persist a notification must roll back submission, status, audit and receipt together.
  await json('/notifications/preferences',2,'PATCH',{assignment:true,status:true});
  const counts = async () => Object.fromEntries(await Promise.all(['tickets','ticket_events','ticket_notifications','submission_receipts'].map(async table => [table,Number((await get(`SELECT count(*) AS n FROM ${table}`)).n)])));
  const beforeFailure = await counts();
  if (postgres) await app.pool.query(`CREATE FUNCTION fixture_reject_notification() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic inbox unavailable'; END $$;
    CREATE TRIGGER fixture_reject_notification BEFORE INSERT ON ticket_notifications FOR EACH ROW EXECUTE FUNCTION fixture_reject_notification()`);
  else app.db.exec("CREATE TRIGGER fixture_reject_notification BEFORE INSERT ON ticket_notifications BEGIN SELECT RAISE(ABORT,'Synthetic inbox unavailable'); END;");
  assert.equal((await request('/tickets',2,'POST',fields,'synthetic-rollback-key')).status,500);
  assert.equal((await request(`/tickets/${hr.id}/acknowledge`,22,'POST',{})).status,500);
  assert.equal((await json(`/tickets/${hr.id}`,2)).ticket.status,'New');
  assert.deepEqual(await counts(),beforeFailure);
  if (postgres) await app.pool.query('DROP TRIGGER fixture_reject_notification ON ticket_notifications; DROP FUNCTION fixture_reject_notification()');
  else app.db.exec('DROP TRIGGER fixture_reject_notification');
  await run("UPDATE users SET status='rejected' WHERE id=21");
  const backup = (await json('/tickets',2,'POST',fields,undefined,201)).ticket; assert.equal(backup.assigned_to,null); assert.equal(backup.routing_queue,'admin_triage');
  const warning = (await json('/system-categories',2)).categories.find(c=>c.id==='project-hub');
  assert.match(warning.routing_issue,/active Isaac account/);
  await run("UPDATE users SET status='rejected' WHERE id=22");
  const noActive = (await json('/tickets',2,'POST',fields,undefined,201)).ticket; assert.equal(noActive.assigned_to,null); assert.equal(noActive.routing_queue,'admin_triage');
  await run("UPDATE users SET status='active' WHERE id IN (21,22)");
  await json('/system-categories/project-hub',1,'PATCH',config('Project Hub',21,22,false));
  assert.ok(!(await json('/system-categories',2)).categories.some(c=>c.id==='project-hub'));
  assert.equal((await request('/tickets',2,'POST',fields)).status,400);
  assert.equal((await request('/system-categories/hr',1,'PATCH',config('HR Management System',999))).status,400);
  assert.equal((await request('/system-categories/hr',1,'PATCH',config('HR Management System',22,22))).status,400);
  const custom = await json('/system-categories',1,'POST',config('Synthetic custom system',23),undefined,201);
  await json('/system-categories/'+custom.id,1,'PATCH',config('Edited synthetic system',22));
  assert.equal((await json('/system-categories/'+custom.id+'/history',1)).events.length,2);
  const managed = (await json('/system-categories?manage=1',1)).categories;
  assert.ok(managed.find(c=>c.id==='hr').open_tickets>=1);
  assert.deepEqual(await all('SELECT * FROM tickets WHERE id <= ? ORDER BY id',beforeTickets.at(-1)?.id || 0),beforeTickets);
  for (const original of beforeEvents) assert.deepEqual(await get('SELECT * FROM ticket_events WHERE id = ?',original.id),original);
  assert.deepEqual(await all('SELECT * FROM ticket_attachments WHERE ticket_id <= ? ORDER BY ticket_id',legacy.id),beforeAttachments);
  for (const receipt of beforeReceipts) assert.deepEqual(await get('SELECT * FROM submission_receipts WHERE user_id = ? AND submission_key = ?',receipt.user_id,receipt.submission_key),receipt);
  if (!postgres) { assert.deepEqual(app.db.pragma('foreign_key_check'),[]); await app.stop(); await app.start(); assert.equal((await json(`/tickets/${ticket.id}`,2)).ticket.status,'Closed'); }
});

test('additive category installation resolves Isaac uniquely and leaves historical tickets unchanged', () => {
  for (const names of [['Isaac'],['Isaac Foo','Isaac Bar'],['Other User']]) {
    const db = new Database(':memory:');
    db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, status TEXT, deleted_at TEXT, email TEXT);
      CREATE TABLE tickets(id INTEGER PRIMARY KEY, title TEXT, assigned_to INTEGER, status TEXT);
      CREATE TABLE ticket_events(id INTEGER PRIMARY KEY, ticket_id INTEGER);
      INSERT INTO tickets VALUES(77,'Historical record',NULL,'Closed');`);
    names.forEach((name,i)=>db.prepare("INSERT INTO users VALUES(?,?,'active',NULL,?)").run(i+1,name,names.length === 2 ? (i ? 'ISAAC@lenog.com.my' : 'isaac@lenog.com.my') : names[0]==='Isaac'?'isaac@lenog.com.my':`test${i}@fixture.invalid`));
    const before=db.prepare('SELECT * FROM tickets').all();
    db.exec(SYSTEM_CATEGORY_SQL);
    const expected=names.length===1 && names[0]==='Isaac' ? 1 : null;
    assert.equal(db.prepare("SELECT primary_focal_id FROM system_categories WHERE id='project-hub'").get().primary_focal_id,expected);
    assert.equal(db.prepare('SELECT count(*) AS n FROM system_category_events').get().n,8);
    db.exec(SYSTEM_CATEGORY_SQL); assert.equal(db.prepare('SELECT count(*) AS n FROM system_category_events').get().n,8);
    assert.deepEqual(db.prepare('SELECT * FROM tickets').all(),before);
    db.close();
  }
});

test('PostgreSQL additive migration resolves the existing directory and preserves historical tickets on repeated installation', { skip: !postgresAvailable, timeout:30000 }, async t => {
  const app = await performanceApp(t), client = await app.pool.connect();
  try {
    await client.query('CREATE SCHEMA routing_migration_fixture');
    await client.query('SET search_path = routing_migration_fixture');
    await client.query(`CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT,status TEXT,deleted_at TEXT,email TEXT);
      CREATE TABLE tickets(id INTEGER PRIMARY KEY,title TEXT,assigned_to INTEGER,status TEXT);
      CREATE TABLE ticket_events(id INTEGER PRIMARY KEY,ticket_id INTEGER);
      INSERT INTO users VALUES(21,'Isaac','active',NULL,'isaac@lenog.com.my');
      INSERT INTO tickets VALUES(77,'Historical record',NULL,'Closed')`);
    const before = (await client.query('SELECT * FROM tickets')).rows;
    const migration = readFileSync(new URL('../schema/system-categories-postgres.sql',import.meta.url),'utf8');
    await client.query(migration); await client.query(migration);
    assert.equal((await client.query("SELECT primary_focal_id FROM system_categories WHERE id='project-hub'")).rows[0].primary_focal_id,21);
    assert.equal(Number((await client.query('SELECT count(*) AS n FROM system_category_events')).rows[0].n),8);
    const after = (await client.query('SELECT id,title,assigned_to,status FROM tickets')).rows;
    assert.deepEqual(after,before);
    assert.equal((await client.query('SELECT system_category_id FROM tickets WHERE id=77')).rows[0].system_category_id,null);
  } finally { await client.query('SET search_path = public'); await client.query('DROP SCHEMA routing_migration_fixture CASCADE'); client.release(); }
});
