import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { png, jpeg, pdfFixture } from './attachmentFixtures.js';

const maximum = 5 * 1024 * 1024;
const fields = { title: 'Attachment regression', description: 'Keep attachments linked and persistent.', department: 'HR', category: 'System Failure', system_category_id: 'general-it', priority: 'Medium' };
const pdf = pdfFixture();
const form = (data = png, name = 'request.png', type = 'image/png') => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  if (data) body.set('attachment', new Blob([data], { type }), name);
  return body;
};
async function accounts(app) {
  return Object.fromEntries(['user', 'other', 'admin', 'personnel'].map(role => {
    const id = app.db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)')
      .run(`Attachment ${role}`, `${role}@attachments.test`, 'unused', role === 'other' ? 'user' : role).lastInsertRowid;
    return [role, issueFixtureSession(app.db, id, app.secret)];
  }));
}

test('attachments: image uploads, retained PDFs, signatures, size boundaries, permissions, atomic rollback, restart and retained history', async t => {
  const app = await isolatedApp(t);
  const cookies = await accounts(app);
  await app.start();
  const request = (path, role = 'user', body, extra = {}) => fetch(app.origin + '/api' + path, {
    method: body ? 'POST' : 'GET', headers: { ...(role ? { Cookie: cookies[role] } : {}), ...extra }, body,
  });
  const original = await request('/tickets', 'user', form(png, 'original.png', 'image/png'));
  assert.equal(original.status, 201);
  const originalId = (await original.json()).ticket.id;
  const originalRow = app.db.prepare('SELECT * FROM ticket_attachments WHERE ticket_id=?').get(originalId);
  // Seed a previously uploaded PDF directly into the isolated fixture.
  const legacyId = app.db.prepare('INSERT INTO tickets(title,description,department,category,priority,created_by) VALUES (?,?,?,?,?,?)')
    .run(fields.title, fields.description, fields.department, fields.category, fields.priority, 1).lastInsertRowid;
  app.db.prepare('INSERT INTO ticket_attachments VALUES (?,?,?,?,?)').run(legacyId, 'request.pdf', 'application/pdf', pdf.length, pdf);
  const legacyRow = app.db.prepare('SELECT * FROM ticket_attachments WHERE ticket_id=?').get(legacyId);
  const key = 'attachment-image-retry-0001';
  const created = await request('/tickets', 'user', form(), { 'Idempotency-Key': key });
  assert.equal(created.status, 201);
  const { ticket } = await created.json();
  assert.equal(ticket.attachment.mime_type, 'image/png');
  assert.equal(ticket.attachment.size, png.length);
  const replay = await request('/tickets', 'user', form(), { 'Idempotency-Key': key });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).ticket.id, ticket.id);
  for (const role of ['user', 'admin', 'personnel']) {
    const result = await request(`/tickets/${legacyId}/attachment`, role);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('content-type'), 'application/pdf');
    assert.match(result.headers.get('content-disposition'), /^inline; filename\*=UTF-8''request.pdf$/);
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), pdf);
  }
  assert.equal((await request(`/tickets/${ticket.id}/attachment`, 'other')).status, 403);
  assert.equal((await request(`/tickets/${ticket.id}/attachment`, null)).status, 401);
  assert.equal((await request('/tickets', 'admin', form())).status, 201);
  assert.equal((await request('/tickets', 'personnel', form())).status, 201);
  const before = app.db.prepare('SELECT count(*) n FROM tickets').get().n;
  for (const [data, name, type, status] of [
    [pdf, 'request.pdf', 'application/pdf', 400],
    [pdf, 'request.PDF', 'application/octet-stream', 400],
    [pdf, 'request.jpg', 'image/jpeg', 400],
    [pdf, 'request.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 400],
    [pdf, 'request.svg', 'image/svg+xml', 400],
    [pdf, 'request.png', 'image/png', 400],
    [png, 'request.pdf', 'application/pdf', 400],
    [pdf, 'request.pdf', 'image/png', 400],
    [Buffer.from('<html>unsafe</html>'), 'request.pdf', 'application/pdf', 400],
    [Buffer.alloc(0), 'empty.pdf', 'application/pdf', 400],
    [Buffer.alloc(maximum + 1), 'big.png', 'image/png', 413],
    [Buffer.alloc(maximum + 100), 'big.png', 'image/png', 413],
  ]) {
    const result = await request('/tickets', 'user', form(data, name, type));
    assert.equal(result.status, status, await result.clone().text());
    assert.ok((await result.json()).error);
  }
  const multiple = form(); multiple.append('attachment', new Blob([png], { type: 'image/png' }), 'second.png');
  assert.equal((await request('/tickets', 'user', multiple)).status, 400);
  assert.equal(app.db.prepare('SELECT count(*) n FROM tickets').get().n, before);
  // Attachment insertion failure must roll back the ticket and event too.
  app.db.exec("CREATE TRIGGER test_fail_attachment BEFORE INSERT ON ticket_attachments BEGIN SELECT RAISE(ABORT, 'test attachment storage failure'); END");
  try {
    assert.equal((await request('/tickets', 'user', form())).status, 500);
    assert.equal(app.db.prepare('SELECT count(*) n FROM tickets').get().n, before);
  } finally { app.db.exec('DROP TRIGGER test_fail_attachment'); }
  const exact = Buffer.concat([png.subarray(0, -12), Buffer.alloc(maximum - png.length), png.subarray(-12)]);
  const boundary = await request('/tickets', 'user', form(exact));
  assert.equal(boundary.status, 201, await boundary.clone().text());
  assert.equal((await boundary.json()).ticket.attachment.size, maximum);
  const untyped = await request('/tickets', 'user', form(jpeg, 'untyped.JPEG', 'application/octet-stream'));
  assert.equal(untyped.status, 201);
  assert.equal((await untyped.json()).ticket.attachment.mime_type, 'image/jpeg');
  const without = await request('/tickets', 'user', form(null));
  assert.equal(without.status, 201);
  assert.equal((await without.json()).ticket.attachment, null);
  await app.stop(); await app.start();
  assert.deepEqual(Buffer.from(await (await request(`/tickets/${legacyId}/attachment`)).arrayBuffer()), pdf);
  assert.equal((await (await request(`/tickets/${legacyId}`)).json()).ticket.attachment.name, 'request.pdf');
  assert.deepEqual(app.db.prepare('SELECT * FROM ticket_attachments WHERE ticket_id=?').get(originalId), originalRow);
  assert.deepEqual(app.db.prepare('SELECT * FROM ticket_attachments WHERE ticket_id=?').get(legacyId), legacyRow);
  assert.deepEqual(app.db.pragma('foreign_key_check'), []);
});

