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

test('only admins can delete tickets, and their history and image go with them', async (t) => {
  // Run the real app against an isolated database, never the workspace's tickets.
  const root = mkdtempSync(join(tmpdir(), 'ticketing-ticket-deletion-'));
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
  const account = (name, role) => ({
    id: Number(insert.run(name, `${name}@example.com`, hash, role, 'active').lastInsertRowid),
    email: `${name}@example.com`,
  });
  const admin = account('admin', 'admin');
  const user = account('user', 'user');
  const management = account('management', 'personnel');
  const ticket = (title) => {
    const id = Number(db.prepare("INSERT INTO tickets (title, description, created_by) VALUES (?, 'x', ?)")
      .run(title, user.id).lastInsertRowid);
    db.prepare("INSERT INTO ticket_events (ticket_id, action, to_status, actor_id) VALUES (?, 'submit', 'New', ?)")
      .run(id, user.id);
    return id;
  };
  const unwanted = ticket('Unwanted');
  const kept = ticket('Kept');
  db.prepare("INSERT INTO ticket_attachments (ticket_id, name, mime_type, size, data) VALUES (?, 'a.png', 'image/png', 1, x'00')")
    .run(unwanted);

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
  const login = async (a) => (await request('/auth/login', null, 'POST', { email: a.email, password: 'test-password' })).cookie;
  const count = (table, column, id) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(id).n;

  // Not logged in, ticket owner, and management can't delete.
  assert.equal((await request(`/tickets/${unwanted}`, null, 'DELETE')).status, 401);
  assert.equal((await request(`/tickets/${unwanted}`, await login(user), 'DELETE')).status, 403);
  assert.equal((await request(`/tickets/${unwanted}`, await login(management), 'DELETE')).status, 403);
  assert.equal(count('tickets', 'id', unwanted), 1);

  // Admin deletes it: ticket, activity log and image are gone; other tickets untouched.
  const adminCookie = await login(admin);
  const deleted = await request(`/tickets/${unwanted}`, adminCookie, 'DELETE');
  assert.equal(deleted.status, 200);
  assert.equal(count('tickets', 'id', unwanted), 0);
  assert.equal(count('ticket_events', 'ticket_id', unwanted), 0);
  assert.equal(count('ticket_attachments', 'ticket_id', unwanted), 0);
  assert.equal(count('tickets', 'id', kept), 1);
  assert.deepEqual((await request('/tickets', adminCookie)).body.tickets.map((x) => x.id), [kept]);

  // Deleting again (or an unknown id) is a 404.
  assert.equal((await request(`/tickets/${unwanted}`, adminCookie, 'DELETE')).status, 404);
});
