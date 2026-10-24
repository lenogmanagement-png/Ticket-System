import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';
import { issueFixtureSession } from './fixtureSession.js';

const executable = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout?.trim();
test('browser Switch System: registry grants, direct SSO launch, back, themes/mobile, revocation, expiry and integration failures',
  { timeout: 90000, skip: executable && existsSync(executable) ? false : 'Chromium required' }, async t => {
  const app = await isolatedApp(t);
  const clientId = 'switcher-fixture-client', clientSecret = 'switcher-fixture-secret';
  const portal = await startMockLenog(app.root, { clientId, clientSecret, navigation: true });
  t.after(() => portal.close());
  const subject = 'switcher-user';
  // These labels are fixture registry values, not claimed production module names.
  const registry = ['hrms', 'hse-ms', 'ph', 'ops', 'tms', 'ticketing'].map((id, i) => ({
    id: i + 1, name: `Authorized System ${i + 1} — Full Registry Name`, hasAccess: true,
    launchUrl: `${portal.networkOrigin}/mock-modules/${i + 1}/start`,
  }));
  registry.push({ id: 7, name: 'Unauthorized System', hasAccess: false, launchUrl: `${portal.networkOrigin}/mock-modules/restricted/start` });
  registry.push({ id: 8, name: 'Unsafe configured destination', hasAccess: true, launchUrl: 'javascript:alert(1)' });
  portal.setSystems(subject, registry);
  await app.start({ LOS_PORTAL_URL: portal.networkOrigin, SSO_ISSUER: portal.issuer, SSO_CLIENT_ID: clientId, SSO_CLIENT_SECRET: clientSecret, NODE_TLS_REJECT_UNAUTHORIZED: '0' });
  const browser = await chromium.launch({ executablePath: executable, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  await context.addCookies([{ name: 'mock-identity', value: portal.browserIdentity({ sub: subject, name: 'Switch User', email: 'switch@fixture.test' }), domain: '127.0.0.1', path: '/', sameSite: 'Lax' }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(app.origin);
  await page.locator('#app-view:not(.hidden)').waitFor();
  const originalUsers = app.db.prepare('SELECT * FROM users ORDER BY id').all();
  const originalTickets = app.db.prepare('SELECT * FROM tickets ORDER BY id').all();
  const tokenCount = portal.accessTokens().length;
  // The current AMPS shell uses Home for the central selector. Mount the
  // reusable legacy switcher explicitly to exercise its supported adapter.
  const open = async () => {
    if (!await page.locator('.system-switcher').count()) {
      await page.addScriptTag({ url: app.origin + '/js/system-switcher.js' });
      await page.evaluate(() => {
        const host = document.createElement('div'); document.querySelector('#module-sidebar').append(host);
        window.LOSSystemSwitcher.mount(host,{onOpen:()=>{if(document.body.classList.contains('sidebar-collapsed'))document.querySelector('#sidebar-toggle').click();}});
      });
    }
    if (await page.locator('#sidebar-toggle').isVisible() && !await page.locator('#module-sidebar').evaluate(node => !node.inert)) await page.locator('#sidebar-toggle').click();
    if (!await page.locator('.system-switcher').evaluate(node => node.open)) await page.locator('.system-switcher summary').click();
    await page.locator('.system-switcher summary[aria-expanded="true"]').waitFor();
    await page.locator('.system-switcher-list[aria-busy="true"]').waitFor({ state: 'detached' });
  };
  await open();
  await page.locator('.system-switcher-list a').first().waitFor();
  assert.deepEqual(await page.locator('.system-switcher-list a[href*="/switch-system/"]').allTextContents(), registry.slice(0, 5).map(system => system.name));
  assert.equal(await page.locator('[aria-current="true"]').textContent(), registry[5].name + ' (current)');
  const result = await (await context.request.get(app.origin + '/api/navigation/systems')).json();
  assert.equal(result.authorized_systems.length, 6);
  assert.equal(JSON.stringify(result).includes('launchUrl'), false);
  assert.equal(JSON.stringify(result).includes(portal.accessTokens()[0]), false);
  assert.equal((await context.request.get(app.origin + '/api/navigation/systems/7/open', { maxRedirects: 0 })).status(), 403);
  assert.equal((await context.request.get(app.origin + '/api/navigation/systems/8/open', { maxRedirects: 0 })).status(), 403);
  const approved = await context.request.get(app.origin + '/api/navigation/systems/1/open?url=https://attacker.example', { maxRedirects: 0 });
  assert.equal(approved.status(), 303);
  assert.equal(approved.headers().location, portal.networkOrigin + '/switch-system/1');
  for (const system of registry.slice(0, 5)) {
    await open();
    await page.getByRole('link', { name: system.name, exact: true }).click();
    await page.waitForURL(system.launchUrl);
    assert.equal(await page.locator('h1').textContent(), system.name);
    await page.goBack();
    await page.locator('#app-view:not(.hidden)').waitFor();
  }
  assert.equal(portal.accessTokens().length, tokenCount, 'Switching must reuse existing LOS browser authentication');
  assert.equal(portal.navigationEvents().filter(event => event.kind === 'home').length, 0);
  // Header Home reaches the existing Your Systems page using the Portal cookie.
  await page.locator('.module-header #home-btn svg').click();
  await page.waitForURL(portal.networkOrigin + '/app');
  assert.match(await page.locator('body').textContent(), /Your Systems/);
  assert.ok((await context.cookies()).some(cookie => cookie.name === 'mock-identity'));
  await page.goBack();
  await page.locator('#app-view:not(.hidden)').waitFor();
  await page.locator('.module-header #home-btn span').click();
  await page.waitForURL(portal.networkOrigin + '/app');
  assert.equal(portal.accessTokens().length, tokenCount);
  await page.goBack();
  await page.locator('#app-view:not(.hidden)').waitFor();
  assert.equal(portal.navigationEvents().filter(event => event.kind === 'module' && (!event.hasBrowserSession || event.hasBearer)).length, 0);
  assert.equal(portal.navigationEvents().filter(event => event.kind === 'registry').length, 0);
  assert.equal(portal.navigationEvents().filter(event => event.kind === 'userinfo' && (!event.bearer || event.hasCookie)).length, 0);
  // Revoke an entry after the menu is rendered; the server must recheck on click.
  await open();
  portal.setSystems(subject, registry.map(system => system.id === 1 ? { ...system, hasAccess: false } : system));
  await page.getByRole('link', { name: registry[0].name, exact: true }).click();
  await page.waitForURL(portal.networkOrigin + '/switch-system/1');
  assert.match(await page.locator('body').textContent(), /not authorized/);
  await page.goBack();
  await page.locator('#app-view:not(.hidden)').waitFor();
  await open();
  await page.locator('.system-switcher-list a').first().waitFor();
  assert.equal(await page.getByRole('link', { name: registry[0].name, exact: true }).count(), 0);
  portal.setSystems(subject, registry);
  await page.locator('.system-switcher summary').click(); await open();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await open();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    for (const theme of ['dark', 'light']) {
      if (width <= 760) await page.keyboard.press('Escape');
      await page.getByRole('button', { name: `Switch to ${theme === 'dark' ? 'Dark' : 'Light'} Theme`, exact: true }).click();
      await open();
      assert.equal(await page.locator('.system-switcher-list a').count(), 6);
    }
  }
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#sidebar-toggle').click();
  // Close/reopen disclosure while collapsed; opening expands readable full names.
  if (await page.locator('.system-switcher').evaluate(node => node.open)) await page.locator('.system-switcher summary').click();
  await open();
  assert.equal(await page.locator('#module-sidebar').evaluate(node => node.getBoundingClientRect().width), 240);
  assert.equal(await page.locator('#home-btn').getAttribute('href'), '/api/auth/lenog/home');
  mkdirSync('generated-artifacts/system-switcher', { recursive: true });
  await page.screenshot({ path: 'generated-artifacts/system-switcher/desktop-light.png', fullPage: true });
  await page.getByRole('button', { name: 'Switch to Dark Theme', exact: true }).click();
  await page.screenshot({ path: 'generated-artifacts/system-switcher/desktop-dark.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 }); await open();
  await page.screenshot({ path: 'generated-artifacts/system-switcher/mobile.png' });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const status of [401, 404, 503]) {
    portal.setRegistryStatus(status);
    await page.locator('.system-switcher summary').click(); await open();
    assert.equal(await page.locator('.system-switcher-list a[href*="/switch-system/"]').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Try again', exact: true }).isVisible(), true);
  }
  portal.setRegistryStatus(null);
  for (const body of [
    { sub: 'different-subject', current_system_id: 6, authorized_systems: [] },
    { sub: subject, current_system_id: 6, authorized_systems: [], padding: 'x'.repeat(1024 * 1024 + 1) },
  ]) {
    portal.setUserInfoBody(subject, body);
    const invalid = await context.request.get(app.origin + '/api/navigation/systems');
    assert.equal(invalid.status(), 503);
    assert.equal((await invalid.json()).authorized_systems, undefined);
  }
  portal.setUserInfoBody(subject, undefined);
  portal.setCatalogEnabled(false);
  const withoutScope = await context.request.get(app.origin + '/api/navigation/systems');
  assert.equal(withoutScope.status(), 409);
  assert.equal((await withoutScope.json()).selectorUrl, portal.networkOrigin + '/switch-system');
  portal.setCatalogEnabled(true);
  portal.setSystems(subject, registry.map(row => row.id === 6 ? { ...row, hasAccess: false } : row));
  const deniedSource = await context.request.get(app.origin + '/api/navigation/systems');
  assert.equal(deniedSource.status(), 503);
  assert.equal((await deniedSource.json()).authorized_systems, undefined);
  portal.setSystems(subject, registry);
  assert.equal((await context.request.get(app.origin + '/api/navigation/systems')).headers()['cache-control'], 'no-store');
  // Staff recovery cannot inherit grants from its local Admin role.
  const adminId = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Recovery Admin','recovery@fixture.test','unused','admin')").run().lastInsertRowid;
  const recovery = await browser.newContext(); t.after(() => recovery.close());
  const cookie = issueFixtureSession(app.db, adminId, app.secret);
  await recovery.addCookies([{ name: 'connect.sid', value: cookie.slice('connect.sid='.length), url: app.origin }]);
  assert.equal((await recovery.request.get(app.origin + '/api/navigation/systems')).status(), 403);
  app.db.prepare("UPDATE users SET status='rejected' WHERE id=?").run(adminId);
  assert.equal((await recovery.request.get(app.origin + '/api/navigation/systems')).status(), 401);
  const anonymous = await browser.newContext(); t.after(() => anonymous.close());
  assert.equal((await anonymous.request.get(app.origin + '/api/navigation/systems')).status(), 401);
  // Existing LOS sessions start fresh OIDC for a destination/renewal; retain identity,
  // local permissions and original module deadline, with fresh state/nonce/PKCE.
  const getSession = () => app.db.prepare('SELECT sid,data FROM sessions').all().map(row => ({ ...row, data: JSON.parse(row.data) })).find(row => row.data.portal?.sub === subject);
  const beforeRenewal = getSession();
  const startRenewal = async () => {
    const response = await context.request.get(app.origin + '/api/auth/lenog/login?silent=0&returnTo=//attacker.example', { maxRedirects: 0 });
    assert.equal(response.status(), 302);
    return response.headers().location;
  };
  const auth1 = await startRenewal();
  const currentAuthSession = getSession();
  assert.equal(currentAuthSession.data.lenog.binding.sub, subject);
  const auth2 = await startRenewal();
  for (const field of ['state','nonce','code_challenge']) assert.notEqual(new URL(auth1).searchParams.get(field), new URL(auth2).searchParams.get(field));
  const callback = await context.request.get(app.origin + '/api/auth/lenog/callback?' + portal.authorize(auth2, { sub: subject, name: 'Switch User', email: 'switch@fixture.test' }), { maxRedirects: 0 });
  assert.equal(callback.headers().location, '/');
  const afterRenewal = getSession();
  assert.equal(afterRenewal.data.ssoLoginAt, beforeRenewal.data.ssoLoginAt);
  assert.notEqual(afterRenewal.sid,beforeRenewal.sid);
  assert.ok(afterRenewal.data.portal.expiresAt <= Date.now() + 600000);
  const mismatchedAuth = await startRenewal();
  const mismatch = await context.request.get(app.origin + '/api/auth/lenog/callback?' + portal.authorize(mismatchedAuth, { sub: 'different-user', name: 'Different User', email: 'different@fixture.test' }), { maxRedirects: 0 });
  assert.match(mismatch.headers().location, /sso_error=identity_mismatch/);
  assert.equal(getSession().data.portal.sub, subject);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM users WHERE email='different@fixture.test'").get().n, 0);
  await page.goto(app.origin);
  await page.locator('#app-view:not(.hidden)').waitFor();
  await open();
  // The open list expires without another user action and keeps only the selector.
  await page.route('**/api/navigation/systems', async route => {
    const original = await route.fetch(); const body = await original.json();
    await route.fulfill({ response: original, json: { ...body, expiresAt: Date.now() + 1000 } });
  });
  await page.locator('.system-switcher summary').click(); await open();
  await page.getByText('Your system list has expired.', { exact: true }).waitFor();
  assert.equal(await page.locator('.system-switcher-list a[href*="/switch-system/"]').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Open LOS system selector', exact: true }).isVisible(), true);
  await page.unroute('**/api/navigation/systems');
  for (const row of app.db.prepare('SELECT sid,data FROM sessions').all()) {
    const data = JSON.parse(row.data);
    if (data.portal?.sub === subject) { data.portal.expiresAt = 0; app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(data), row.sid); }
  }
  const expired = await context.request.get(app.origin + '/api/navigation/systems/2/open', { maxRedirects: 0 });
  assert.equal(expired.status(), 401);
  assert.match(await expired.text(), /Open LOS system selector/);
  // Portal browser expiry is independent of Ticketing's cookie.
  await context.clearCookies({ name: 'mock-identity' });
  await page.goto(portal.networkOrigin + '/switch-system/1');
  assert.match(await page.locator('body').textContent(), /LOS session expired/);
  assert.deepEqual(app.db.prepare('SELECT * FROM tickets ORDER BY id').all(), originalTickets);
  const businessProfile = rows => rows.map(({ portal_synced_at, ...row }) => row);
  assert.deepEqual(businessProfile(app.db.prepare('SELECT * FROM users WHERE id != ? ORDER BY id').all(adminId)), businessProfile(originalUsers));
  assert.deepEqual(errors, []);
});
