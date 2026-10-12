import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import express from 'express';

test('recovering historical tickets fixes dashboard totals and retains ownership scopes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-recovery-'));
  for (const file of ['src', 'package.json']) {
    cpSync(new URL(`../${file}`, import.meta.url), join(root, file), { recursive: true });
  }
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: db } = await import(pathToFileURL(join(root, 'src/db.js')));
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const account = db.prepare('INSERT INTO users (id, name, email, password_hash, role, deleted_at) VALUES (?, ?, ?, ?, ?, ?)');
  account.run(1, 'Admin', 'admin@example.test', 'keep-hash', 'admin', null);
  account.run(2, 'Management', 'manager@example.test', 'keep-hash', 'personnel', null);
  account.run(3, 'Employee', 'employee@example.test', 'keep-hash', 'user', null);
  account.run(4, 'Former employee', 'former@example.test', 'keep-hash', 'user', '2026-10-05 00:00:00');
  account.run(5, 'Other employee', 'other@example.test', 'keep-hash', 'user', null);
  const ticket = db.prepare('INSERT INTO tickets (id, title, description, created_by, status, completed_at) VALUES (?, ?, ?, ?, ?, ?)');
  ticket.run(11, 'Previous submission', 'Keep request', 3, 'In Progress', null);
  ticket.run(12, 'Former employee submission', 'Keep history', 4, 'Done', '2026-10-02 12:00:00');
  db.prepare("INSERT INTO ticket_events (id, ticket_id, action, to_status, actor_id) VALUES (21, 11, 'submit', 'New', 3)").run();
  const sourcePath = join(root, 'historical.db');
  await db.backup(sourcePath);
  // Simulate the older source schema and an empty current ticket database.
  const historical = new Database(sourcePath);
  historical.exec('DROP TABLE ticket_comments');
  historical.close();
  // Only this temporary fixture simulates historical loss before retention safeguards.
  for (const table of ['tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments']) db.exec(`DROP TRIGGER lenog_retain_${table}`);
  db.prepare('DELETE FROM tickets').run();
  const accountsBefore = db.prepare('SELECT * FROM users ORDER BY id').all();

  const { default: dashboard } = await import(pathToFileURL(join(root, 'src/routes/dashboard.js')));
  const app = express();
  // This identity fixture is confined to this temporary loopback test server.
  app.use((req, _res, next) => {
    const id = Number(req.headers['x-test-user']);
    req.session = { userId: id };
    req.user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id);
    next();
  });
  app.use('/api/dashboard', dashboard);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const summary = async (id) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard`, {
      headers: { 'x-test-user': String(id) }, signal: AbortSignal.timeout(2000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await summary(1)).totals.total, 0);

  const recovery = spawnSync('python3', [new URL('../scripts/recover-tickets.py', import.meta.url).pathname,
    '--source', sourcePath, '--target', join(root, 'data/ticketing.db'),
    '--apply', '--backup', join(root, 'before.db')], { encoding: 'utf8' });
  assert.equal(recovery.status, 0, recovery.stderr);
  assert.deepEqual(JSON.parse(recovery.stdout).inserted, {
    tickets: 2, ticket_events: 1, ticket_comments: 0, ticket_attachments: 0,
  });
  for (const staff of [1, 2]) {
    const data = await summary(staff);
    assert.equal(data.scope, 'all');
    assert.equal(data.totals.total, 2);
    assert.equal(data.totals.open, 1);
    assert.equal(data.totals.completed, 1);
    assert.deepEqual(data.register.map((row) => row.id).sort(), [11, 12]);
    assert.equal(data.register.find((row) => row.id === 12).created_by_name, 'Former employee');
  }
  const employee = await summary(3);
  assert.equal(employee.scope, 'mine');
  assert.equal(employee.totals.total, 1);
  assert.deepEqual(employee.register.map((row) => row.id), [11]);
  const other = await summary(5);
  assert.equal(other.totals.total, 0);
  assert.deepEqual(other.register, []);
  assert.deepEqual(db.prepare('SELECT * FROM users ORDER BY id').all(), accountsBefore);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
