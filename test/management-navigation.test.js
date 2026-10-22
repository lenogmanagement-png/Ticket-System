import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();

test('Management navigation preserves drafts and records, supports keyboard expansion, bookmarks and unavailable storage',
  { timeout: 60000, skip: executablePath && existsSync(executablePath) ? false : 'Chromium required' }, async t => {
    const app = await isolatedApp(t);
    const id = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Phase One Admin','phase1@test.invalid','unused','admin')").run().lastInsertRowid;
    const ticket = app.db.prepare("INSERT INTO tickets(title,description,created_by,status) VALUES ('Preserved ticket','Original details',?,'Closed')").run(id).lastInsertRowid;
    app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id,note) VALUES (?,'close','Closed',?,'Original history')").run(ticket, id);
    app.db.prepare("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES (?,?,'Original comment')").run(ticket, id);
    const tables = ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'sso_identities', 'submission_receipts'];
    const snapshot = () => Object.fromEntries(tables.map(table => [table, app.db.prepare(`SELECT * FROM ${table}`).all()]));
    const original = snapshot();
    await app.start();
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => context.close());
    const cookie = issueFixtureSession(app.db, id, app.secret);
    await context.addCookies([{ name: 'connect.sid', value: cookie.slice('connect.sid='.length), url: app.origin }]);
    const page = await context.newPage();
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => requests.push({ path: new URL(request.url()).pathname, method: request.method() }));
    await page.goto(`${app.origin}/?view=submit`);
    await page.locator('#submit-view:not(.hidden)').waitFor();
    await page.locator('[name="title"]').fill('Keep my draft');
    await page.locator('[name="description"]').fill('Draft remains when navigating between modules.');
    const capa = page.locator('[data-module="capa"]');
    await capa.locator('summary').focus();
    await page.keyboard.press('Enter');
    assert.equal(await capa.evaluate(node => node.open), true);
    await page.locator('[data-view="capa-register"]').click();
    assert.equal(await page.locator('#page-heading').textContent(), 'CAPA Register');
    assert.equal(await page.locator('[aria-current="page"]').count(), 1);
    await page.locator('[data-state="not-connected"]').waitFor();
    assert.match(await page.locator('#information-view').innerText(), /CAPA awaiting activation/);
    await page.locator('[data-view="main"]').click();
    await page.locator('#information-view .module-overview').first().waitFor();
    assert.equal(await page.locator('#information-view .module-overview').count(), 3);
    mkdirSync('generated-artifacts/management-phase1', { recursive: true });
    await page.screenshot({ path: 'generated-artifacts/management-phase1/main-dashboard.png', fullPage: true });
    await page.locator('[data-view="submit"]').click();
    assert.equal(await page.locator('[name="title"]').inputValue(), 'Keep my draft');
    assert.equal(await page.locator('[name="description"]').inputValue(), 'Draft remains when navigating between modules.');
    // A closed, inactive module keeps its expansion preference across reloads.
    await capa.locator('summary').click();
    await page.waitForFunction(() => localStorage.getItem('lenog-module-capa-expanded') === 'false');
    await page.reload();
    await page.locator('#submit-view:not(.hidden)').waitFor();
    assert.equal(await capa.evaluate(node => node.open), false);
    // Direct bookmarks expand the active module even when it was saved closed.
    await page.goto(`${app.origin}/?view=capa-register`);
    await page.locator('#information-view:not(.hidden)').waitFor();
    assert.equal(await capa.evaluate(node => node.open), true);
    assert.equal(await page.locator('[data-view="capa-register"]').getAttribute('aria-current'), 'page');
    await page.screenshot({ path: 'generated-artifacts/management-phase1/capa-coming-soon.png', fullPage: true });
    await page.getByRole('button', { name: 'Switch to Dark Theme', exact: true }).click();
    await page.screenshot({ path: 'generated-artifacts/management-phase1/capa-dark.png', fullPage: true });
    // Optional browser storage cannot break the shell or module pages.
    await context.addInitScript(() => {
      Storage.prototype.getItem = Storage.prototype.setItem = () => { throw new Error('Storage unavailable'); };
    });
    await page.goto(`${app.origin}/?view=uauc-submit`);
    await page.locator('#information-view:not(.hidden)').waitFor();
    assert.equal(await page.locator('#page-heading').textContent(), 'Submit Observation');
    assert.equal(await page.locator('[data-module="uauc"]').evaluate(node => node.open), true);
    await page.locator('[data-view="main"]').click();
    await page.getByRole('button', { name: 'Open Ticket Dashboard', exact: true }).click();
    await page.locator('#dashboard-view:not(.hidden)').waitFor();
    assert.equal(await page.locator('[data-view="dashboard"]').getAttribute('aria-current'), 'page');
    assert.ok(requests.filter(request => /\/api\/(?:capa|uauc)/.test(request.path))
      .every(request => ['/api/capa/config', '/api/capa/reports'].includes(request.path) && request.method === 'GET'));
    assert.deepEqual(requests.filter(request => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)), []);
    assert.deepEqual(snapshot(), original);
    assert.deepEqual(errors, []);
  });
