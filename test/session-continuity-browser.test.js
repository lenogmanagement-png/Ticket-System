import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
const duration = Number(process.env.TICKETING_SOAK_SECONDS || 5) * 1000;
test('browser: polling, expiry, popup recovery, drafts, attachment, filters, pagination and scroll retain the working document',
  { timeout: duration + 120000, skip: executablePath ? false : 'Chromium is required' }, async t => {
  const app = await isolatedApp(t);
  const clientId = 'continuity-client', clientSecret = 'continuity-secret';
  const portal = await startMockLenog(app.root, { clientId, clientSecret });
  t.after(() => portal.close());
  const settings = { SSO_ISSUER: portal.issuer, SSO_CLIENT_ID: clientId, SSO_CLIENT_SECRET: clientSecret, NODE_TLS_REJECT_UNAUTHORIZED: '0' };
  await app.start(settings);
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
  const identity = { sub: 'continuity-user', email: 'continuity@audit.test', name: 'Continuity Reader', department: 'HR' };
  await context.addCookies([{ name: 'mock-identity', value: portal.browserIdentity(identity), domain: '127.0.0.1', path: '/', sameSite: 'None', secure: true }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(app.origin);
  await page.locator('#app-view:not(.hidden)').waitFor();
  const user = app.db.prepare('SELECT id FROM users WHERE email=?').get(identity.email);
  const insert = app.db.prepare("INSERT INTO tickets(title,description,created_by,category,priority,department) VALUES (?,?,?,'System Failure','Medium','HR')");
  for (let i = 0; i < 70; i++) insert.run(`Soak ticket ${i}`, 'Reading detail. '.repeat(60), user.id);
  let documents = 0;
  page.on('request', request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++; });
  await page.evaluate(() => { window.continuityMarker = crypto.randomUUID(); });
  const marker = await page.evaluate(() => window.continuityMarker);
  await page.locator('#nav [data-view="submit"]').click();
  await page.locator('#ticket-form [name="title"]').fill('Unsaved submission');
  await page.locator('#ticket-form [name="description"]').fill('Keep this draft and attachment');
  await page.locator('#ticket-form [name="attachment"]').setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU1sAAAAASUVORK5CYII=', 'base64') });
  await page.locator('#nav [data-view="mine"]').click();
  await page.locator('.ticket').first().waitFor();
  const searched = page.waitForResponse(response => response.url().includes('/api/tickets?') && new URL(response.url()).searchParams.get('q') === 'Soak');
  await page.locator('#ticket-search').fill('Soak');
  await searched;
  await page.locator('#status-filter').selectOption('New');
  await page.locator('#category-filter').selectOption('System Failure');
  await page.waitForFunction(() => document.querySelector('#ticket-pages').textContent.includes('70 tickets'));
  await page.locator('#ticket-pages button').last().click();
  await page.waitForFunction(() => document.querySelector('#ticket-pages').textContent.includes('Page 2'));
  const card = page.locator('.ticket').nth(1);
  const ticketId = Number(await card.getAttribute('data-ticket-id'));
  await card.getByRole('button', { name: 'Comments (0)', exact: true }).click();
  await card.locator('.comment-form textarea').fill('Unsaved comment');
  await card.getByRole('button', { name: 'History', exact: true }).click();
  await card.locator('.history:not(.hidden)').waitFor();
  await page.locator(`[data-ticket-id="${ticketId}"]`).scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 110));
  const scroll = await page.evaluate(() => scrollY);
  const pageLabel = await page.locator('#ticket-pages').innerText();
  const check = async () => {
    assert.equal(documents, 0, 'no main-frame navigation');
    assert.equal(await page.evaluate(() => window.continuityMarker), marker);
    assert.equal(await page.locator('#ticket-search').inputValue(), 'Soak');
    assert.equal(await page.locator('#status-filter').inputValue(), 'New');
    assert.equal(await page.locator('#category-filter').inputValue(), 'System Failure');
    assert.equal(await page.locator('#ticket-pages').innerText(), pageLabel);
    assert.equal(await page.locator(`[data-ticket-id="${ticketId}"] .comment-form textarea`).inputValue(), 'Unsaved comment');
    assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(), 'Unsaved submission');
    assert.equal(await page.locator('#ticket-form [name="attachment"]').evaluate(input => input.files[0].name), 'draft.png');
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - scroll) < 5, 'scroll stays put');
  };
  const started = Date.now();
  let expiryInjected = false, restarted = false;
  while (Date.now() - started < duration) {
    await new Promise(resolve => setTimeout(resolve, Math.min(20000, duration)));
    // Regularly exercise the real poll entry point as well as its native timer.
    await page.evaluate(() => refreshCurrentView());
    await check();
    if (!restarted) { await app.stop(); await app.start(settings); restarted = true; }
    if (!expiryInjected) {
      const row = app.db.prepare('SELECT sid,data FROM sessions').all().find(row => JSON.parse(row.data).userId === user.id);
      const data = JSON.parse(row.data);
      const originalDeadline = data.ssoLoginAt;
      data.portal.expiresAt = Date.now() - 1;
      app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(data), row.sid);
      // An expired access token can silently recover without disturbing any
      // selected ticket, filters, pagination, drafts, files or scroll.
      await page.evaluate(() => refreshCurrentView());
      assert.equal(await page.locator('.session-notice').isVisible(), false);
      assert.equal((await context.request.get(app.origin + `/api/tickets/${ticketId}`)).status(), 200);
      await check();
      // A real absolute expiry still needs a fresh explicit sign-in.
      const active = app.db.prepare('SELECT sid,data FROM sessions').all().find(row => JSON.parse(row.data).userId === user.id);
      const expired = JSON.parse(active.data);
      expired.ssoLoginAt = Date.now() - 86400001;
      app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(expired), active.sid);
      await page.evaluate(() => refreshCurrentView());
      await page.locator('.session-notice:not(.hidden)').waitFor();
      await check();
      assert.equal((await context.request.get(app.origin + `/api/tickets/${ticketId}`)).status(), 401);
      const popupPromise = page.waitForEvent('popup');
      await page.getByRole('button', { name: 'Continue sign-in', exact: true }).click();
      const popup = await popupPromise;
      await popup.waitForEvent('close');
      await page.evaluate(() => refreshCurrentView());
      await page.locator('.session-notice').waitFor({ state: 'hidden' });
      const renewed = app.db.prepare('SELECT data FROM sessions').all().map(row => JSON.parse(row.data)).find(data => data.userId === user.id);
      assert.ok(renewed.ssoLoginAt > originalDeadline, 'absolute expiry requires a new explicit login');
      await check();
      expiryInjected = true;
    }
    process.stdout.write(`Continuity browser elapsed ${Math.round((Date.now() - started) / 1000)}s; documents=${documents}\n`);
  }
  assert.ok(expiryInjected);
  if (await page.evaluate(() => TicketContinuity.paused)) {
    const popupPromise = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Continue sign-in', exact: true }).click();
    const popup = await popupPromise;
    await popup.waitForEvent('close');
    await page.evaluate(() => refreshCurrentView());
    await page.locator('.session-notice').waitFor({ state: 'hidden' });
  }
  // A cancelled unload must keep both the document and unsaved work alive.
  const dialog = page.waitForEvent('dialog');
  const attemptedReload = page.evaluate(() => location.reload());
  await (await dialog).dismiss();
  await attemptedReload;
  await check();
  // Dashboard polling keeps its own search, filter, page and table scroll too.
  await page.locator('#nav [data-view="dashboard"]').click();
  await page.locator('#completed-log table').waitFor();
  await page.locator('#log-search').fill('Soak');
  await page.waitForResponse(response => response.url().includes('/api/dashboard?') && new URL(response.url()).searchParams.get('register_q') === 'Soak');
  await page.locator('#log-filter [data-filter="open"]').click();
  await page.waitForFunction(() => document.querySelector('#register-pages').textContent.includes('70 tickets'));
  await page.locator('#register-pages button').last().click();
  await page.waitForFunction(() => document.querySelector('#register-pages').textContent.includes('Page 2'));
  await page.locator('#completed-log').evaluate(node => { node.scrollLeft = 120; });
  const tableScroll = await page.locator('#completed-log').evaluate(node => node.scrollLeft);
  await page.evaluate(() => loadDashboard());
  assert.equal(await page.locator('#log-search').inputValue(), 'Soak');
  assert.match(await page.locator('#register-pages').innerText(), /Page 2/);
  assert.equal(await page.locator('#completed-log').evaluate(node => node.scrollLeft), tableScroll);
  assert.equal(documents, 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ elapsedSeconds: (Date.now() - started) / 1000, documents, ticketId, restart: restarted, recovered: expiryInjected }));
});
