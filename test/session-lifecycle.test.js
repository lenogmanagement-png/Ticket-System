import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';

// No shared database, provider credential, or production account is used.
for (const tokenLifetime of [30, 600]) {
  test(`concurrent explicit renewal consumes one rotating grant with a ${tokenLifetime}s token`, async t => {
    const app = await isolatedApp(t);
    const portal = await startMockLenog(app.root, { clientId: 'lifecycle', clientSecret: 'fixture-only', refreshTokens: true, tokenLifetime });
    t.after(() => portal.close());
    await app.start({ SSO_ISSUER: portal.issuer, SSO_CLIENT_ID: 'lifecycle', SSO_CLIENT_SECRET: 'fixture-only', NODE_TLS_REJECT_UNAUTHORIZED: '0' });
    let serverErrors='';app.serverProcess.stderr.on('data',bytes=>{serverErrors+=bytes;});
    let cookie = '';
    const request = async (path, method = 'GET') => {
      let response;
      try { response=await fetch(app.origin + path, { method, redirect: 'manual', headers: { Cookie: cookie } }); }
      catch(error){throw new Error(`${method} ${path}: ${error.cause?.code||error.message}; fixture server exit=${app.serverProcess.exitCode}; ${serverErrors}`,{cause:error});}
      for (const h of response.headers.getSetCookie()) cookie = h.split(';')[0];
      const body=await response.arrayBuffer();
      return new Response(body,{status:response.status,headers:response.headers});
    };
    const login = await request('/api/auth/lenog/login');
    await request('/api/auth/lenog/callback?' + portal.authorize(login.headers.get('location'), { sub: 'lifecycle', email: 'lifecycle@fixture.invalid' }));
    const row = app.db.prepare('SELECT sid,data FROM sessions').all().find(r => JSON.parse(r.data).userId);
    const data = JSON.parse(row.data);
    const snapshot = app.db.prepare('SELECT * FROM users').all();
    data.portal.expiresAt = Date.now() - 1;
    app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(data), row.sid);
    portal.setRefreshDelay(100);
    const responses = await Promise.all(Array.from({ length: 10 }, () => request('/api/auth/renew', 'POST')));
    assert.deepEqual(responses.map(r => r.status), Array(10).fill(200));
    assert.equal(portal.navigationEvents().filter(e => e.kind === 'refresh').length, 1);
    assert.deepEqual(app.db.prepare('SELECT * FROM users').all(), snapshot);
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n, 0);
    const renewed = JSON.parse(app.db.prepare('SELECT data FROM sessions WHERE sid=?').get(row.sid).data);
    assert.equal(renewed.ssoLoginAt, data.ssoLoginAt);
    assert.ok(renewed.portal.renewAfter > Date.now());
    assert.equal((await request('/api/users')).status, 403);
    renewed.portal.expiresAt=Date.now()-1;
    app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(renewed),row.sid);
    portal.setRefreshStatus(503);
    const outage=await Promise.all(Array.from({length:10},()=>request('/api/auth/renew','POST')));
    assert.deepEqual(outage.map(r=>r.status),Array(10).fill(503));
    assert.equal(portal.navigationEvents().filter(e=>e.kind==='refresh').length,2,'an outage burst shares one failed grant and a persisted retry delay');
    let retained=JSON.parse(app.db.prepare('SELECT data FROM sessions WHERE sid=?').get(row.sid).data);
    assert.equal(retained.portal.refreshToken,renewed.portal.refreshToken);
    assert.equal(retained.userId,renewed.userId);
    delete retained.portal.refreshRetryAt;
    app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(retained),row.sid);
    portal.setRefreshStatus(401);portal.setRefreshError('invalid_client');
    assert.equal((await request('/api/auth/me')).status,503,'client registration failure must not revoke the user session');
    retained=JSON.parse(app.db.prepare('SELECT data FROM sessions WHERE sid=?').get(row.sid).data);
    assert.equal(retained.portal.refreshToken,renewed.portal.refreshToken);
    assert.equal(retained.userId,renewed.userId);
    portal.setRefreshStatus(null);portal.setRefreshError(null);
    // Advance only the retry deadline in this isolated fixture.
    delete retained.portal.refreshRetryAt;
    app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(retained),row.sid);
    assert.equal((await request('/api/auth/me')).status,200);
    await new Promise(setImmediate);
    assert.doesNotMatch(serverErrors,/SESSION_WRITE_CONFLICT/,'responses must not save refreshed snapshots after releasing the session lock');
  });
}

