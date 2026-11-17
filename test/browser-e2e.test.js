import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import bcrypt from 'bcryptjs';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';

const executable = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();
if (process.env.REQUIRE_BROWSER_TESTS === '1' && (!executable || !existsSync(executable))) {
  throw new Error('Release checks require Chromium. Set TEST_CHROMIUM_PATH to its executable.');
}

test('Chromium: LOS sign-in, submission, comments, workflow, permissions, dashboards and retained removal',
  { timeout: 60000, skip: executable && existsSync(executable) ? false : 'Set TEST_CHROMIUM_PATH to an installed Chromium executable' }, async t => {
  const app = await isolatedApp(t);
  const clientId = 'isolated-browser-client';
  const clientSecret = 'isolated-browser-secret';
  const portal = await startMockLenog(app.root, { clientId, clientSecret });
  t.after(() => portal.close());
  const sso = { SSO_ISSUER: portal.issuer, SSO_CLIENT_ID: clientId, SSO_CLIENT_SECRET: clientSecret,
    NODE_TLS_REJECT_UNAUTHORIZED: '0' }; // test-only self-signed mock, never production
  const hash = bcrypt.hashSync('isolated-password', 4);
  const adminId = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Audit Admin','admin@audit.test',?,'admin')").run(hash).lastInsertRowid;
  await app.start(sso);
  const browser = await chromium.launch({ executablePath: executable, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const pageErrors = [];
  const signIn = async identity => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    context.setDefaultTimeout(10000);
    context.on('page', page => {
      page.on('pageerror', error => pageErrors.push(error.message));
      page.on('console', message => {
        if (/violates.*Content Security Policy/i.test(message.text())) pageErrors.push(message.text());
      });
    });
    await context.addCookies([{ name: 'mock-identity', value: portal.browserIdentity(identity), domain: '127.0.0.1', path: '/', sameSite: 'Lax' }]);
    const page = await context.newPage();
    await page.goto(app.origin);
    try { await page.locator('#app-view:not(.hidden)').waitFor({ timeout: 10000 }); }
    catch (error) {
      throw new Error(`${error.message}\nURL: ${page.url()}\nPage errors: ${JSON.stringify(pageErrors)}\nBody: ${(await page.locator('body').innerText()).slice(0,2000)}`);
    }
    return { context, page };
  };
  const user = await signIn({ sub: 'browser-user', email: 'user@audit.test', name: 'Audit Requester', department: 'HR' });
  assert.equal(await user.page.locator('#nav [data-view="users"]').count(), 0);
  assert.equal((await user.context.request.get(app.origin + '/api/users')).status(), 403);
  await user.page.locator('#nav [data-view="submit"]').click();
  const title = 'Browser persistence <script>window.auditInjected=true</script>';
  await user.page.locator('#ticket-form [name="title"]').fill(title);
  await user.page.locator('#ticket-form [name="description"]').fill('Ticket details must survive restarts.');
  await user.page.locator('#ticket-form [name="department"]').selectOption('HR');
  await user.page.locator('#ticket-form [name="system_category_id"]').selectOption('general-it');
  await user.page.locator('#ticket-form [name="category"]').selectOption('System Failure');
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU1sAAAAASUVORK5CYII=', 'base64');
  await user.page.locator('#ticket-form [name="attachment"]').setInputFiles({ name: 'evidence.png', mimeType: 'image/png', buffer: image });
  const confirmationPromise = user.page.waitForEvent('popup');
  const submissionPromise = user.page.waitForResponse(response => response.url() === app.origin + '/api/tickets' && response.request().method() === 'POST');
  await user.page.locator('#ticket-form button[type="submit"]').click();
  const submission = await submissionPromise;
  assert.equal(submission.status(), 201);
  const id = (await submission.json()).ticket.id;
  const confirmation = await confirmationPromise;
  await confirmation.locator('.confirm-ref').waitFor();
  assert.match(await confirmation.locator('.confirm-ref').textContent(), new RegExp(`#${id}`));
  assert.equal(await confirmation.evaluate(() => window.auditInjected), undefined);
  assert.equal(await confirmation.locator('[onclick]').count(), 0);
  await confirmation.evaluate(() => { window.print = () => { window.auditPrintCalls = (window.auditPrintCalls || 0) + 1; }; });
  await confirmation.getByRole('button', { name: 'Print', exact: true }).click();
  assert.equal(await confirmation.evaluate(() => window.auditPrintCalls), 1);
  await confirmation.close();
  await user.page.locator('#nav [data-view="mine"]').click();
  await user.page.locator('.ticket-title').filter({ hasText: title }).waitFor();
  assert.equal(await user.page.evaluate(() => window.auditInjected), undefined);
  assert.equal(await user.page.locator('.ticket-actions .danger').count(), 0);
  await user.page.getByRole('button', { name: 'Comments (0)', exact: true }).click();
  await user.page.locator('.comment-form textarea').fill('Browser comment <img src=x onerror="window.auditInjected=true">');
  await user.page.getByRole('button', { name: 'Send comment', exact: true }).click();
  await user.page.locator('.ticket-comment').waitFor();
  assert.equal(await user.page.locator('.ticket-comment img').count(), 0);
  const admin = await signIn({ sub: 'browser-admin', email: 'admin@audit.test', name: 'Audit Admin' });
  assert.equal((await admin.context.request.get(app.origin + '/api/auth/me')).status(), 200);
  await admin.page.getByRole('button', { name: 'Acknowledge', exact: true }).click();
  await admin.page.getByRole('button', { name: 'Mark in progress', exact: true }).click();
  await admin.page.getByRole('button', { name: 'Mark completed', exact: true }).click();
  await admin.page.locator('.note-box:not(.hidden) textarea').fill('Resolved by browser audit');
  await admin.page.locator('.note-confirm').click();
  await admin.page.locator('.badge.Done').waitFor();
  const details = await (await admin.context.request.get(`${app.origin}/api/tickets/${id}`)).json();
  assert.equal(details.ticket.completed_by, adminId);
  assert.equal(details.ticket.resolution_note, 'Resolved by browser audit');
  // Elapsed-time boundary is simulated through fixture timestamps/session state,
  // rather than claiming this test literally waited for a full day.
  app.db.prepare("UPDATE tickets SET created_at='2020-01-01 00:00:00' WHERE id=?").run(id);
  const requesterId = details.ticket.created_by;
  for (const session of app.db.prepare('SELECT sid,data FROM sessions').all()) {
    const data = JSON.parse(session.data);
    if (data.userId === requesterId) {
      data.ssoLoginAt = Date.now() - 25 * 60 * 60 * 1000;
      app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(data), session.sid);
    }
  }
  await user.page.goto(`${app.origin}/?view=dashboard`);
  await user.page.locator('#app-view:not(.hidden)').waitFor();
  await user.page.locator('#completed-log').getByText(title, { exact: true }).waitFor();
  const relogged = await (await user.context.request.get(app.origin + '/api/auth/me')).json();
  assert.equal(relogged.user.id, requesterId);
  await app.stop(); await app.start(sso);
  await admin.page.reload();
  await admin.page.locator('.ticket-title').filter({ hasText: title }).waitFor();
  const attachment = await user.context.request.get(`${app.origin}/api/tickets/${id}/attachment`);
  assert.deepEqual(await attachment.body(), image);
  assert.equal((await (await user.context.request.get(`${app.origin}/api/tickets/${id}/comments`)).json()).comments.length, 1);
  // Explicit Admin removal through both confirmation dialogs keeps database rows.
  admin.page.on('dialog', dialog => dialog.accept(dialog.type() === 'prompt' ? 'Isolated browser removal' : undefined));
  await admin.page.getByRole('button', { name: 'Remove ticket', exact: true }).click();
  await admin.page.locator('.ticket').waitFor({ state: 'detached' });
  await admin.page.locator('#include-removed').check();
  await admin.page.getByText('Removed by an administrator', { exact: false }).waitFor();
  assert.equal((await user.context.request.get(`${app.origin}/api/tickets/${id}`)).status(), 404);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets WHERE id=?').get(id).n, 1);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM ticket_comments WHERE ticket_id=?').get(id).n, 1);
  assert.deepEqual(app.db.prepare('SELECT data FROM ticket_attachments WHERE ticket_id=?').get(id).data, image);
  await admin.page.getByRole('button', { name: 'History', exact: true }).click();
  await admin.page.locator('.history').getByText('Isolated browser removal', { exact: true }).waitFor();
  assert.deepEqual(pageErrors, []);
});
