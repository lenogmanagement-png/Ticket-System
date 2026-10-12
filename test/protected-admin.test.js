import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { PROTECTED_ADMIN, assertProtectedAdminAccess, PROTECTED_PORTAL_IDENTITY, isProtectedPortalIdentity } from '../src/protectedAdmin.js';
import { issueFixtureSession } from './fixtureSession.js';

test('permanent Portal administrator requires the exact trusted issuer and subject', () => {
  const { issuer, sub } = PROTECTED_PORTAL_IDENTITY;
  assert.equal(isProtectedPortalIdentity(issuer, sub), true);
  assert.equal(isProtectedPortalIdentity('https://another-provider.example/api', sub), false);
  assert.equal(isProtectedPortalIdentity(issuer, 'someone-else'), false);
});

test('import validation refuses a stale snapshot that downgrades the permanent Admin', () => {
  const account = { ...PROTECTED_ADMIN, role: 'admin', status: 'active', deleted_at: null };
  assert.doesNotThrow(() => assertProtectedAdminAccess([account]));
  for (const changes of [{ role: 'user' }, { role: 'personnel' }, { status: 'rejected' }, { deleted_at: '2026-10-12' }]) {
    assert.throws(() => assertProtectedAdminAccess([{ ...account, ...changes }]), /Permanent Admin access must be preserved/);
  }
  assert.doesNotThrow(() => assertProtectedAdminAccess([{ ...account, created_at: '2026-10-12', role: 'user' }]));
});

test('permanent Admin survives profile changes and restart; other accounts remain manageable', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'lenog-protected-admin-'));
  cpSync(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true });
  cpSync(new URL('../server.js', import.meta.url), join(root, 'server.js'));
  cpSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: db } = await import(pathToFileURL(join(root, 'src/db.js')));
  let server;
  const stop = async () => {
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
  };
  t.after(async () => { await stop(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const insert = db.prepare('INSERT INTO users(id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run(1, 'Other Admin', 'other@example.com', '!fixture', 'admin', '2026-10-01 00:00:00');
  insert.run(PROTECTED_ADMIN.id, 'Adam Fabian Evaritus', 'adam@example.com', '!fixture', 'user', PROTECTED_ADMIN.created_at);
  db.prepare('INSERT INTO sso_identities(issuer,sub,user_id) VALUES (?,?,?)')
    .run(PROTECTED_PORTAL_IDENTITY.issuer, PROTECTED_PORTAL_IDENTITY.sub, PROTECTED_ADMIN.id);
  insert.run(14, 'Adam Fabian Evaritus', 'same-name@example.com', '!fixture', 'admin', '2026-10-12 00:00:00');
  const secret = 'isolated-permanent-admin-test';
  const cookie = issueFixtureSession(db, 1, secret);
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const { port } = probe.address(); await new Promise(resolve => probe.close(resolve));
  const start = async () => {
    server = spawn(process.execPath, [join(root, 'server.js')], {
      env: { ...process.env, NODE_ENV: 'test', REPLIT_DEPLOYMENT: '0', DATABASE_BACKEND: 'sqlite',
        DATABASE_PATH: join(root, 'data/ticketing.db'), PORT: String(port), SESSION_SECRET: secret,
        SSO_ISSUER: '', SSO_CLIENT_ID: '', SSO_CLIENT_SECRET: '' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      server.stdout.once('data', resolve); server.once('error', reject);
      server.once('exit', code => reject(new Error(`Server exited with ${code}`)));
    });
  };
  const request = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/users${path}`, {
      method, headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const verify = async () => {
    const listed = await request(''); assert.equal(listed.status, 200);
    assert.equal(listed.body.users.find(u => u.id === PROTECTED_ADMIN.id).protected_admin, true);
    for (const role of ['user', 'personnel']) assert.equal((await request('/13/role', 'PATCH', { role })).status, 409);
    assert.equal((await request('/13/status', 'PATCH', { status: 'rejected' })).status, 409);
    assert.equal((await request('/13', 'DELETE')).status, 409);
    assert.equal((await request('/13/role', 'PATCH', { role: 'admin' })).status, 200);
    assert.deepEqual(db.prepare('SELECT role,status,deleted_at FROM users WHERE id=13').get(),
      { role: 'admin', status: 'active', deleted_at: null });
  };
  await start();
  assert.equal(db.prepare('SELECT role FROM users WHERE id=13').get().role, 'user',
    'startup permits owner recovery but never silently grants privileges');
  assert.equal((await request('/13/role', 'PATCH', { role: 'admin' })).status, 200);
  await verify();
  assert.equal((await request('/14/role', 'PATCH', { role: 'user' })).status, 200);
  assert.equal((await request('/14', 'DELETE')).status, 200);
  db.prepare('UPDATE users SET name=?,email=? WHERE id=13').run('Updated Portal Name', 'updated@example.com');
  await stop(); await start(); await verify();
});
