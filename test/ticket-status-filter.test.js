import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { STATUSES } from '../src/workflow.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();

async function fixture(t) {
  const app = await isolatedApp(t);
  const admin = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Admin','admin@statuses.test','unused','admin')").run().lastInsertRowid;
  const owner = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Owner','owner@statuses.test','unused','user')").run().lastInsertRowid;
  const manager = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Manager','manager@statuses.test','unused','personnel')").run().lastInsertRowid;
  const insert = app.db.prepare('INSERT INTO tickets(title,description,category,created_by,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)');
  const historical = [], removed = [];
  for (const status of STATUSES) {
    historical.push(insert.run(`Historical ${status}`, 'Preserve original status', 'General', owner, status, '2020-01-01 00:00:00', '2020-01-01 00:00:00').lastInsertRowid);
    const id = insert.run(`Removed ${status}`, 'Retained record', 'General', owner, status, '2020-01-01 00:00:00', '2020-01-01 00:00:00').lastInsertRowid;
    removed.push(id);
    app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id,note) VALUES (?,'admin_delete',?,?,'Fixture removal')").run(id, status, admin);
  }
  // More than 100 New tickets exercise collection beyond the first API page.
  for (let i = 0; i < 105; i++) insert.run(`Recent ${i}`, 'New ticket', 'System Failure', owner, 'New', '2026-10-01 00:00:00', '2026-10-01 00:00:00');
  insert.run('Other owner', 'Scope must be preserved', 'General', admin, 'Closed', '2020-01-01 00:00:00', '2020-01-01 00:00:00');
  const snapshot = () => JSON.stringify(['tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments'].map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()));
  const before = snapshot();
  const assertPreserved = () => assert.equal(snapshot(), before, 'filtering preserves every business record');
  const cookies = Object.fromEntries([['admin', admin], ['user', owner], ['personnel', manager]].map(([role, id]) => [role, issueFixtureSession(app.db, id, app.secret)]));
  await app.start();
  return { ...app, cookies, historical, removed, assertPreserved };
}

test('ticket API: all statuses, history, pagination, individual statuses and removed/owner scopes', async t => {
  const app = await fixture(t);
  const get = async (query = '', role = 'admin') => {
    const response = await fetch(`${app.origin}/api/tickets${query}`, { headers: { Cookie: app.cookies[role] } });
    return { status: response.status, ...await response.json() };
  };
  const first = await get();
  assert.equal(first.pagination.total, 111);
  assert.deepEqual(first.tickets.map(ticket => ticket.id), first.tickets.map(ticket => ticket.id).sort((a, b) => b - a));
  for (const role of ['admin', 'personnel', 'user']) {
    const expected = role === 'user' ? 110 : 111;
    for (const includeRemoved of [false, true]) {
      if (includeRemoved && role !== 'admin') {
        assert.equal((await get('?include_removed=1', role)).status, 403);
        continue;
      }
      const suffix = includeRemoved ? '&include_removed=1' : '';
      const rows = [];
      const page1 = await get(`?status=&page=1${suffix}`, role);
      rows.push(...page1.tickets);
      for (let page = 2; page <= page1.pagination.pages; page++) rows.push(...(await get(`?status=&page=${page}${suffix}`, role)).tickets);
      assert.equal(rows.length, expected + (includeRemoved ? 5 : 0));
      assert.equal(new Set(rows.map(ticket => ticket.id)).size, rows.length);
      assert.deepEqual(new Set(rows.map(ticket => ticket.status)), new Set(STATUSES));
      assert.ok(app.historical.every(id => rows.some(ticket => ticket.id === id)));
      assert.equal(rows.filter(ticket => ticket.removed).length, includeRemoved ? 5 : 0);
      for (const status of STATUSES) {
        const result = await get(`?status=${encodeURIComponent(status)}&limit=100${suffix}`, role);
        assert.ok(result.tickets.every(ticket => ticket.status === status));
        const activeCount = status === 'New' ? 106 : status === 'Closed' && role !== 'user' ? 2 : 1;
        assert.equal(result.pagination.total, activeCount + (includeRemoved ? 1 : 0));
      }
    }
  }
  assert.equal((await get('?status=Resolved')).status, 400, 'Resolved is not a supported stored status');
  const csv = await fetch(`${app.origin}/api/tickets/export.csv`, { headers: { Cookie: app.cookies.admin } });
  const text = await csv.text();
  for (const status of STATUSES) assert.ok(text.includes(`Historical ${status}`));
  assert.ok(!text.includes('Removed Closed'));
  app.assertPreserved();
});

