import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { png } from './attachmentFixtures.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();

test('Development Preview simulator uses the real adapter and views: labeled records, details, filters, pages, statistics, denials and recovery',
  { timeout: 90000, skip: executablePath && existsSync(executablePath) ? false : 'Chromium required' }, async t => {
    const app = await isolatedApp(t, { developmentPreview: true });
    const id = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Preview Test Admin','sim-browser@test.invalid','unused','admin')").run().lastInsertRowid;
    const ticket = app.db.prepare("INSERT INTO tickets(title,description,created_by) VALUES ('Original ticket','Preserve this request',?)").run(id).lastInsertRowid;
    app.db.prepare("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (?,'original.png','image/png',?,?)").run(ticket, png.length, png);
    const tables = ['users', 'tickets', 'ticket_attachments', 'ticket_comments', 'ticket_events'];
    const snapshot = () => Object.fromEntries(tables.map(table => [table, app.db.prepare(`SELECT * FROM ${table}`).all()]));
    const before = snapshot();
    await app.start({ NODE_ENV: 'development', TICKETING_DEV_PREVIEW: '1', TICKETING_DEV_CAPA_SIMULATOR: '1' });
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] }); t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } }); t.after(() => context.close());
    const Cookie = issueFixtureSession(app.db, id, app.secret);
    await context.addCookies([{ name: 'connect.sid', value: Cookie.slice('connect.sid='.length), url: app.origin }]);
    const page = await context.newPage(); const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => requests.push(request));
    const body = page.locator('#information-view');
    const rows = body.locator('.capa-table tbody tr');
    const waitRows = async n => { await body.locator('[data-state="ready"]').waitFor(); assert.equal(await rows.count(), n); };
    const scenario = async (value, state) => {
      await page.locator('#capa-test-scenario').selectOption(value);
      await body.locator(`[data-state="${state}"]`).waitFor();
      assert.match(await body.locator('.capa-test-banner').innerText(), /TEST DATA/);
    };
    await page.goto(app.origin + '/?login=admin&view=capa-register');
    await waitRows(25);
    assert.match(await body.locator('.capa-test-banner').innerText(), /No real OPS endpoint/);
    assert.equal(await rows.first().locator('td').first().innerText(), 'TEST-CAPA-0001');
    assert.match(await rows.first().innerText(), /TEST DATA — Alex \(Operations\)/);
    assert.match(await body.locator('.pagination').innerText(), /60 matching TEST DATA CAPA records/);
    await body.getByRole('button', { name: 'Next', exact: true }).click(); await waitRows(25);
    assert.equal(await rows.first().locator('td').first().innerText(), 'TEST-CAPA-0026');
    await body.getByRole('button', { name: 'Next', exact: true }).click(); await waitRows(10);
    assert.match(await body.locator('.pagination').innerText(), /Page 3 of 3/);
    assert.equal(await body.getByRole('button', { name: 'Next', exact: true }).isDisabled(), true);
    await body.getByRole('button', { name: 'Previous', exact: true }).click(); await waitRows(25);
    await body.locator('[name="q"]').fill('TEST-CAPA-0002');
    await body.getByRole('button', { name: 'Apply filters', exact: true }).click(); await waitRows(1);
    await body.getByRole('button', { name: 'View report', exact: true }).click();
    await body.locator('.capa-report').waitFor();
    assert.match(await body.locator('.capa-report').innerText(), /TEST DATA — Next simulated shutdown/);
    assert.match(await body.locator('.capa-report').innerText(), /TEST DATA — Sam \(Quality\)/);
    assert.match(await body.locator('.capa-report').innerText(), /TEST DATA — Review the demonstration procedure/);
    assert.equal(await body.locator('textarea, input:visible').count(), 0, 'report details remain read-only');
    await body.getByRole('button', { name: 'Back to CAPA Register', exact: true }).click(); await waitRows(1);
    await body.getByRole('button', { name: 'Clear filters', exact: true }).click(); await waitRows(25);
    await body.locator('[name="status"]').selectOption('Closed');
    await body.getByRole('button', { name: 'Apply filters', exact: true }).click(); await waitRows(20);
    assert.ok((await rows.locator('td:nth-child(6)').allTextContents()).every(status => status === 'Closed'));
    await body.getByRole('button', { name: 'Clear filters', exact: true }).click(); await waitRows(25);
    await body.locator('[name="issuedTo"]').fill('TEST DATA — Sam (Quality)');
    await body.locator('[name="capaType"]').fill('TEST DATA — Process Review');
    await body.getByRole('button', { name: 'Apply filters', exact: true }).click(); await waitRows(25);
    assert.match(await body.locator('.pagination').innerText(), /30 matching/);
    await body.getByRole('button', { name: 'Clear filters', exact: true }).click(); await waitRows(25);
    await body.locator('[name="dateIssuedFrom"]').fill('2026-01-03');
    await body.locator('[name="dateIssuedTo"]').fill('2026-01-03');
    await body.getByRole('button', { name: 'Apply filters', exact: true }).click(); await waitRows(1);
    assert.equal(await rows.first().locator('td').first().innerText(), 'TEST-CAPA-0003');
    await body.getByRole('button', { name: 'Clear filters', exact: true }).click(); await waitRows(25);
    await body.locator('[name="q"]').fill('%_');
    await body.getByRole('button', { name: 'Apply filters', exact: true }).click();
    await body.locator('[data-state="empty"]').waitFor(); assert.equal(await rows.count(), 0);
    assert.doesNotMatch(await body.locator('.pagination').innerText(), /Page 1 of 0/);
    await page.locator('[data-view="capa-dashboard"]').click();
    await body.locator('[data-state="ready"]').waitFor();
    assert.deepEqual(await body.locator('.kpi-value').allTextContents(), ['60', '40', '20']);
    mkdirSync('generated-artifacts/capa-phase2-5', { recursive: true });
    await page.screenshot({ path: 'generated-artifacts/capa-phase2-5/TEST-DATA-dashboard.png', fullPage: true });
    for (const [value, state] of [['empty', 'empty'], ['unauthenticated', 'unauthorized'], ['forbidden', 'unauthorized'], ['unavailable', 'connection-error'], ['retry', 'ready'], ['normal', 'ready']]) {
      await scenario(value, state);
      if (['unauthenticated', 'forbidden', 'unavailable'].includes(value)) {
        assert.equal(await body.locator('.kpi-value').count(), 0);
        assert.match(await body.locator('.capa-state').innerText(), /simulated test response/);
      }
      if (value === 'empty') assert.deepEqual(await body.locator('.kpi-value').allTextContents(), ['0', '0', '0']);
      if (['retry', 'normal'].includes(value)) assert.deepEqual(await body.locator('.kpi-value').allTextContents(), ['60', '40', '20']);
      assert.equal(await page.evaluate(() => TicketContinuity.paused), false);
      assert.equal((await context.request.get(app.origin + '/api/auth/me')).status(), 200);
    }
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: 'Switch to Dark Theme', exact: true }).click();
      for (const width of [1440, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${theme}/${width} overflow`);
        assert.equal(await body.locator('.capa-test-banner').isVisible(), true);
      }
    }
    await page.screenshot({ path: 'generated-artifacts/capa-phase2-5/TEST-DATA-mobile-dark.png', fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-view="tickets"]').click();
    await page.locator(`[data-ticket-id="${ticket}"]`).waitFor();
    assert.deepEqual(await (await context.request.get(`${app.origin}/api/tickets/${ticket}/attachment`)).body(), png);
    await page.locator('[data-view="capa-submit"]').click(); await body.locator('[data-state="not-connected"]').waitFor();assert.match(await body.innerText(), /CAPA submission unavailable/);
    assert.equal(await body.locator('form, textarea, input').count(), 0);
    assert.ok(requests.every(request => new URL(request.url()).origin === app.origin), 'browser never contacts OPS or an external host');
    assert.ok(requests.filter(request => request.url().includes('/api/capa/')).every(request => request.method() === 'GET' && !request.headers().authorization));
    assert.equal(await page.evaluate(() => Object.values(localStorage).some(value => /TEST-CAPA-|simulated equipment/.test(value))), false);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(errors, []);
  });
