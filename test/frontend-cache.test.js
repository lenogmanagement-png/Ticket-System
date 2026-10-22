import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedApp } from './isolatedApp.js';

test('entry pages and both CAPA script versions serve current code without caching', async t => {
  const app = await isolatedApp(t);
  await app.start();
  for (const path of ['/?login=admin', '/index.html?login=admin', '/js/capa.js?v=20261022-v2', '/js/capa.js?v=20261022-v2-navigation']) {
    const response = await fetch(app.origin + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
    const body = await response.text();
    if (path.startsWith('/js/')) {
      assert.ok(body.includes('screen.savedFields.has(input.name)'), 'old URLs also serve the navigation fix');
      assert.ok(!body.includes('screen.filters.querySelector(`[name="${name}"]`).value = value'));
    } else assert.match(body, /<script src="\/js\/capa\.js\?v=[^"]+"><\/script>/);
  }
});
