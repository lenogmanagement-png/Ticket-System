import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createCapaAdapter } from '../src/integrations/capa/adapter.js';
import { capaConfiguration } from '../src/integrations/capa/config.js';
import { capaQuery } from '../src/integrations/capa/contract.js';
import { fixture, capaEnvironment, capaContext, fixtureCredential, jsonResponse } from './capaFixtures.js';

const options = overrides => ({ env: capaEnvironment(), credentialProvider: async identity => fixtureCredential(identity),
  fetchImpl: async () => jsonResponse(fixture('list-response')), ...overrides });
const denied = code => error => error.code === code;

test('CAPA default, production, unverified configuration and absent provider never send requests', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('must not connect'); };
  for (const overrides of [ { NODE_ENV: 'production' }, { NODE_ENV: 'test' }, { REPLIT_DEPLOYMENT: '1' }, { REPLIT_DEPLOYMENT: 'yes' },
    { LENOG_CAPA_ENABLED: 'false' }, { LENOG_CAPA_DEVELOPMENT_VERIFIED: 'false' }, { LENOG_CAPA_AUTHORIZATION_VERIFIED: 'false' },
    { LENOG_CAPA_ACTIVATION_APPROVED: 'false' }, { LENOG_CAPA_AUTH_MODE: 'cookie' }, { LENOG_CAPA_PERSISTENT_CACHE_ENABLED: 'true' },
    { LENOG_CAPA_OIDC_ISSUER: '' }, { LENOG_CAPA_CLIENT_ID: '' }, { LENOG_CAPA_CREDENTIAL_REFERENCE: '' },
    { LENOG_CAPA_TIMEOUT_MS: '10001' }, { LENOG_CAPA_MAX_RETRIES: '3' } ]) {
    const adapter = createCapaAdapter(options({ env: capaEnvironment(overrides), fetchImpl }));
    await assert.rejects(adapter.list(capaContext()), denied('CAPA_NOT_CONNECTED'));
    await assert.rejects(adapter.dashboard(capaContext()), denied('CAPA_NOT_CONNECTED'));
  }
  await assert.rejects(createCapaAdapter({ fetchImpl }).list(capaContext()), denied('CAPA_NOT_CONNECTED'));
  await assert.rejects(createCapaAdapter({ env: capaEnvironment(), fetchImpl }).list(capaContext()), denied('CAPA_NOT_CONNECTED'));
  assert.equal(calls, 0);
});

test('CAPA configuration pins HTTPS origin/path and rejects credentials, private hosts and proxy destinations', () => {
  assert.equal(capaConfiguration(capaEnvironment()).ready, true);
  for (const url of ['http://ops-fixture.test/api/integrations/capa/v1', 'https://evil.test/api/integrations/capa/v1',
    'https://u:p@ops-fixture.test/api/integrations/capa/v1', 'https://ops-fixture.test/api/oebt/capa',
    'https://ops-fixture.test/api/integrations/capa/v1?token=bad', 'https://ops-fixture.test/api/integrations/capa/v1#x',
    'https://ops-fixture.test:444/api/integrations/capa/v1', 'https://127.0.0.1/api/integrations/capa/v1',
    'https://[::1]/api/integrations/capa/v1', 'https://localhost/api/integrations/capa/v1', 'https://example.invalid/api/integrations/capa/v1']) {
    assert.equal(capaConfiguration(capaEnvironment({ LENOG_OPS_CAPA_BASE_URL: url })).ready, false, url);
  }
  const withSlash = capaEnvironment({ LENOG_CAPA_OIDC_ISSUER: 'https://identity-fixture.test/api/' });
  assert.equal(capaConfiguration(withSlash).issuer, withSlash.LENOG_CAPA_OIDC_ISSUER, 'issuer comparison stays exact');
});

test('CAPA GETs preserve official fields, IDs, reference zeros, action order, comments and nulls without forwarding browser credentials', async () => {
  const requests = [], identities = [];
  const adapter = createCapaAdapter(options({ credentialProvider: async identity => { identities.push(identity); return fixtureCredential(identity); },
    fetchImpl: async (url, init) => { requests.push({ url, init }); return jsonResponse(fixture(url.includes('/42') ? 'detail-response' : 'list-response')); } }));
  const result = await adapter.list({ ...capaContext(), cookie: 'untrusted-cookie', authorization: 'untrusted-token', role: 'admin' }, new URLSearchParams({ q: ' A%_\\ B ', issuedTo: 'Synthetic Owner' }));
  assert.deepEqual(result, fixture('list-response'));
  assert.equal(result.data[0].capaNo, '007');
  assert.deepEqual(await adapter.detail(capaContext(), '42'), fixture('detail-response'));
  assert.equal(identities.length, 2);
  for (const { url, init } of requests) {
    assert.ok(url.startsWith('https://ops-fixture.test/api/integrations/capa/v1/reports'));
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store');
    assert.deepEqual(Object.keys(init.headers).sort(), ['Accept', 'Authorization']);
    assert.equal(init.headers.Authorization, 'Bearer synthetic-access-1');
  }
  assert.equal(new URL(requests[0].url).searchParams.get('q'), 'A%_\\ B');
});

