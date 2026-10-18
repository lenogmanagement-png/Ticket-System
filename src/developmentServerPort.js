import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

function portIsFree(port) {
  return new Promise((accept, reject) => {
    const probe = createServer();
    probe.once('error', error => error.code === 'EADDRINUSE' ? accept(false) : reject(error));
    probe.listen(port, '0.0.0.0', () => probe.close(() => accept(true)));
  });
}

function sameLauncher(pid, root) {
  try {
    const cwd = readlinkSync(`/proc/${pid}/cwd`);
    if (realpathSync(cwd) !== root) return false;
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return /^node(?:js)?$/.test(basename(args[0]))
      && args[1]
      && realpathSync(resolve(cwd, args[1])) === join(root, 'scripts/start-development.js');
  } catch { return false; } // Exited, inaccessible or not this workspace's launcher.
}

function launcherOnPort(port, root) {
  const sockets = new Set();
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of readFileSync(table, 'utf8').trim().split('\n').slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields[1].endsWith(suffix) && fields[3] === '0A') sockets.add(`socket:[${fields[9]}]`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid || !sameLauncher(name, root)) continue;
    try {
      if (readdirSync(`/proc/${name}/fd`).some(fd => {
        try { return sockets.has(readlinkSync(`/proc/${name}/fd/${fd}`)); }
        catch { return false; }
      })) return Number(name);
    } catch { /* The process may exit during inspection. */ }
  }
}

function busy(message) {
  return Object.assign(new Error(message), { code: 'EADDRINUSE' });
}

// Only the managed editor workflow may replace a duplicate. Never terminate a
// process based on its port alone: require the same workspace AND launcher.
export async function prepareDevelopmentPort({ root, port, replaceExisting = false }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid development port.');
  if (await portIsFree(port)) return;
  if (!replaceExisting) {
    throw busy(`Port ${port} is already in use. Use Start App instead of starting a second development server.`);
  }
  const canonicalRoot = realpathSync(root);
  const owner = launcherOnPort(port, canonicalRoot);
  if (!owner || !sameLauncher(owner, canonicalRoot)) {
    throw busy(`Port ${port} belongs to another application; it was not stopped.`);
  }
  try { process.kill(owner, 'SIGTERM'); } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  const deadline = Date.now() + 20000;
  // /proc identity can disappear before the kernel releases the listening socket.
  // Wait for both conditions; never send a signal to any replacement port owner.
  while (Date.now() < deadline) {
    if (!sameLauncher(owner, canonicalRoot) && await portIsFree(port)) return owner;
    await delay(50);
  }
  throw busy(`The previous development server did not release port ${port}. No forceful termination was attempted.`);
}
