import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { keyMatches, configuredKeys, systemCode } from '../src/routes/intake.js';

const KEY = 'intake-test-key-0123456789abcdefghijklmnop';
const NEXT_KEY = 'intake-rotation-key-0123456789abcdefghijkl';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');

function seed(db) {
  const user = db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES ('Requester One', 'req@example.com', 'x', 'user')").run().lastInsertRowid;
  const staff = db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES ('Staff Two', 'staff@example.com', 'x', 'personnel')").run().lastInsertRowid;
  const ticket = (title, { status = 'New', category = 'Bug Fix', system = 'los', updated = '2026-12-01 03:00:00' } = {}) =>
    db.prepare(`INSERT INTO tickets (title, description, status, created_by, category, priority, department, system_category_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'High', 'HR', ?, '2026-12-01 01:00:00', ?)`).run(title, `${title} details`, status, user, category, system, updated).lastInsertRowid;
  const ids = {
    losBug: ticket('LOS bug'),
    crmFailure: ticket('CRM failure', { category: 'System Failure', system: 'crm', updated: '2026-12-01 05:00:00' }),
    stock: ticket('Stock issue', { category: 'Material/Stock Issue', system: 'odos' }),
    generalIt: ticket('General IT', { system: 'general-it' }),
    unrouted: ticket('No system', { system: null }),
    closed: ticket('Closed bug', { status: 'Closed' }),
    removed: ticket('Removed bug'),
  };
  db.prepare("INSERT INTO ticket_events (ticket_id, action, from_status, to_status, actor_id, note) VALUES (?, 'admin_delete', 'New', 'New', ?, 'test')").run(ids.removed, staff);
  db.prepare("INSERT INTO ticket_attachments (ticket_id, name, mime_type, size, data) VALUES (?, 'error.png', 'image/png', ?, ?)").run(ids.losBug, png.length, png);
  db.prepare("INSERT INTO ticket_attachments (ticket_id, name, mime_type, size, data) VALUES (?, 'closed.png', 'image/png', ?, ?)").run(ids.closed, png.length, png);
  for (let i = 1; i <= 22; i += 1) {
    db.prepare("INSERT INTO ticket_comments (ticket_id, author_id, body, created_at) VALUES (?, ?, ?, '2026-12-01 02:00:00')").run(ids.losBug, staff, `comment ${i}`);
  }
  return ids;
}

test('key comparison accepts only configured keys of sufficient length', () => {
  const keys = configuredKeys({ TICKET_INTAKE_API_KEY: KEY, TICKET_INTAKE_API_KEY_NEXT: 'short' });
  assert.equal(keys.length, 1);
  assert.equal(keyMatches(KEY, keys), true);
  assert.equal(keyMatches(`${KEY}x`, keys), false);
  assert.equal(keyMatches('', keys), false);
  assert.equal(keyMatches(undefined, keys), false);
  assert.equal(keyMatches(KEY, []), false);
});

test('system codes stay stable when production categories carry random ids', () => {
  assert.equal(systemCode('fms', 'Anything'), 'fms');
  assert.equal(systemCode('6f1c2d1e-uuid', 'LENOG Operating System (LOS)'), 'los');
  assert.equal(systemCode('6f1c2d1e-uuid', 'Operations System (ODOS)'), 'odos');
  assert.equal(systemCode('6f1c2d1e-uuid', 'FMS Management System'), 'fms');
  assert.equal(systemCode('6f1c2d1e-uuid', 'HR  Management System'), 'hr');
  assert.equal(systemCode('6f1c2d1e-uuid', 'Project Hub (PH)'), 'project-hub');
  assert.equal(systemCode('6f1c2d1e-uuid', 'OS'), 'odos');
  assert.equal(systemCode('6f1c2d1e-uuid', 'Warehouse'), null);
});

test('intake endpoint stays hidden when no valid key is configured', async (t) => {
  const app = await isolatedApp(t);
  await app.start({ TICKET_INTAKE_API_KEY: 'too-short' });
  const res = await fetch(`${app.origin}/api/intake/tickets`, { headers: { Authorization: 'Bearer too-short' } });
  assert.equal(res.status, 404);
});

