import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';
import { sessionFixture } from './fixtureSession.js';
import { routingConfigurationUnavailable } from '../src/routingAvailability.js';

const fields = { title: 'Synthetic classified request', description: 'System scope verification',
  department: 'HR', category: 'Bug Fix', priority: 'Medium' };
const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();

async function fixture(t) {
  const app = await performanceApp(t);
  await app.pool.query("UPDATE users SET ticketing_scope='super_admin' WHERE id=1");
  await app.pool.query(`INSERT INTO users(id,name,email,password_hash,role,ticketing_scope) VALUES
    (10,'Existing Isaac','isaac@lenog.com.my','unchanged','personnel','system_focal'),
    (30,'Backup','backup@synthetic.invalid','unchanged','user','legacy'),
    (31,'Multi focal','multi@synthetic.invalid','unchanged','personnel','legacy'),
    (32,'Unrelated staff','staff@synthetic.invalid','unchanged','personnel','legacy')`);
  const cookies = {};
  for (const id of [1, 2, 10, 30, 31, 32]) {
    const session = sessionFixture(id, 'isolated-ticket-performance-secret');
    await app.pool.query('INSERT INTO sessions(sid,expires,data) VALUES($1,$2,$3)', [session.sid, session.expires, session.data]);
    cookies[id] = session.cookie;
  }
  const request = (path, id = 1, method = 'GET', body) => fetch(app.origin + '/api' + path, {
    method, headers: { Cookie: cookies[id], ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = async (path, id, method, body, status = 200) => {
    const response = await request(path, id, method, body), result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result)); return result;
  };
  const configure = async (system, primary, backup = null) => {
    const category = (await json('/system-categories?manage=1', 1)).categories.find(c => c.id === system);
    return json('/system-categories/' + system, 1, 'PATCH', { ...category, active: true,
      primary_focal_id: primary, backup_focal_id: backup });
  };
  return { ...app, cookies, request, json, configure };
}

test('routing outages are recognized narrowly, never hiding core database or network failures', () => {
  assert.equal(routingConfigurationUnavailable({ code: '42P01', message: 'relation "system_categories" does not exist' }), true);
  assert.equal(routingConfigurationUnavailable({ code: '42501', message: 'permission denied for table system_categories' }), true);
  assert.equal(routingConfigurationUnavailable({ code: '42P01', message: 'relation "tickets" does not exist' }), false);
  assert.equal(routingConfigurationUnavailable({ code: 'ECONNREFUSED', message: 'system_categories connection failed' }), false);
});

test('integrated PostgreSQL: existing ID 10, primary/backup multi-system access, denial, Admin oversight and historical ticket 65',
  { skip: !postgresAvailable, timeout: 60000 }, async t => {
  const app = await fixture(t);
  const query = async sql => (await app.pool.query(sql)).rows;
  const historical = await query('SELECT * FROM tickets WHERE id<=1000 ORDER BY id');
  const history = await query('SELECT * FROM ticket_events WHERE ticket_id<=1000 ORDER BY id');
  const roles = await query('SELECT id,role,password_hash FROM users ORDER BY id');
  // Schema-only publishing does not install category seed rows. Exercise the
  // supported Admin configuration path without an application startup seed.
  await app.pool.query("DELETE FROM system_category_events WHERE category_id='project-hub'");
  await app.pool.query("DELETE FROM system_categories WHERE id='project-hub'");
  const createdCategory = await app.json('/system-categories', 1, 'POST', {
    name: 'Project Hub', active: true, primary_focal_id: 10, backup_focal_id: 30, default_queue: 'admin_triage',
  }, 201);
  assert.equal(createdCategory.id, 'project-hub');
  assert.equal((await app.request('/system-categories', 1, 'POST', {
    name: 'Project Hub', active: true, primary_focal_id: 30, backup_focal_id: null, default_queue: 'admin_triage',
  })).status, 409, 'creation cannot silently overwrite the existing mapping');
  await app.configure('project-hub', 10, 30);
  await app.configure('hr', 31);
  await app.configure('crm', null, 31);
  const project = (await app.json('/tickets', 2, 'POST', { ...fields, system_category_id: 'project-hub' }, 201)).ticket;
  assert.equal(project.assigned_to, 10);
  assert.deepEqual((await app.json('/auth/me', 10)).user.ticketing_access.system_ids, ['project-hub']);
  assert.deepEqual((await app.json('/auth/me', 31)).user.ticketing_access.system_ids, ['crm', 'hr']);
  for (const action of ['acknowledge', 'start', 'complete', 'close']) {
    for (const id of [2, 31, 32]) {
      assert.equal((await app.request(`/tickets/${project.id}/${action}`, id, 'POST', {})).status, 403);
    }
    await app.json(`/tickets/${project.id}/${action}`, 10, 'POST', { note: 'Authorized Project Hub workflow' });
  }
  const hr = (await app.json('/tickets', 2, 'POST', { ...fields, system_category_id: 'hr' }, 201)).ticket;
  assert.equal(hr.assigned_to, 31);
  for (const suffix of ['', '/history', '/comments', '/attachment']) {
    assert.equal((await app.request(`/tickets/${hr.id}${suffix}`, 10)).status, 403);
  }
  const backup = (await app.json('/tickets', 2, 'POST', { ...fields, system_category_id: 'project-hub' }, 201)).ticket;
  await app.json(`/tickets/${backup.id}/acknowledge`, 30, 'POST', {});
  assert.equal((await app.request('/system-categories/hr', 30, 'PATCH', {})).status, 403);
  await app.json(`/tickets/${backup.id}/assign`, 1, 'POST', { assigned_to: 30, reason: 'Authorized backup handover' });
  assert.equal((await app.request(`/tickets/${backup.id}/assign`, 1, 'POST', { assigned_to: 2, reason: 'Not authorized' })).status, 400);
  await app.json(`/tickets/${backup.id}/close`, 1, 'POST', { note: 'Admin override retained' });
  // Revocation cannot restore a legacy personnel account's broad ticket access.
  await app.configure('hr', null);
  await app.configure('crm', null);
  const removed = (await app.json('/auth/me', 31)).user;
  assert.equal(removed.role, 'personnel');
  assert.equal(removed.ticketing_access.mode, 'system_focal');
  assert.deepEqual(removed.ticketing_access.system_ids, []);
  assert.equal((await app.request(`/tickets/${hr.id}`, 31)).status, 403);
  assert.deepEqual(await query('SELECT * FROM tickets WHERE id<=1000 ORDER BY id'), historical);
  assert.deepEqual(await query('SELECT * FROM ticket_events WHERE ticket_id<=1000 ORDER BY id'), history);
  assert.ok(historical.some(ticket => ticket.id === 65 && ticket.system_category_id === null));
  assert.deepEqual(await query('SELECT id,role,password_hash FROM users ORDER BY id'), roles);
});

test('UUID-keyed Project Hub System preserves preview, assignment, focal authorization and historical records',
  { skip: !postgresAvailable || !executablePath, timeout: 60000 }, async t => {
  const app = await fixture(t);
  const historical = (await app.pool.query('SELECT * FROM tickets WHERE id<=1000 ORDER BY id')).rows;
  const history = (await app.pool.query('SELECT * FROM ticket_events WHERE ticket_id<=1000 ORDER BY id')).rows;
  const accounts = (await app.pool.query('SELECT id,role,password_hash FROM users ORDER BY id')).rows;
  const created = await app.json('/system-categories', 1, 'POST', {
    name: 'Project Hub System', active: true, primary_focal_id: 10, backup_focal_id: null, default_queue: 'admin_triage',
  }, 201);
  assert.notEqual(created.id, 'project-hub', 'retain the existing UUID-style configuration without rewriting keys');
  const preview = (await app.json('/system-categories', 2)).categories.find(c => c.id === created.id);
  assert.equal(preview.assigned_to, 10, 'a configured eligible Project Hub focal must beat Admin Triage');
  assert.equal(preview.assignment_preview, 'Existing Isaac');
  assert.equal(preview.routing_queue, null);
  assert.ok((await app.json('/auth/me', 10)).user.ticketing_access.system_ids.includes(created.id));
  const submitted = (await app.json('/tickets', 2, 'POST', { ...fields, system_category_id: created.id }, 201)).ticket;
  assert.equal(submitted.assigned_to, preview.assigned_to);
  assert.equal(submitted.system_category_id, created.id);
  assert.equal((await app.request(`/tickets/${submitted.id}/acknowledge`, 32, 'POST', {})).status, 403);
  await app.json(`/tickets/${submitted.id}/acknowledge`, 10, 'POST', {});

  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: 'connect.sid', value: app.cookies[2].slice('connect.sid='.length), url: app.origin }]);
  const page = await context.newPage(), pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(app.origin + '/?view=submit');
  await page.locator(`#system-category option[value="${created.id}"]`).waitFor({ state: 'attached' });
  await page.locator('#system-category').selectOption(created.id);
  assert.equal(await page.locator('#system-focal-preview').inputValue(), 'Existing Isaac');
  await page.locator('[name="title"]').fill('Synthetic UUID Project Hub browser submission');
  await page.locator('[name="description"]').fill(fields.description);
  for (const key of ['department', 'category', 'priority']) await page.locator(`#ticket-form [name="${key}"]`).selectOption(fields[key]);
  const browserSubmission = page.waitForResponse(response => response.url().endsWith('/api/tickets') && response.request().method() === 'POST');
  await page.locator('#ticket-form button[type="submit"]').click();
  const browserResponse = await browserSubmission;
  assert.equal(browserResponse.status(), 201);
  assert.equal((await browserResponse.json()).ticket.assigned_to, 10);
  assert.deepEqual(pageErrors, []);

  await app.configure('hr', 10);
  assert.ok(!(await app.json('/auth/me', 10)).user.ticketing_access.system_ids.includes('hr'),
    'recognizing the Project Hub label cannot grant unrelated-system access');
  const hr = (await app.json('/tickets', 2, 'POST', { ...fields, system_category_id: 'hr' }, 201)).ticket;
  assert.equal(hr.assigned_to, null);
  assert.equal((await app.request(`/tickets/${hr.id}`, 10)).status, 403);
  await app.configure(created.id, 32);
  const mismatch = (await app.json('/system-categories', 2)).categories.find(c => c.id === created.id);
  assert.equal(mismatch.assigned_to, null, 'Project Hub aliases retain the expected-identity safety check');
  assert.equal(mismatch.routing_queue, 'admin_triage');
  assert.match(mismatch.routing_issue, /mapping does not match/);
  await app.configure(created.id, 10);
  await app.pool.query("UPDATE users SET status='rejected' WHERE id=10");
  const inactive = (await app.json('/system-categories', 2)).categories.find(c => c.id === created.id);
  assert.equal(inactive.assigned_to, null);
  const fallback = await app.json('/tickets', 2, 'POST', { ...fields, system_category_id: created.id }, 201);
  assert.equal(fallback.ticket.assigned_to, null);
  assert.equal(fallback.ticket.routing_queue, 'admin_triage');
  assert.deepEqual((await app.pool.query('SELECT * FROM tickets WHERE id<=1000 ORDER BY id')).rows, historical);
  assert.deepEqual((await app.pool.query('SELECT * FROM ticket_events WHERE ticket_id<=1000 ORDER BY id')).rows, history);
  assert.deepEqual((await app.pool.query('SELECT id,role,password_hash FROM users ORDER BY id')).rows, accounts);
});

