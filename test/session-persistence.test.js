import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import bcrypt from 'bcryptjs';

const THIRTY_DAYS_S = 60 * 60 * 24 * 30;

test('sessions persist for 30 days and logout/expiry/invalid cookies end them', async (t) => {
  // Run the real app against an isolated database, never the workspace's accounts.
  const root = mkdtempSync(join(tmpdir(), 'ticketing-session-'));
  cpSync(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true });
  cpSync(new URL('../server.js', import.meta.url), join(root, 'server.js'));
  cpSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: db } = await import(pathToFileURL(join(root, 'src/db.js')));
  let server;
  const stop = async () => {
    if (server && server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
  };
  t.after(async () => {
    await stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  db.prepare("INSERT INTO users (name, email, password_hash, role, status) VALUES ('alice', 'alice@example.com', ?, 'admin', 'active')")
    .run(bcrypt.hashSync('test-password', 4));

  const portProbe = createServer();
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const { port } = portProbe.address();
  await new Promise((resolve) => portProbe.close(resolve));
  const start = async () => {
    server = spawn(process.execPath, [join(root, 'server.js')], {
      env: { ...process.env, PORT: String(port), SESSION_SECRET: 'isolated-test-secret' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      server.stdout.once('data', resolve);
      server.once('error', reject);
      server.once('exit', (code) => reject(new Error(`Server exited with ${code}`)));
    });
  };
  const request = async (path, { cookie, method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = response.headers.get('set-cookie');
    return { status: response.status, body: await response.json(), setCookie, cookie: setCookie?.split(';')[0] };
  };
  const login = (headers) =>
    request('/auth/login', { method: 'POST', body: { email: 'alice@example.com', password: 'test-password' }, headers });
  const isCleared = (setCookie) => /^connect\.sid=;/.test(setCookie) && /Expires=Thu, 01 Jan 1970/.test(setCookie);

  await start();

  // Login issues a persistent, HttpOnly, SameSite cookie lasting 30 days.
  const loggedIn = await login();
  assert.equal(loggedIn.status, 200);
  assert.match(loggedIn.setCookie, /HttpOnly/);
  assert.match(loggedIn.setCookie, /SameSite=Lax/);
  const expires = Date.parse(loggedIn.setCookie.match(/Expires=([^;]+)/)[1]);
  assert.ok(Math.abs(expires - (Date.now() + THIRTY_DAYS_S * 1000)) < 60_000);
  const cookie = loggedIn.cookie;

  // Over HTTPS (behind the proxy) the cookie is also marked Secure.
  assert.match((await login({ 'X-Forwarded-Proto': 'https' })).setCookie, /; Secure/);

  // Only the user id is stored server-side; no credentials.
  for (const { data } of db.prepare('SELECT data FROM sessions').all()) {
    assert.deepEqual(Object.keys(JSON.parse(data)).sort(), ['cookie', 'userId']);
    assert.doesNotMatch(data, /password|test-password|\$2[aby]\$/);
  }

  // Page refresh: the same cookie restores the session.
  const me = await request('/auth/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, 'alice@example.com');

  // Browser/server restart: the cookie persists and the session survives in SQLite.
  await stop();
  await start();
  assert.equal((await request('/auth/me', { cookie })).status, 200);
  assert.equal((await request('/tickets', { cookie })).status, 200);

  // Logout destroys the server session and expires the cookie.
  const loggedOut = await request('/auth/logout', { cookie, method: 'POST' });
  assert.equal(loggedOut.status, 200);
  assert.ok(isCleared(loggedOut.setCookie), loggedOut.setCookie);
  assert.equal((await request('/auth/me', { cookie })).status, 401);
  assert.equal((await request('/tickets', { cookie })).status, 401);

  // Expired/unknown API cookies are denied without clearing a newer browser login.
  const second = (await login()).cookie;
  db.prepare('UPDATE sessions SET expires = ?').run(Date.now() - 1000);
  const expired = await request('/auth/me', { cookie: second });
  assert.equal(expired.status, 401);
  assert.equal(expired.setCookie,null,'A late unauthenticated response must not clear a newer session cookie');
  assert.equal((await request('/tickets', { cookie: second })).status, 401);

  // Invalid sessions: tampered signature or unknown session id.
  const third = (await login()).cookie;
  const tampered = await request('/auth/me', { cookie: third.slice(0, -2) + 'xx' });
  assert.equal(tampered.status, 401);
  assert.equal(tampered.setCookie,null);
  assert.equal((await request('/auth/me', { cookie: 'connect.sid=s%3Anot-a-session.bogus' })).status, 401);

  // A session for an account that is no longer active is ended.
  db.prepare("UPDATE users SET status = 'rejected'").run();
  const deactivated = await request('/tickets', { cookie: third });
  assert.equal(deactivated.status, 401);
  assert.ok(isCleared(deactivated.setCookie), deactivated.setCookie);
  const sid = decodeURIComponent(third.split('=')[1]).slice(2).split('.')[0];
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE sid = ?').get(sid).n, 0);
});
