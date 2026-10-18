import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, symlinkSync, unlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { createDevelopmentAccount, establishDevelopmentPassword, resetDevelopmentPassword, email } from '../scripts/development-account.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'developer-account-'));
  const directory = join(root, 'data/development');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'ticketing.db');
  const db = new Database(path);
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, password_hash TEXT,
    role TEXT, status TEXT, deleted_at TEXT);
    CREATE TABLE sessions(sid TEXT PRIMARY KEY, data TEXT);`);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, db, path, marker: join(directory, '.adam-password-setup.json') };
}

test('development account uses bcrypt, preserves roles, and password setup is consumed once and revokes sessions', async t => {
  const f = fixture(t);
  const created = await createDevelopmentAccount(f.root, {});
  assert.equal(created.user.email, email);
  assert.equal(created.user.role, 'admin');
  const before = f.db.prepare('SELECT * FROM users').get();
  assert.equal(await bcrypt.compare(created.password, before.password_hash), true);
  assert.equal(readFileSync(f.marker, 'utf8').includes(created.password), false);
  assert.equal(readFileSync(f.path).includes(Buffer.from(created.password)), false);
  f.db.prepare('INSERT INTO sessions VALUES (?, ?)').run('bootstrap', JSON.stringify({ userId: before.id }));
  f.db.prepare('INSERT INTO sessions VALUES (?, ?)').run('other', JSON.stringify({ userId: 999 }));
  const chosen = 'fixture8'; // Exactly eight characters; isolated test only.
  await establishDevelopmentPassword(f.root, chosen, {});
  const after = f.db.prepare('SELECT * FROM users').get();
  assert.equal(await bcrypt.compare(chosen, after.password_hash), true);
  assert.equal(await bcrypt.compare(created.password, after.password_hash), false);
  assert.equal(after.role, before.role);
  assert.equal(existsSync(f.marker), false);
  assert.deepEqual(f.db.prepare('SELECT sid FROM sessions').all(), [{ sid: 'other' }]);
  await assert.rejects(establishDevelopmentPassword(f.root, chosen, {}), /No unused/);
});

test('existing development email is never overwritten and a changed account cannot consume setup', async t => {
  const f = fixture(t);
  await createDevelopmentAccount(f.root, {});
  const before = f.db.prepare('SELECT * FROM users').get();
  await assert.rejects(createDevelopmentAccount(f.root, {}), /already exists/);
  assert.deepEqual(f.db.prepare('SELECT * FROM users').get(), before);
  f.db.prepare("UPDATE users SET password_hash = 'changed externally'").run();
  await assert.rejects(establishDevelopmentPassword(f.root, 'Fixture-only setup password 2026!', {}), /Account changed/);
  assert.equal(f.db.prepare('SELECT password_hash FROM users').get().password_hash, 'changed externally');
});

test('development account operations refuse production runtimes and linked database paths', async t => {
  const f = fixture(t);
  for (const environment of [{ NODE_ENV: 'production' }, { REPLIT_DEPLOYMENT: '1' }]) {
    await assert.rejects(createDevelopmentAccount(f.root, environment), /refuse production/);
  }
  const other = join(f.root, 'other.db');
  linkSync(f.path, other);
  await assert.rejects(createDevelopmentAccount(f.root, {}), /hard-linked/);
  unlinkSync(other);
  symlinkSync(f.path, f.path + '-wal');
  await assert.rejects(createDevelopmentAccount(f.root, {}), /Unsafe/);
  unlinkSync(f.path + '-wal');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
});

test('password setup rejects short and bcrypt-truncated passwords without consuming setup', async t => {
  const f = fixture(t);
  await createDevelopmentAccount(f.root, {});
  for (const password of ['', 'x'.repeat(7), 'x'.repeat(73), '界'.repeat(25)]) {
    await assert.rejects(establishDevelopmentPassword(f.root, password, {}), /at least 8/);
  }
  assert.equal(existsSync(f.marker), true);
});

test('owner reset works after setup, preserves the identity and other sessions, and rejects unsafe operations', async t => {
  const f = fixture(t);
  await createDevelopmentAccount(f.root, {});
  const old = 'Fixture original password 2026!';
  const next = 'reset123'; // Exactly eight characters; isolated test only.
  await establishDevelopmentPassword(f.root, old, {});
  const before = f.db.prepare('SELECT * FROM users').get();
  f.db.prepare('INSERT INTO sessions VALUES (?, ?)').run('own', JSON.stringify({ userId: before.id }));
  f.db.prepare('INSERT INTO sessions VALUES (?, ?)').run('other', JSON.stringify({ userId: 999 }));
  for (const env of [{ NODE_ENV: 'production' }, { REPLIT_DEPLOYMENT: '1' }, { REPLIT_DEPLOYMENT: 'true' }]) {
    await assert.rejects(resetDevelopmentPassword(f.root, next, env), /refuse production/);
  }
  for (const password of ['', 'x'.repeat(7), 'x'.repeat(73), '界'.repeat(25)]) {
    await assert.rejects(resetDevelopmentPassword(f.root, password, {}), /at least 8/);
  }
  assert.deepEqual(f.db.prepare('SELECT * FROM users').get(), before);
  await resetDevelopmentPassword(f.root, next, {});
  const after = f.db.prepare('SELECT * FROM users').get();
  assert.deepEqual({ ...after, password_hash: before.password_hash }, before);
  assert.equal(await bcrypt.compare(next, after.password_hash), true);
  assert.equal(await bcrypt.compare(old, after.password_hash), false);
  assert.equal(bcrypt.getRounds(after.password_hash), 12);
  assert.deepEqual(f.db.prepare('SELECT sid FROM sessions').all(), [{ sid: 'other' }]);
  assert.equal(readFileSync(f.path).includes(Buffer.from(next)), false);
  f.db.prepare("UPDATE users SET status = 'rejected'").run();
  await assert.rejects(resetDevelopmentPassword(f.root, old, {}), /existing active/);
  f.db.prepare('DELETE FROM users').run();
  await assert.rejects(resetDevelopmentPassword(f.root, old, {}), /existing active/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
});

test('reset can recover unused setup without recreating the account', async t => {
  const f = fixture(t);
  const created = await createDevelopmentAccount(f.root, {});
  await resetDevelopmentPassword(f.root, 'Fixture owner recovery password!', {});
  assert.equal(existsSync(f.marker), false);
  assert.equal(f.db.prepare('SELECT id FROM users').get().id, created.user.id);
  await assert.rejects(establishDevelopmentPassword(f.root, 'Fixture owner recovery password!', {}), /No unused/);
});
