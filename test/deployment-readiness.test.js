import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { PUBLISHED_SSO_CALLBACK } from '../src/ssoDeployment.js';

test('production startup passes publishing probes even when LENOG is unavailable', { timeout: 15000 }, async (t) => {
  // Use an isolated app/database; never run migrations against workspace data.
  const root = mkdtempSync(join(tmpdir(), 'ticketing-readiness-'));
  for (const file of ['server.js', 'package.json', 'src', 'public']) {
    cpSync(new URL(`../${file}`, import.meta.url), join(root, file), { recursive: true });
  }
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: fixtureDb } = await import(pathToFileURL(join(root, 'src/db.js')));
  fixtureDb.close();

  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));

  const config = readFileSync(new URL('../.replit', import.meta.url), 'utf8');
  const run = config.split('[deployment]')[1].match(/^run = "([^"]+)"/m)[1];
  assert.equal(run, 'env NODE_ENV=production DATABASE_BACKEND=postgres LENOG_CAPA_V2_ENABLED=1 LOS_PORTAL_URL=https://lenog-operating-system.replit.app node server.js');
  // This test isolates HTTP/SSO behavior with SQLite; the fresh-launch test
  // exercises the actual production command with a separate PostgreSQL cluster.
  const [command, ...args] = run.replace('DATABASE_BACKEND=postgres', 'DATABASE_BACKEND=sqlite').split(' ');
  const server = spawn(command, args, {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'development', REPLIT_DEPLOYMENT: '0', PORT: String(port),
      DATABASE_BACKEND: 'sqlite',
      DATABASE_PATH: join(root, 'data/ticketing.db'), SQLITE_STORAGE_MODE: 'durable-single-instance',
      SSO_REDIRECT_URI: '',
      SESSION_SECRET: 'isolated-readiness-test',
      SSO_ISSUER: 'https://unavailable-lenog.invalid',
      SSO_CLIENT_ID: 'readiness-test', SSO_CLIENT_SECRET: 'readiness-test-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  server.stderr.on('data', (chunk) => { errors += chunk; });
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`Startup exited ${code}: ${errors}`)));
  });

  // Follow redirects just as the failed publishing probe did. Stay on this app.
  for (const path of ['/', '/index.html', '/submitted.html', '/healthz', '/']) {
    const url = `http://127.0.0.1:${port}${path}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200, path);
    assert.equal(response.url, url, 'readiness must not redirect to the Portal');
    assert.equal(response.headers.get('set-cookie'), null);
    if (path === '/healthz') assert.deepEqual(await response.json(), { status: 'ok' });
    else {
      const html = await response.text();
      assert.ok(html.includes('/js/portal-redirect.js'));
      assert.ok(!html.includes('<script>'));
      assert.ok(!response.headers.get('content-security-policy').includes("script-src 'self' 'unsafe-inline'"));
    }
  }
  assert.equal(server.exitCode, null, 'deployment process remains running');
  const diagnostics=errors.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
  assert.deepEqual(diagnostics,[{event:'CAPA_V2_UNAVAILABLE',code:'CAPA_V2_POSTGRES_REQUIRED',selectedSource:'DATABASE_PATH'}], 'SQLite probe fixture intentionally cannot activate PostgreSQL CAPA; Ticketing readiness still succeeds');

  // The publishing command selects the published callback without runtime flags
  // or secrets, before discovery or saving state on this loopback/alias origin.
  const login = await fetch(`http://127.0.0.1:${port}/api/auth/lenog/login`, { redirect: 'manual' });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), new URL('/api/auth/lenog/login?silent=1&returnTo=%2F', PUBLISHED_SSO_CALLBACK).href);
  assert.equal(login.headers.get('set-cookie'), null);
});
