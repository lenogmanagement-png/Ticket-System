import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { prepareDevelopmentPort } from '../src/developmentServerPort.js';

async function freePort() {
  const server = createServer();
  server.listen(0, '0.0.0.0'); await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function fixture(t, script = 'start-development.js') {
  const root = mkdtempSync(join(tmpdir(), 'development-port-'));
  mkdirSync(join(root, 'scripts'));
  const port = await freePort();
  writeFileSync(join(root, 'scripts', script),
    `require('node:http').createServer((req,res)=>res.end('owner')).listen(${port},'0.0.0.0',()=>console.log('ready'));`);
  const child = spawn(process.execPath, [join('scripts', script)], {
    cwd: root, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill(); await exited;
    }
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise((accept, reject) => {
    child.stdout.once('data', accept);
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Fixture exited ${code}`)));
  });
  return { root, port, child };
}

test('development preflight accepts an available port', async () => {
  assert.equal(await prepareDevelopmentPort({ root: tmpdir(), port: await freePort() }), undefined);
});

test('a second manual launch refuses the occupied port without stopping the app', async t => {
  const app = await fixture(t);
  await assert.rejects(prepareDevelopmentPort(app), /Use Start App/);
  assert.equal(app.child.signalCode, null);
  assert.equal(await (await fetch(`http://127.0.0.1:${app.port}`)).text(), 'owner');
});

test('managed Start App gracefully replaces only the same workspace development server', async t => {
  const app = await fixture(t);
  const exited = once(app.child, 'exit');
  assert.equal(await prepareDevelopmentPort({ ...app, replaceExisting: true }), app.child.pid);
  const [, signal] = await exited;
  assert.equal(signal, 'SIGTERM');
  assert.equal(await prepareDevelopmentPort(app), undefined);
});

test('managed startup never terminates another application on the same port', async t => {
  const app = await fixture(t, 'unrelated.js');
  await assert.rejects(prepareDevelopmentPort({ ...app, replaceExisting: true }), /another application/);
  assert.equal(await (await fetch(`http://127.0.0.1:${app.port}`)).text(), 'owner');
});

test('managed startup never terminates another workspace using the same launcher name', async t => {
  const app = await fixture(t);
  await assert.rejects(prepareDevelopmentPort({ ...app, root: tmpdir(), replaceExisting: true }), /another application/);
  assert.equal(app.child.signalCode, null);
});

test('managed startup leaves a development server on another port untouched', async t => {
  const app = await fixture(t);
  await prepareDevelopmentPort({ ...app, port: await freePort(), replaceExisting: true });
  assert.equal(app.child.signalCode, null);
});
