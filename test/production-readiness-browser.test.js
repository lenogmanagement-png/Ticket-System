import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';
import { png, jpeg, pdfFixture } from './attachmentFixtures.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
const duration = Number(process.env.E2E_STABILITY_SECONDS || 5) * 1000;
const reportPath = process.env.E2E_STABILITY_REPORT;
const fields = { title: 'Readiness request', description: 'Isolated production readiness test', department: 'HR', category: 'System Failure', system_category_id: 'general-it', priority: 'Medium' };

test('Chromium readiness: concurrent LOS users, full lifecycle, uploads, database integrity and monitored active/idle stability',
 { timeout: duration + 180000, skip: executablePath && existsSync(executablePath) ? false : 'Chromium required' }, async t => {
  const app = await isolatedApp(t);
  const portal = await startMockLenog(app.root, { clientId: 'readiness-client', clientSecret: 'readiness-secret', navigation: true });
  t.after(() => portal.close());
  const settings = { SSO_ISSUER: portal.issuer, SSO_CLIENT_ID: 'readiness-client', SSO_CLIENT_SECRET: 'readiness-secret', LOS_PORTAL_URL: portal.networkOrigin, NODE_TLS_REJECT_UNAUTHORIZED: '0' };
  const adminId = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Readiness Admin','admin@readiness.test','!sso','admin')").run().lastInsertRowid;
  await app.start(settings);
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const stats = { environment: 'isolated SQLite, Chromium and mock OIDC issuer; not production LOS', startedAt: new Date().toISOString(), status: 'running', api: [], browserApi: [], expectedDenials: [], failedRequests: [], jsErrors: [], consoleErrors: [], memory: [], samples: [], plannedRestarts: 0, unexpectedRestarts: 0, reauthorizations: 0, repeatedSubmissions: 0, navigationRequests: 0, phases: [] };
  const persist = () => { if (reportPath) writeFileSync(reportPath, JSON.stringify(stats, null, 2) + '\n'); };
  t.after(() => { if (stats.status === 'running') stats.status = 'failed'; persist(); });
  let plannedRestart = false;
  let recoverSession = null;
  const actors = [];
  async function signIn(name, role = 'user') {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    context.setDefaultTimeout(15000);
    const identity = { sub: `readiness-${name}`, email: `${name}@readiness.test`, name: `Readiness ${name}`, department: 'HR' };
    portal.setSystems(identity.sub, [{ id: 6, name: 'Ticketing', hasAccess: true, launchUrl: portal.networkOrigin + '/mock-modules/6/start' }, { id: 1, name: 'Allowed fixture', hasAccess: true, launchUrl: portal.networkOrigin + '/mock-modules/1/start' }, { id: 7, name: 'Denied fixture', hasAccess: false, launchUrl: portal.networkOrigin + '/mock-modules/7/start' }]);
    await context.addCookies([{ name: 'mock-identity', value: portal.browserIdentity(identity), domain: '127.0.0.1', path: '/', sameSite: 'Lax' }]);
    context.on('page', page => {
      page.on('pageerror', error => stats.jsErrors.push(error.message));
      page.on('console', msg => { if(msg.type()!=='error'||/server responded with a status of (401|403|400|413|404)/.test(msg.text()))return;if(plannedRestart&&/net::ERR_(CONNECTION_REFUSED|CONNECTION_RESET|EMPTY_RESPONSE|ABORTED)/.test(msg.text()))stats.expectedDenials.push({reason:'planned backend offline',message:msg.text()});else stats.consoleErrors.push(msg.text()); });
      page.on('requestfailed', request => stats.failedRequests.push({ path: new URL(request.url()).pathname, error: request.failure()?.errorText, plannedRestart }));
      page.on('requestfinished', request => {
        if (request.url().startsWith(app.origin + '/api/')) {
          const timing = request.timing();
          stats.browserApi.push({ path: new URL(request.url()).pathname, ms: Math.max(0, timing.responseEnd) });
        }
      });
    });
    const page = await context.newPage();
    await page.goto(app.origin);
    await page.locator('#app-view:not(.hidden)').waitFor();
    const account = app.db.prepare('SELECT id,role FROM users WHERE email=?').get(identity.email);
    assert.equal(account.role, role);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await page.evaluate(() => { window.readinessMarker = crypto.randomUUID(); });
    const marker = await page.evaluate(() => window.readinessMarker);
    page.on('request', request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) stats.navigationRequests++; });
    const actor = { context, page, cdp, marker, id: account.id, name, identity };
    actors.push(actor);
    return actor;
  }
  async function api(actor, path, options = {}, expected = 200, alreadyRetried = false) {
    const started = performance.now();
    const response = await actor.context.request.fetch(app.origin + '/api' + path, { ...options, maxRedirects: 0 });
    stats.api.push({ path: path.split('?')[0], method: options.method || 'GET', status: response.status(), ms: performance.now() - started });
    if (response.status() === 401 && expected !== 401 && recoverSession && !alreadyRetried) {
      stats.expectedDenials.push({ path: path.split('?')[0], status: 401, reason: 'expired session between validation and action' });
      await recoverSession(actor);
      return api(actor, path, options, expected, true);
    }
    if (expected >= 400) stats.expectedDenials.push({ path: path.split('?')[0], status: response.status() });
    assert.equal(response.status(), expected, `${options.method || 'GET'} ${path}: ${await response.text()}`);
    return response;
  }
  const reader = await signIn('reader');
  const author = await signIn('author');
  const other = await signIn('other');
  const admin = await signIn('admin', 'admin');
  assert.equal(admin.id, adminId);
  // Submit through the real form and its confirmation popup, including JPEG preview.
  await author.page.locator('#nav [data-view="submit"]').click();
  await author.page.locator('#ticket-form [name="title"]').fill('UI JPEG workflow');
  await author.page.locator('#ticket-form [name="description"]').fill(fields.description);
  await author.page.locator('#ticket-form [name="system_category_id"]').selectOption('general-it');
  await author.page.locator('#ticket-form [name="category"]').selectOption(fields.category);
  await author.page.locator('#ticket-form [name="attachment"]').setInputFiles({ name: 'proof.jpg', mimeType: 'image/jpeg', buffer: jpeg });
  await author.page.locator('#attachment-preview img').waitFor();
  const popupPromise = author.page.waitForEvent('popup');
  const submittedPromise = author.page.waitForResponse(response => response.url() === app.origin + '/api/tickets' && response.request().method() === 'POST');
  await author.page.locator('#ticket-form button[type="submit"]').click();
  const submitted = await submittedPromise;
  assert.equal(submitted.status(), 201);
  const workId = (await submitted.json()).ticket.id;
  const confirmation = await popupPromise;
  await confirmation.locator('.confirm-ref').waitFor();
  assert.match(await confirmation.locator('.confirm-ref').innerText(), new RegExp(`#${workId}`));
  await confirmation.close();
  assert.deepEqual(await (await api(author, `/tickets/${workId}/attachment`)).body(), jpeg);
  await api(other, `/tickets/${workId}`, {}, 403);
  await api(other, `/tickets/${workId}/comments`, {}, 403);
  await api(other, `/tickets/${workId}/history`, {}, 403);
  await api(other, `/tickets/${workId}/attachment`, {}, 403);
  await api(author, '/users', {}, 403);
  await api(author, `/tickets/${workId}/acknowledge`, { method: 'POST', data: {} }, 403);
  await api(author, `/tickets/${workId}`, { method: 'DELETE', data: { reason: 'Not authorized' } }, 403);
  await api(author, `/tickets/${workId}/comments`, { method: 'POST', data: { body: 'Original comment' } }, 201);
  for (const action of ['acknowledge', 'start', 'complete', 'close', 'reopen']) {
    await api(admin, `/tickets/${workId}/${action}`, { method: 'POST', data: { note: `Verified ${action}` } });
  }
  const completed = app.db.prepare('SELECT * FROM tickets WHERE id=?').get(workId);
  assert.equal(completed.status, 'In Progress');
  assert.equal(completed.assigned_to, adminId);
  assert.ok(completed.created_at && completed.updated_at);
  const history = (await (await api(author, `/tickets/${workId}/history`)).json()).events;
  assert.deepEqual(history.map(event => event.action), ['submit', 'assignment', 'comment', 'acknowledge', 'assignment', 'start', 'complete', 'close', 'reopen']);
  assert.ok(history.every(event => event.created_at));
  // New PDFs and unsupported files remain rejected; historical attachment policy is untouched.
  const multipart = (buffer, name, type) => ({ ...fields, attachment: { name, mimeType: type, buffer } });
  for (const [buffer, name, type, status] of [[pdfFixture(), 'proof.pdf', 'application/pdf', 400], [Buffer.from('bad'), 'proof.svg', 'image/svg+xml', 400], [Buffer.alloc(5 * 1024 * 1024 + 1), 'proof.png', 'image/png', 413]]) {
    await api(author, '/tickets', { method: 'POST', multipart: multipart(buffer, name, type) }, status);
  }
  const pngResult = await api(author, '/tickets', { method: 'POST', multipart: multipart(png, 'proof.png', 'image/png') }, 201);
  const pngId = (await pngResult.json()).ticket.id;
  assert.deepEqual(await (await api(author, `/tickets/${pngId}/attachment`)).body(), png);
  await api(admin, `/tickets/${workId}`, { method: 'DELETE', data: { reason: 'Isolated retained-removal test' } }, 409);
  await api(admin, `/tickets/${workId}`, { method: 'DELETE', data: { confirm: true, reason: 'Isolated retained-removal test' } });
  await api(author, `/tickets/${workId}`, {}, 404);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets WHERE id=?').get(workId).n, 1);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM ticket_comments WHERE ticket_id=?').get(workId).n, 1);
  assert.deepEqual(app.db.prepare('SELECT data FROM ticket_attachments WHERE ticket_id=?').get(workId).data, jpeg);
  // Seventy authenticated API submissions make pagination meaningful without fixture SQL ticket writes.
  for (let batch = 0; batch < 7; batch++) await Promise.all(Array.from({ length: 10 }, (_, j) => api(reader, '/tickets', { method: 'POST', data: { ...fields, title: `Pinned reader ${batch * 10 + j}`, description: 'Reading a ticket. '.repeat(60) } }, 201)));
  // Protect unsaved data in a different view while the reader leaves one ticket open.
  await reader.page.locator('#nav [data-view="submit"]').click();
  await reader.page.locator('#ticket-form [name="title"]').fill('Unsaved protected submission');
  await reader.page.locator('#ticket-form [name="description"]').fill('Do not discard this work');
  await reader.page.locator('#ticket-form [name="attachment"]').setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer: png });
  await reader.page.locator('#nav [data-view="mine"]').click();
  await reader.page.locator('.ticket').first().waitFor();
  const searched = reader.page.waitForResponse(response => response.url().includes('/api/tickets?') && new URL(response.url()).searchParams.get('q') === 'Pinned reader');
  await reader.page.locator('#ticket-search').fill('Pinned reader'); await searched;
  await reader.page.locator('#status-filter').selectOption('New');
  await reader.page.locator('#category-filter').selectOption(fields.category);
  await reader.page.waitForFunction(() => document.querySelector('#ticket-pages').textContent.includes('70 tickets'));
  await reader.page.locator('#ticket-pages button').last().click();
  await reader.page.waitForFunction(() => document.querySelector('#ticket-pages').textContent.includes('Page 2'));
  const card = reader.page.locator('.ticket').nth(1);
  const pinnedId = Number(await card.getAttribute('data-ticket-id'));
  await card.getByRole('button', { name: 'Comments (0)', exact: true }).click();
  await card.locator('.comment-form textarea').fill('Protected unsaved comment');
  await card.getByRole('button', { name: 'History', exact: true }).click();
  await card.locator('.history:not(.hidden)').waitFor();
  await card.scrollIntoViewIfNeeded();
  await reader.page.evaluate(() => scrollBy(0, 100));
  const scroll = await reader.page.evaluate(() => scrollY);
  const label = await reader.page.locator('#ticket-pages').innerText();
  const list = (await (await api(reader, '/tickets?page=2')).json()).tickets;
  const sorted = app.db.prepare('SELECT id FROM tickets WHERE created_by=? ORDER BY id DESC LIMIT 50 OFFSET 50').all(reader.id).map(row => row.id);
  assert.deepEqual(list.map(ticket => ticket.id), sorted);
  const checkReader = async () => {
    assert.equal(stats.navigationRequests, 0);
    for (const actor of actors) assert.equal(await actor.page.evaluate(() => window.readinessMarker), actor.marker);
    assert.equal(await reader.page.locator('#ticket-search').inputValue(), 'Pinned reader');
    assert.equal(await reader.page.locator('#status-filter').inputValue(), 'New');
    assert.equal(await reader.page.locator('#category-filter').inputValue(), fields.category);
    assert.equal(await reader.page.locator('#ticket-pages').innerText(), label);
    assert.equal(await reader.page.locator(`[data-ticket-id="${pinnedId}"] .comment-form textarea`).inputValue(), 'Protected unsaved comment');
    assert.equal(await reader.page.locator('#ticket-form [name="title"]').inputValue(), 'Unsaved protected submission');
    assert.equal(await reader.page.locator('#ticket-form [name="attachment"]').evaluate(input => input.files[0].name), 'draft.png');
    assert.ok(Math.abs(await reader.page.evaluate(() => scrollY) - scroll) < 5);
  };
  const originalDeadlines = new Map(app.db.prepare('SELECT data FROM sessions').all().map(row => JSON.parse(row.data)).filter(data => data.userId).map(data => [data.userId, data.ssoLoginAt]));
  const recover = async actor => {
    // An inconclusive embedded renewal shows sign-in without asserting logout.
    // Both that state and a definite expiry require the real top-level OIDC flow.
    if (!await actor.page.getByRole('button', { name: 'Continue sign-in', exact: true }).isVisible()) return;
    const popupPromise = actor.page.waitForEvent('popup');
    await actor.page.getByRole('button', { name: 'Continue sign-in', exact: true }).click();
    const popup = await popupPromise;
    await popup.waitForEvent('close');
    await actor.page.evaluate(() => refreshSessionRole());
    await actor.page.locator('.session-notice').waitFor({ state: 'hidden' });
    stats.reauthorizations++;
    const session = app.db.prepare('SELECT data FROM sessions').all().map(row => JSON.parse(row.data)).find(data => data.userId === actor.id);
    assert.equal(session.ssoLoginAt, originalDeadlines.get(actor.id));
  };
  recoverSession = async actor => {
    await actor.page.evaluate(() => refreshSessionRole());
    await recover(actor);
    const verified = await actor.context.request.get(app.origin + '/api/auth/me');
    assert.equal(verified.status(), 200, 'reauthentication must succeed before replaying a protected action');
    assert.equal((await verified.json()).user.id, actor.id);
  };
  async function sampleMemory(elapsed) {
    const pages = [];
    for (const actor of actors) {
      await actor.cdp.send('HeapProfiler.collectGarbage');
      const metrics = Object.fromEntries((await actor.cdp.send('Performance.getMetrics')).metrics.map(metric => [metric.name, metric.value]));
      pages.push({ actor: actor.name, heapBytes: metrics.JSHeapUsedSize, nodes: metrics.Nodes, documents: metrics.Documents, listeners: metrics.JSEventListeners });
    }
    const rss = Number(readFileSync(`/proc/${app.serverProcess.pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+)/m)[1]) * 1024;
    stats.memory.push({ elapsedSeconds: elapsed, serverRssBytes: rss, pages });
  }
  const digest = () => createHash('sha256').update(JSON.stringify(['tickets','ticket_comments','ticket_events','ticket_attachments'].map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()))).digest('hex');
  const started = Date.now();
  stats.observationStartedAt = new Date().toISOString();
  stats.phases.push({ phase: 'pinned idle reader and active simultaneous users', elapsedSeconds: 0 });
  let cycle = 0, restarted = false;
  let observedPid = app.serverProcess.pid;
  await sampleMemory(0);
  persist();
  while (Date.now() - started < duration) {
    await new Promise(resolve => setTimeout(resolve, Math.min(duration, 20000)));
    cycle++;
    assert.equal(app.serverProcess.exitCode, null, 'server remains running');
    assert.equal(app.serverProcess.pid, observedPid, 'no unplanned process replacement');
    for (const actor of actors) {
      await actor.page.evaluate(() => refreshSessionRole());
      await recover(actor);
    }
    // The reader is left idle except for DOM assertions and the native 20s timer.
    await checkReader();
    const submissions = await Promise.all([author, other].map(async actor => {
      const key = randomUUID();
      const body = { ...fields, title: `Repeated ${actor.name} ${cycle}` };
      const response = await api(actor, '/tickets', { method: 'POST', headers: { 'Idempotency-Key': key }, data: body }, 201);
      const id = (await response.json()).ticket.id;
      const replay = await api(actor, '/tickets', { method: 'POST', headers: { 'Idempotency-Key': key }, data: body });
      assert.equal((await replay.json()).ticket.id, id);
      return id;
    }));
    stats.repeatedSubmissions += submissions.length;
    if (cycle === 1) {
      // Deterministically cover a token expiring after validation but before a mutation.
      const session = app.db.prepare('SELECT sid,data FROM sessions').all().find(row => JSON.parse(row.data).userId === admin.id);
      const expired = JSON.parse(session.data);
      expired.portal.expiresAt = Date.now() - 1;
      app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(expired), session.sid);
      stats.forcedExpirations = 1;
      await api(admin, `/tickets/${submissions[0]}/acknowledge`, { method: 'POST', data: {} }, 401);
      assert.equal(app.db.prepare('SELECT status FROM tickets WHERE id=?').get(submissions[0]).status, 'New', 'denied request never changes the ticket');
      await recoverSession(admin);
    }
    await api(admin, `/tickets/${submissions[0]}/acknowledge`, { method: 'POST', data: {} });
    await api(author, `/tickets/${submissions[0]}/comments`, { method: 'POST', data: { body: `Cycle ${cycle} comment` } }, 201);
    const dash = await (await api(admin, '/dashboard')).json();
    const dbTotal = app.db.prepare("SELECT count(*) AS n FROM tickets t WHERE NOT EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id=t.id AND e.action='admin_delete')").get().n;
    assert.equal(dash.totals.total, dbTotal);
    // Exercise sidebar, text search, filters, print-independent themes, and dashboard every cycle.
    await admin.page.locator(`#nav [data-view="${cycle % 2 ? 'dashboard' : 'tickets'}"]`).click();
    if (!(cycle % 2)) {
      const result = admin.page.waitForResponse(response => response.url().includes('/api/tickets?') && new URL(response.url()).searchParams.get('q') === `Repeated author ${cycle}`);
      await admin.page.locator('#ticket-search').fill(`Repeated author ${cycle}`); await result;
    }
    await admin.page.getByRole('button', { name: cycle % 2 ? 'Switch to Dark Theme' : 'Switch to Light Theme', exact: true }).click();
    assert.equal(await admin.page.locator('html').getAttribute('data-theme'), cycle % 2 ? 'dark' : 'light');
    // Switch System must expose only granted checked Portal links, never direct URLs.
    if (cycle === 1 || cycle % 6 === 0) {
      const menu = await (await api(admin, '/navigation/systems')).json();
      assert.deepEqual(menu.authorized_systems.map(system => system.id), [6, 1]);
      await api(admin, '/navigation/systems/7/open', {}, 403);
    }
    // An intentional restart preserves all business rows and attached bytes.
    if (!restarted && (duration < 60000 || Date.now() - started >= duration / 2)) {
      const before = digest(); plannedRestart = true;
      await app.stop(); await app.start(settings);
      observedPid = app.serverProcess.pid;
      await Promise.all(actors.map(actor=>actor.page.waitForLoadState('networkidle')));
      plannedRestart = false; restarted = true; stats.plannedRestarts++;
      assert.equal(digest(), before);
      assert.deepEqual(await (await api(author, `/tickets/${pngId}/attachment`)).body(), png);
      await checkReader();
      stats.phases.push({ phase: 'planned backend restart completed without document navigation', elapsedSeconds: (Date.now() - started) / 1000 });
    }
    const elapsed = (Date.now() - started) / 1000;
    if (cycle === 1 || cycle % 3 === 0) await sampleMemory(elapsed);
    stats.samples.push({ elapsedSeconds: elapsed, navigationRequests: stats.navigationRequests, tickets: dbTotal, pinnedTicket: pinnedId });
    persist();
    console.log(`Readiness elapsed=${Math.round(elapsed)}s users=4 navigation=${stats.navigationRequests} repeatedSubmissions=${stats.repeatedSubmissions}`);
  }
  await checkReader();
  await sampleMemory((Date.now() - started) / 1000);
  // Catch substantial retained-memory growth; these finite-run limits do not prove absence of all leaks.
  const first = stats.memory[0], last = stats.memory.at(-1);
  assert.ok(last.pages[0].heapBytes - first.pages[0].heapBytes < 16 * 1024 * 1024, 'idle reader retained heap is bounded');
  assert.ok(last.pages[0].nodes - first.pages[0].nodes < 250, 'idle reader DOM does not accumulate');
  assert.ok(last.serverRssBytes - first.serverRssBytes < 128 * 1024 * 1024, 'server RSS growth stays bounded');
  assert.deepEqual(stats.jsErrors, []);
  assert.deepEqual(stats.consoleErrors, []);
  assert.deepEqual(stats.failedRequests.filter(request => !request.plannedRestart && request.error !== 'net::ERR_ABORTED'), []);
  assert.deepEqual(app.db.pragma('foreign_key_check'), []);
  assert.equal(app.db.pragma('integrity_check', { simple: true }), 'ok');
  stats.elapsedSeconds = (Date.now() - started) / 1000;
  stats.completedAt = new Date().toISOString();
  stats.status = 'passed';
  stats.finalRecords = { tickets: app.db.prepare('SELECT count(*) AS n FROM tickets').get().n, comments: app.db.prepare('SELECT count(*) AS n FROM ticket_comments').get().n, events: app.db.prepare('SELECT count(*) AS n FROM ticket_events').get().n, attachments: app.db.prepare('SELECT count(*) AS n FROM ticket_attachments').get().n };
  persist();
  console.log(JSON.stringify({ elapsedSeconds: stats.elapsedSeconds, users: actors.length, navigationRequests: stats.navigationRequests, reauthorizations: stats.reauthorizations, plannedRestarts: stats.plannedRestarts, repeatedSubmissions: stats.repeatedSubmissions }));
 });
