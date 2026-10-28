import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
async function fixture(t) {
  const app = await isolatedApp(t);
  const clientId = 'renewal-client', clientSecret = 'renewal-secret';
  const portal = await startMockLenog(app.root, { clientId, clientSecret });
  t.after(() => portal.close());
  await app.start({ SSO_ISSUER: portal.issuer, SSO_CLIENT_ID: clientId, SSO_CLIENT_SECRET: clientSecret, NODE_TLS_REJECT_UNAUTHORIZED: '0' });
  return { ...app, portal };
}
const claims = { sub: 'renewal-user', email: 'renewal@fixture.test', email_verified: true };
function session(app) {
  return app.db.prepare('SELECT sid,data FROM sessions').all().map(row => ({ ...row, data: JSON.parse(row.data) })).find(row => row.data.userId);
}
function updateSession(app, mutate) {
  const row = session(app);
  mutate(row.data);
  app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(row.data), row.sid);
  return row;
}

test('background OIDC renewal binds identity, preserves absolute expiry, and never becomes interactive', async t => {
  const app = await fixture(t);
  let cookie = '';
  const request = async path => {
    const response = await fetch(app.origin + path, { redirect: 'manual', headers: { Cookie: cookie } });
    for (const header of response.headers.getSetCookie()) cookie = header.split(';')[0];
    return response;
  };
  assert.equal((await request('/api/auth/lenog/login?background=1')).headers.get('location'), '/auth-resumed.html?sso_error=expired');
  const login = await request('/api/auth/lenog/login');
  await request('/api/auth/lenog/callback?' + app.portal.authorize(login.headers.get('location'), claims));
  const original = session(app).data;
  const begin = () => request('/api/auth/lenog/login?background=1&silent=0&returnTo=%2F');
  const mismatch = await begin();
  assert.equal(new URL(mismatch.headers.get('location')).searchParams.get('prompt'), 'none');
  const denied = await request('/api/auth/lenog/callback?' + app.portal.authorize(mismatch.headers.get('location'), { ...claims, sub: 'other-user' }));
  assert.equal(denied.headers.get('location'), '/auth-resumed.html?sso_error=identity_mismatch');
  assert.equal(session(app).data.userId, original.userId);
  const renewal = await begin();
  const success = await request('/api/auth/lenog/callback?' + app.portal.authorize(renewal.headers.get('location'), claims));
  assert.equal(success.headers.get('location'), '/auth-resumed.html');
  const renewed = session(app).data;
  assert.equal(renewed.ssoLoginAt, original.ssoLoginAt);
  assert.notEqual(renewed.portal.token, original.portal.token);
  const me = await (await request('/api/auth/me')).json();
  assert.equal(me.renewal.expiresAt, renewed.portal.expiresAt);
  assert.equal(me.renewal.absoluteExpiresAt, original.ssoLoginAt + 86400000);
  const interactive = await begin();
  const authorization = new URL(interactive.headers.get('location'));
  const failure = await request('/api/auth/lenog/callback?' + new URLSearchParams({ error: 'login_required', state: authorization.searchParams.get('state'), iss: app.portal.issuer }));
  assert.equal(failure.headers.get('location'), '/auth-resumed.html?sso_error=portal_login_required');
  assert.equal((await request('/api/auth/me')).status, 200, 'silent failure does not discard a still-valid session');
  updateSession(app, data => { data.ssoLoginAt = Date.now() - 86400001; });
  assert.equal((await request('/api/auth/me')).status, 401);
  assert.equal((await begin()).headers.get('location'), '/auth-resumed.html?sso_error=expired');
});

