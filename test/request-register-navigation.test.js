import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
async function fixture(t) {
  const app = await isolatedApp(t), users = {};
  for (const [name, role] of [['owner', 'user'], ['other', 'user'], ['manager', 'personnel'], ['admin', 'admin']]) {
    const id = app.db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,?)').run(name, `${name}@register.test`, 'unused', role).lastInsertRowid;
    users[name] = { id, cookie: issueFixtureSession(app.db, id, app.secret) };
  }
  for (let id = 1; id <= 65; id++) {
    const status = ['New', 'Acknowledged', 'In Progress', 'Done', 'Closed'][(id - 1) % 5];
    const completed = ['Done', 'Closed'].includes(status);
    app.db.prepare(`INSERT INTO tickets(id,title,description,created_by,assigned_to,status,department,category,priority,completed_at,completed_by,resolution_note)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, `Register ticket ${id}`, id === 3 ? 'Long description\n'.repeat(1000) : `Description ${id}`, users.owner.id, users.manager.id, status, 'HR', 'System Failure', 'High', completed ? '2026-10-27 00:00:00' : null, completed ? users.manager.id : null, completed ? 'Saved resolution remarks' : null);
    app.db.prepare('INSERT INTO ticket_events(ticket_id,action,to_status,actor_id,note) VALUES(?,?,?,?,?)').run(id, completed ? 'complete' : 'create', status, users.owner.id, `Saved activity ${id}`);
    app.db.prepare('INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES(?,?,?)').run(id, users.owner.id, `Saved comment ${id}`);
  }
  app.db.prepare('INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES(?,?,?,?,?)').run(3, 'register.png', 'image/png', png.length, png);
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(65,'admin_delete','Closed',?)").run(users.admin.id);
  const snapshot = () => JSON.stringify(['tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments'].map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  await app.start();
  return { ...app, users, snapshot };
}

test('direct ticket endpoints enforce ownership, removed-record policy and authentication without changing saved records', async t => {
  const app = await fixture(t), before = app.snapshot();
  for (const suffix of ['', '/history', '/comments', '/attachment']) {
    for (const [actor, expected] of [['owner', 200], ['other', 403], ['manager', 200], ['admin', 200], [null, 401]]) {
      const response = await fetch(`${app.origin}/api/tickets/3${suffix}`, { headers: actor ? { Cookie: app.users[actor].cookie } : {} });
      assert.equal(response.status, expected, `${actor} ${suffix}`);
      if (expected !== 200) assert.ok(!(await response.text()).includes('Long description'));
    }
  }
  for (const id of [65, 99999]) {
    const response = await fetch(`${app.origin}/api/tickets/${id}`, { headers: { Cookie: app.users.owner.cookie } });
    assert.equal(response.status, 404);
  }
  assert.equal(app.snapshot(), before);
});

test('register row/title/number and keyboard open exact complete ticket, bypass filters, survive refresh and restore register context', { skip: !executablePath, timeout: 90000 }, async t => {
  const app = await fixture(t), before = app.snapshot();
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: 'connect.sid', value: app.users.manager.cookie.slice('connect.sid='.length), url: app.origin }]);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(app.origin + '/?view=tickets');
  await page.locator('#tickets .ticket').first().waitFor();
  await page.locator('#status-filter').selectOption('Closed');
  await page.locator('#ticket-search').fill('No matching ticket');
  await page.waitForFunction(() => document.querySelector('#tickets').textContent.includes('No tickets match'));
  await page.evaluate(() => showView('dashboard'));
  const searched = page.waitForResponse(r => r.url().includes('/api/dashboard?') && new URL(r.url()).searchParams.get('register_q') === 'Register ticket');
  await page.locator('#log-search').fill('Register ticket');
  await searched;
  await page.waitForFunction(() => document.querySelector('#register-pages').textContent.includes('64 tickets'));
  await page.locator('#register-pages button').last().click();
  await page.waitForFunction(() => document.querySelector('#register-pages').textContent.includes('Page 2'));
  let navigations = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/tickets/3') navigations++; });
  const selected = page.locator('#selected-ticket-content > .ticket');
  for (const [id, activation] of [[1, 'number'], [2, 'title'], [3, 'Enter'], [4, ' '], [5, 'space']]) {
    const row = page.locator(`#log-row-${id}`);
    await row.scrollIntoViewIfNeeded();
    if (activation === 'number') await row.locator('td').first().click();
    else if (activation === 'title') await row.locator('strong').click();
    else if (activation === 'space') await row.locator('td').nth(3).click();
    else { await row.focus(); await row.press(activation); }
    await selected.waitFor();
    const scroll = await page.evaluate(() => history.state.registerReturn.y);
    assert.equal(await selected.getAttribute('data-ticket-id'), String(id));
    assert.equal(new URL(page.url()).searchParams.get('view'), 'tickets');
    assert.equal(new URL(page.url()).searchParams.get('ticket'), String(id));
    assert.equal(await page.locator('#status-filter').inputValue(), id <= 3 ? 'Closed' : '');
    assert.equal(await page.locator('#ticket-search').inputValue(), id <= 3 ? 'No matching ticket' : '');
    await selected.locator('.history:not(.hidden)').waitFor();
    await page.waitForFunction(id => document.querySelector('#selected-ticket-content .comments-list').textContent.includes(`Saved comment ${id}`), id);
    const text = await selected.innerText();
    for (const saved of [`Register ticket ${id}`, 'HR', 'System Failure', 'High priority', 'By owner', 'Assigned: manager', `Saved activity ${id}`]) assert.ok(text.includes(saved), saved);
    if (id >= 4) assert.ok(text.includes('Saved resolution remarks'));
    if (id === 3) {
      assert.equal(await selected.locator('.ticket-desc').textContent(), 'Long description\n'.repeat(1000));
      assert.equal(await selected.locator('.attachment-thumbnail').getAttribute('alt'), 'Attachment: register.png');
      await page.reload(); await selected.waitFor();
      assert.equal(await selected.getAttribute('data-ticket-id'), '3');
    }
    await page.locator('#back-to-register').click();
    await page.waitForFunction(() => document.querySelector('#dashboard-view').classList.contains('hidden') === false && document.querySelector('#register-pages').textContent.includes('Page 2'));
    await page.waitForFunction(id => document.activeElement?.id === `log-row-${id}`, id);
    assert.equal(await page.locator('#log-search').inputValue(), 'Register ticket');
    await page.waitForFunction(expected => Math.abs(scrollY - expected) < 5, scroll).catch(async error => { throw new Error(`Ticket ${id} scroll restoration: expected ${scroll}, actual ${await page.evaluate(() => scrollY)}. ${error.message}`); });
  }
  assert.equal(navigations, 2, 'one selection request plus one refresh request');
  await page.locator('#log-filter [data-filter="completed"]').click();
  await page.waitForFunction(() => document.querySelector('#register-pages').textContent.includes('25 tickets'));
  await page.locator('#log-row-64').press('Enter'); await selected.waitFor();
  await page.locator('#back-to-register').click();
  await page.waitForFunction(() => document.querySelector('#dashboard-view').classList.contains('hidden') === false);
  assert.equal(await page.locator('#log-filter .active').getAttribute('data-filter'), 'completed');
  // Rapid activation does not push duplicate history entries; browser back/forward works.
  await page.evaluate(() => { const row = document.querySelector('#log-row-64'); row.click(); row.click(); });
  await selected.waitFor(); await page.goBack();
  await page.waitForFunction(() => !document.querySelector('#dashboard-view').classList.contains('hidden'));
  await page.goForward(); await selected.waitFor();
  assert.equal(await selected.getAttribute('data-ticket-id'), '64');
  for (const theme of ['light', 'dark']) {
    if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#theme-toggle').click();
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      assert.equal(await selected.isVisible(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
  }
  assert.deepEqual(errors, []);
  assert.equal(app.snapshot(), before);
});

test('owner deep links show only authorized details; missing/removed/invalid tickets show clear messages and return safely', { skip: !executablePath, timeout: 60000 }, async t => {
  const app = await fixture(t), before = app.snapshot();
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] }); t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: 'connect.sid', value: app.users.owner.cookie.slice('connect.sid='.length), url: app.origin }]);
  const page = await context.newPage();
  await page.goto(app.origin + '/?view=dashboard');
  await page.locator('#log-row-64').click();
  await page.locator('#selected-ticket-content .ticket').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('view'), 'mine');
  for (const id of [65, 99999, 'invalid']) {
    await page.goto(app.origin + '/?view=mine&ticket=' + id);
    await page.locator('#selected-ticket-content [role="alert"]').waitFor();
    assert.equal(await page.locator('#selected-ticket-content .ticket').count(), 0);
    await page.locator('#back-to-register').click();
    await page.waitForFunction(() => !document.querySelector('#dashboard-view').classList.contains('hidden'));
  }
  await context.addCookies([{ name: 'connect.sid', value: app.users.other.cookie.slice('connect.sid='.length), url: app.origin }]);
  await page.goto(app.origin + '/?view=mine&ticket=3');
  await page.locator('#selected-ticket-content [role="alert"]').waitFor();
  assert.match(await page.locator('#selected-ticket-content').innerText(), /no longer available or you do not have permission/);
  assert.ok(!(await page.locator('#selected-ticket-content').innerText()).includes('Long description'));
  assert.equal(app.snapshot(), before);
});
