import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { capaSimulationPermitted, createCapaRuntime } from '../src/integrations/capa/runtime.js';
import { createCapaSimulation } from '../src/integrations/capa/development/simulator.js';
import { developmentPreviewConfig } from '../src/developmentPreview.js';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';

const simulationEnvironment = app => ({ NODE_ENV: 'development', REPLIT_DEPLOYMENT: '0',
  TICKETING_DEV_PREVIEW: '1', TICKETING_DEV_CAPA_SIMULATOR: '1', DATABASE_BACKEND: 'sqlite', DATABASE_PATH: app.db.name });
const context = scenario => ({ identity: { userId: 1, issuer: 'urn:lenog:capa-simulator', subject: 'test-user-1' }, simulationScenario: scenario });
const options = app => ({ root: app.root, env: simulationEnvironment(app), database: { kind: 'sqlite', storageMode: 'sqlite' } });

test('CAPA simulator requires opt-in and fixed isolated development storage; production, deployments and real connections are blocked', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  const base = options(app);
  assert.equal(capaSimulationPermitted(base), true);
  for (const patch of [{ NODE_ENV: 'production' }, { NODE_ENV: 'test' }, { REPLIT_DEPLOYMENT: '1' }, { REPLIT_DEPLOYMENT: 'yes' },
    { TICKETING_DEV_PREVIEW: undefined }, { TICKETING_DEV_CAPA_SIMULATOR: undefined }, { DATABASE_BACKEND: 'postgres' },
    { DATABASE_PATH: join(app.root, 'data/ticketing.db') }, { DATABASE_URL: 'postgresql://production.invalid/do-not-use' },
    { LENOG_DATABASE_URL: 'postgresql://production.invalid/do-not-use' }, { LENOG_CAPA_ENABLED: 'true' },
    { LENOG_OPS_CAPA_BASE_URL: 'https://real-endpoint.invalid/api/integrations/capa/v1' }]) {
    const opts = { ...base, env: { ...base.env, ...patch } };
    assert.equal(capaSimulationPermitted(opts), false);
    assert.throws(() => createCapaSimulation(opts), /isolated Development Preview/);
    const runtime = await createCapaRuntime(opts);
    assert.equal(runtime.simulation, null);
    await assert.rejects(runtime.adapter.list(context('normal')), error => error.code === 'CAPA_NOT_CONNECTED');
  }
  assert.equal(capaSimulationPermitted({ ...base, database: { kind: 'postgres', storageMode: 'replit-managed' } }), false);
  const alias = join(app.root, 'data/development/alias.db'); symlinkSync(app.db.name, alias);
  assert.equal(lstatSync(alias).isSymbolicLink(), true);
  assert.equal(capaSimulationPermitted({ ...base, env: { ...base.env, DATABASE_PATH: alias } }), false);
  unlinkSync(alias);
});

test('development simulator selection preserves isolation and cannot inherit real CAPA credentials or activation flags', () => {
  const source = { DEV_APP_ORIGIN: 'http://127.0.0.1:5000', DEV_CAPA_SIMULATOR: '1', LENOG_CAPA_ENABLED: 'true',
    LENOG_OPS_CAPA_BASE_URL: 'https://production.invalid/api/integrations/capa/v1', DATABASE_URL: 'postgresql://production.invalid/db',
    TICKETING_DEV_CAPA_SIMULATOR: 'inherited-untrusted-value' };
  const config = developmentPreviewConfig(source, '/tmp/capa-preview');
  assert.equal(config.environment.TICKETING_DEV_CAPA_SIMULATOR, '1');
  assert.equal(config.environment.DATABASE_PATH, '/tmp/capa-preview/data/development/ticketing.db');
  for (const key of ['LENOG_CAPA_ENABLED', 'LENOG_OPS_CAPA_BASE_URL', 'DATABASE_URL']) assert.equal(config.environment[key], undefined);
  assert.equal(developmentPreviewConfig({ ...source, DEV_CAPA_SIMULATOR: undefined }, '/tmp/capa-preview').environment.TICKETING_DEV_CAPA_SIMULATOR, undefined);
  for (const patch of [{ NODE_ENV: 'production' }, { REPLIT_DEPLOYMENT: '1' }, { REPLIT_DEPLOYMENT: 'yes' }]) {
    assert.throws(() => developmentPreviewConfig({ ...source, ...patch }, '/tmp/capa-preview'));
  }
});

