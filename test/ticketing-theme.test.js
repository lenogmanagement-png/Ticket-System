import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';

const executable = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();
// Check actual rendered text against its nearest opaque surface.
async function checkContrast(page, selectors) {
  const results = await page.evaluate(selectors => {
    const rgb = color => color.match(/[\d.]+/g).map(Number);
    const luminance = color => rgb(color).slice(0, 3).map(value => {
      value /= 255;
      return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
    }).reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
    return selectors.flatMap(selector => [...document.querySelectorAll(selector)].filter(node => node.getClientRects().length).map(node => {
      const style = getComputedStyle(node);
      let surface = node;
      while (surface && rgb(getComputedStyle(surface).backgroundColor)[3] === 0) surface = surface.parentElement;
      const fg = luminance(style.color), bg = luminance(getComputedStyle(surface || document.body).backgroundColor);
      const large = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.666 && Number(style.fontWeight) >= 700);
      return { selector, minimum:large?3:4.5, ratio: (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05) };
    }));
  }, selectors);
  for (const { selector, ratio, minimum } of results) assert.ok(ratio >= minimum, `${selector} contrast ${ratio.toFixed(2)}`);
}

test('Ticketing themes cover all pages, persist across reloads/tabs, preserve forms, and print light',
  { timeout: 90000, skip: executable && existsSync(executable) ? false : 'Chromium is required' }, async t => {
  const app = await isolatedApp(t);
  const id = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Theme Admin','theme@audit.test','unused','admin')").run().lastInsertRowid;
  const tickets = ['New', 'Acknowledged', 'In Progress', 'Done', 'Closed'].map((status, i) => app.db.prepare(
    'INSERT INTO tickets(title,description,category,priority,department,created_by,status) VALUES (?,?,?,?,?,?,?)')
    .run(`Theme request ${i + 1}`, 'Theme checks preserve saved content.', 'System Failure', 'High', 'HR', id, status).lastInsertRowid);
  await app.start();
  const browser = await chromium.launch({ executablePath: executable, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  const cookie = issueFixtureSession(app.db, id, app.secret);
  await context.addCookies([{ name: 'connect.sid', value: cookie.slice('connect.sid='.length), url: app.origin }]);
  const page = await context.newPage();
  const errors = [], mutations = [];
  context.on('page', p => p.on('pageerror', error => errors.push(error.message)));
  page.on('pageerror', error => errors.push(error.message));
  context.on('request', request => { if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method())) mutations.push(request.url()); });
  await page.goto(app.origin);
  await page.locator('#app-view:not(.hidden)').waitFor();
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await page.evaluate(() => document.fonts.check('14px Inter')), true);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  const navigate = async view => {
    // Resize/media-query callbacks can still hold desktop aria state on the
    // first mobile frame. Settle the breakpoint before deciding to open it.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const needsOpening = await page.evaluate(() => matchMedia('(max-width: 760px)').matches
      ? !document.body.classList.contains('sidebar-open')
      : document.body.classList.contains('sidebar-collapsed'));
    if (needsOpening) await page.locator('#sidebar-toggle').click();
    const group = page.locator('.module-group').filter({ has: page.locator(`[data-view="${view}"]`) });
    if (await group.count() && !await group.evaluate(node => node.open)) await group.locator('summary').click();
    await page.locator(`#nav [data-view="${view}"]`).click();
    if (view === 'dashboard') await page.locator('#completed-log tbody tr').first().waitFor();
    if (view === 'tickets' || view === 'mine') await page.locator('.ticket').first().waitFor();
    if (view === 'users') await page.locator('.user-row').first().waitFor();
  };
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.getByRole('button', { name: 'Switch to Dark Theme', exact: true }).click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
    for (const width of [1440, 900, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const view of ['dashboard', 'tickets', 'submit', 'mine', 'users', 'main', 'capa-dashboard', 'uauc-submit']) {
        await navigate(view);
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${theme}/${view}/${width} overflow`);
        await checkContrast(page, ['#page-heading', '.card h2', '.kpi-value', '.kpi-label', '.ticket-title', '.ticket-desc', '.badge', '.chip', '.btn.primary', 'table.data th', '.muted', 'input', 'select', 'textarea', '.user-info']);
        // CAPA can replace its loading card between locator resolution and evaluation.
        // Read connectivity and computed style atomically on the active document.
        await page.waitForFunction(expected => {
          const card = [...document.querySelectorAll('.card')].find(node => node.getClientRects().length);
          return card?.isConnected && getComputedStyle(card).backgroundColor === expected;
        }, theme === 'dark' ? 'rgb(24, 39, 32)' : 'rgb(255, 255, 255)');
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await navigate('submit');
  await page.locator('#ticket-form [name="title"]').fill('Unsubmitted draft must survive a theme switch');
  await page.getByRole('button', { name: 'Switch to Light Theme', exact: true }).click();
  assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(), 'Unsubmitted draft must survive a theme switch');
  await page.getByRole('button', { name: 'Switch to Dark Theme', exact: true }).focus();
  await page.keyboard.press('Space');
  assert.equal(await page.locator('#theme-toggle').getAttribute('aria-pressed'), 'true');
  await page.reload();
  await page.locator('#app-view:not(.hidden)').waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  const confirmation = await context.newPage();
  await confirmation.goto(`${app.origin}/submitted.html?id=${tickets[0]}`);
  await confirmation.locator('.confirm-ref').waitFor();
  assert.equal(await confirmation.locator('html').getAttribute('data-theme'), 'dark');
  await checkContrast(confirmation, ['.confirm-hero h1', '.confirm-ref', '.step-hint', '.rec-field dd']);
  await confirmation.getByRole('button', { name: 'Switch to Light Theme', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.getByRole('button', { name: 'Switch to Dark Theme', exact: true }).click();
  await confirmation.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await confirmation.emulateMedia({ media: 'print' });
  assert.equal(await confirmation.locator('.card').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(255, 255, 255)');
  assert.equal(await confirmation.locator('#theme-toggle').isVisible(), false);
  await confirmation.emulateMedia({ media: 'screen' });
  assert.equal(await confirmation.locator('html').getAttribute('data-theme'), 'dark');
  mkdirSync('generated-artifacts/management-phase1', { recursive: true });
  await page.goto(`${app.origin}/?view=dashboard`);
  await page.locator('#completed-log tbody tr').first().waitFor();
  await page.screenshot({ path: 'generated-artifacts/management-phase1/desktop-dark.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'generated-artifacts/management-phase1/mobile-dark.png', fullPage: true });
  await page.locator('#sidebar-toggle').click();
  await page.screenshot({ path: 'generated-artifacts/management-phase1/mobile-navigation-dark.png' });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Switch to Light Theme', exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: 'generated-artifacts/management-phase1/desktop-light.png', fullPage: true });
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n, 5);
  assert.deepEqual(mutations, []);
  assert.deepEqual(errors, []);
  // Storage restrictions cannot prevent navigation or theme switching.
  const restricted = await browser.newContext();
  t.after(() => restricted.close());
  await restricted.addInitScript(() => {
    Storage.prototype.getItem = Storage.prototype.setItem = () => { throw new Error('Storage blocked'); };
  });
  const auth = await restricted.newPage();
  await auth.goto(`${app.origin}/?login=admin`);
  await auth.locator('#auth-view:not(.hidden)').waitFor();
  await auth.getByRole('button', { name: 'Switch to Dark Theme', exact: true }).click();
  assert.equal(await auth.locator('html').getAttribute('data-theme'), 'dark');
  await checkContrast(auth, ['.auth-card h1', '.portal-hint', '#lenog-login', '#login-form input']);
  await auth.getByRole('button', { name: 'Switch to Light Theme', exact: true }).click();
  assert.equal(await auth.locator('html').getAttribute('data-theme'), 'light');
});