test('CAPA requires trusted individually bound read credentials; local admin, asserted roles and mismatched tokens cannot elevate', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonResponse(fixture('list-response')); };
  for (const patch of [{ verified: false }, { managementUserId: 2 }, { managementSubject: 'other' }, { managementIssuer: 'https://evil.test' },
    { resourceSubject: null }, { issuer: 'https://evil.test' }, { audience: 'other' }, { clientId: 'ops-client' },
    { scopes: [] }, { scopes: ['ops:capa:read', 'ops:capa:write'] }, { expiresAt: 0 }, { expiresAt: Date.now() + 600000 },
    { notBefore: Date.now() + 60000 }, { accessToken: 'cookie\r\nInjected: header' }]) {
    const adapter = createCapaAdapter(options({ fetchImpl, credentialProvider: async identity => ({ ...fixtureCredential(identity), ...patch }) }));
    await assert.rejects(adapter.list(capaContext()), denied('CAPA_OPS_AUTH_REQUIRED'));
  }
  await assert.rejects(createCapaAdapter(options({ fetchImpl })).list({ role: 'admin' }), denied('CAPA_OPS_AUTH_REQUIRED'));
  assert.equal(calls, 0);
});

test('CAPA OPS permission denial and revocation take effect on each read with no user pooling or admin fallback', async () => {
  const allowed = new Set([1]); const users = [];
  const adapter = createCapaAdapter(options({ fetchImpl: async (_url, init) => {
    const user = Number(init.headers.Authorization.split('-').at(-1)); users.push(user);
    return allowed.has(user) ? jsonResponse(fixture('list-response')) : jsonResponse({ error: 'sensitive upstream denial' }, 403);
  } }));
  await adapter.list(capaContext(1));
  await assert.rejects(adapter.list({ ...capaContext(2), role: 'admin' }), denied('CAPA_FORBIDDEN'));
  allowed.delete(1);
  await assert.rejects(adapter.list(capaContext(1)), denied('CAPA_FORBIDDEN'));
  assert.deepEqual(users, [1, 2, 1]);
});

test('CAPA allowlists queries and canonical IDs before making an upstream request', async () => {
  let calls = 0;
  const adapter = createCapaAdapter(options({ fetchImpl: async () => { calls++; return jsonResponse(fixture('list-response')); } }));
  for (const query of ['page=0', 'page=01', 'page=100001', 'pageSize=101', 'page=1&page=2', 'status=New', 'q=',
    'q=%20', 'sort=id', 'url=https://evil.test', 'userId=1', 'dateIssuedFrom=2026-02-30', 'dateIssuedFrom=2026-03-01&dateIssuedTo=2026-02-01', 'q=' + 'x'.repeat(201)]) {
    await assert.rejects(adapter.list(capaContext(), new URLSearchParams(query)), denied('CAPA_INVALID_QUERY'));
  }
  for (const id of ['0', '01', '-1', '2147483648', '42/approve', '../reports', '1?x=y', '1e2']) {
    await assert.rejects(async () => adapter.detail(capaContext(), id), denied('CAPA_INVALID_QUERY'));
  }
  assert.equal(calls, 0);
  assert.equal(capaQuery(new URLSearchParams('dateIssuedFrom=2024-02-29')).get('dateIssuedFrom'), '2024-02-29');
});

test('CAPA Dashboard uses authoritative pagination totals and rejects partial failures instead of inventing counts', async () => {
  const queries = [];
  const adapter = createCapaAdapter(options({ fetchImpl: async url => {
    const query = new URL(url).searchParams; queries.push(query);
    const total = { Open: 8, Closed: 4 }[query.get('status')] ?? 12;
    const body = fixture('list-response'); body.pagination = { page: 1, pageSize: 1, total, totalPages: total };
    return jsonResponse(body);
  } }));
  const result = await adapter.dashboard(capaContext());
  assert.deepEqual(result.counts, { total: 12, open: 8, closed: 4 });
  assert.equal(result.consistency, 'separate_ops_snapshots'); assert.equal(queries.length, 3);
  assert.ok(queries.every(query => query.get('pageSize') === '1'));
  const failing = createCapaAdapter(options({ fetchImpl: async url => new URL(url).searchParams.get('status') === 'Closed'
    ? jsonResponse({ error: 'failure' }, 500) : jsonResponse({ ...fixture('empty-list-response'), pagination: { page: 1, pageSize: 1, total: 0, totalPages: 0 } }) }));
  await assert.rejects(failing.dashboard(capaContext()), denied('CAPA_CONNECTION_ERROR'));
});

