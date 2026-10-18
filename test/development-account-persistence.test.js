import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { chromium } from 'playwright-core';
import { freePort } from './mockLenog.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { createDevelopmentAccount, establishDevelopmentPassword, resetDevelopmentPassword, email } from '../scripts/development-account.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
test('Preview: same Developer Admin credentials survive logout, expiry, workflow restart and password recovery',
  { timeout: 90000, skip: executablePath ? false : 'Chromium required' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'development-admin-persistence-'));
  for (const file of ['src', 'public', 'server.js', 'package.json']) cpSync(new URL(`../${file}`, import.meta.url), join(root, file), { recursive: true });
  mkdirSync(join(root, 'scripts'));
  cpSync(new URL('../scripts/start-development.js', import.meta.url), join(root, 'scripts/start-development.js'));
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  let server, browser, db;
  const stop = async () => {
    if (server && server.exitCode === null) { const done = once(server, 'exit'); server.kill('SIGTERM'); await done; }
  };
  t.after(async () => { await browser?.close(); await stop(); db?.close(); rmSync(root, { recursive: true, force: true }); });
  const start = async () => {
    let errors = '';
    server = spawn(process.execPath, [join(root, 'scripts/start-development.js')], {
      cwd: root, env: { ...isolatedTestEnvironment(), DEV_APP_ORIGIN: origin }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stderr.on('data', bytes => { errors += bytes; });
    for (let n = 0; n < 150; n++) {
      if (server.exitCode !== null) throw Error(`Preview failed: ${errors}`);
      try { if ((await fetch(origin + '/healthz')).ok) return; } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error(`Preview timed out: ${errors}`);
  };
  await start();
  db = new Database(join(root, 'data/development/ticketing.db'));
  await createDevelopmentAccount(root, {});
  let password = 'fixture8'; // Exactly eight characters; isolated test only.
  await establishDevelopmentPassword(root, password, {});
  const original = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  const key = readFileSync(join(root, 'data/development/.session-secret'), 'utf8');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const login = async target => {
    await target.locator('#login-form [name="email"]').fill(email);
    await target.locator('#login-form [name="password"]').fill(password);
    await target.locator('#login-form button[type="submit"]').click();
  };
  await page.goto(origin + '/?login=admin&view=users');
  await login(page);
  await page.locator('#app-view:not(.hidden)').waitFor();
  assert.match(page.url(), /view=users/);
  await page.evaluate(() => { window.persistenceMarker = 'same-document'; });
  await page.locator('#nav [data-view="submit"]').click();
  await page.locator('#ticket-form [name="title"]').fill('Keep this developer draft');
  await stop(); await start();
  assert.equal(readFileSync(join(root, 'data/development/.session-secret'), 'utf8'), key);
  assert.equal((await context.request.get(origin + '/api/auth/me')).status(), 200);
  db.prepare('UPDATE sessions SET expires=?').run(Date.now() - 1000);
  await page.evaluate(() => refreshCurrentView());
  await page.locator('.session-notice:not(.hidden)').waitFor();
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Continue sign-in', exact: true }).click();
  const popup = await popupPromise;
  await popup.locator('#login-form [name="email"]').waitFor();
  const closed = popup.waitForEvent('close');
  await login(popup); await closed;
  await page.evaluate(() => refreshCurrentView());
  await page.locator('.session-notice').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.persistenceMarker), 'same-document');
  assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(), 'Keep this developer draft');
  assert.deepEqual(db.prepare('SELECT * FROM users WHERE email=?').get(email), original);
  // Repeated real API logins, with explicit logout each time, preserve the row.
  for (let n = 0; n < 3; n++) {
    assert.equal((await context.request.post(origin + '/api/auth/logout')).status(), 200);
    assert.equal((await context.request.get(origin + '/api/auth/me')).status(), 401);
    await stop(); await start();
    assert.equal((await context.request.post(origin + '/api/auth/login', { data: { email, password, portal: 'admin' } })).status(), 200);
    assert.deepEqual(db.prepare('SELECT * FROM users WHERE email=?').get(email), original);
  }
  await resetDevelopmentPassword(root, 'reset123', {});
  assert.equal((await context.request.get(origin + '/api/auth/me')).status(), 401);
  assert.equal((await context.request.post(origin + '/api/auth/login', { data: { email, password } })).status(), 401);
  password = 'reset123';
  await stop(); await start();
  assert.equal((await context.request.post(origin + '/api/auth/login', { data: { email, password } })).status(), 200);
  assert.equal((await context.request.post(origin + '/api/auth/logout')).status(), 200);
  assert.equal((await context.request.get(origin + '/api/auth/me')).status(), 401);
  await stop(); await start();
  assert.equal((await context.request.post(origin + '/api/auth/login', { data: { email, password } })).status(), 200);
  const after = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  assert.deepEqual({ ...after, password_hash: original.password_hash }, original);
  assert.deepEqual(errors, []);
});
