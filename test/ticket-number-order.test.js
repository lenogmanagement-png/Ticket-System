import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { STATUSES } from '../src/workflow.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
const categories = ['', 'System Failure', 'Communication Issue'];
const searches = ['', 'Needle', 'no-matching-request'];
const combinations = function* () {
  for (const status of ['', ...STATUSES]) for (const category of categories)
    for (const q of searches) for (const includeRemoved of [false, true]) yield { status, category, q, includeRemoved };
};
async function fixture(t) {
  const app = await isolatedApp(t);
  const admin = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Ordering Admin','order@fixture.test','unused','admin')").run().lastInsertRowid;
  const insert = app.db.prepare('INSERT INTO tickets(id,title,description,created_by,status,category,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)');
  const records = [];
  for (let id = 1; id <= 170; id++) {
    const record = { id, title: `${id % 3 === 0 ? 'Needle' : 'Request'} ${id}`, status: id <= 110 ? 'New' : STATUSES[id % STATUSES.length], category: categories[1 + id % 2], removed: id % 17 === 0 };
    // Deliberately give lower numbers newer timestamps, defeating update-time sorting.
    const stamp = id < 100 ? '2026-10-20 00:00:00' : '2020-01-01 00:00:00';
    insert.run(id, record.title, 'Preserve saved content', admin, record.status, record.category, stamp, stamp);
    if (record.removed) app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES (?,'admin_delete',?,?)").run(id, record.status, admin);
    records.push(record);
  }
  const snapshot = () => JSON.stringify(['tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments'].map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()));
  const before = snapshot();
  const cookie = issueFixtureSession(app.db, admin, app.secret);
  await app.start();
  const expected = ({ status, category, q, includeRemoved }) => records.filter(row =>
    (!status || row.status === status) && (!category || row.category === category)
    && (!q || row.title.toLowerCase().includes(q.toLowerCase())) && (includeRemoved || !row.removed))
    .map(row => row.id).sort((a, b) => b - a);
  return { ...app, cookie, admin, expected, assertPreserved: () => assert.equal(snapshot(), before) };
}

test('API: numerical ticket order across all 108 filter/search/removal combinations and every result page', { timeout: 30000 }, async t => {
  const app = await fixture(t);
  for (const filters of combinations()) {
    const params = new URLSearchParams({ status: filters.status, category: filters.category, q: filters.q, include_removed: filters.includeRemoved ? '1' : '0', limit: '13' });
    const ids = [];
    let pages = 1;
    for (let page = 1; page <= pages; page++) {
      params.set('page', String(page));
      const response = await fetch(`${app.origin}/api/tickets?${params}`, { headers: { Cookie: app.cookie } });
      assert.equal(response.status, 200);
      const data = await response.json();
      pages = data.pagination.pages;
      ids.push(...data.tickets.map(ticket => ticket.id));
    }
    assert.deepEqual(ids, app.expected(filters), JSON.stringify(filters));
  }
  app.assertPreserved();
});

test('browser: all filter combinations and pages stay descending; new arrivals lead without losing an open draft',
  { timeout: 90000, skip: executablePath ? false : 'Chromium required' }, async t => {
    const app = await fixture(t);
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const context = await browser.newContext();
    await context.addCookies([{ name: 'connect.sid', value: app.cookie.slice('connect.sid='.length), url: app.origin }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${app.origin}/?view=tickets`);
    await page.locator('.ticket').first().waitFor();
    await page.locator('#ticket-sort').selectOption('number_desc');
    const ids = () => page.locator('#tickets > .ticket').evaluateAll(nodes => nodes.map(node => Number(node.dataset.ticketId)));
    for (const filters of combinations()) {
      await page.evaluate(async filters => {
        document.querySelector('#status-filter').value = filters.status;
        document.querySelector('#category-filter').value = filters.category;
        document.querySelector('#ticket-search').value = filters.q;
        document.querySelector('#include-removed').checked = filters.includeRemoved;
        ticketPage = 1;
        await loadTickets();
      }, filters);
      const expected = app.expected(filters);
      const actual = await ids();
      assert.deepEqual(actual, expected.slice(0, 50), JSON.stringify(filters));
      if (expected.length > 50) {
        const allPages = [...actual];
        for (let offset = 50; offset < expected.length; offset += 50) {
          await page.locator('#ticket-pages button').last().click();
          await page.waitForFunction(page => document.querySelector('#ticket-pages').textContent.includes(`Page ${page} of`), 1 + offset / 50);
          allPages.push(...await ids());
        }
        assert.deepEqual(allPages, expected, `pagination ${JSON.stringify(filters)}`);
      }
    }
    app.assertPreserved();
    await page.evaluate(async () => {
      ticketPage = 1;
      document.querySelector('#status-filter').value = '';
      document.querySelector('#category-filter').value = '';
      document.querySelector('#ticket-search').value = '';
      document.querySelector('#include-removed').checked = false;
      await loadTickets();
    });
    await page.evaluate(async()=>{ticketPage=2;await loadTickets();});
    const numbers = await ids();
    assert.ok(numbers.indexOf(100) < numbers.indexOf(99), '#100 precedes #99');
    await page.evaluate(async()=>{ticketPage=1;await loadTickets();});
    const card = page.locator('[data-ticket-id="150"]');
    await card.getByRole('button', { name: 'Comments (0)', exact: true }).click();
    await card.locator('.comment-form textarea').fill('Keep this unsaved comment');
    await card.locator('.comment-form textarea').focus();
    await page.evaluate(() => window.originalOrderingCard = document.querySelector('[data-ticket-id="150"]'));
    const result = await fetch(`${app.origin}/api/tickets`, { method: 'POST', headers: { Cookie: app.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Newest request', description: 'New arrival', department: 'HR', category: 'System Failure', system_category_id: 'general-it', priority: 'Medium' }) });
    assert.equal(result.status, 201);
    const newest = (await result.json()).ticket;
    await page.evaluate(() => loadTickets(true));
    const refreshed = await ids();
    assert.equal(refreshed[0], newest.id);
    assert.deepEqual(refreshed, [...refreshed].sort((a, b) => b - a));
    assert.equal(await card.locator('.comment-form textarea').inputValue(), 'Keep this unsaved comment');
    assert.equal(await page.evaluate(() => document.querySelector('[data-ticket-id="150"]') === window.originalOrderingCard), true);
    assert.equal(await card.locator('.comment-form textarea').evaluate(node => document.activeElement === node), true);
    // A comment on an older ticket changes its updated_at without moving it up.
    const comment = await fetch(`${app.origin}/api/tickets/1/comments`, { method: 'POST', headers: { Cookie: app.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'Activity on an older ticket' }) });
    assert.equal(comment.status, 201);
    await page.evaluate(() => loadTickets(true));
    assert.deepEqual(await ids(), refreshed);
    assert.deepEqual(errors, []);
  });
