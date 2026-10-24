import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { capaV2App } from './capaV2Fixture.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
const snapshot = app => JSON.stringify(['tickets','ticket_events','ticket_comments','ticket_attachments'].map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));

test('priority distribution uses full permitted scope, sits inside Urgent Tickets, fits both themes and preserves records', { timeout: 90000, skip: !executablePath }, async t => {
  const app = await capaV2App(t);
  const add = app.db.prepare('INSERT INTO tickets(title,description,created_by,status,priority) VALUES(?,?,?,?,?)');
  for (const [priority, count] of [['High',3],['Medium',2],['Low',1]]) {
    for (let i = 0; i < count; i++) add.run(`${priority} fixture ${i}`, 'Priority fixture', app.users.owner.id, i ? 'Closed' : 'New', priority);
  }
  add.run('Other owner', 'Restricted fixture', app.users.outsider.id, 'New', 'Low');
  const removed = add.run('Removed', 'Retained fixture', app.users.owner.id, 'New', 'High').lastInsertRowid;
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(?,'admin_delete','New',?)").run(removed, app.users.admin.id);
  const before = snapshot(app);
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] }); t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.addCookies([{ name:'connect.sid', value:app.users.owner.cookie.slice('connect.sid='.length), url:app.origin }]);
  const data = await (await context.request.get(app.origin + '/api/dashboard')).json();
  assert.equal(data.totals.total,6);
  assert.deepEqual(Object.fromEntries(data.byPriority.map(row => [row.priority,row.count])), {High:3,Medium:2,Low:1});
  const admin = await (await fetch(app.origin + '/api/dashboard', { headers: { Cookie: app.users.admin.cookie } })).json();
  assert.equal(admin.byPriority.find(row => row.priority === 'Low').count,2);
  const page = await context.newPage(), errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (['POST','PUT','PATCH','DELETE'].includes(request.method()) && !request.url().endsWith('/api/auth/activity')) writes.push(request.url()); });
  await page.goto(app.origin + '/?login=admin&view=dashboard');
  const section = page.locator('#ticket-priority-section'), chart = section.locator('#ticket-priority-chart');
  await chart.locator('.status-donut').waitFor();
  assert.equal(await section.evaluate(node => node.closest('.card').id),'urgent-tickets-card');
  assert.equal(await page.locator('#dashboard-view .dash-grid > .card').count(),4);
  assert.equal(await chart.locator('.status-total').textContent(),'6');
  assert.deepEqual(await chart.locator('.status-legend-value').allTextContents(),['3 · 50.0%','2 · 33.3%','1 · 16.7%']);
  assert.deepEqual(await chart.locator('.status-swatch').evaluateAll(nodes => nodes.map(node => node.style.getPropertyValue('--ticket-status-color'))),['#dc4545','#d69a16','#17b89e']);
  await chart.locator('.status-segment').first().focus();
  assert.equal(await page.locator('#tooltip').innerText(),'High: 3 tickets (50.0%)');
  await page.keyboard.press('Escape');
  const response = page.waitForResponse(r => r.url().includes('/api/dashboard?') && new URL(r.url()).searchParams.get('register_filter') === 'open');
  await page.locator('#log-filter [data-filter="open"]').click(); await response;
  assert.equal(await chart.locator('.status-total').textContent(),'6');
  mkdirSync('generated-artifacts/priority-chart', { recursive: true });
  for (const theme of ['light','dark']) {
    if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#theme-toggle').click();
    for (const width of [1440,900,390,320]) {
      await page.setViewportSize({ width, height:1100 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
      assert.equal(await section.evaluate(node => node.scrollWidth <= node.clientWidth),true);
      const donut = await chart.locator('svg').boundingBox(), legend = await chart.locator('ul').boundingBox();
      assert.ok(donut.x + donut.width <= legend.x, 'legend stays beside donut');
      assert.ok(donut.height <= 140, 'donut stays compact');
      if (width === 1440 || width === 320) await page.locator('#urgent-tickets-card').screenshot({ path:`generated-artifacts/priority-chart/urgent-priority-${theme}-${width}.png` });
    }
  }
  await page.route('**/api/dashboard?*', route => route.fulfill({ status:503, json:{error:'Fixture unavailable'} }));
  await page.locator('#dash-refresh').click(); await chart.locator('.priority-unavailable').waitFor();
  assert.equal(await chart.locator('svg').count(),0,'failed refresh clears stale priority counts');
  await page.unroute('**/api/dashboard?*');
  await page.locator('#dash-refresh').click(); await chart.locator('.status-donut').waitFor();
  assert.equal(await chart.locator('.status-total').textContent(),'6');
  assert.equal(snapshot(app),before); assert.deepEqual(writes,[]); assert.deepEqual(errors,[]);
});

test('priority donut handles empty and single-priority scopes without invalid percentages', {timeout:60000,skip:!executablePath}, async t => {
  const app = await capaV2App(t), browser = await chromium.launch({ executablePath, headless:true, args:['--no-sandbox'] }); t.after(() => browser.close());
  const context = await browser.newContext(); await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page = await context.newPage(); await page.goto(app.origin + '/?login=admin&view=dashboard');
  const chart = page.locator('#ticket-priority-chart'); await chart.locator('.status-donut').waitFor();
  assert.equal(await chart.locator('.status-total').textContent(),'0');
  assert.deepEqual(await chart.locator('.status-legend-value').allTextContents(),Array(3).fill('0 · 0.0%'));
  assert.match(await chart.innerText(),/No tickets in your permitted scope/); assert.doesNotMatch(await chart.innerHTML(),/NaN|Infinity/);
  app.db.prepare('INSERT INTO tickets(title,description,created_by,priority) VALUES(?,?,?,?)').run('Single priority','Fixture',app.users.owner.id,'Low');
  await page.locator('#dash-refresh').click(); await page.waitForFunction(() => document.querySelector('#ticket-priority-chart .status-total')?.textContent === '1');
  assert.equal(await chart.locator('.status-segment circle').count(),1);
  assert.deepEqual(await chart.locator('.status-legend-value').allTextContents(),['0 · 0.0%','0 · 0.0%','1 · 100.0%']);
});