test('CAPA empty responses stay distinct from authentication, unavailable endpoint and upstream failures', async () => {
  const empty = createCapaAdapter(options({ fetchImpl: async () => jsonResponse(fixture('empty-list-response')) }));
  assert.deepEqual(await empty.list(capaContext()), fixture('empty-list-response'));
  for (const [status, code] of [[401, 'CAPA_OPS_AUTH_REQUIRED'], [403, 'CAPA_FORBIDDEN'], [404, 'CAPA_UPSTREAM_UNAVAILABLE'],
    [400, 'CAPA_UPSTREAM_ERROR'], [405, 'CAPA_UPSTREAM_ERROR'], [302, 'CAPA_UPSTREAM_ERROR'], [500, 'CAPA_CONNECTION_ERROR']]) {
    let calls = 0;
    const adapter = createCapaAdapter(options({ fetchImpl: async () => { calls++; return jsonResponse({ error: 'secret-token-and-report' }, status); } }));
    await assert.rejects(adapter.list(capaContext()), error => error.code === code && !error.message.includes('secret-token-and-report'));
    assert.equal(calls, 1, 'no retries for auth, client, redirect or unavailable responses');
  }
});

test('CAPA retries only transient reads within a bounded deadline', async () => {
  for (const networkFailure of [false, true]) {
    let calls = 0;
    const adapter = createCapaAdapter(options({ env: capaEnvironment({ LENOG_CAPA_MAX_RETRIES: '2' }), fetchImpl: async () => {
      if (++calls < 3) { if (networkFailure) throw new Error('sensitive network error'); return jsonResponse({}, 503); }
      return jsonResponse(fixture('list-response'));
    } }));
    await adapter.list(capaContext()); assert.equal(calls, 3);
  }
  let calls = 0;
  const adapter = createCapaAdapter(options({ env: capaEnvironment({ LENOG_CAPA_TIMEOUT_MS: '100' }),
    credentialProvider: async identity => { await delay(300); return fixtureCredential(identity); }, fetchImpl: async () => { calls++; } }));
  const start = Date.now();
  await assert.rejects(adapter.list(capaContext()), denied('CAPA_CONNECTION_ERROR'));
  assert.ok(Date.now() - start < 280); assert.equal(calls, 0);
  const slowFetch = createCapaAdapter(options({ env: capaEnvironment({ LENOG_CAPA_TIMEOUT_MS: '100' }),
    fetchImpl: async () => { await delay(300); return jsonResponse(fixture('list-response')); } }));
  await assert.rejects(slowFetch.list(capaContext()), denied('CAPA_CONNECTION_ERROR'));
  const slowBody = createCapaAdapter(options({ env: capaEnvironment({ LENOG_CAPA_TIMEOUT_MS: '100' }),
    fetchImpl: async () => new Response(new ReadableStream({ start(controller) { setTimeout(() => controller.close(), 300); } }),
      { headers: { 'Content-Type': 'application/json' } }) }));
  await assert.rejects(slowBody.list(capaContext()), denied('CAPA_CONNECTION_ERROR'));
});

test('CAPA rejects malformed/oversized responses and wrong IDs but preserves irregular legacy action content', async () => {
  for (const mutate of [body => { delete body.data[0].id; }, body => { body.data[0].id = '42'; },
    body => { body.pagination.totalPages = 9; }, body => { body.pagination.page = 2; }, body => { body.capabilities.attachments = []; }]) {
    const body = fixture('list-response'); mutate(body);
    await assert.rejects(createCapaAdapter(options({ fetchImpl: async () => jsonResponse(body) })).list(capaContext()), denied('CAPA_INVALID_RESPONSE'));
  }
  for (const response of [() => new Response('not json', { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }),
    () => new Response('x'.repeat(2 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'application/json' } })]) {
    await assert.rejects(createCapaAdapter(options({ fetchImpl: async () => response() })).list(capaContext()), denied('CAPA_INVALID_RESPONSE'));
  }
  await assert.rejects(createCapaAdapter(options({ fetchImpl: async () => jsonResponse(fixture('detail-response')) })).detail(capaContext(), '43'), denied('CAPA_INVALID_RESPONSE'));
  const legacy = fixture('list-response'); legacy.data[0].correctiveActions = ['legacy text', null, { action: 'Keep order', byDate: 'next shutdown' }];
  legacy.data[0].preventiveActions = { legacy: 'stored object' };
  legacy.data[0].extraField = 'must not leak';
  const result = await createCapaAdapter(options({ fetchImpl: async () => jsonResponse(legacy) })).list(capaContext());
  assert.deepEqual(result.data[0].correctiveActions, legacy.data[0].correctiveActions);
  assert.deepEqual(result.data[0].preventiveActions, legacy.data[0].preventiveActions);
  assert.equal(Object.hasOwn(result.data[0], 'extraField'), false);
});
