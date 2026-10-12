import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { storageConfig } from '../src/storageConfig.js';

test('production refuses unconfigured, relative or ephemeral-default database storage', () => {
  for (const production of [{ NODE_ENV: 'production' }, { REPLIT_DEPLOYMENT: '1' }, { REPLIT_DEPLOYMENT: 'true' }]) {
    assert.throws(() => storageConfig(production, '/app/data/ticketing.db'), /DATABASE_PATH/);
    assert.throws(() => storageConfig({ ...production, DATABASE_PATH: 'data/ticketing.db' }, '/app/data/ticketing.db'), /DATABASE_PATH/);
    assert.throws(() => storageConfig({ ...production, DATABASE_PATH: '/volume/ticketing.db' }, '/app/data/ticketing.db'), /persistent volume/);
  }
});

test('insert-only recovery preserves identities, current records, binary images and history; conflicts abort', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ticket-recovery-'));
  cpSync(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true });
  cpSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: source } = await import(pathToFileURL(join(root, 'src/db.js')));
  const sourcePath = join(root, 'data/ticketing.db');
  const targetPath = join(root, 'target.db');
  source.prepare("INSERT INTO users (id,name,email,password_hash,role) VALUES (1,'Owner','owner@example.test','unchanged','user')").run();
  // The completion field intentionally stays null: startup must not backfill it.
  source.prepare("INSERT INTO tickets (id,title,description,created_by,status) VALUES (42,'Recovered','text',1,'Done')").run();
  source.prepare("INSERT INTO ticket_events (id,ticket_id,action,to_status,actor_id) VALUES (50,42,'complete','Done',1)").run();
  source.prepare("INSERT INTO ticket_comments (id,ticket_id,author_id,body) VALUES (60,42,1,'Keep comment')").run();
  const image = Buffer.from([0, 1, 2, 255]);
  source.prepare("INSERT INTO ticket_attachments VALUES (42,'keep.png','image/png',4,?)").run(image);
  await source.backup(targetPath);
  const target = new Database(targetPath);
  target.pragma('foreign_keys=ON');
  // Only this temporary fixture simulates historical loss before retention safeguards.
  for (const table of ['tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments']) target.exec(`DROP TRIGGER lenog_retain_${table}`);
  target.prepare('DELETE FROM tickets').run();
  target.prepare("UPDATE users SET role='admin', department='Current department'").run();
  target.prepare("INSERT INTO tickets (id,title,description,created_by) VALUES (99,'Current','Must remain',1)").run();
  const original = target.prepare('SELECT * FROM tickets WHERE id=99').get();
  const user = target.prepare('SELECT * FROM users').get();
  t.after(() => { source.close(); target.close(); rmSync(root, { recursive: true, force: true }); });
  const run = (args = []) => spawnSync('python3', [new URL('../scripts/recover-tickets.py', import.meta.url).pathname,
    '--source', sourcePath, '--target', targetPath, ...args], { encoding: 'utf8' });

  const dry = run();
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout).recoverable, { tickets: 1, ticket_events: 1, ticket_comments: 1, ticket_attachments: 1 });
  assert.equal(target.prepare('SELECT count(*) n FROM tickets').get().n, 1);
  const backup = join(root, 'before.db');
  const applied = run(['--apply', '--backup', backup]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout).inserted, JSON.parse(dry.stdout).recoverable);
  const before = new Database(backup, { readonly: true });
  assert.equal(before.prepare('SELECT count(*) n FROM tickets').get().n, 1);
  before.close();
  assert.deepEqual(target.prepare('SELECT * FROM tickets WHERE id=99').get(), original);
  assert.deepEqual(target.prepare('SELECT * FROM users').get(), user);
  assert.deepEqual(target.prepare('SELECT * FROM tickets WHERE id=42').get(), source.prepare('SELECT * FROM tickets').get());
  assert.deepEqual(target.prepare('SELECT data FROM ticket_attachments').get().data, image);
  assert.equal(target.prepare('SELECT body FROM ticket_comments').get().body, 'Keep comment');
  assert.equal(target.prepare("SELECT seq FROM sqlite_sequence WHERE name='tickets'").get().seq, 99);
  assert.deepEqual(target.pragma('foreign_key_check'), []);
  assert.equal(run(['--apply', '--backup', join(root, 'unused.db')]).status, 0);
  assert.equal(existsSync(join(root, 'unused.db')), false, 'idempotent run inserts nothing');

  // A conflict in history must also prevent restoration of a missing ticket.
  target.prepare("UPDATE ticket_events SET note='Newer history' WHERE id=50").run();
  source.prepare("INSERT INTO tickets (id,title,description,created_by) VALUES (100,'Missing','text',1)").run();
  const conflict = run(['--apply', '--backup', join(root, 'conflict.db')]);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Conflicting ticket_events/);
  assert.equal(target.prepare('SELECT id FROM tickets WHERE id=100').get(), undefined);
  assert.equal(existsSync(join(root, 'conflict.db')), false);

  const missingPath = join(root, 'not-created.db');
  const missing = spawnSync('python3', [new URL('../scripts/recover-tickets.py', import.meta.url).pathname,
    '--source', sourcePath, '--target', missingPath], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.equal(existsSync(missingPath), false);
});

test('existing databases restart without schema migration or completion/history backfill', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ticket-storage-'));
  cpSync(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true });
  cpSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: db } = await import(pathToFileURL(join(root, 'src/db.js')));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.prepare("INSERT INTO users (id,name,email,password_hash,role) VALUES (1,'Owner','owner@example.test','hash','user')").run();
  db.prepare("INSERT INTO tickets (id,title,description,created_by,status) VALUES (7,'History untouched','text',1,'Done')").run();
  const before = db.prepare('SELECT * FROM tickets').get();
  const startup = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    `const {default: db} = await import(${JSON.stringify(pathToFileURL(join(root, 'src/db.js')).href)}); db.close();`], {
    encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production', DATABASE_PATH: join(root, 'data/ticketing.db'), SQLITE_STORAGE_MODE: 'durable-single-instance' },
  });
  assert.equal(startup().status, 0);
  assert.deepEqual(db.prepare('SELECT * FROM tickets').get(), before);
  assert.equal(db.prepare('SELECT count(*) n FROM ticket_events').get().n, 0);
  db.exec('DROP TABLE ticket_comments');
  const incompatible = startup();
  assert.equal(incompatible.status, 1);
  assert.match(incompatible.stderr, /incompatible: ticket_comments/);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='ticket_comments'").get(), undefined);
  const missing = spawnSync(process.execPath, ['--input-type=module', '-e',
    `await import(${JSON.stringify(pathToFileURL(join(root, 'src/db.js')).href)});`], {
    encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production', DATABASE_PATH: join(root, 'missing.db'), SQLITE_STORAGE_MODE: 'durable-single-instance' },
  });
  assert.equal(missing.status, 1);
  assert.equal(existsSync(join(root, 'missing.db')), false);
});
