// Workspace-owner provisioning only. No HTTP route or production DB connection.
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishedRuntime } from '../src/ssoDeployment.js';

export const email = 'adam@lenog.com.my';
const digest = value => createHash('sha256').update(value).digest('hex');

function openDevelopment(root, environment) {
  if (publishedRuntime(environment)) throw new Error('Development account tools refuse production runtimes.');
  const directory = resolve(root, 'data/development');
  const path = resolve(directory, 'ticketing.db');
  for (const item of [resolve(root, 'data'), directory, path]) {
    if (!existsSync(item) || lstatSync(item).isSymbolicLink() || realpathSync(item) !== item) {
      throw new Error('An existing, isolated development database without symlinks is required.');
    }
  }
  if (lstatSync(path).nlink !== 1) throw new Error('Development database must not be hard-linked.');
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(path + suffix) && lstatSync(path + suffix).isSymbolicLink()) throw new Error('Unsafe development database sidecar.');
  }
  return { db: new Database(path, { fileMustExist: true }), marker: resolve(directory, '.adam-password-setup.json') };
}

export async function createDevelopmentAccount(root, environment = process.env) {
  const { db, marker } = openDevelopment(root, environment);
  // The random bootstrap password exists only in this process's memory.
  const password = randomBytes(32).toString('base64url');
  const hash = await bcrypt.hash(password, 12);
  let markerCreated = false;
  try {
    const user = db.transaction(() => {
      if (db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(email)) {
        throw new Error('Account already exists. No account, role, or password was changed.');
      }
      const { lastInsertRowid: id } = db.prepare("INSERT INTO users(name,email,password_hash,role,status) VALUES (?, ?, ?, 'admin', 'active')")
        .run('Adam — Development Test Admin', email, hash);
      writeFileSync(marker, JSON.stringify({ id, email, passwordHashDigest: digest(hash) }), { flag: 'wx', mode: 0o600 });
      markerCreated = true;
      return { id, email, role: 'admin', status: 'active' };
    })();
    return { user, password };
  } catch (error) {
    if (markerCreated) unlinkSync(marker);
    throw error;
  } finally { db.close(); }
}

export async function establishDevelopmentPassword(root, password, environment = process.env) {
  if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72) {
    throw new Error('Use a unique password of at least 8 characters and at most 72 UTF-8 bytes.');
  }
  const { db, marker } = openDevelopment(root, environment);
  try {
    if (!existsSync(marker) || lstatSync(marker).isSymbolicLink() || lstatSync(marker).nlink !== 1) {
      throw new Error('No unused development password setup is available.');
    }
    const setup = JSON.parse(readFileSync(marker, 'utf8'));
    const hash = await bcrypt.hash(password, 12);
    db.transaction(() => {
      const user = db.prepare('SELECT * FROM users WHERE id = ? AND email = ? COLLATE NOCASE').get(setup.id, email);
      if (setup.email !== email || !user || user.role !== 'admin' || user.status !== 'active' || user.deleted_at
          || digest(user.password_hash) !== setup.passwordHashDigest) {
        throw new Error('Account changed since provisioning. No password was changed.');
      }
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
      // Revoke any bootstrap login sessions when the schema supports them.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()) {
        db.prepare("DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?").run(user.id);
      }
    })();
    unlinkSync(marker);
  } finally { db.close(); }
}

// Recovery is authorized by access to the authenticated workspace Shell. It
// never provisions an identity, connects to DATABASE_URL, or grants a role.
export async function resetDevelopmentPassword(root, password, environment = process.env) {
  if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72) {
    throw new Error('Use a unique password of at least 8 characters and at most 72 UTF-8 bytes.');
  }
  const { db, marker } = openDevelopment(root, environment);
  try {
    const user = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
    if (!user || user.role !== 'admin' || user.status !== 'active' || user.deleted_at) {
      throw new Error('An existing active Development Admin is required. No account was changed.');
    }
    if (existsSync(marker) && (lstatSync(marker).isSymbolicLink() || lstatSync(marker).nlink !== 1)) {
      throw new Error('Unsafe development password setup marker.');
    }
    const hash = await bcrypt.hash(password, 12);
    db.transaction(() => {
      const result = db.prepare(`UPDATE users SET password_hash = ?
        WHERE id = ? AND email = ? COLLATE NOCASE AND password_hash = ?
        AND role = 'admin' AND status = 'active' AND deleted_at IS NULL`)
        .run(hash, user.id, email, user.password_hash);
      if (result.changes !== 1) throw new Error('Account changed during reset. No password was changed.');
      db.prepare("DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?").run(user.id);
    })();
    if (existsSync(marker)) unlinkSync(marker);
  } finally { db.close(); }
}

async function hiddenInput(prompt) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Use an authenticated Replit Shell terminal; piped password input is refused.');
  process.stdout.write(prompt);
  process.stdin.setEncoding('utf8');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((accept, reject) => {
    let input = '';
    const finish = error => {
      process.stdin.off('data', onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
      if (error) reject(error); else accept(input);
    };
    const onData = chunk => {
      for (const char of chunk) {
        if (char === '\u0003') return finish(new Error('Cancelled; no password was changed.'));
        if (char === '\r' || char === '\n') return finish();
        if (char === '\u007f' || char === '\b') input = input.slice(0, -1);
        else if (char >= ' ' && input.length < 256) input += char;
      }
    };
    process.stdin.on('data', onData);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    if (process.argv.length !== 3 || !['--set-password', '--reset-password'].includes(process.argv[2])) {
      throw new Error('Usage: node scripts/development-account.js --set-password | --reset-password');
    }
    const password = await hiddenInput('New unique development password (hidden, 8+ characters): ');
    const confirmation = await hiddenInput('Confirm development password (hidden): ');
    if (password !== confirmation) throw new Error('Passwords did not match. No password was changed.');
    if (process.argv[2] === '--reset-password') {
      await resetDevelopmentPassword(root, password);
      console.log('Development password reset for adam@lenog.com.my. Existing sessions revoked; account preserved.');
    } else {
      await establishDevelopmentPassword(root, password);
      console.log('Development password established for adam@lenog.com.my. One-time setup consumed.');
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
