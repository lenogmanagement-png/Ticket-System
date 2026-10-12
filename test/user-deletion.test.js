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
import { issueFixtureSession } from './fixtureSession.js';

test('all admins can delete accounts while preserving history and enforcing access', async (t) => {
  // Run the real app against an isolated database, never the workspace's accounts.
  const root = mkdtempSync(join(tmpdir(), 'ticketing-deletion-'));
  cpSync(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true });
  cpSync(new URL('../server.js', import.meta.url), join(root, 'server.js'));
  cpSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: db } = await import(pathToFileURL(join(root, 'src/db.js')));
  let server;
  t.after(async () => {
    if (server && server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const hash = bcrypt.hashSync('test-password', 4);
  const insert = db.prepare('INSERT INTO users (name, email, password_hash, role, status) VALUES (?, ?, ?, ?, ?)');
  const account = (name, role = 'user', status = 'active') => ({
    id: Number(insert.run(name, `${name}@example.com`, hash, role, status).lastInsertRowid),
    email: `${name}@example.com`,
  });
  const admin = account('admin', 'admin');
  const secondAdmin = account('second-admin', 'admin');
  const user = account('user');
  const management = account('management', 'personnel');
  const pending = account('pending', 'user', 'pending');
  const rejected = account('rejected', 'user', 'rejected');
  const ticketId = Number(db.prepare(`
    INSERT INTO tickets (title, description, created_by, assigned_to, completed_by, status, completed_at)
    VALUES ('Retained ticket', 'History must survive deletion', ?, ?, ?, 'Done', datetime('now'))
  `).run(user.id, secondAdmin.id, secondAdmin.id).lastInsertRowid);
  db.prepare("INSERT INTO ticket_events (ticket_id, action, to_status, actor_id) VALUES (?, 'complete', 'Done', ?)")
    .run(ticketId, secondAdmin.id);
  db.prepare('UPDATE users SET reviewed_by = ? WHERE id = ?').run(secondAdmin.id, user.id);

  const portProbe = createServer();
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const { port } = portProbe.address();
  await new Promise((resolve) => portProbe.close(resolve));
  server = spawn(process.execPath, [join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), SESSION_SECRET: 'isolated-test-secret' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`Server exited with ${code}`)));
  });
  const request = async (path, cookie, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const login = async (a) => {
    if (db.prepare('SELECT role FROM users WHERE id = ?').get(a.id).role === 'user') return issueFixtureSession(db, a.id, 'isolated-test-secret');
    const result = await request('/auth/login', null, 'POST', { email: a.email, password: 'test-password' });
    assert.equal(result.status, 200);
    return result.cookie;
  };
  const adminCookie = await login(admin);
  const secondCookie = await login(secondAdmin);
  const userCookie = await login(user);
  const managementCookie = await login(management);

  assert.equal((await request(`/users/${pending.id}`, null, 'DELETE')).status, 401);
  for (const cookie of [userCookie, managementCookie]) {
    assert.equal((await request(`/users/${pending.id}`, cookie, 'DELETE')).status, 403);
  }
  assert.equal((await request(`/users/${admin.id}`, adminCookie, 'DELETE')).status, 409);
  assert.equal((await request(`/users/${secondAdmin.id}`, secondCookie, 'DELETE')).status, 409);
  // The second admin has exactly the same deletion permission as the first.
  assert.equal((await request(`/users/${pending.id}`, secondCookie, 'DELETE')).status, 200);
  for (const target of [user, management, rejected, secondAdmin]) {
    assert.equal((await request(`/users/${target.id}`, adminCookie, 'DELETE')).status, 200);
  }
  assert.equal((await request('/users', adminCookie)).body.users.length, 1);
  assert.equal((await request('/auth/me', userCookie)).status, 401);
  assert.equal((await request('/users', secondCookie)).status, 401);
  assert.equal((await request('/tickets', managementCookie)).status, 401);
  assert.equal((await request('/auth/login', null, 'POST', { email: user.email, password: 'test-password' })).status, 401);
  assert.equal((await request(`/users/${pending.id}`, adminCookie, 'DELETE')).status, 404);
  assert.equal((await request('/users/99999', adminCookie, 'DELETE')).status, 404);
  assert.equal((await request(`/users/${user.id}/status`, adminCookie, 'PATCH', { status: 'active' })).status, 404);
  assert.equal((await request(`/users/${user.id}/role`, adminCookie, 'PATCH', { role: 'admin' })).status, 404);
  // Deleted admins cannot be counted when protecting the last active admin.
  assert.equal((await request(`/users/${admin.id}/role`, adminCookie, 'PATCH', { role: 'user' })).status, 409);
  const ticket = await request(`/tickets/${ticketId}`, adminCookie);
  assert.equal(ticket.status, 200);
  assert.equal(ticket.body.ticket.created_by_name, 'user');
  assert.equal(ticket.body.ticket.completed_by_name, 'second-admin');
  const history = await request(`/tickets/${ticketId}/history`, adminCookie);
  assert.equal(history.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ticket_events WHERE ticket_id = ?').get(ticketId).n, 1);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