test('intake endpoint lists open development tickets read-only with a bearer key', async (t) => {
  const app = await isolatedApp(t);
  const ids = seed(app.db);
  await app.start({ TICKET_INTAKE_API_KEY: KEY, TICKET_INTAKE_API_KEY_NEXT: NEXT_KEY });
  const get = (path, key = KEY, init = {}) => fetch(`${app.origin}/api/intake${path}`, {
    ...init, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...init.headers } });

  for (const key of [null, 'wrong-key-0123456789abcdefghijklmnopqrstu']) {
    const denied = await get('/tickets', key);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('set-cookie'), null);
  }

  const res = await get('/tickets', KEY, { headers: { Origin: 'https://evil.example', Cookie: 'lenog.sid=forged' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null, 'no session cookie is issued');
  assert.equal(res.headers.get('access-control-allow-origin'), null, 'no CORS');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.routing_available, true);
  assert.equal(body.scope, 'development');
  assert.deepEqual(body.tickets.map(ticket => ticket.id), [ids.losBug, ids.crmFailure]);
  const los = body.tickets[0];
  assert.deepEqual(los.system, { id: 'los', code: 'los', name: 'LENOG Operating System (LOS)' });
  assert.deepEqual(los.requester, { name: 'Requester One' });
  assert.equal(JSON.stringify(body).includes('req@example.com'), false, 'emails are never returned');
  assert.equal(los.created_at, '2026-12-01T01:00:00Z');
  assert.equal(los.status, 'New');
  assert.match(los.url, /\/\?view=tickets&ticket_id=\d+$/);
  assert.equal(los.comments.length, 20);
  assert.equal(los.comments[0].body, 'comment 3');
  assert.equal(los.comments.at(-1).body, 'comment 22');
  assert.deepEqual({ ...los.attachment }, { name: 'error.png', mime_type: 'image/png', size: png.length, download: `/api/intake/tickets/${ids.losBug}/attachment` });

  assert.equal((await get('/tickets', NEXT_KEY)).status, 200, 'rotation key works');

  const all = await (await get('/tickets?scope=all')).json();
  assert.deepEqual(all.tickets.map(ticket => ticket.id), [ids.losBug, ids.crmFailure, ids.stock, ids.generalIt, ids.unrouted]);
  const withClosed = await (await get('/tickets?scope=all&status=all')).json();
  assert.ok(withClosed.tickets.some(ticket => ticket.id === ids.closed));
  assert.ok(!withClosed.tickets.some(ticket => ticket.id === ids.removed), 'removed tickets never appear');

  assert.deepEqual((await (await get('/tickets?system=crm')).json()).tickets.map(ticket => ticket.id), [ids.crmFailure]);
  assert.deepEqual((await (await get('/tickets?updated_since=2026-12-01T04:00:00Z')).json()).tickets.map(ticket => ticket.id), [ids.crmFailure]);
  const paged = await (await get('/tickets?limit=1')).json();
  assert.equal(paged.next_after_id, ids.losBug);
  assert.deepEqual((await (await get(`/tickets?limit=1&after_id=${paged.next_after_id}`)).json()).tickets.map(ticket => ticket.id), [ids.crmFailure]);

  for (const query of ['status=Bogus', 'scope=x', 'limit=0', 'limit=500', 'updated_since=yesterday', 'system=a%20b', 'after_id=-1']) {
    assert.equal((await get(`/tickets?${query}`)).status, 400, query);
  }

  const download = await get(`/tickets/${ids.losBug}/attachment`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'image/png');
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
  assert.equal((await get(`/tickets/${ids.closed}/attachment`)).status, 404, 'closed ticket attachments are not served');
  assert.equal((await get(`/tickets/${ids.losBug}/attachment`, null)).status, 401);

  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const write = await get('/tickets', KEY, { method });
    assert.equal(write.status, 405, method);
  }
  const unchanged = app.db.prepare('SELECT count(*) AS total FROM tickets').get().total;
  assert.equal(unchanged, 7);
});

