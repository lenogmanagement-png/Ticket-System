import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';
import { sessionFixture } from './fixtureSession.js';

// Unmodified pre-routing schema from Git commit 3c4deae (2026-11-11).
// All rows are synthetic and all connections use a disposable local cluster.
const schemaSql = readFileSync(new URL('./fixtures/tms-legacy-postgres.sql', import.meta.url), 'utf8');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
const fields = { title: 'Emergency legacy request', description: 'Employee description preserved', department: 'HR', category: 'Bug Fix', priority: 'High' };
const executable = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();

test('pre-routing PostgreSQL: employee submission, Admin listing/lifecycle, validation, attachments, audit and history preservation', { skip: !postgresAvailable, timeout: 60000 }, async t => {
  const app = await performanceApp(t, { schemaSql });
  const cookies = { admin: app.cookie };
  await app.pool.query("INSERT INTO users(id,name,email,password_hash,role,status) VALUES(3,'Other employee','other@fixture.invalid','unused','user','active'),(4,'Inactive employee','inactive@fixture.invalid','unused','user','rejected')");
  for (const [name, id] of [['owner', 2], ['other', 3], ['inactive', 4]]) {
    const s = sessionFixture(id, 'isolated-ticket-performance-secret');
    await app.pool.query('INSERT INTO sessions(sid,expires,data) VALUES($1,$2,$3)', [s.sid, s.expires, s.data]);
    cookies[name] = s.cookie;
  }
  const request = (path, actor = 'owner', method = 'GET', body, key) => fetch(app.origin + '/api' + path, {
    method, headers: { ...(cookies[actor] ? { Cookie: cookies[actor] } : {}),
      ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    body: body ? body instanceof FormData ? body : JSON.stringify(body) : undefined,
  });
  const rows = async sql => (await app.pool.query(sql)).rows;
  const history = await rows('SELECT * FROM tickets ORDER BY id');
  const oldEvents = await rows('SELECT * FROM ticket_events ORDER BY id');
  const users = await rows('SELECT * FROM users ORDER BY id');
  const form = (bytes = png, name = 'evidence.png', type = 'image/png') => {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.append(key, value);
    body.append('attachment', new Blob([bytes], { type }), name);
    return body;
  };
  const response = await request('/tickets', 'owner', 'POST', form(), 'legacy-emergency-attachment');
  assert.equal(response.status, 201, await response.clone().text());
  const data = await response.json(), ticket = data.ticket;
  assert.equal(data.submission_mode, 'admin_triage');
  for (const [key, value] of Object.entries(fields)) assert.equal(ticket[key], value);
  assert.equal(ticket.created_by, 2); assert.equal(ticket.status, 'New'); assert.equal(ticket.assigned_to, null);
  assert.equal(ticket.system_category_id, undefined); assert.equal(ticket.routing_queue, undefined);
  assert.match(ticket.assignment_preview, /Admin Triage/);
  const listing = await (await request('/tickets', 'admin')).json();
  assert.ok(listing.tickets.some(row => row.id === ticket.id));
  assert.ok((await (await request('/tickets')).json()).tickets.some(row => row.id === ticket.id));
  const events = (await (await request(`/tickets/${ticket.id}/history`)).json()).events;
  assert.equal(events.length, 1); assert.equal(events[0].action, 'submit'); assert.equal(events[0].actor_name, 'Requester');
  for (const actor of ['owner', 'admin']) {
    const image = await request(`/tickets/${ticket.id}/attachment`, actor);
    assert.equal(image.status, 200); assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  }
  assert.equal((await request(`/tickets/${ticket.id}/attachment`, 'other')).status, 403);
  assert.equal((await request(`/tickets/${ticket.id}/attachment`, 'anonymous')).status, 401);
  assert.equal((await request(`/tickets/${ticket.id}/history`, 'other')).status, 403);
  assert.equal((await request('/tickets', 'anonymous', 'POST', fields)).status, 401);
  assert.ok([401, 403].includes((await request('/tickets', 'inactive', 'POST', fields)).status));
  assert.equal((await request('/users', 'owner')).status, 403);
  assert.equal((await request('/users', 'admin')).status, 200);
  for (const invalid of [{ title: '' }, { title: 'x'.repeat(201) }, { description: '' }, { description: 'x'.repeat(20001) },
    { department: 'unknown' }, { category: 'unknown' }, { priority: 'unknown' }, { assigned_to: 1 }, { routing_queue: 'admin_triage' }, { primary_focal_id: 1 }]) {
    assert.equal((await request('/tickets', 'owner', 'POST', { ...fields, ...invalid })).status, 400, JSON.stringify(invalid).slice(0,100));
  }
  for (const upload of [form(png, 'script.svg', 'image/svg+xml'), form(Buffer.from('fake image')), form(png, 'file.pdf', 'application/pdf')]) {
    assert.equal((await request('/tickets', 'owner', 'POST', upload)).status, 400);
  }
  assert.equal((await request('/tickets', 'owner', 'POST', form(Buffer.alloc(5242881)))).status, 413);
  const multiple = form(); multiple.append('attachment', new Blob([png], { type: 'image/png' }), 'second.png');
  assert.equal((await request('/tickets', 'owner', 'POST', multiple)).status, 400);
  const replay = await request('/tickets', 'owner', 'POST', form(), 'legacy-emergency-attachment');
  assert.equal(replay.status, 200); assert.equal((await replay.json()).ticket.id, ticket.id);
  assert.equal((await request('/tickets', 'owner', 'POST', fields, 'legacy-emergency-attachment')).status, 409);
  // A failed audit insert must roll back ticket, attachment and receipt together.
  await app.pool.query(`CREATE FUNCTION reject_legacy_submit_event() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='submit' THEN RAISE EXCEPTION 'synthetic audit outage'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_legacy_submit BEFORE INSERT ON ticket_events FOR EACH ROW EXECUTE FUNCTION reject_legacy_submit_event()`);
  assert.equal((await request('/tickets', 'owner', 'POST', form(), 'legacy-audit-failure-key')).status, 500);
  assert.equal((await rows('SELECT count(*)::int AS n FROM ticket_attachments'))[0].n, 1);
  assert.equal((await rows('SELECT count(*)::int AS n FROM submission_receipts'))[0].n, 1);
  await app.pool.query('DROP TRIGGER reject_legacy_submit ON ticket_events; DROP FUNCTION reject_legacy_submit_event()');
  assert.equal((await rows('SELECT count(*)::int AS n FROM tickets'))[0].n, 1001);
  assert.deepEqual(await rows('SELECT * FROM tickets WHERE id <= 1000 ORDER BY id'), history);
  assert.deepEqual(await rows('SELECT * FROM ticket_events WHERE ticket_id <= 1000 ORDER BY id'), oldEvents);
  // A stale client-supplied category cannot cause any fabricated assignment.
  const stale = await request('/tickets', 'owner', 'POST', { ...fields, system_category_id: 'project-hub', created_by: 1 });
  assert.equal(stale.status, 201); const staleTicket = (await stale.json()).ticket;
  assert.equal(staleTicket.created_by, 2); assert.equal(staleTicket.assigned_to, null); assert.equal(staleTicket.system_category_id, undefined);
  assert.equal((await request(`/tickets/${ticket.id}/acknowledge`, 'owner', 'POST', {})).status, 403);
  for (const action of ['acknowledge', 'start', 'complete', 'close', 'reopen']) {
    const r = await request(`/tickets/${ticket.id}/${action}`, 'admin', 'POST', { note: 'Admin review' });
    assert.equal(r.status, 200, await r.clone().text());
  }
  assert.equal((await request(`/tickets/${ticket.id}/comments`, 'admin', 'POST', { body: 'Admin triage reviewed' })).status, 201);
  assert.deepEqual(await rows('SELECT * FROM users ORDER BY id'), users, 'roles and identities unchanged');
  assert.deepEqual(await rows('SELECT * FROM tickets WHERE id <= 1000 ORDER BY id'), history);
  assert.deepEqual(await rows('SELECT * FROM ticket_events WHERE ticket_id <= 1000 ORDER BY id'), oldEvents);
  assert.equal((await rows("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND column_name IN ('system_category_id','routing_queue','ticketing_scope')"))[0].n, 0);
});

test('pre-routing PostgreSQL browser: optional System Category, successful form submission, Admin review notice', { skip: !postgresAvailable || !executable, timeout: 60000 }, async t => {
  const app = await performanceApp(t, { schemaSql });
  const s = sessionFixture(2, 'isolated-ticket-performance-secret');
  await app.pool.query('INSERT INTO sessions(sid,expires,data) VALUES($1,$2,$3)', [s.sid, s.expires, s.data]);
  const browser = await chromium.launch({ executablePath: executable, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: 'connect.sid', value: s.cookie.slice('connect.sid='.length), url: app.origin }]);
  const page = await context.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(app.origin + '/?view=submit');
  await page.waitForFunction(() => document.querySelector('#system-category').disabled);
  assert.equal(await page.locator('#system-category').evaluate(e => e.required), false);
  assert.equal(await page.locator('.system-routing-row').isVisible(), false);
  assert.match(await page.locator('#system-category-help').textContent(), /reviewed by an Admin/);
  for (const name of ['title', 'description']) await page.locator(`#ticket-form [name="${name}"]`).fill(fields[name]);
  for (const name of ['department', 'category', 'priority']) await page.locator(`#ticket-form [name="${name}"]`).selectOption(fields[name]);
  await page.locator('#ticket-form [name="attachment"]').setInputFiles({ name: 'evidence.png', mimeType: 'image/png', buffer: png });
  await page.locator('#ticket-form button[type="submit"]').click();
  await page.locator('#ticket-success:not(.hidden)').waitFor();
  assert.match(await page.locator('#ticket-success').textContent(), /reviewed by an Admin/);
  const saved = (await app.pool.query('SELECT * FROM tickets ORDER BY id DESC LIMIT 1')).rows[0];
  assert.equal(saved.title, fields.title); assert.equal(saved.created_by, 2); assert.equal(saved.assigned_to, null);
  assert.deepEqual(errors, []);
});
