import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { fixture } from './capaFixtures.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();

test('CAPA browser: disconnected, loading, empty, unauthorized, failure, safe reports, filters, stale responses and themes',
  { timeout: 90000, skip: executablePath && existsSync(executablePath) ? false : 'Chromium required' }, async t => {
    const app = await isolatedApp(t);
    const id = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('CAPA Browser','capa-browser@test.invalid','unused','user')").run().lastInsertRowid;
    const ticket = app.db.prepare("INSERT INTO tickets(title,description,created_by) VALUES ('Original request','Preserved ticket',?)").run(id).lastInsertRowid;
    const original = app.db.prepare('SELECT * FROM tickets').all();
    await app.start();
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] }); t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } }); t.after(() => context.close());
    const cookie = issueFixtureSession(app.db, id, app.secret);
    await context.addCookies([{ name: 'connect.sid', value: cookie.slice('connect.sid='.length), url: app.origin }]);
    const page = await context.newPage(); const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.url().includes('/api/capa/')) requests.push(request); });
    await page.goto(`${app.origin}/?view=capa-register`);
    await page.locator('[data-state="not-connected"]').waitFor();
    const pendingMessage = async () => {
      assert.equal(await page.locator('.capa-state h2').innerText(), 'CAPA awaiting activation');
      assert.equal(await page.locator('.capa-state p').innerText(), 'Standalone LENOG CAPA is awaiting approved Production commissioning.');
      assert.equal(await page.locator('#information-view .kpi-value, #information-view tbody tr, .capa-test-banner').count(), 0);
    };
    for (const view of ['capa-dashboard', 'capa-register']) {
      await page.locator(`[data-view="${view}"]`).click();
      await page.locator('[data-state="not-connected"]').waitFor();
      await pendingMessage();
      // A failed Management session poll must not relabel a known disabled integration.
      await page.route('**/api/auth/me', route => route.fulfill({ status: 503, json: { error: 'Session verification unavailable' } }));
      await page.evaluate(() => refreshSessionRole());
      await pendingMessage();
      await page.unroute('**/api/auth/me');
    }
    assert.equal(await page.locator('#information-view .kpi-value, #information-view tbody tr').count(), 0);
    mkdirSync('generated-artifacts/capa-phase2-3', { recursive: true });
    await page.screenshot({ path: 'generated-artifacts/capa-phase2-3/register-disconnected.png', fullPage: true });
    let mode = 'empty', pending = null;
    const captured = [];
    await page.route('**/api/capa/**', async route => {
      const url = new URL(route.request().url()); captured.push(url);
      if (mode === 'pending') {
        pending = async () => { try { await route.fulfill({ json: fixture('list-response') }); } catch { /* Navigation may have aborted the fixture request. */ } };
        return;
      }
      if (mode === 'unauthorized') return route.fulfill({ status: 403, json: { code: 'CAPA_FORBIDDEN', error: 'OPS denied access.' } });
      if (mode === 'expired') return route.fulfill({ status: 403, json: { code: 'CAPA_OPS_AUTH_REQUIRED', error: 'OPS authorization expired.' } });
      if (mode === 'badrequest') return route.fulfill({ status: 400, json: { code: 'CAPA_INVALID_QUERY', error: 'Invalid date range' } });
      if (mode === 'failure') return route.fulfill({ status: 503, json: { code: 'CAPA_CONNECTION_ERROR', error: 'Unavailable' } });
      if (url.pathname.endsWith('/dashboard')) return route.fulfill({ json: {
        counts: mode === 'empty' ? { total: 0, open: 0, closed: 0 } : { total: 12, open: 8, closed: 4 },
        consistency: 'separate_ops_snapshots', source: 'OPS', retrievedAt: new Date().toISOString(),
      } });
      const body = fixture(url.pathname.endsWith('/42') ? 'detail-response' : mode === 'empty' ? 'empty-list-response' : 'list-response');
      if (!Array.isArray(body.data)) {
        body.data.nonconformityDescription = '<img src=x onerror="window.capaInjected=true">';
        body.data.correctiveActions = [null, 'Legacy action', { action: '<script>bad()</script>', byWhom: 'Recorded name', byDate: 'Next shutdown' }];
        body.data.preventiveActions = { legacy: true };
      }
      return route.fulfill({ json: body });
    });
    await page.getByRole('button', { name: 'Refresh CAPA', exact: true }).click();
    await page.locator('[data-state="empty"]').waitFor();
    assert.match(await page.locator('#information-view').innerText(), /No CAPA records match/);
    assert.equal(await page.locator('#information-view tbody tr').count(), 0);
    mode = 'pending';
    await page.getByRole('button', { name: 'Refresh CAPA', exact: true }).click();
    await page.locator('[data-state="loading"]').waitFor();
    assert.equal(await page.locator('#information-view .kpi-value').count(), 0);
    await page.waitForFunction(() => document.querySelector('[data-state="loading"]') !== null);
    // Wait until the intercepted request has reached its fixture handler.
    await new Promise(resolve => { const check = () => pending ? resolve() : setTimeout(check, 10); check(); });
    mode = 'ready'; await pending(); pending = null;
    await page.locator('[data-state="ready"] tbody tr').waitFor();
    assert.equal(await page.locator('tbody tr td').first().textContent(), '007');
    await page.locator('.capa-filters [name="q"]').fill('Literal %_ search');
    await page.locator('.capa-filters [name="status"]').selectOption('Open');
    await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
    await page.locator('[data-state="ready"] tbody tr').waitFor();
    assert.equal(captured.at(-1).searchParams.get('q'), 'Literal %_ search');
    assert.equal(captured.at(-1).searchParams.get('status'), 'Open');
    mode = 'badrequest';
    await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
    await page.locator('[data-state="connection-error"]').waitFor();
    assert.equal(await page.locator('.capa-filters').isVisible(), true, 'invalid filters can be corrected without leaving the page');
    mode = 'ready';
    await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
    await page.locator('[data-state="ready"] tbody tr').waitFor();
    await page.getByRole('button', { name: 'View report', exact: true }).click();
    await page.locator('.capa-report').waitFor();
    assert.match(await page.locator('.capa-report').innerText(), /Next shutdown/);
    assert.match(await page.locator('.capa-report').innerText(), /legacy format/);
    assert.equal(await page.locator('.capa-report img, .capa-report script').count(), 0);
    assert.equal(await page.evaluate(() => window.capaInjected), undefined);
    await page.getByRole('button', { name: 'Back to CAPA Register', exact: true }).click();
    await page.locator('tbody tr').waitFor();
    await page.locator('[data-view="capa-dashboard"]').click();
    await page.locator('[data-state="ready"] .kpi-value').first().waitFor();
    assert.deepEqual(await page.locator('#information-view .kpi-value').allTextContents(), ['12', '8', '4']);
    assert.match(await page.locator('#information-view').innerText(), /Counts reflect the CAPA records available to your account/);
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: 'Switch to Dark Theme', exact: true }).click();
      for (const width of [1440, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      }
    }
    await page.screenshot({ path: 'generated-artifacts/capa-phase2-3/dashboard-fixture-mobile-dark.png', fullPage: true });
    mode = 'empty'; await page.getByRole('button', { name: 'Refresh CAPA', exact: true }).click();
    await page.locator('[data-state="empty"]').waitFor();
    assert.deepEqual(await page.locator('#information-view .kpi-value').allTextContents(), ['0', '0', '0']);
    for (mode of ['unauthorized', 'expired', 'failure']) {
      await page.getByRole('button', { name: 'Refresh CAPA', exact: true }).click();
      await page.locator(`[data-state="${mode === 'failure' ? 'connection-error' : 'unauthorized'}"]`).waitFor();
      assert.equal(await page.locator('#information-view .kpi-value').count(), 0, 'no previous counts survive a denial/failure');
      assert.equal(await page.evaluate(() => TicketContinuity.paused), false, 'OPS denial must not expire Ticketing authentication');
      if (mode !== 'failure') {
        assert.equal(await page.locator('.capa-state h2').innerText(), 'CAPA Access Unavailable');
        await page.evaluate(() => CapaViews.suspend());
        assert.equal(await page.locator('.capa-state p').innerText(), 'Your session could not be verified. Sign in with your authorized account to continue.');
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    mode = 'pending'; pending = null;
    await page.getByRole('button', { name: 'Refresh CAPA', exact: true }).click();
    await page.locator('[data-state="loading"]').waitFor();
    await new Promise(resolve => { const check = () => pending ? resolve() : setTimeout(check, 10); check(); });
    await page.locator('[data-view="mine"]').click();
    await page.locator(`[data-ticket-id="${ticket}"]`).waitFor();
    await pending();
    assert.equal(await page.locator('#list-view').isVisible(), true);
    assert.equal(await page.locator('#information-view .kpi-value, #information-view tbody tr').count(), 0);
    assert.ok(requests.every(request => new URL(request.url()).origin === app.origin && request.method() === 'GET' && !request.headers().authorization));
    assert.deepEqual(app.db.prepare('SELECT * FROM tickets').all(), original);
    assert.equal(await page.evaluate(() => Object.values(localStorage).some(value => value.includes('Synthetic Owner'))), false);
    assert.deepEqual(errors, []);
  });