test('legacy image-only storage rejects new PDFs and retains existing bytes on rejection/restart', async t => {
  const app = await isolatedApp(t);
  // Empty, temporary fixture only; production tables are never rebuilt by the app.
  app.db.exec(`DROP TABLE ticket_attachments;
    CREATE TABLE ticket_attachments (
      ticket_id INTEGER PRIMARY KEY REFERENCES tickets(id), name TEXT NOT NULL,
      mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png')),
      size INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880), data BLOB NOT NULL
    )`);
  const cookies = await accounts(app);
  await app.start();
  const submit = body => fetch(app.origin + '/api/tickets', { method: 'POST', headers: { Cookie: cookies.user }, body });
  const image = await submit(form(png, 'keep.png', 'image/png'));
  assert.equal(image.status, 201);
  const id = (await image.json()).ticket.id;
  const before = app.db.prepare('SELECT * FROM ticket_attachments WHERE ticket_id=?').get(id);
  const rejected = await submit(form(pdf, 'request.pdf', 'application/pdf'));
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /Unsupported attachment format.*JPEG or PNG/);
  assert.equal(app.db.prepare('SELECT count(*) n FROM tickets').get().n, 1);
  assert.equal(app.db.prepare('SELECT count(*) n FROM ticket_events').get().n, 2);
  assert.deepEqual(app.db.prepare('SELECT * FROM ticket_attachments WHERE ticket_id=?').get(id), before);
  await app.stop(); await app.start();
  const downloaded = await fetch(app.origin + `/api/tickets/${id}/attachment`, { headers: { Cookie: cookies.user } });
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), png);
});

