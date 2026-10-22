import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';

// Exercise the real signed cookie, OIDC code/PKCE verification, expired session
// transition and identity binding against isolated storage and a local issuer.
test('expired-session reauthorization denies API access, rejects account switches and retains the absolute deadline', async t => {
  const app = await isolatedApp(t);
  const clientId = 'reauth-client', clientSecret = 'reauth-secret';
  const portal = await startMockLenog(app.root, { clientId, clientSecret });
  t.after(() => portal.close());
  await app.start({ SSO_ISSUER: portal.issuer, SSO_CLIENT_ID: clientId, SSO_CLIENT_SECRET: clientSecret, NODE_TLS_REJECT_UNAUTHORIZED: '0' });
  let cookie = '';
  const request = async path => {
    const response = await fetch(app.origin + path, { headers: { Cookie: cookie }, redirect: 'manual' });
    for (const header of response.headers.getSetCookie()) cookie = header.split(';')[0];
    return response;
  };
  const start = await request('/api/auth/lenog/login');
  const claims = { sub: 'reauth-original', email: 'reauth-original@fixture.test', email_verified: true };
  await request('/api/auth/lenog/callback?' + portal.authorize(start.headers.get('location'), claims));
  const original = app.db.prepare('SELECT sid,data FROM sessions').all().map(row => ({ ...row, data: JSON.parse(row.data) })).find(row => row.data.userId);
  original.data.portal.expiresAt = Date.now() - 1;
  app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(original.data), original.sid);
  const expiredResponse = await request('/api/auth/me');
  assert.equal(expiredResponse.status, 401);
  const { renewal: recoveryHint } = await expiredResponse.json();
  assert.equal(recoveryHint.recoverable, true);
  assert.equal(recoveryHint.userId, original.data.userId);
  assert.equal(recoveryHint.absoluteExpiresAt, original.data.ssoLoginAt + 86400000);
  const recoverable = app.db.prepare('SELECT data FROM sessions').all().map(row => JSON.parse(row.data)).find(row => row.reauthBinding);
  assert.ok(recoverable);
  assert.equal(recoverable.userId, undefined);
  assert.equal(recoverable.portal, undefined, 'expired bearer token is discarded');
  assert.equal((await request('/api/tickets')).status, 401);
  for (let i = 0; i < 3; i++) assert.equal((await request('/api/auth/me')).status, 401);
  const renewal = await request('/api/auth/lenog/login?silent=0&returnTo=%2Fauth-resumed.html');
  assert.equal((await request('/api/auth/me')).status, 401, 'background polling must preserve the pending OIDC cookie');
  const mismatch = await request('/api/auth/lenog/callback?' + portal.authorize(renewal.headers.get('location'), {
    sub: 'reauth-impostor', email: 'impostor@fixture.test', email_verified: true,
  }));
  assert.match(mismatch.headers.get('location'), /^\/auth-resumed.html\?sso_error=identity_mismatch$/);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM users WHERE email='impostor@fixture.test'").get().n, 0);
  assert.equal((await request('/api/tickets')).status, 401);
  const retry = await request('/api/auth/lenog/login?silent=0&returnTo=%2Fauth-resumed.html');
  const success = await request('/api/auth/lenog/callback?' + portal.authorize(retry.headers.get('location'), claims));
  assert.equal(success.headers.get('location'), '/auth-resumed.html');
  assert.equal((await request('/api/auth/me')).status, 200);
  const renewed = app.db.prepare('SELECT data FROM sessions').all().map(row => JSON.parse(row.data)).find(row => row.userId);
  assert.equal(renewed.ssoLoginAt, original.data.ssoLoginAt);
  assert.equal(renewed.userId, original.data.userId);
  assert.ok(renewed.portal.expiresAt > Date.now());
});
