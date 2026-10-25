import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();

test('CAPA background updates and navigation preserve controls, reading position, drafts and session security',
  { timeout: 90000, skip: executablePath ? false : 'Chromium required' }, async t => {
    let context,page;
    // Drain intercepted background reads before the fixture stops its server.
    t.after(async()=>{if(page)await page.unrouteAll({behavior:'ignoreErrors'});await context?.close();});
    const app = await isolatedApp(t, { developmentPreview: true });
    const id = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Continuity Admin','capa-continuity@test.invalid','unused','admin')").run().lastInsertRowid;
    await app.start({ NODE_ENV: 'development', TICKETING_DEV_PREVIEW: '1', TICKETING_DEV_CAPA_SIMULATOR: '1' });
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    const cookie = issueFixtureSession(app.db, id, app.secret);
    await context.addCookies([{ name: 'connect.sid', value: cookie.slice('connect.sid='.length), url: app.origin }]);
    page = await context.newPage();
    const errors = []; let documents = 0, polls = 0;
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(app.origin + '/?login=admin&view=capa-register');
    page.on('request', request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++;
      if (request.url().includes('/api/capa/')) polls++;
    });
    const body = page.locator('#information-view');
    const ready = () => body.locator('[data-state="ready"]').waitFor();
    const q = body.locator('[name="q"]');
    const status = body.locator('[name="status"]');
    await ready();
    await q.fill('TEST-CAPA-0001');
    await body.getByRole('button', { name: 'Apply filters', exact: true }).click(); await ready();
    assert.equal(await body.locator('tbody tr').count(), 1);
    assert.equal(await body.locator('tbody td').first().innerText(), 'TEST-CAPA-0001');
    await body.getByRole('button', { name: 'Clear filters', exact: true }).click(); await ready();
    await status.selectOption('Open');
    await body.getByRole('button', { name: 'Apply filters', exact: true }).click(); await ready();
    await body.getByRole('button', { name: 'Next', exact: true }).click(); await ready();
    assert.equal(await body.locator('tbody tr').count(), 15);
    // Unapplied search text must remain independent from the active query.
    await q.fill('Unapplied search draft');
    await page.evaluate(() => {
      window.capaMarker = crypto.randomUUID();
      window.capaRow = document.querySelector('.capa-table tbody tr');
      window.capaLoadingStates = [];
      new MutationObserver(records => records.forEach(record => {
        if (record.target.dataset.state === 'loading') window.capaLoadingStates.push('loading');
      })).observe(document.querySelector('#information-view [data-state]'), { attributes: true, attributeFilter: ['data-state'] });
      window.scrollTo(0, 650);
      document.querySelector('.table-wrap').scrollLeft = 90;
    });
    const marker = await page.evaluate(() => window.capaMarker);
    const scroll = await page.evaluate(() => scrollY);
    const tableScroll = await body.locator('.table-wrap').evaluate(node => node.scrollLeft);
    assert.ok(tableScroll > 0, 'exercise a horizontally scrolled CAPA table');
    const pageLabel = await body.locator('.pagination').innerText();
    const poll = async () => {
      const response = page.waitForResponse(response => response.url().includes('/api/capa/'));
      await page.evaluate(() => refreshCurrentView());
      await response;
      await page.waitForFunction(() => document.querySelector('#information-view [data-state]')?.getAttribute('aria-busy') === 'false');
    };
    await poll();
    assert.equal(await page.evaluate(() => window.capaRow === document.querySelector('.capa-table tbody tr')), true, 'unchanged response retains result DOM');
    assert.deepEqual(await page.evaluate(() => window.capaLoadingStates), []);
    assert.equal(await q.inputValue(), 'Unapplied search draft');
    assert.equal(await status.inputValue(), 'Open');
    assert.equal(await body.locator('.pagination').innerText(), pageLabel);
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - scroll) < 5);

    // A real content change is still committed, without a loading flash or scroll reset.
    let changed = true;
    await page.route('**/api/capa/reports?*', async route => {
      const response = await route.fetch(); const json = await response.json();
      if (changed) json.data[0].issuedBy = 'TEST DATA — Updated reviewer';
      await route.fulfill({ response, json });
    });
    await poll();
    await body.getByText('TEST DATA — Updated reviewer', { exact: true }).waitFor();
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - scroll) < 5);
    assert.equal(await body.locator('.table-wrap').evaluate(node => node.scrollLeft), tableScroll);
    assert.equal(await q.inputValue(), 'Unapplied search draft');
    changed = false;
    await page.locator('[data-view="capa-dashboard"]').click(); await ready();
    assert.deepEqual(await body.locator('.kpi-value').allTextContents(), ['60', '40', '20']);
    await page.locator('[data-view="capa-register"]').click(); await ready();
    assert.equal(await q.inputValue(), 'Unapplied search draft');
    assert.equal(await status.inputValue(), 'Open');
    assert.equal(await body.locator('.pagination').innerText(), pageLabel);
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - scroll) < 5);
    assert.equal(await body.locator('.table-wrap').evaluate(node => node.scrollLeft), tableScroll);

    // Ticket submission fields and attachments remain mounted across CAPA navigation.
    await page.locator('[data-view="submit"]').click();
    await page.locator('#ticket-form [name="title"]').fill('Unsaved CAPA continuity draft');
    await page.locator('#ticket-form [name="attachment"]').setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer: Buffer.from('draft') });
    await page.locator('[data-view="capa-register"]').click(); await ready();
    assert.equal(await q.inputValue(), 'Unapplied search draft');
    assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(), 'Unsaved CAPA continuity draft');
    assert.equal(await page.locator('#ticket-form [name="attachment"]').evaluate(input => input.files[0].name), 'draft.png');

    // Expiry must still hide protected data and pause requests; recovery keeps controls.
    await page.evaluate(() => window.scrollTo(0, 650));
    const expiryScroll = await page.evaluate(() => scrollY);
    let expired = true;
    await page.route('**/api/auth/me', route => expired
      ? route.fulfill({ status: 401, json: { error: 'Session expired' } }) : route.continue());
    await page.evaluate(() => refreshCurrentView());
    await page.locator('.session-notice:not(.hidden)').waitFor();
    assert.equal(await page.evaluate(() => TicketContinuity.paused), true);
    assert.equal(await body.locator('tbody tr').count(), 0);
    assert.equal(await q.inputValue(), 'Unapplied search draft');
    const stoppedAt = polls;
    await page.evaluate(() => CapaViews.refresh());
    assert.equal(polls, stoppedAt);
    expired = false;
    await poll(); await ready();
    assert.equal(await page.evaluate(() => TicketContinuity.paused), false);
    assert.equal(await q.inputValue(), 'Unapplied search draft');
    assert.equal(await body.locator('.pagination').innerText(), pageLabel);
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - expiryScroll) < 5);
    assert.equal(await page.evaluate(() => window.capaMarker), marker);
    assert.equal(documents, 0);
    assert.deepEqual(errors, []);
  });