test('in-memory simulator reuses adapter validation, counts, search, filters, pagination, details and retry without any network or CAPA database', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  const tables = app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  const previousFetch = globalThis.fetch;
  let externalCalls = 0;
  globalThis.fetch = () => { externalCalls++; throw new Error('Network forbidden in simulator test'); };
  t.after(() => { globalThis.fetch = previousFetch; });
  const runtime = await createCapaRuntime(options(app));
  assert.equal(runtime.simulation.mode, 'simulation'); assert.match(runtime.simulation.label, /TEST DATA/);
  const summary = await runtime.adapter.dashboard(context('normal'));
  assert.deepEqual(summary.counts, { total: 60, open: 40, closed: 20 });
  assert.match(summary.source, /TEST DATA/);
  const first = await runtime.adapter.list(context('normal'), new URLSearchParams());
  const second = await runtime.adapter.list(context('normal'), new URLSearchParams({ page: '2' }));
  const third = await runtime.adapter.list(context('normal'), new URLSearchParams({ page: '3' }));
  assert.equal(first.data.length, 25); assert.equal(second.data.length, 25); assert.equal(third.data.length, 10);
  assert.equal(new Set([...first.data, ...second.data, ...third.data].map(row => row.id)).size, 60);
  assert.equal(first.data[0].capaNo, 'TEST-CAPA-0001'); assert.equal(second.data[0].capaNo, 'TEST-CAPA-0026');
  assert.ok(first.data.every(row => row.issuedTo.startsWith('TEST DATA')));
  const closed = await runtime.adapter.list(context('normal'), new URLSearchParams({ status: 'Closed' }));
  assert.equal(closed.pagination.total, 20); assert.ok(closed.data.every(row => row.status === 'Closed'));
  const exact = await runtime.adapter.list(context('normal'), new URLSearchParams({ q: 'test-capa-0002', issuedTo: 'TEST DATA — Sam (Quality)', capaType: 'TEST DATA — Process Review' }));
  assert.equal(exact.data.length, 1); assert.equal(exact.data[0].id, 900002);
  const dated = await runtime.adapter.list(context('normal'), new URLSearchParams({ dateIssuedFrom: '2026-01-03', dateIssuedTo: '2026-01-03' }));
  assert.equal(dated.data.length, 1); assert.equal(dated.data[0].capaNo, 'TEST-CAPA-0003');
  const report = await runtime.adapter.detail(context('normal'), '900002');
  assert.equal(report.data.preventiveActions[0].byWhom, report.data.issuedTo);
  assert.equal(report.data.correctiveActions[1].byDate, 'TEST DATA — Next simulated shutdown');
  assert.equal(report.data.approvedByName, null);
  await assert.rejects(async () => runtime.adapter.detail(context('normal'), '0900002'), error => error.code === 'CAPA_INVALID_QUERY');
  await assert.rejects(runtime.adapter.list(context('normal'), new URLSearchParams({ sort: 'id' })), error => error.code === 'CAPA_INVALID_QUERY');
  assert.deepEqual((await runtime.adapter.dashboard(context('empty'))).counts, { total: 0, open: 0, closed: 0 });
  assert.deepEqual((await runtime.adapter.list(context('empty'))).data, []);
  for (const [scenario, code] of [['unauthenticated', 'CAPA_OPS_AUTH_REQUIRED'], ['forbidden', 'CAPA_FORBIDDEN'], ['unavailable', 'CAPA_CONNECTION_ERROR']]) {
    await assert.rejects(runtime.adapter.list(context(scenario)), error => error.code === code);
  }
  assert.deepEqual((await runtime.adapter.dashboard(context('retry'))).counts, { total: 60, open: 40, closed: 20 });
  assert.equal((await runtime.adapter.list(context('normal'))).pagination.total, 60, 'recovers after failure without a restart');
  assert.equal(externalCalls, 0);
  assert.deepEqual(app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all(), tables);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n, 0);
});