test('configuration outages preserve real employee HTTP submission and fail closed for focal reads and processing',
  { skip: !postgresAvailable, timeout: 60000 }, async t => {
  const app = await fixture(t);
  await app.configure('project-hub', 10);
  await app.pool.query('UPDATE system_categories SET active=0');
  const unavailable = await app.json('/system-categories', 2, 'GET', undefined, 503);
  assert.equal(unavailable.code, 'SYSTEM_CATEGORY_CONFIGURATION_UNAVAILABLE');
  const first = await app.json('/tickets', 2, 'POST', fields, 201);
  assert.equal(first.submission_mode, 'admin_triage');
  assert.equal(first.ticket.assigned_to, null);
  // Simulate loss of the optional table after startup, not a second app/database.
  await app.pool.query('ALTER TABLE system_categories RENAME TO temporarily_unavailable_categories');
  try {
    const second = await app.json('/tickets', 2, 'POST', fields, 201);
    assert.equal(second.submission_mode, 'admin_triage');
    assert.equal(second.ticket.system_category_id, null);
    assert.equal(second.ticket.assigned_to, null);
    assert.equal((await app.request(`/tickets/${second.ticket.id}/close`, 10, 'POST', {})).status, 503);
    assert.equal((await app.request('/tickets', 10)).status, 503);
    const config = await app.json('/system-categories', 2, 'GET', undefined, 503);
    assert.equal(config.code, 'SYSTEM_CATEGORY_CONFIGURATION_UNAVAILABLE');
  } finally {
    await app.pool.query('ALTER TABLE temporarily_unavailable_categories RENAME TO system_categories');
  }
  await app.pool.query("UPDATE system_categories SET active=1 WHERE id='project-hub'");
  const recovered = await app.json('/tickets', 2, 'POST', { ...fields, system_category_id: 'project-hub' }, 201);
  assert.equal(recovered.ticket.assigned_to, 10);
  assert.equal(recovered.submission_mode, 'system_focal');
});

test('employee browser can submit through explicit category configuration outage without runtime errors',
  { skip: !postgresAvailable || !executablePath, timeout: 60000 }, async t => {
  const app = await fixture(t);
  await app.pool.query('UPDATE system_categories SET active=0');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: 'connect.sid', value: app.cookies[2].slice('connect.sid='.length), url: app.origin }]);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(app.origin + '/?view=submit');
  await page.waitForFunction(() => document.querySelector('#system-category').disabled);
  await page.locator('[name="title"]').fill(fields.title);
  await page.locator('[name="description"]').fill(fields.description);
  for (const key of ['department', 'category', 'priority']) await page.locator(`#ticket-form [name="${key}"]`).selectOption(fields[key]);
  await page.locator('#ticket-form button[type="submit"]').click();
  await page.locator('#ticket-success:not(.hidden)').waitFor();
  assert.match(await page.locator('#ticket-success').innerText(), /Admin/);
  assert.deepEqual(errors, []);
});
