import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { freePort } from './mockLenog.js';

export async function isolatedApp(t, { developmentPreview = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'los-audit-app-'));
  for (const file of ['src', 'public', 'server.js', 'package.json']) {
    cpSync(new URL(`../${file}`, import.meta.url), join(root, file), { recursive: true });
  }
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  // Explicitly override even when this helper is invoked outside npm test.
  const settings = { NODE_ENV: 'test', REPLIT_DEPLOYMENT: '0', DATABASE_PATH: join(root, developmentPreview ? 'data/development/ticketing.db' : 'data/ticketing.db') };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  let db;
  try {
    Object.assign(process.env, settings);
    db = (await import(pathToFileURL(join(root, 'src/db.js')))).default;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  const port = await freePort();
  const secret = 'isolated-system-audit-session-secret';
  let server;
  const stop = async () => {
    if (server && server.exitCode === null) {
      const exited = once(server, 'exit');
      server.kill('SIGTERM');
      await exited;
    }
  };
  t.after(async () => { await stop(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const start = async (extra = {}) => {
    server = spawn(process.execPath, [join(root, 'server.js')], {
      cwd: root, env: { ...isolatedTestEnvironment(), ...settings, DATABASE_BACKEND: 'sqlite',
        SESSION_SECRET: secret, PORT: String(port), ...extra }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let errors = '';
    server.stderr.on('data', bytes => { errors += bytes; });
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`App startup timed out: ${errors}`)), 10000);
      server.stdout.once('data', () => { clearTimeout(deadline); resolve(); });
      server.once('error', error => { clearTimeout(deadline); reject(error); });
      server.once('exit', code => { clearTimeout(deadline); reject(new Error(`App exited ${code}: ${errors}`)); });
    });
  };
  return { root, db, secret, port, origin: `http://127.0.0.1:${port}`, start, stop, get serverProcess() { return server; } };
}
