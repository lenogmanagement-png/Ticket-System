import assert from 'node:assert/strict';
import test from 'node:test';
import { deploymentUrl, ssoRedirectUri, publishedRuntime, PUBLISHED_SSO_CALLBACK } from '../src/ssoDeployment.js';
import { checkDeployment } from '../scripts/check-sso-deployment.js';

const req = { protocol: 'https', get: () => 'preview.replit.dev' };
const callback = 'https://ticketing.replit.app/api/auth/lenog/callback';

test('production uses the confirmed published callback and never trusts the request Host as its callback', () => {
  for (const env of [{ NODE_ENV: 'production' }, { REPLIT_DEPLOYMENT: '1' }, { REPLIT_DEPLOYMENT: 'true' }]) {
    assert.equal(publishedRuntime(env), true);
    assert.equal(ssoRedirectUri(req, env), PUBLISHED_SSO_CALLBACK);
    assert.equal(ssoRedirectUri(req, { ...env, SSO_REDIRECT_URI: callback }), callback);
    for (const invalid of [
      'https://preview.replit.dev/api/auth/lenog/callback',
      'https://replit.com/@owner/editor/api/auth/lenog/callback',
      'https://old.repl.co/api/auth/lenog/callback',
      'http://ticketing.replit.app/api/auth/lenog/callback',
      'https://127.0.0.1/api/auth/lenog/callback',
      'https://localhost/api/auth/lenog/callback',
      'https://[::1]/api/auth/lenog/callback',
      'https://secret@ticketing.replit.app/api/auth/lenog/callback',
      callback + '?code=test', callback + '#state', 'https://ticketing.replit.app/',
    ]) assert.throws(() => ssoRedirectUri(req, { ...env, SSO_REDIRECT_URI: invalid }), undefined, invalid);
  }
  assert.equal(ssoRedirectUri(req, {}), 'https://preview.replit.dev/api/auth/lenog/callback');
  assert.equal(deploymentUrl('https://tickets.lenog.example').origin, 'https://tickets.lenog.example');
});

test('deployment diagnostic identifies the Replit hosting gate before checking app authentication', async () => {
  await assert.rejects(checkDeployment('https://ticketing.replit.app', {
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://replit.com/deployment-login?goto=app' } }),
  }), /Replit hosting requires sign-in before the app is reached/);
  await assert.rejects(checkDeployment('https://preview.replit.dev', {
    fetchImpl: () => assert.fail('must not probe or expose a development host'),
  }), /published application domain/);
});

test('deployment diagnostic verifies hosting and authentication without claiming a real-user login', async () => {
  const issuer = 'https://portal.replit.app/api';
  const fetchImpl = async (value, options) => {
    assert.equal(options.redirect, 'manual');
    const url = new URL(value);
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/healthz') return json({ status: 'ok' });
    if (url.pathname.endsWith('/.well-known/openid-configuration')) return json({ issuer, authorization_endpoint: issuer + '/oidc/authorize' });
    if (url.pathname === '/api/auth/lenog/login') {
      const authorize = new URL(issuer + '/oidc/authorize');
      authorize.search = new URLSearchParams({ redirect_uri: callback, prompt: 'none', response_type: 'code', code_challenge_method: 'S256', state: 'test', nonce: 'test', code_challenge: 'test', client_id: 'test' });
      return new Response(null, { status: 302, headers: { location: authorize.href, 'set-cookie': 'connect.sid=test; HttpOnly; Secure; SameSite=Lax' } });
    }
    return json({ error: 'Not authenticated.' }, 401);
  };
  const report = await checkDeployment('https://ticketing.replit.app', { issuer, fetchImpl });
  assert.match(report.hosting, /without Replit/);
  assert.match(report.verification, /still required/);
  await assert.rejects(checkDeployment('https://ticketing.replit.app', {
    issuer, fetchImpl: async (url, options) => {
      const response = await fetchImpl(url, options);
      if (new URL(url).pathname === '/api/auth/lenog/login') {
        const auth = new URL(response.headers.get('location'));
        auth.searchParams.set('redirect_uri', 'https://preview.replit.dev/api/auth/lenog/callback');
        response.headers.set('location', auth.href);
      }
      return response;
    },
  }), /callback is not on this published app origin/);
});