test('browser renews LOS tokens silently without navigation or draft loss; interaction and blocked frames fall back safely',
  { timeout: 90000, skip: executablePath ? false : 'Chromium required' }, async t => {
    const app = await fixture(t);
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    await context.addCookies([{ name: 'mock-identity', value: app.portal.browserIdentity(claims), domain: '127.0.0.1', path: '/', sameSite: 'None', secure: true }]);
    const page = await context.newPage();
    await page.goto(app.origin);
    await page.locator('#app-view:not(.hidden)').waitFor();
    await page.locator('#nav [data-view="submit"]').click();
    await page.locator('#ticket-form [name="title"]').fill('Unsaved renewal draft');
    await page.locator('#ticket-form [name="description"]').fill('Keep my work');
    await page.locator('#ticket-form [name="attachment"]').setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer: Buffer.from('draft fixture') });
    const marker = await page.evaluate(() => window.sessionRenewalMarker = crypto.randomUUID());
    let documents = 0;
    page.on('request', request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++; });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const check = async () => {
      assert.equal(documents, 0);
      assert.equal(await page.evaluate(() => window.sessionRenewalMarker), marker);
      assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(), 'Unsaved renewal draft');
      assert.equal(await page.locator('#ticket-form [name="description"]').inputValue(), 'Keep my work');
      assert.equal(await page.locator('#ticket-form [name="attachment"]').evaluate(input => input.files[0].name), 'draft.png');
      assert.equal(await page.locator('#submit-view').isVisible(), true);
    };
    const original = updateSession(app, data => { data.portal.expiresAt = Date.now() + 45000; });
    await page.evaluate(() => Promise.all([refreshSessionRole(), refreshSessionRole()]));
    const renewed = session(app);
    assert.ok(renewed.data.portal.expiresAt > Date.now() + 60000);
    assert.equal(renewed.data.ssoLoginAt, original.data.ssoLoginAt);
    assert.notEqual(renewed.sid, original.sid, 'renewal rotates the local session ID');
    assert.equal(app.portal.navigationEvents().filter(event => event.kind === 'authorize').length, 2, 'one initial login and one shared silent renewal');
    assert.equal(await page.locator('.session-notice').isVisible(), false);
    await check();
    // A second tab can test failure independently of the per-tab retry throttle.
    const tab = await context.newPage();
    await tab.goto(app.origin);
    await tab.locator('#app-view:not(.hidden)').waitFor();
    app.portal.setAuthorizationError('login_required');
    updateSession(app, data => { data.portal.expiresAt = Date.now() + 45000; });
    await tab.evaluate(() => refreshSessionRole());
    assert.equal(await tab.locator('.session-notice').isVisible(), false);
    assert.equal(app.portal.navigationEvents().filter(event => event.kind === 'authorize').at(-1).prompt, 'none');
    const attempts = app.portal.navigationEvents().filter(event => event.kind === 'authorize').length;
    await tab.evaluate(() => refreshSessionRole());
    assert.equal(app.portal.navigationEvents().filter(event => event.kind === 'authorize').length, attempts, 'failed renewal is throttled');
    await tab.close();
    updateSession(app, data => { data.portal.expiresAt = Date.now() - 1; });
    await page.evaluate(() => refreshSessionRole());
    await page.locator('.session-notice:not(.hidden)').waitFor();
    assert.equal((await context.request.get(app.origin + '/api/tickets')).status(), 401);
    await check();
    app.portal.setAuthorizationError(null);
    const opened = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Continue sign-in', exact: true }).click();
    const popup = await opened;
    await popup.waitForEvent('close');
    await page.evaluate(() => refreshSessionRole());
    assert.equal(await page.locator('.session-notice').isVisible(), false);
    await check();
    // Frame denial does not become a main-document redirect or discard work.
    const blocked = await context.newPage();
    await blocked.goto(app.origin);
    await blocked.locator('#app-view:not(.hidden)').waitFor();
    await blocked.route('**/api/auth/lenog/login?background=1', route => route.abort());
    updateSession(app, data => { data.portal.expiresAt = Date.now() + 45000; });
    await blocked.evaluate(() => refreshSessionRole());
    assert.equal(await blocked.locator('#app-view').isVisible(), true);
    assert.equal(await blocked.locator('.session-notice').isVisible(), false);
    assert.equal(await blocked.locator('iframe').count(), 0);
    await blocked.close();
    await check();
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n, 0, 'drafts never become saved records');
    assert.deepEqual(errors, []);
  });