test('an Admin creating the LOS category in the existing screen gets the stable los key', async (t) => {
  const app = await isolatedApp(t);
  app.db.prepare("INSERT INTO users (id, name, email, password_hash, role) VALUES (1, 'Admin', 'admin@fixture.invalid', 'x', 'admin')").run();
  // Production publishes schema but not seed rows, so the category starts absent there.
  app.db.prepare("DELETE FROM system_category_events WHERE category_id = 'los'").run();
  app.db.prepare("DELETE FROM system_categories WHERE id = 'los'").run();
  const cookie = issueFixtureSession(app.db, 1, app.secret);
  await app.start();
  const res = await fetch(`${app.origin}/api/system-categories`, { method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'LENOG Operating System (LOS)', active: true, primary_focal_id: null, backup_focal_id: null, default_queue: 'admin_triage' }) });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { id: 'los' });
});

const WRITE_KEY = 'intake-write-key-0123456789abcdefghijklmn';

test('report endpoint is hidden unless a write key and actor are both configured', async (t) => {
  const app = await isolatedApp(t);
  const ids = seed(app.db);
  await app.start({ TICKET_INTAKE_API_KEY: KEY, TICKET_INTAKE_WRITE_KEY: WRITE_KEY });
  const res = await fetch(`${app.origin}/api/intake/tickets/${ids.losBug}/report`, { method: 'POST',
    headers: { Authorization: `Bearer ${WRITE_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ report: 'x' }) });
  assert.equal(res.status, 404);
});

test('report endpoint comments and marks Done as the configured actor with the write key only', async (t) => {
  const app = await isolatedApp(t);
  const ids = seed(app.db);
  app.db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES ('Claude Dev Bot', 'bot@example.com', 'x', 'personnel')").run();
  await app.start({ TICKET_INTAKE_API_KEY: KEY, TICKET_INTAKE_WRITE_KEY: WRITE_KEY, TICKET_INTAKE_ACTOR_EMAIL: 'Bot@Example.com' });
  const post = (id, payload, key = WRITE_KEY) => fetch(`${app.origin}/api/intake/tickets/${id}/report`, { method: 'POST',
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });

  assert.equal((await post(ids.losBug, { report: 'x' }, KEY)).status, 401, 'the read key cannot write');
  assert.equal((await post(ids.losBug, { report: 'x' }, null)).status, 401);
  assert.equal((await fetch(`${app.origin}/api/intake/tickets`, { headers: { Authorization: `Bearer ${WRITE_KEY}` } })).status, 401, 'the write key cannot read');
  for (const payload of [{}, { report: '' }, { report: 'x'.repeat(5001) }, { report: 'ok', mark_done: 'yes' }]) {
    assert.equal((await post(ids.losBug, payload)).status, 400, JSON.stringify(payload).slice(0, 40));
  }

  const note = await post(ids.crmFailure, { report: 'Investigating.' });
  assert.equal(note.status, 201);
  assert.deepEqual(await note.json(), { ticket_id: ids.crmFailure, status: 'New', previous_status: 'New', author: 'Claude Dev Bot' });

  const done = await post(ids.losBug, { report: 'Development complete, under review.', mark_done: true });
  assert.equal(done.status, 201);
  assert.equal((await done.json()).status, 'Done');
  const row = app.db.prepare('SELECT status, resolution_note, completed_by FROM tickets WHERE id = ?').get(ids.losBug);
  assert.equal(row.status, 'Done');
  assert.equal(row.resolution_note, 'Development complete, under review.');
  const comment = app.db.prepare('SELECT u.name, c.body FROM ticket_comments c JOIN users u ON u.id = c.author_id WHERE c.ticket_id = ? ORDER BY c.id DESC').get(ids.losBug);
  assert.deepEqual({ ...comment }, { name: 'Claude Dev Bot', body: 'Development complete, under review.' });
  assert.ok(app.db.prepare("SELECT 1 FROM ticket_events WHERE ticket_id = ? AND action = 'complete' AND to_status = 'Done'").get(ids.losBug));

  assert.equal((await post(ids.losBug, { report: 'again', mark_done: true })).status, 409, 'Done tickets are refused');
  assert.equal((await post(ids.closed, { report: 'x' })).status, 409, 'Closed tickets are refused');
  assert.equal((await post(ids.removed, { report: 'x' })).status, 404, 'removed tickets are hidden');
});
