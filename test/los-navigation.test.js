import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizedSystems, centralUrls, validateCatalog } from '../src/losNavigation.js';

const issuer = 'https://portal.example/api', portalUrl = 'https://portal.example';
const session = () => ({ issuer, sub: 'verified-subject', expiresAt: Date.now() + 60000, token: 'encrypted-server-only-token' });
const row = (id, changes = {}) => ({ id, name: 'Official Full Registry Name', launchUrl: 'https://module.example/sso/start', ...changes });
const profile = (rows = [row(1), row(2)]) => ({ sub: 'verified-subject', current_system_id: 2, authorized_systems: rows });
const options = { issuer, portalUrl, profileLoader: async () => profile() };

test('documented UserInfo adapter uses numeric registry IDs and checked Portal URLs, and omits credentials and launch URLs', async () => {
  const result = await authorizedSystems(session(), options);
  assert.equal(result.current_system_id, 2);
  assert.equal(result.selectorUrl, portalUrl + '/switch-system');
  assert.deepEqual(result.authorized_systems, [1, 2].map(id => ({ id, name: 'Official Full Registry Name', href: portalUrl + '/switch-system/' + id })));
  for (const value of ['encrypted-server-only-token', 'launchUrl', 'module.example', 'verified-subject']) assert.equal(JSON.stringify(result).includes(value), false);
  assert.deepEqual(validateCatalog(profile([]), 'verified-subject'), { systems: [], current_system_id: 2 });
});
test('catalog rejects missing/expired/mismatched sessions, unknown scope, unsafe configuration and malformed entries', async () => {
  for (const [portal, status] of [[null,403],[{ ...session(), expiresAt: 0 },401],[{ ...session(), issuer: 'https://other.example/api' },401]]) {
    await assert.rejects(authorizedSystems(portal, options), { status });
  }
  for (const url of [undefined,'http://portal.example','https://user:pass@portal.example','https://portal.example/api','https://portal.example?query=1','https://portal.example#hash']) {
    assert.throws(() => centralUrls(url, false), { status:503 });
  }
  for (const id of ['1',0,-1,1.5,2147483648]) assert.throws(() => centralUrls(portalUrl).checkedUrl(id), { status:400 });
  assert.throws(() => validateCatalog({ ...profile(), sub: 'different' }, session().sub), { status:401 });
  assert.throws(() => validateCatalog({ sub: session().sub },session().sub), { status:409 });
  for (const data of [profile([row('1')]),profile([row(1),row(1)]),profile([row(1,{ name:' ' })]),profile([row(1,{ launchUrl:'javascript:alert(1)' })]),
    profile([row(1,{ launchUrl:'https://user:pass@module.example' })]),profile([row(1,{ launchUrl:'http://module.example' })]),
    { ...profile(), current_system_id:'2' },profile(Array.from({length:501},(_,i)=>row(i+1)))]) {
    assert.throws(() => validateCatalog(data,session().sub), { status:503 });
  }
  await assert.rejects(authorizedSystems(session(), { ...options,profileLoader:async()=>{throw new Error('private failure');} }), { status:503 });
});