test('missed renewal survives network interruptions, retries guard-rejected requests once, and logout prevents automatic recovery',
  { timeout: 90000, skip: executablePath ? false : 'Chromium required' }, async t => {
    const app = await fixture(t);
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    await context.addCookies([{ name: 'mock-identity', value: app.portal.browserIdentity(claims), domain: '127.0.0.1', path: '/', sameSite: 'None', secure: true }]);
    const page = await context.newPage();
    await page.goto(app.origin);
    await page.locator('#app-view:not(.hidden)').waitFor();
    await page.locator('#nav [data-view="submit"]').click();
    await page.locator('#ticket-form [name="title"]').fill('Offline unsaved draft');
    const marker = await page.evaluate(() => window.offlineMarker = crypto.randomUUID());
    let documents = 0;
    page.on('request', request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++; });
    await context.setOffline(true);
    const original = updateSession(app, data => { data.portal.expiresAt = Date.now() - 1; });
    assert.equal(await page.evaluate(() => refreshSessionRole()), false);
    assert.equal(await page.locator('.session-notice').isVisible(), false);
    assert.equal(session(app).data.userId, original.data.userId, 'network failure does not log out');
    await context.setOffline(false);
    assert.equal(await page.evaluate(() => refreshSessionRole()), true);
    assert.equal(session(app).data.ssoLoginAt, original.data.ssoLoginAt);
    assert.equal(await page.evaluate(() => window.offlineMarker), marker);
    assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(), 'Offline unsaved draft');
    assert.equal(await page.locator('.session-notice').isVisible(), false);

    // A new tab has no retry throttle from the previous successful renewal.
    const tab = await context.newPage();
    await tab.goto(app.origin);
    await tab.locator('#app-view:not(.hidden)').waitFor();
    updateSession(app, data => { data.portal.expiresAt = Date.now() - 1; });
    assert.ok(await tab.evaluate(() => api('/tickets')));
    assert.equal(await tab.locator('.session-notice').isVisible(), false);
    await tab.close();
    const writer = await context.newPage();
    await writer.goto(app.origin);
    await writer.locator('#app-view:not(.hidden)').waitFor();
    updateSession(app, data => { data.portal.expiresAt = Date.now() - 1; });
    let writes = 0;
    writer.on('request', request => { if (request.url().endsWith('/api/tickets') && request.method() === 'POST') writes++; });
    assert.equal(await writer.evaluate(async () => {
      try { await api('/tickets', { method: 'POST', body: {} }); } catch (error) { return error.status; }
    }), 400);
    assert.equal(writes, 2, 'a guard-rejected write retries once and reaches ordinary input validation');
    assert.equal((await context.request.get(app.origin + '/api/auth/me')).status(), 200);
    await writer.close();
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n, 0);

    // Explicit logout must remove recovery authority even when LOS is still signed in.
    assert.equal((await context.request.post(app.origin + '/api/auth/logout')).status(), 200);
    const loggedOut = await context.request.get(app.origin + '/api/auth/me');
    assert.equal(loggedOut.status(), 401);
    assert.equal((await loggedOut.json()).renewal, undefined);
    const attempts = app.portal.navigationEvents().filter(event => event.kind === 'authorize').length;
    await page.evaluate(() => refreshSessionRole());
    assert.equal(await page.locator('.session-notice').isVisible(), true);
    assert.equal(app.portal.navigationEvents().filter(event => event.kind === 'authorize').length, attempts);
    const denied = await context.request.get(app.origin + '/api/auth/lenog/login?background=1', { maxRedirects: 0 });
    assert.equal(denied.headers().location, '/auth-resumed.html?sso_error=expired');
    assert.equal(documents, 0);
  });

test('renewal begins with two minutes remaining, waits for in-flight API requests across tabs and preserves the absolute deadline',
 {timeout:60000,skip:!executablePath},async t=>{
  const app=await fixture(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({ignoreHTTPSErrors:true});
  await context.addCookies([{name:'mock-identity',value:app.portal.browserIdentity(claims),domain:'127.0.0.1',path:'/',sameSite:'None',secure:true}]);
  const page=await context.newPage();await page.goto(app.origin);await page.locator('#app-view:not(.hidden)').waitFor();
  await page.evaluate(()=>showView('submit'));await page.locator('#ticket-form [name="title"]').fill('Long-lived unsaved work');
  const other=await context.newPage();await other.goto(app.origin);await other.locator('#app-view:not(.hidden)').waitFor();
  let navigations=0;page.on('request',r=>{if(r.isNavigationRequest()&&r.frame()===page.mainFrame())navigations++;});
  const original=updateSession(app,data=>{data.portal.expiresAt=Date.now()+120000;});
  // Simulate another tab with a response still using the old signed session.
  await other.evaluate(()=>{window.holdSession=new Promise(resolve=>window.releaseSession=resolve);navigator.locks.request('ticketing-session-renewal',{mode:'shared'},async()=>{window.sessionHeld=true;await holdSession;});});
  await other.waitForFunction(()=>window.sessionHeld);
  await page.evaluate(()=>{window.preExpiryCheck=refreshSessionRole().then(value=>{window.preExpiryResult=value;});});
  await page.waitForTimeout(100);
  assert.equal(app.portal.navigationEvents().filter(event=>event.kind==='authorize').length,1,'rotation waits for older requests');
  await other.evaluate(()=>releaseSession());
  await page.evaluate(()=>preExpiryCheck);
  assert.equal(await page.evaluate(()=>preExpiryResult),true);
  const renewed=session(app);assert.notEqual(renewed.sid,original.sid,'two-minute threshold renews before expiry');
  assert.equal(renewed.data.ssoLoginAt,original.data.ssoLoginAt);assert.ok(renewed.data.portal.expiresAt>Date.now()+500000);
  assert.equal((await context.request.get(app.origin+'/api/auth/me')).status(),200);
  assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(),'Long-lived unsaved work');
  assert.equal(await page.locator('.session-notice').isVisible(),false);assert.equal(navigations,0);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0);
});
