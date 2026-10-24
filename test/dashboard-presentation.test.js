import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App } from './capaV2Fixture.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
test('dashboard presentation preserves scoped statistics, register filters, reset, exports and unavailable states',
  { timeout: 90000, skip: !executablePath }, async t => {
  const app = await capaV2App(t);
  for (const [index, status] of ['New', 'In Progress', 'Done', 'Closed'].entries()) {
    app.db.prepare('INSERT INTO tickets(title,description,category,priority,department,created_by,status) VALUES (?,?,?,?,?,?,?)')
      .run(`Dashboard fixture ${index}`, 'Preserved fixture', 'Improvement Opportunity', 'Medium', 'HR', app.users.owner.id, status);
  }
  app.db.prepare('INSERT INTO capa_v2_records(capa_no,title,description,capa_type,department,date_issued,due_date,status,created_by) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('CAPA-V2-000001', 'Existing draft', 'Preserved fixture', 'Corrective', 'HR', '2026-10-01', '2026-11-01', 'Draft', app.users.owner.id);
  const records = () => JSON.stringify({
    tickets: app.db.prepare('SELECT * FROM tickets ORDER BY id').all(),
    capa: app.db.prepare('SELECT * FROM capa_v2_records ORDER BY id').all(),
  });
  const before = records();
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] }); t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: 'connect.sid', value: app.users.admin.cookie.slice('connect.sid='.length), url: app.origin }]);
  const page = await context.newPage(), errors = [], mutations = [], unknownFailures = [];
  page.on('pageerror', error => errors.push(error.message));
  // Existing CAPA activity renews sessions; dashboard presentation must never write records.
  page.on('request', request => { if (['POST','PUT','PATCH','DELETE'].includes(request.method()) && new URL(request.url()).pathname !== '/api/auth/activity') mutations.push(request.url()); });
  page.on('response', response => { if (response.status() >= 400 && !response.url().endsWith('/favicon.ico') && !response.url().includes('/api/capa/dashboard')) unknownFailures.push(response.url()); });
  await page.goto(`${app.origin}/?login=admin&view=dashboard`);
  await page.locator('#completed-log tbody tr').first().waitFor();
  const totals = await page.locator('#kpis .kpi-value').allTextContents();
  assert.deepEqual(totals.slice(0,4), ['4','2','0','0']);
  assert.equal(await page.locator('#dashboard-view .dashboard-data-state').textContent(), 'Live data');
  assert.equal(await page.locator('#export-completed').getAttribute('href'), '/api/tickets/export.csv');
  assert.equal((await context.request.get(app.origin + '/api/tickets/export.csv')).status(), 200);
  const filtered = async (action, count) => {
    const response = page.waitForResponse(r => r.url().includes('/api/dashboard?') && r.status() === 200);
    await action(); await response;
    await page.waitForFunction(count => document.querySelectorAll('#completed-log tbody tr').length === count, count);
    assert.deepEqual(await page.locator('#kpis .kpi-value').allTextContents(), totals);
  };
  await filtered(() => page.locator('#log-filter [data-filter="open"]').click(), 2);
  await filtered(() => page.locator('#log-search').fill('Dashboard fixture 0'), 1);
  await filtered(() => page.locator('#register-reset').click(), 4);
  assert.equal(await page.locator('#log-search').inputValue(), '');
  assert.equal(await page.locator('#log-filter .active').getAttribute('data-filter'), 'all');
  assert.equal(await page.locator('#weekly-chart svg').count(), 1);
  assert.equal(await page.locator('#ticket-status-chart .status-legend-item').count(), 5);
  for (const view of ['dashboard','capa-dashboard','uauc-dashboard']) {
    await page.goto(`${app.origin}/?login=admin&view=${view}`);
    const panel = page.locator(view === 'dashboard' ? '#dashboard-view' : '#information-view');
    if (view === 'capa-dashboard') {
      await panel.locator('.capa-kpis').waitFor();
      assert.deepEqual(await panel.locator('.kpi-value').allTextContents(), ['1','1','0','0','0','0','0']);
    }
    if (view === 'uauc-dashboard') {
      assert.equal(await panel.locator('.dashboard-data-state').textContent(), 'Not connected');
      assert.equal(await panel.locator('.kpi, .chart, .filters, form').count(), 0);
      assert.match(await panel.innerText(), /Coming Soon/);
    }
    for (const theme of ['light','dark']) {
      if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#theme-toggle').click();
      for (const width of [1440,900,390,320]) {
        await page.setViewportSize({ width, height: 1000 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${view}/${theme}/${width}`);
        assert.equal(await panel.locator('.dashboard-date').isVisible(), true);
        const title = await panel.locator('h1').boundingBox(), date = await panel.locator('.dashboard-date').boundingBox();
        assert.ok(title.y + title.height <= date.y || title.x + title.width <= date.x || date.y + date.height <= title.y, 'title and date do not overlap');
      }
    }
  }
  await page.goto(`${app.origin}/?login=admin&view=capa-dashboard`); await page.locator('.capa-kpis').waitFor();
  await page.route('**/api/capa/dashboard', route => route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } }));
  await page.getByRole('button', { name: 'Refresh CAPA', exact: true }).click();
  await page.locator('[data-state="connection-error"]').waitFor();
  assert.equal(await page.locator('#information-view .dashboard-data-state').textContent(), 'Data unavailable');
  assert.equal(await page.locator('#information-view .kpi').count(), 0);
  await page.unroute('**/api/capa/dashboard');
  await page.goto(`${app.origin}/?login=admin&view=capa-register`); await page.locator('.capa-table').waitFor();
  assert.equal(await page.locator('#information-view').evaluate(node => node.classList.contains('dashboard-page')), false);
  assert.equal(records(), before);
  assert.deepEqual(errors, []); assert.deepEqual(mutations, []); assert.deepEqual(unknownFailures, []);
});