test('simulated HTTP CAPA remains authenticated, read-only and clearly labeled; inactive users denied and Ticketing rows unchanged', async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  const id = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Simulator Reader','sim@test.invalid','unused','user')").run().lastInsertRowid;
  const ticket = app.db.prepare("INSERT INTO tickets(title,description,created_by,status) VALUES ('Preserve ticket','Original content',?,'Closed')").run(id).lastInsertRowid;
  app.db.prepare("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES (?,?,'Preserve comment')").run(ticket, id);
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES (?,'close','Closed',?)").run(ticket, id);
  const snapshot = () => Object.fromEntries(['users', 'tickets', 'ticket_comments', 'ticket_events', 'ticket_attachments'].map(table => [table, app.db.prepare(`SELECT * FROM ${table}`).all()]));
  const before = snapshot();
  await app.start(simulationEnvironment(app));
  assert.equal((await fetch(app.origin + '/api/capa/reports')).status, 401);
  const Cookie = issueFixtureSession(app.db, id, app.secret);
  const read = async (path, scenario) => fetch(app.origin + '/api/capa' + path, { headers: { Cookie, ...(scenario ? { 'X-LENOG-CAPA-Test-Scenario': scenario } : {}) } });
  const result = await read('/reports'); assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-lenog-capa-mode'), 'simulation'); assert.equal(result.headers.get('cache-control'), 'private, no-store');
  const body = await result.json(); assert.match(body.integration.label, /TEST DATA/); assert.equal(body.pagination.total, 60);
  for (const scenario of ['unauthenticated', 'forbidden']) {
    const denial = await read('/reports', scenario); assert.equal(denial.status, 403);
    const error = await denial.json(); assert.match(error.integration.label, /TEST DATA/); assert.equal(Object.hasOwn(error, 'data'), false);
    assert.equal((await fetch(app.origin + '/api/auth/me', { headers: { Cookie } })).status, 200);
  }
  const outage = await read('/dashboard', 'unavailable'); assert.equal(outage.status, 503);
  const error = await outage.json(); assert.match(error.integration.label, /TEST DATA/); assert.equal(Object.hasOwn(error, 'counts'), false);
  assert.equal((await read('/dashboard', 'retry')).status, 200);
  assert.equal((await read('/reports', 'unsupported')).status, 400);
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']) {
    for (const path of ['/reports', '/reports/900001/approve', '/reports/900001/attachments']) {
      const response = await fetch(app.origin + '/api/capa' + path, { method, headers: { Cookie } });
      assert.equal(response.status, 405); assert.match((await response.json()).integration.label, /TEST DATA/);
    }
  }
  assert.equal((await fetch(app.origin + '/src/integrations/capa/development/fixtures.js')).status, 404);
  assert.deepEqual(snapshot(), before);
  app.db.prepare("UPDATE users SET status='rejected' WHERE id=?").run(id);
  assert.equal((await read('/reports')).status, 401, 'real Management account status is still enforced');
});

test('actual development launcher enables only opted-in simulation and returns to disconnected mode on normal restart', { timeout: 30000 }, async t => {
  const app = await isolatedApp(t, { developmentPreview: true });
  mkdirSync(join(app.root, 'scripts'));
  cpSync(new URL('../scripts/start-development.js', import.meta.url), join(app.root, 'scripts/start-development.js'));
  const id = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Launch Test Admin','launch@test.invalid','unused','admin')").run().lastInsertRowid;
  const ticket = app.db.prepare("INSERT INTO tickets(title,description,created_by) VALUES ('Existing development ticket','Never overwrite',?)").run(id).lastInsertRowid;
  const original = app.db.prepare('SELECT * FROM tickets').all();
  let server;
  const stop = async () => {
    if (server && server.exitCode === null) { const exited = once(server, 'exit'); server.kill('SIGTERM'); await exited; }
  };
  t.after(stop);
  async function start(simulate) {
    let errorOutput = '';
    server = spawn(process.execPath, [join(app.root, 'scripts/start-development.js'), ...(simulate ? ['--capa-simulator'] : [])], {
      cwd: app.root, env: { ...isolatedTestEnvironment(), DEV_APP_ORIGIN: app.origin,
        DATABASE_URL: 'postgresql://production.invalid/never-connect', LENOG_CAPA_ENABLED: 'true',
        LENOG_OPS_CAPA_BASE_URL: 'https://production.invalid/never-connect' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stderr.on('data', bytes => { errorOutput += bytes; });
    server.stdout.on('data', () => {});
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw new Error(`Development fixture failed: ${errorOutput}`);
      try { if ((await fetch(app.origin + '/livez')).ok) return; } catch { /* Waiting for fixture startup. */ }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Development launcher fixture timed out');
  }
  await start(true);
  const secret = readFileSync(join(app.root, 'data/development/.session-secret'), 'utf8').trim();
  const Cookie = issueFixtureSession(app.db, id, secret);
  const response = await fetch(app.origin + '/api/capa/reports', { headers: { Cookie } });
  assert.equal(response.status, 200); assert.equal((await response.json()).pagination.total, 60);
  await stop(); await start(false);
  assert.equal(readFileSync(join(app.root, 'data/development/.session-secret'), 'utf8').trim(), secret);
  const disabled = await fetch(app.origin + '/api/capa/reports', { headers: { Cookie } });
  assert.equal(disabled.status, 503);
  const body = await disabled.json(); assert.equal(body.code, 'CAPA_NOT_CONNECTED'); assert.equal(body.integration, undefined);
  const forged = await fetch(app.origin + '/api/capa/reports', { headers: { Cookie, 'X-LENOG-CAPA-Test-Scenario': 'normal' } });
  assert.equal(forged.status, 400); assert.equal((await forged.json()).integration, undefined);
  assert.equal((await fetch(`${app.origin}/api/tickets/${ticket}`, { headers: { Cookie } })).status, 200);
  assert.deepEqual(app.db.prepare('SELECT * FROM tickets').all(), original);
});