import { chromium } from 'playwright-core';
import { spawnSync } from 'node:child_process';
const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
test('Active Accounts survives repeated real 30-second token renewal with filters, drafts and permissions intact',
  { timeout: 100000, skip: !executablePath }, async t => {
    const app = await isolatedApp(t);
    app.db.prepare("INSERT INTO users(name,email,password_hash,role,status) VALUES ('Lifecycle Admin','admin-lifecycle@fixture.invalid','!sso','admin','active')").run();
    const portal = await startMockLenog(app.root, { clientId: 'active-accounts', clientSecret: 'fixture-only', refreshTokens: true, tokenLifetime: 30 });
    t.after(() => portal.close());
    await app.start({ SSO_ISSUER: portal.issuer, SSO_CLIENT_ID: 'active-accounts', SSO_CLIENT_SECRET: 'fixture-only', NODE_TLS_REJECT_UNAUTHORIZED: '0' });
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    // A Lax Portal cookie cannot be used for cross-site iframe authorization.
    await context.addCookies([{ name: 'mock-identity', value: portal.browserIdentity({ sub: 'active-accounts', email: 'admin-lifecycle@fixture.invalid', email_verified: true }), domain: '127.0.0.1', path: '/', sameSite: 'Lax', secure: true }]);
    const page = await context.newPage();
    await page.goto(app.origin + '/?view=users');
    await page.locator('#users-view:not(.hidden)').waitFor();
    await page.locator('#user-directory-search').fill('admin-lifecycle');
    const users = app.db.prepare('SELECT * FROM users').all();
    const marker = await page.evaluate(() => window.lifecycleMarker = crypto.randomUUID());
    let navigations = 0;
    page.on('request', r => { if (r.isNavigationRequest() && r.frame() === page.mainFrame()) navigations++; });
    const start = Date.now();
    // Exercise the native 20-second poll over multiple actual token lifetimes.
    for (let cycle = 0; cycle < 3; cycle++) {
      await page.waitForTimeout(22000);
      assert.equal(await page.locator('.session-notice').isVisible(), false);
      assert.equal(await page.locator('#users-view').isVisible(), true);
      assert.equal(await page.locator('#user-directory-search').inputValue(), 'admin-lifecycle');
    }
    assert.ok(portal.navigationEvents().filter(e => e.kind === 'refresh').length >= 3);
    await page.evaluate(() => showView('submit'));
    await page.locator('#ticket-form [name="title"]').fill('Retained lifecycle draft');
    // A sleeping tab can miss pre-expiry renewal and must recover on return.
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
    const row = app.db.prepare('SELECT sid,data FROM sessions').all().find(r => JSON.parse(r.data).userId);
    const data = JSON.parse(row.data); data.portal.expiresAt = Date.now() - 1;
    app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(data), row.sid);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
    assert.equal(await page.evaluate(() => refreshSessionRole()), true);
    for (const view of ['dashboard', 'tickets', 'capa-dashboard', 'capa-register', 'uauc-dashboard', 'uauc-register', 'users', 'submit']) {
      await page.evaluate(view => showView(view), view);
      assert.equal(await page.evaluate(() => refreshSessionRole()), true);
      assert.equal(await page.locator('.session-notice').isVisible(), false);
    }
    assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(), 'Retained lifecycle draft');
    assert.equal(await page.evaluate(() => lifecycleMarker), marker);
    assert.equal(navigations, 0);
    assert.deepEqual(app.db.prepare('SELECT * FROM users').all(), users);
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n, 0);
    assert.equal(portal.navigationEvents().filter(e => e.kind === 'authorize').length, 1);
    console.log(JSON.stringify({ activeAccountsSeconds: (Date.now() - start) / 1000, providerTokenSeconds: 30, refreshes: portal.navigationEvents().filter(e => e.kind === 'refresh').length, navigations }));
  });