const executable = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();
test('browser: attachment field cannot disappear, preview/validation/submission/details survive UI and reloads',
  { timeout: 90000, skip: executable && existsSync(executable) ? false : 'Chromium required' }, async t => {
  const app = await isolatedApp(t);
  const cookies = await accounts(app);
  await app.start();
  const browser = await chromium.launch({ executablePath: executable, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const contexts = {};
  const errors = [];
  for (const role of ['user', 'admin', 'personnel', 'other']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => context.close()); contexts[role] = context;
    await context.addCookies([{ name: 'connect.sid', value: cookies[role].slice('connect.sid='.length), url: app.origin }]);
    context.on('page', page => {
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (/violates.*Content Security Policy/i.test(message.text())) errors.push(message.text()); });
    });
    const page = await context.newPage();
    await page.goto(app.origin + '/?view=submit');
    await page.locator('#submit-view:not(.hidden)').waitFor();
    assert.equal(await page.locator('#ticket-attachment-field').isVisible(), true, `${role}: attachment section must be visible`);
    assert.equal(await page.locator('[name="attachment"]').isEnabled(), true);
    assert.equal(await page.locator('[name="attachment"]').getAttribute('accept'), '.jpg,.jpeg,.png,image/jpeg,image/png');
    assert.equal(await page.locator('#ticket-attachment-help').textContent(), 'One JPEG or PNG image only, maximum 5 MB. Image preview available below.');
    await page.locator('[name="attachment"]').setInputFiles({ name: 'unsupported.pdf', mimeType: 'application/pdf', buffer: pdf });
    assert.match(await page.locator('#attachment-error').textContent(), /Unsupported attachment format.*JPEG or PNG/);
    assert.equal(await page.locator('#attachment-preview').isVisible(), false);
    await page.locator('[name="attachment"]').setInputFiles([]);
  }
  const page = contexts.user.pages()[0];
  for (const [key, value] of Object.entries(fields)) {
    const input = page.locator(`#ticket-form [name="${key}"]`);
    if (['department', 'category', 'priority', 'system_category_id'].includes(key)) await input.selectOption(value); else await input.fill(value);
  }
  const file = page.locator('#ticket-form [name="attachment"]');
  for (const invalid of [
    { name: 'wrong.docx', mimeType: 'application/zip', buffer: pdf },
    { name: 'big.png', mimeType: 'image/png', buffer: Buffer.alloc(maximum + 1) },
    { name: 'empty.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0) },
  ]) {
    await file.setInputFiles(invalid);
    assert.equal(await page.locator('#attachment-error').isVisible(), true);
    assert.equal(await file.getAttribute('aria-invalid'), 'true');
    await page.locator('#ticket-form button[type="submit"]').click();
    assert.equal(await page.locator('#ticket-error').isVisible(), true);
    assert.equal(app.db.prepare('SELECT count(*) n FROM tickets').get().n, 0);
  }
  await file.setInputFiles({ name: 'evidence.png', mimeType: 'image/png', buffer: png });
  await page.locator('#attachment-preview img').waitFor();
  assert.equal(await page.locator('#attachment-preview img').evaluate(img => img.complete && img.naturalWidth > 0), true);
  await page.getByRole('button', { name: 'Remove attachment', exact: true }).click();
  assert.equal(await file.evaluate(input => input.files.length), 0);
  assert.equal(await page.locator('#attachment-preview').isVisible(), false);
  const ids = [];
  for (const attachment of [{ name: 'evidence.png', mimeType: 'image/png', buffer: png }, { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: jpeg }]) {
    await page.locator('#ticket-form [name="title"]').fill(fields.title + attachment.name);
    await page.locator('#ticket-form [name="description"]').fill(fields.description);
    await page.locator('#ticket-form [name="department"]').selectOption('HR');
    await page.locator('#ticket-form [name="system_category_id"]').selectOption('general-it');
    await page.locator('#ticket-form [name="category"]').selectOption('System Failure');
    await file.setInputFiles(attachment);
    assert.equal(await page.locator('#attachment-preview').isVisible(), true);
    await page.locator('#attachment-preview img').waitFor();
    assert.equal(await page.locator('#attachment-preview img').evaluate(img => img.complete && img.naturalWidth > 0), true);
    const popupPromise = page.waitForEvent('popup');
    const savedPromise = page.waitForResponse(r => r.url() === app.origin + '/api/tickets' && r.request().method() === 'POST');
    await page.locator('#ticket-form button[type="submit"]').click();
    const saved = await savedPromise;
    assert.equal(saved.status(), 201);
    const ticket = (await saved.json()).ticket; ids.push(ticket.id);
    const confirmation = await popupPromise;
    await confirmation.locator('.confirm-ref').waitFor();
    assert.equal(await confirmation.locator('.ticket-attachment a').last().getAttribute('href'), `/api/tickets/${ticket.id}/attachment`);
    await confirmation.reload(); await confirmation.locator('.ticket-attachment').waitFor();
    await confirmation.close();
    assert.equal(await page.locator('#attachment-preview').isVisible(), false);
  }
  for (const role of ['user', 'admin', 'personnel']) {
    const p = contexts[role].pages()[0];
    await p.goto(app.origin + '/?view=' + (role === 'user' ? 'mine' : 'tickets'));
    await p.locator('.ticket-attachment').first().waitFor();
    assert.equal(await p.locator('.ticket-attachment').count(), 2);
    await p.reload(); await p.locator('#app-view:not(.hidden)').waitFor();
    await p.locator(`#nav [data-view="${role === 'user' ? 'mine' : 'tickets'}"]`).click();
    await p.locator('.ticket-attachment').first().waitFor();
    await p.goto(`${app.origin}/?view=dashboard&job=${ids[1]}`);
    await p.locator('#job-record .ticket-attachment').waitFor();
    assert.match(await p.locator('#job-record .ticket-attachment').textContent(), /View image/);
  }
  const denied = await contexts.other.request.get(`${app.origin}/api/tickets/${ids[1]}/attachment`);
  assert.equal(denied.status(), 403);
  await app.stop(); await app.start();
  await page.goto(app.origin + '/?view=mine');
  await page.locator('.ticket-attachment').first().waitFor();
  assert.deepEqual(await (await contexts.user.request.get(`${app.origin}/api/tickets/${ids[1]}/attachment`)).body(), jpeg);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.getByRole('button', { name: `Switch to ${theme === 'dark' ? 'Dark' : 'Light'} Theme`, exact: true }).click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
  }
  mkdirSync('generated-artifacts/attachment-restoration', { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#nav [data-view="submit"]').click();
  await file.setInputFiles({ name: 'evidence.png', mimeType: 'image/png', buffer: png });
  await page.screenshot({ path: 'generated-artifacts/attachment-restoration/form-preview.png', fullPage: true });
  assert.deepEqual(errors, []);
});
