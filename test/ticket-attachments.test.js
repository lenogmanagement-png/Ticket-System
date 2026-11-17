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

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
const maximum = 5 * 1024 * 1024;

test('ticket images enforce format, size, all submission roles and viewing permissions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ticketing-images-'));
  cpSync(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true });
  for (const file of ['server.js', 'package.json']) cpSync(new URL(`../${file}`, import.meta.url), join(root, file));
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: db } = await import(pathToFileURL(join(root, 'src/db.js')));
  let server;
  t.after(async () => {
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const hash = bcrypt.hashSync('test-password', 4);
  for (const [name, role] of [['owner', 'user'], ['other', 'user'], ['admin', 'admin'], ['manager', 'personnel']]) {
    db.prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(name, `${name}@example.com`, hash, role);
  }
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  server = spawn(process.execPath, [join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), SESSION_SECRET: 'test-secret' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw new Error('Server exited'); })]);
  const request = (path, cookie, method = 'GET', body) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? body instanceof FormData ? body : JSON.stringify(body) : undefined,
  });
  const login = async (name) => {
    const account = db.prepare('SELECT id, role FROM users WHERE email = ?').get(`${name}@example.com`);
    if (account.role === 'user') return issueFixtureSession(db, account.id, 'test-secret');
    const res = await request('/auth/login', null, 'POST', { email: `${name}@example.com`, password: 'test-password' });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  };
  const owner = await login('owner');
  const other = await login('other');
  const admin = await login('admin');
  const manager = await login('manager');
  const fields = { title: 'Image request', description: 'Please inspect the attached image', department: 'HR', category: 'System Failure', system_category_id: 'general-it', priority: 'Medium' };
  const form = (data = png, name = 'photo.png', type = 'image/png', extra = {}) => {
    const body = new FormData();
    for (const [key, value] of Object.entries({ ...fields, ...extra })) body.append(key, value);
    if (data) body.append('attachment', new Blob([data], { type }), name);
    return body;
  };
  const valid = await request('/tickets', owner, 'POST', form());
  assert.equal(valid.status, 201, await valid.clone().text());
  const { ticket } = await valid.json();
  assert.equal(ticket.attachment.name, 'photo.png');
  assert.equal(ticket.attachment.size, png.length);
  for (const cookie of [owner, admin, manager]) {
    const image = await request(`/tickets/${ticket.id}/attachment`, cookie);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  }
  assert.equal((await request(`/tickets/${ticket.id}/attachment`, other)).status, 403);
  assert.equal((await request(`/tickets/${ticket.id}/attachment`)).status, 401);
  const listed = await (await request('/tickets', owner)).json();
  assert.equal(listed.tickets[0].attachment.url, `/api/tickets/${ticket.id}/attachment`);
  for (const cookie of [admin, manager]) {
    assert.equal((await request('/tickets', cookie, 'POST', form())).status, 201);
    const rejected = await request('/tickets', cookie, 'POST', form(png, 'document.pdf', 'application/pdf'));
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /Choose a JPEG or PNG image/);
    assert.equal((await request('/tickets', cookie, 'POST', form(null))).status, 201);
  }
  assert.equal((await request('/tickets', owner, 'POST', fields)).status, 201);
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n;
  const before = count();
  for (const [data, name, type] of [
    [png, 'image.gif', 'image/gif'], [png, 'image.svg', 'image/svg+xml'],
    [png, 'image.pdf', 'application/pdf'], [png, 'image.png', 'image/jpeg'],
    [Buffer.from('<script>not an image</script>'), 'image.png', 'image/png'],
    [Buffer.alloc(0), 'image.png', 'image/png'],
  ]) assert.equal((await request('/tickets', owner, 'POST', form(data, name, type))).status, 400);
  assert.equal((await request('/tickets', owner, 'POST', form(Buffer.alloc(maximum + 1)))).status, 413);
  assert.equal((await request('/tickets', owner, 'POST', form(Buffer.alloc(maximum + 100)))).status, 413);
  assert.equal((await request('/tickets', owner, 'POST', form(png, 'image.png', 'image/png', { title: '' }))).status, 400);
  const two = form();
  two.append('attachment', new Blob([png], { type: 'image/png' }), 'second.png');
  assert.equal((await request('/tickets', owner, 'POST', two)).status, 400);
  assert.equal(count(), before, 'Rejected uploads must not create tickets');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ticket_attachments').get().n, 3);
  // Boundary: exactly 5 MB is accepted, and the persisted length agrees.
  const boundary = Buffer.concat([png.subarray(0, -12), Buffer.alloc(maximum - png.length), png.subarray(-12)]);
  const exact = await request('/tickets', owner, 'POST', form(boundary));
  assert.equal(exact.status, 201, await exact.clone().text());
  assert.equal((await exact.json()).ticket.attachment.size, maximum);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