test('browser: All statuses displays every page, individual filters and removed checkbox remain exact',
  { timeout: 60000, skip: executablePath ? false : 'Chromium required' }, async t => {
    const app = await fixture(t);
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const context = await browser.newContext();
    await context.addCookies([{ name: 'connect.sid', value: app.cookies.admin.slice('connect.sid='.length), url: app.origin }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${app.origin}/?view=tickets`);
    const count = async expected => {
      await page.waitForFunction(n => document.querySelectorAll('#tickets > .ticket').length === n, expected);
      assert.equal(await page.locator('#tickets > .ticket').count(), expected);
    };
    await count(50);
    assert.equal(await page.locator('#status-filter').inputValue(), '');
    assert.deepEqual(await page.locator('#status-filter option').evaluateAll(options => options.map(option => option.value)), ['', ...STATUSES]);
    assert.equal((await page.locator('#tickets > .ticket').count()),50);
    assert.equal(await page.locator('#ticket-pages').innerText(), 'Previous\nPage 1 of 3 · 111 tickets\nNext');
    for (const includeRemoved of [false, true]) {
      if (includeRemoved) { await page.locator('#include-removed').check(); await count(50); }
      for (const status of STATUSES) {
        await page.locator('#status-filter').selectOption(status);
        const total = (status === 'New' ? 106 : status === 'Closed' ? 2 : 1) + (includeRemoved ? 1 : 0);
        await count(Math.min(50, total));
        await page.waitForFunction(status => [...document.querySelectorAll('.ticket-top > .badge')].every(badge => badge.textContent === status), status);
        assert.ok((await page.locator('.ticket-top > .badge').allTextContents()).every(value => value === status));
        if (status === 'New') {
          await page.locator('#ticket-pages button').last().click();
          await count(50);
          await page.waitForFunction(() => document.querySelector('#ticket-pages').textContent.includes('Page 2 of'));
        }
      }
      await page.locator('#status-filter').selectOption('');
      await count(50);
      assert.match(await page.locator('#ticket-pages').innerText(),new RegExp(`${includeRemoved ? 116 : 111} tickets`));
    }
    await page.locator('#include-removed').uncheck();
    await count(50);
    await page.locator('#ticket-search').fill('Historical');
    await count(5);
    assert.deepEqual(new Set(await page.locator('.ticket-top > .badge').allTextContents()), new Set(STATUSES));
    await page.locator('#ticket-search').fill('');
    await count(50);
    await page.locator('#category-filter').selectOption('System Failure');
    await count(50);
    await page.waitForFunction(()=>document.querySelector('#ticket-pages')?.textContent.includes('105 tickets'));
    await page.locator('#category-filter').selectOption('');
    await count(50);
    // A late page of the all-status request cannot replace a newer status filter.
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let reached;
    const pending = new Promise(resolve => { reached = resolve; });
    await page.route('**/api/tickets?*', async route => {
      const params = new URL(route.request().url()).searchParams;
      if (!params.has('status') && params.get('page') === '2') { reached(); await gate; }
      await route.continue();
    });
    const refresh = page.evaluate(() => { ticketPage = 2; return loadTickets(); });
    await pending;
    await page.locator('#status-filter').selectOption('Acknowledged');
    await count(1);
    release();
    await refresh;
    await count(1);
    assert.deepEqual(await page.locator('.ticket-top > .badge').allTextContents(), ['Acknowledged']);
    assert.deepEqual(errors, []);
    app.assertPreserved();
  });
