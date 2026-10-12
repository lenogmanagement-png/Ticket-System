import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

test('production preflight identifies startup configuration errors without creating or changing records', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'storage-preflight-'));
  for (const file of ['src', 'package.json']) {
    cpSync(new URL(`../${file}`, import.meta.url), join(root, file), { recursive: true });
  }
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: db } = await import(pathToFileURL(join(root, 'src/db.js')));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.prepare("INSERT INTO users (id,name,email,password_hash,role) VALUES (1,'Owner','owner@example.test','keep-hash','user')").run();
  db.prepare("INSERT INTO tickets (id,title,description,created_by,status) VALUES (42,'Keep history','text',1,'Done')").run();
  const before = db.prepare('SELECT * FROM tickets').all();
  const users = db.prepare('SELECT * FROM users').all();
  const schema = db.prepare('SELECT * FROM sqlite_master ORDER BY name').all();
  const run = (env) => spawnSync(process.execPath,
    [new URL('../scripts/check-storage.js', import.meta.url).pathname], {
      encoding: 'utf8', env: {
        ...process.env, NODE_ENV: 'development', REPLIT_DEPLOYMENT: '0',
        DATABASE_BACKEND: 'sqlite',
        DATABASE_PATH: '', SQLITE_STORAGE_MODE: '', ...env,
      },
    });
  const missingConfig = run({});
  assert.equal(missingConfig.status, 1);
  assert.match(missingConfig.stderr, /Production requires DATABASE_PATH/);
  const databasePath = join(root, 'data/ticketing.db');
  const missingMode = run({ DATABASE_PATH: databasePath });
  assert.equal(missingMode.status, 1);
  assert.match(missingMode.stderr, /persistent volume/);
  const missingPath = join(root, 'never-created.db');
  const missingFile = run({ DATABASE_PATH: missingPath, SQLITE_STORAGE_MODE: 'durable-single-instance' });
  assert.equal(missingFile.status, 1);
  assert.equal(existsSync(missingPath), false);
  const valid = run({ DATABASE_PATH: databasePath, SQLITE_STORAGE_MODE: 'durable-single-instance' });
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout.split('\n')[0]), {
    status: 'ok', databasePath, tickets: 1, schema: 'compatible', readonly: true,
  });
  assert.deepEqual(db.prepare('SELECT * FROM tickets').all(), before);
  assert.deepEqual(db.prepare('SELECT * FROM users').all(), users);
  assert.deepEqual(db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(), schema);
  assert.equal(db.prepare('SELECT count(*) n FROM ticket_events').get().n, 0);

  db.exec('DROP TABLE ticket_comments');
  const oldSchema = run({ DATABASE_PATH: databasePath, SQLITE_STORAGE_MODE: 'durable-single-instance' });
  assert.equal(oldSchema.status, 1);
  assert.match(oldSchema.stderr, /incompatible: ticket_comments/);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='ticket_comments'").get(), undefined);
});
