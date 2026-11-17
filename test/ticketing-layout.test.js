import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';

const executable = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();
test('Ticketing shell: role navigation, desktop collapse, mobile keyboard and responsive pages',
  { timeout: 180000, skip: executable && existsSync(executable) ? false : 'Chromium is required' }, async t => {
  const app = await isolatedApp(t);
  await app.start();
  const browser = await chromium.launch({ executablePath: executable, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const errors = [];
  const preparedViews = ['capa-dashboard', 'capa-register', 'capa-submit', 'capa-actions', 'uauc-dashboard', 'uauc-register', 'uauc-submit', 'uauc-actions'];
  const expected = {
    user: ['main', 'dashboard', 'submit', 'mine', 'assigned', 'notifications', ...preparedViews],
    personnel: ['main', 'dashboard', 'tickets', 'submit', 'mine', 'assigned', 'notifications', ...preparedViews],
    admin: ['main', 'dashboard', 'tickets', 'submit', 'mine', 'assigned', 'system-categories', 'notifications', ...preparedViews, 'users'],
  };
  for (const role of ['admin', 'personnel', 'user']) {
    const id = app.db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)')
      .run(`Layout ${role}`, `${role}@layout.test`, 'unused', role).lastInsertRowid;
    const ticketId = app.db.prepare('INSERT INTO tickets(title,description,category,priority,department,created_by) VALUES (?,?,?,?,?,?)')
      .run('Responsive request ' + 'LongReference'.repeat(18), 'Detailed request ' + 'LongDescription'.repeat(20), 'System Failure', 'Medium', 'HR', id).lastInsertRowid;
    const cookie = issueFixtureSession(app.db, id, app.secret);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => context.close());
    await context.addCookies([{ name: 'connect.sid', value: cookie.slice('connect.sid='.length), url: app.origin }]);
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(app.origin);
    await page.locator('#app-view:not(.hidden)').waitFor();
    assert.deepEqual(await page.locator('#nav .nav-link').evaluateAll(nodes => nodes.map(node => node.dataset.view)), expected[role]);
    assert.equal(await page.locator('.brand-copy strong').textContent(), 'Lenog TMS');
    assert.equal(await page.locator('#user-label').textContent(), `Layout ${role}`);
    assert.equal(await page.locator('#home-btn').getAttribute('href'), '/api/auth/lenog/home');
    assert.equal(await page.locator('.module-header #home-btn').count(), 1);
    assert.equal(await page.locator('#sidebar-collapse').count(), 0);
    assert.equal(await page.locator('#system-switcher, .system-switcher').count(), 0);
    assert.equal(await page.locator('.sidebar-footer #home-btn').count(), 0);
    assert.equal(await page.locator('.logo-tile img').evaluate(img => img.complete && img.naturalWidth > 0), true);
    for (const width of [2560, 1920, 1440, 900, 768, 760, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.locator('#home-btn').isVisible(), true);
      assert.equal(await page.locator('#sidebar-toggle').isVisible(), true);
      const home = await page.locator('#home-btn').boundingBox();
      const toggle = await page.locator('#sidebar-toggle').boundingBox();
      assert.ok(home.x >= toggle.x + toggle.width, `Home follows toggle at ${width}`);
      for (const view of expected[role]) {
        if (width <= 760) {
          await page.locator('#sidebar-toggle').click();
          assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'), 'true');
        }
        const group = page.locator('.module-group').filter({ has: page.locator(`[data-view="${view}"]`) });
        if (await group.count() && !await group.evaluate(node => node.open)) await group.locator('summary').click();
        await page.locator(`#nav [data-view="${view}"]`).click();
        assert.equal(await page.locator(`#nav [data-view="${view}"]`).getAttribute('aria-current'), 'page');
        if (view === 'tickets' || view === 'mine') await page.locator('.ticket').first().waitFor();
        if (view === 'dashboard') await page.locator('#completed-log tbody tr').first().waitFor();
        const panel = { dashboard: 'dashboard', tickets: 'list', mine: 'list', submit: 'submit', users: 'users', assigned: 'list', 'system-categories': 'system-categories', notifications: 'notifications' }[view] || 'information';
        assert.equal(await page.locator(`#${panel}-view`).isVisible(), true);
        if (preparedViews.includes(view)) {
          if (view.startsWith('capa-') && view !== 'capa-submit') {
            await page.locator('[data-state="not-connected"]').waitFor();
            assert.match(await page.locator('#information-view').innerText(), /CAPA awaiting activation/);
          } else if (view === 'capa-submit') {
            await page.locator('[data-state="not-connected"]').waitFor();
            assert.match(await page.locator('#information-view').innerText(), /CAPA submission unavailable/);
          }
          else assert.match(await page.locator('#information-view').innerText(), /Coming Soon/);
          assert.equal(await page.locator('#information-view input:visible, #information-view form:visible, #information-view textarea:visible').count(), 0);
        }
        const bounds = await page.locator(`#${panel}-view`).boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1, `${role}/${view} bounds at ${width}`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${role}/${view} overflow at ${width}`);
        if (width > 760) {
          const sidebar = await page.locator('#module-sidebar').boundingBox();
          if (view === 'dashboard' || view === 'capa-dashboard' || view === 'uauc-dashboard') {
            const leftGap = bounds.x - (sidebar.x + sidebar.width);
            const rightGap = width - (bounds.x + bounds.width);
            assert.ok(leftGap >= 19 && Math.abs(leftGap - rightGap) < 1, `${view} centered dashboard at ${width}`);
          } else assert.ok(Math.abs(bounds.x - (sidebar.x + sidebar.width) - 20) < 1, `${view} sidebar gap at ${width}`);
        }
        if (width <= 760) assert.equal(await page.locator('#module-sidebar').evaluate(node => node.inert), true);
      }
    }
    await page.locator('#sidebar-toggle').click();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => {
      const targets = [...document.querySelectorAll('#module-sidebar a, #module-sidebar button, #module-sidebar summary')].filter(node => node.getClientRects().length);
      return document.activeElement === targets[targets.length - 1];
    }), true);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.className), 'sidebar-brand');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'sidebar-toggle');
    assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'), 'false');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#sidebar-toggle').click();
    assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'), 'false');
    await page.locator('#sidebar-toggle').click();
    await page.locator('#sidebar-toggle').click();
    assert.equal(await page.locator('#module-sidebar').evaluate(node => node.getBoundingClientRect().width), 80);
    await page.reload();
    await page.locator('#app-view:not(.hidden)').waitFor();
    assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'), 'false');
    await page.locator('#sidebar-toggle').click();
    assert.equal(await page.locator('#module-sidebar').evaluate(node => node.getBoundingClientRect().width), 240);
    // A collapsed module icon opens its section and restores the full sidebar.
    await page.locator('#sidebar-toggle').click();
    await page.locator('[data-module="ticketing"] summary').click();
    assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('[data-module="ticketing"]').evaluate(node => node.open), true);
    await page.locator('#nav [data-view="dashboard"]').click();
    // Confirmation page uses the same role-aware shell, deep links and print layout.
    await page.goto(`${app.origin}/submitted.html?id=${ticketId}`);
    await page.locator('#nav .nav-link').first().waitFor();
    await page.locator('.confirm-ref').waitFor();
    assert.deepEqual(await page.locator('#nav .nav-link').evaluateAll(nodes => nodes.map(node => node.dataset.view)), expected[role]);
    assert.equal(await page.locator('#page-heading').textContent(), 'Ticket confirmation');
    assert.equal(await page.locator('#nav [data-view="mine"]').getAttribute('href'), '/?view=mine');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.emulateMedia({ media: 'print' });
    assert.equal(await page.locator('#module-sidebar').isVisible(), false);
    assert.equal(await page.locator('.module-content').evaluate(node => getComputedStyle(node).marginLeft), '0px');
    await page.emulateMedia({ media: 'screen' });
    if (role === 'admin') {
      await page.goto(`${app.origin}/?view=dashboard`);
      await page.locator('#dashboard-view:not(.hidden)').waitFor();
      mkdirSync('generated-artifacts/management-phase1', { recursive: true });
      await page.screenshot({ path: 'generated-artifacts/management-phase1/mobile.png', fullPage: true });
      await page.locator('#sidebar-toggle').click();
      await page.screenshot({ path: 'generated-artifacts/management-phase1/mobile-navigation.png', fullPage: true });
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: 'generated-artifacts/management-phase1/desktop.png', fullPage: true });
    }
  }
  assert.deepEqual(errors, []);
});
