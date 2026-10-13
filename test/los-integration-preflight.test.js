import test from 'node:test';
import assert from 'node:assert/strict';
import { checkLOSIntegration } from '../src/losIntegrationPreflight.js';

const issuer = 'https://portal.example/api';
const discovery = { issuer, grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], scopes_supported: ['openid', 'profile', 'email'],
  authorization_endpoint: 'https://portal.example/api/oidc/authorize', token_endpoint: 'https://portal.example/api/oidc/token',
  userinfo_endpoint: 'https://portal.example/api/oidc/userinfo', jwks_uri: 'https://portal.example/api/sso/jwks.json' };
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const options = { issuer, ticketingOrigin: 'https://ticketing.example', workspaceSourceSha256: 'workspace' };

test('live preflight distinguishes public endpoint evidence from authenticated integration and never authorizes publishing', async () => {
  const requests = [];
  const result = await checkLOSIntegration({ ...options, request: async (url, init) => {
    requests.push({ url: url.href, init });
    if (url.pathname.endsWith('openid-configuration')) return json(discovery);
    if (url.pathname === '/versionz') return json({ sourceSha256: 'older-release' });
    if (url.hostname === 'portal.example' && url.pathname === '/api/navigation/systems') return json({ error: 'Sign in' }, 401, { 'x-clerk-auth-status': 'signed-out' });
    return json({ error: 'Not found' }, 404);
  } });
  assert.equal(result.discovery.issuerVerified, true);
  assert.equal(result.authenticatedRegistry.status, 'not-tested');
  assert.equal(result.publishedTicketing.navigationStatus, 404);
  assert.equal(result.publishedTicketing.matchesWorkspace, false);
  assert.equal(result.publicationRecommended, false);
  assert.equal(requests.length, 7);
  assert.equal(requests.some(({ init }) => init.headers.Authorization), false);
  assert.equal(requests.some(({ init }) => init.method !== 'GET' || init.redirect !== 'manual'), false);
});

test('preflight uses only a supplied test token, sanitizes evidence, and still requires real browser verification', async () => {
  const accessToken = 'explicit-test-token';
  const result = await checkLOSIntegration({ ...options, accessToken, request: async (url, init) => {
    if (url.pathname.endsWith('openid-configuration')) return json(discovery);
    if (url.pathname === '/versionz') return json({ sourceSha256: 'workspace' });
    if (url.pathname === '/api/oidc/userinfo') {
      assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
      return json({ sub: 'private-test-subject', email: 'private@fixture.test', current_system_id: 1, authorized_systems: [{ id: 1, name: 'Official registry name', launchUrl: 'https://module.example/sso/start?private_config=value' }] });
    }
    if (url.pathname === '/api/navigation/systems' && init.headers.Authorization) return json([
      { id: 'allowed', name: 'Official registry name', hasAccess: true, launchUrl: 'https://module.example/sso/start?private_config=value' },
      { id: 'denied', name: 'Denied registry name', hasAccess: false, launchUrl: 'https://denied.example/sso/start' },
    ]);
    return json({}, 401);
  } });
  assert.equal(result.authenticatedRegistry.status, 'verified-for-supplied-test-token');
  assert.deepEqual(result.authenticatedRegistry.systems, [{ id: 1, name: 'Official registry name' }]);
  assert.equal(result.realCrossSystemBrowserVerification, 'not-performed');
  assert.equal(result.publicationRecommended, false);
  for (const secret of [accessToken, 'private-test-subject', 'private@fixture.test', 'private_config', 'Denied registry name']) assert.equal(JSON.stringify(result).includes(secret), false);
});

test('preflight never forwards verification credentials to a mismatched discovery issuer or UserInfo origin', async () => {
  for (const invalid of [{ ...discovery, issuer: 'https://other.example/api' }, { ...discovery, userinfo_endpoint: 'https://other.example/userinfo' }]) {
    const requests = [];
    const result = await checkLOSIntegration({ ...options, accessToken: 'private-token', request: async (url, init) => {
      requests.push(init);
      return url.pathname.endsWith('openid-configuration') ? json(invalid) : json({}, 401);
    } });
    assert.equal(requests.some(init => init.headers.Authorization), false);
    assert.equal(result.authenticatedRegistry.status, 'not-tested');
    assert.equal(result.publicationRecommended, false);
  }
});

test('central navigation preflight rejects SPA-shell false positives for guide and selector routes', async () => {
  const shell = '<!doctype html><html><script src="/assets/app.js"></script><div id="root"></div></html>';
  const result = await checkLOSIntegration({ ...options, request: async url => {
    if (url.pathname.endsWith('openid-configuration')) return json(discovery);
    if (url.pathname === '/assets/app.js') return new Response('const routes = ["/", "/app"];', { headers: { 'content-type': 'application/javascript' } });
    if (['/', '/docs/switch-system-integration.md', '/switch-system'].includes(url.pathname)) return new Response(shell, { headers: { 'content-type': 'text/html' } });
    return json({}, 401);
  } });
  assert.equal(result.centralNavigation.guide.localAvailable, false);
  assert.equal(result.centralNavigation.guide.publicMarkdownAvailable, false);
  assert.equal(result.centralNavigation.guide.publicResponseIsPortalShell, true);
  assert.equal(result.centralNavigation.selector.responseIsPortalShell, true);
  assert.equal(result.centralNavigation.selector.routeMarkerObservedInPublicBundle, false);
  assert.equal(result.centralNavigation.selector.authenticatedRouteContractVerified, false);
  assert.equal(result.publicationRecommended, false);
});

test('guide/route/catalog presence is reported as evidence without guessing contracts or accepting catalog destinations', async () => {
  const shell = '<!doctype html><script src="/assets/app.js"></script>';
  const guide = '# Switch System integration\nUse the centrally authorized selector.\n';
  const result = await checkLOSIntegration({ ...options, localGuideText: guide, accessToken: 'private-catalog-test-token', request: async (url, init) => {
    if (url.pathname.endsWith('openid-configuration')) return json(discovery);
    if (url.pathname === '/') return new Response(shell);
    if (url.pathname === '/assets/app.js') return new Response('const route = "/switch-system/:id";');
    if (url.pathname === '/docs/switch-system-integration.md') return new Response(guide, { headers: { 'content-type': 'text/markdown' } });
    if (url.pathname === '/switch-system') return json({}, 401);
    if (url.pathname === '/api/oidc/userinfo') return json({ sub: 'private-subject', los: { catalog: ['unknown-schema-private-value'] } });
    if (url.pathname === '/api/navigation/systems' && init.headers.Authorization) return json([]);
    return json({}, 401);
  } });
  assert.equal(result.centralNavigation.guide.localAvailable, true);
  assert.equal(result.centralNavigation.guide.publicMarkdownAvailable, true);
  assert.equal(result.centralNavigation.selector.routeMarkerObservedInPublicBundle, true);
  assert.equal(result.centralNavigation.selector.authenticatedRouteContractVerified, false);
  assert.equal(result.centralNavigation.losUserInfoCatalog.status, 'absent-or-invalid-for-supplied-test-token');
  assert.equal(result.centralNavigation.losUserInfoCatalog.schemaVerified, false);
  assert.equal(result.publicationRecommended, false);
  assert.equal(JSON.stringify(result).includes('unknown-schema-private-value'), false);
  assert.equal(JSON.stringify(result).includes('private-catalog-test-token'), false);
});
