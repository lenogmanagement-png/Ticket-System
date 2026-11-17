import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import pg from 'pg';
import { isolatedApp } from './isolatedApp.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { freePort } from './mockLenog.js';
import { sessionFixture } from './fixtureSession.js';
import { isoFields } from './capaV2Fixture.js';
import { png } from './attachmentFixtures.js';

const source = resolve('.');
// The release rules deliberately use literal paths, not a second glob language.
const rules = readFileSync('.replitignore', 'utf8').split('\n').map(line => line.trim())
  .filter(line => line && !line.startsWith('#')).map(line => line.replace(/\/$/, ''));
const excluded = file => rules.some(rule => file === rule || file.startsWith(rule + '/'));
const omitted = ['src/integrations/capa/development/simulator.js', 'src/integrations/capa/development/fixtures.js',
  'test/capaFixtures.js', 'test/fixtures/capa/list-response.json', 'test/capaSessionBridgeFixture.js',
  'scripts/start-development.js', 'scripts/development-account.js', 'scripts/import-sqlite-development.js', 'scripts/apply-capa-report-schema-development.js',
  'scripts/run-isolated-tests.js', 'src/developmentPreview.js', 'src/developmentServerPort.js',
  'public/development-setup.html', 'public/js/development-setup.js', '.env.development.example',
  'integration/capa-development.example.json', 'integration/ticketing-development-client-request.json',
  'integration/CAPA_PHASE_2_5_DEVELOPMENT_TESTING.txt', 'integration/CAPA_PHASE_2_7_LOCAL_BRIDGE.txt'];

function payload(t) {
  const root = mkdtempSync(join(tmpdir(), 'lenog-release-package-'));
  const app = join(root, 'app'); mkdirSync(app);
  t?.after(() => rmSync(root, { recursive: true, force: true }));
  // Assemble the runnable payload only. Never copy .replit (still contains the
  // separately blocked inline credential), workspace databases, or secret files.
  for (const file of ['server.js', 'package.json', 'package-lock.json', 'src', 'public', 'schema', 'scripts', 'ops', 'integration', 'test']) {
    if (!existsSync(join(source, file)) || excluded(file)) continue;
    cpSync(join(source, file), join(app, file), {
      recursive: true, filter: path => !excluded(relative(source, path).split('\\').join('/')),
    });
  }
  symlinkSync(join(source, 'node_modules'), join(app, 'node_modules'), 'dir');
  return { root, app };
}

test('release exclusions remove simulator, synthetic fixtures and development tools while retaining the runtime and Preview source', async t => {
  assert.ok(rules.every(rule => !/[*!?\[\]]/.test(rule)), 'extend the test filter before introducing glob exclusions');
  const { app } = payload(t);
  for (const file of omitted) {
    assert.ok(existsSync(join(source, file)), `${file} remains in the development workspace`);
    assert.equal(excluded(file), true, `${file} excluded by release rules`);
    assert.equal(existsSync(join(app, file)), false, `${file} absent from runnable payload`);
  }
  for (const file of ['server.js', 'package.json', 'package-lock.json', 'src/runtimeDb.js', 'src/sessionStore.js',
    'src/routes/auth.js', 'src/routes/sso.js', 'src/routes/tickets.js', 'src/routes/capa.js',
    'src/integrations/capa/runtime.js', 'src/integrations/capa/adapter.js', 'src/integrations/capa/ops-contract.schema.json',
    'public/index.html', 'public/js/capa.js', 'public/js/capa-draft-protection.js', 'public/js/continuity.js', 'public/js/modules.js', 'schema/postgres.sql',
    'src/capa-v2/routes.js', 'src/capa-v2/store.js', 'public/js/capa-native.js', 'src/capa-v2/pdf.js', 'src/capa-v2/fonts/DejaVuSerif.ttf', 'src/capa-v2/fonts/DejaVuSerif-Bold.ttf', 'src/capa-v2/template/iso-master.pdf',
    'src/capa-v2/actionProposals.js', 'src/capa-v2/reviewDetails.js', 'schema/capa-v2-action-proposals.sql',
    'src/capa-v2/pdfFonts.js', 'src/capa-v2/fonts/microsoft-core/times32/Times.TTF', 'src/capa-v2/fonts/microsoft-core/times32/Timesbd.TTF',
    'src/capa-v2/fonts/microsoft-core/arial32/Arial.TTF', 'src/capa-v2/fonts/microsoft-core/times32/times32.exe',
    'src/capa-v2/fonts/microsoft-core/arial32/arial32.exe', 'src/capa-v2/fonts/microsoft-core/EULA.html',
    'public/vendor/pdfjs/pdf.mjs', 'public/vendor/pdfjs/pdf.worker.mjs']) {
    assert.ok(existsSync(join(app, file)), `${file} retained`);
  }
  assert.equal(excluded('capa-report-templates/LENOG-OPN-DOC-10 CAPA Report.pdf'),true,'completed example stays in Development only');
  for (const file of ['data/development/ticketing.db', 'data/development/.session-secret', 'backups/example', 'generated-artifacts/example',
    '.git/config', '.env', '.env.development', '.env.production.local']) {
    assert.equal(excluded(file), true);
    assert.equal(existsSync(join(app, file)), false);
  }
  const { appVersion } = await import(pathToFileURL(join(app, 'src/appVersion.js')));
  assert.match(appVersion.sourceSha256, /^[a-f0-9]{64}$/);
});

test('packaged runtime stays disconnected even if development flags and isolated SQLite storage are supplied', async t => {
  const fixture = await isolatedApp(t, { developmentPreview: true });
  // Only remove files from this disposable app copy; keep its fixture database.
  for (const file of ['src/integrations/capa/development', 'src/developmentPreview.js', 'src/developmentServerPort.js']) {
    assert.equal(excluded(file), true);
    rmSync(join(fixture.root, file), { recursive: true, force: true });
  }
  const runtime = await import(pathToFileURL(join(fixture.root, 'src/integrations/capa/runtime.js')));
  const base = { NODE_ENV: 'development', REPLIT_DEPLOYMENT: '0', DATABASE_BACKEND: 'sqlite',
    DATABASE_PATH: fixture.db.name, TICKETING_DEV_PREVIEW: '1', TICKETING_DEV_CAPA_SIMULATOR: '1', DEV_CAPA_SIMULATOR: '1' };
  const previous = globalThis.fetch; let networkCalls = 0;
  globalThis.fetch = () => { networkCalls++; throw new Error('Network forbidden in packaged-runtime test'); };
  t.after(() => { globalThis.fetch = previous; });
  for (const patch of [{}, { NODE_ENV: 'production' }, { REPLIT_DEPLOYMENT: '1' },
    { NODE_ENV: 'production', REPLIT_DEPLOYMENT: 'true', LENOG_CAPA_ENABLED: 'true' }]) {
    const options = { root: fixture.root, database: { kind: 'sqlite', storageMode: 'sqlite' }, env: { ...base, ...patch } };
    assert.equal(runtime.capaSimulationPermitted(options), false);
    const result = await runtime.createCapaRuntime(options);
    assert.equal(result.simulation, null);
    await assert.rejects(result.adapter.list({ identity: { userId: 1, issuer: 'urn:fixture', subject: 'reader' } }),
      error => error.code === 'CAPA_NOT_CONNECTED');
  }
  assert.equal(networkCalls, 0);
});

test('filtered production payload boots with the configured V2 plain startup on temporary PostgreSQL and preserves Ticketing auth/data',
  { timeout: 60000 }, async t => {
    const { root, app } = payload();
    const pgData = join(root, 'postgres'), pgPort = await freePort(), appPort = await freePort();
    const clean = isolatedTestEnvironment();
    function run(command, args) {
      const result = spawnSync(command, args, { env: clean, encoding: 'utf8', timeout: 30000 });
      assert.equal(result.status, 0, `${command} failed: ${result.stderr || result.stdout}`);
    }
    let cluster = false, pool, server;
    t.after(async () => {
      try {
        if (server && server.exitCode === null && server.signalCode === null) {
          const done = once(server, 'exit'); server.kill('SIGTERM'); await done;
        }
        await pool?.end();
        if (cluster) run('pg_ctl', ['-D', pgData, '-m', 'fast', '-w', 'stop']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    run('initdb', ['-D', pgData, '--auth=trust', '-U', 'lenog_package_test', '--no-locale']);
    run('pg_ctl', ['-D', pgData, '-l', join(root, 'postgres.log'), '-o', `-p ${pgPort} -h 127.0.0.1 -k ${root}`, '-w', 'start']);
    cluster = true;
    pool = new pg.Pool({ connectionString: `postgresql://lenog_package_test@127.0.0.1:${pgPort}/postgres` });
    // Schema initialization is solely for this new disposable fixture cluster.
    await pool.query(readFileSync(join(app, 'schema/postgres.sql'), 'utf8'));
    const user = (await pool.query("INSERT INTO users(name,email,password_hash,role) VALUES ('Package Admin','package@test.invalid','!fixture','admin') RETURNING id")).rows[0].id;
    const stranger = (await pool.query("INSERT INTO users(name,email,password_hash,role) VALUES ('Other Reader','other@test.invalid','!fixture','user') RETURNING id")).rows[0].id;
    const id = (await pool.query("INSERT INTO tickets(title,description,created_by) VALUES ('Preserved package ticket','Original fixture contents',$1) RETURNING id", [user])).rows[0].id;
    await pool.query("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES ($1,$2,'Preserved fixture comment')", [id, user]);
    await pool.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES ($1,'original.png','image/png',$2,$3)", [id, png.length, png]);
    const sessionSecret = 'temporary-production-package-session-secret';
    const owner = sessionFixture(user, sessionSecret), other = sessionFixture(stranger, sessionSecret);
    for (const session of [owner, other]) await pool.query('INSERT INTO sessions(sid,expires,data) VALUES ($1,$2,$3)', [session.sid, session.expires, session.data]);
    // Exercise the actual prepared deployment command in a disposable fixture; never publish.
    const deployment = readFileSync('.replit','utf8').split('[deployment]')[1].match(/^run = "([^"]+)"/m)[1];
    assert.match(deployment,/node server\.js$/);
    assert.match(deployment,/DATABASE_BACKEND=postgres/);
    assert.match(deployment,/LENOG_CAPA_V2_ENABLED=1/);
    assert.doesNotMatch(deployment,/commission|DATABASE_PATH|db:|seed/);
    await pool.query(readFileSync(join(app,'schema/capa-v2-publish.sql'),'utf8'));
    const [command, ...args] = deployment.split(' ');
    let stderr = '', stdout = '';
    server = spawn(command, args, { cwd: app, env: { ...clean, PORT: String(appPort),
      DATABASE_URL: `postgresql://lenog_package_test@127.0.0.1:${pgPort}/postgres`,
      SESSION_SECRET: sessionSecret, REPLIT_DEPLOYMENT: '1',
      DEV_CAPA_SIMULATOR: '1', TICKETING_DEV_PREVIEW: '1', TICKETING_DEV_CAPA_SIMULATOR: '1',
      LENOG_CAPA_ENABLED: 'true', LENOG_CAPA_ACTIVATION_APPROVED: 'true',
      LENOG_CAPA_DEVELOPMENT_VERIFIED: 'true', LENOG_CAPA_AUTHORIZATION_VERIFIED: 'true',
      LENOG_OPS_CAPA_BASE_URL: 'https://never-connect.invalid/api/integrations/capa/v1',
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', chunk => { stderr += chunk; });
    server.stdout.on('data', chunk => { stdout += chunk; });
    await new Promise((accept, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Packaged startup timed out: ${stderr}`)), 10000);
      server.stdout.once('data', () => { clearTimeout(deadline); accept(); });
      server.once('error', error => { clearTimeout(deadline); reject(error); });
      server.once('exit', code => { clearTimeout(deadline); reject(new Error(`Packaged startup exited ${code}: ${stderr}`)); });
    });
    const origin = `http://127.0.0.1:${appPort}`;
    const request = (path, cookie = owner.cookie) => fetch(origin + path, { headers: { Cookie: cookie } });
    assert.equal((await fetch(origin + '/livez')).status, 200);
    assert.equal((await fetch(origin + '/healthz')).status, 200);
    assert.equal((await fetch(origin + '/api/auth/me')).status, 401);
    assert.equal((await request('/api/auth/me')).status, 200);
    assert.equal((await request(`/api/tickets/${id}`)).status, 200);
    assert.deepEqual(Buffer.from(await (await request(`/api/tickets/${id}/attachment`)).arrayBuffer()), png);
    assert.equal((await request(`/api/tickets/${id}/attachment`, other.cookie)).status, 403);
    assert.equal((await request('/api/users', other.cookie)).status, 403);
    assert.equal((await request('/api/tickets?q=Preserved')).status, 200);
    assert.equal((await request('/api/dashboard')).status, 200);
    for (const [path, status] of [['/api/capa/reports',200], ['/api/capa/dashboard',200], ['/api/capa/reports/900001',404]]) {
      assert.equal((await fetch(origin + path)).status,401);
      assert.equal((await request(path)).status,status);
    }
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM capa_v2_records')).rows[0].n,0,'no startup test seeding');
    const capa = await fetch(origin + '/api/capa/reports', {method:'POST',headers:{Cookie:owner.cookie,'Content-Type':'application/json','Idempotency-Key':'production-shaped-capa-key-001'},body:JSON.stringify({capaNumber:'001',reportFields:isoFields,title:'Published package CAPA',description:'Disposable fixture only',department:'Operation',capaType:'Corrective',dateIssued:'2026-10-22',dueDate:'2026-11-22',rootCause:'Fixture control'})});
    assert.equal(capa.status,201,await capa.clone().text());
    const capaId=(await capa.json()).data.id;
    assert.equal((await (await request(`/api/capa/reports/${capaId}`)).json()).data.title,'Published package CAPA');
    assert.equal((await request(`/api/capa/reports/${capaId}`,other.cookie)).status,404);
    // Manually entered reports in the actual Production payload start unclassified.
    const mutateCapa=async(path,body,cookie=owner.cookie)=>{
      const response=await fetch(origin+'/api/capa'+path,{method:'PATCH',headers:{Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
      return {status:response.status,body:await response.json()};
    };
    const manual=[(await (await request(`/api/capa/reports/${capaId}`)).json()).data];
    for(let i=2;i<=4;i++){
      const response=await fetch(origin+'/api/capa/reports',{method:'POST',headers:{Cookie:owner.cookie,'Content-Type':'application/json','Idempotency-Key':`production-manual-capa-${i}`},body:JSON.stringify({capaNumber:String(i).padStart(3,'0'),reportFields:isoFields,title:i===4?'TEST word in genuine operational record':`Manually entered training report ${i}`,description:'Disposable Production-shaped fixture',department:'Operation',capaType:'Corrective',dateIssued:'2026-10-22',dueDate:'2026-11-22',rootCause:'Fixture control'})});
      assert.equal(response.status,201);manual.push((await response.json()).data);
    }
    for(const r of manual){assert.equal(r.isTestData,false);assert.equal(r.permissions.retire,false);assert.equal(r.permissions.classifyTest,true);}
    const retirement=r=>({version:r.version,confirm:r.capaNo,reason:'Finished training exercise'});
    for(const r of manual)assert.equal((await mutateCapa(`/reports/${r.id}/retire`,retirement(r))).status,403,'unverified manual record cannot be retired');
    const adminRows=await pool.query('SELECT id,role FROM users ORDER BY id');
    const ticketBefore=(await pool.query('SELECT to_jsonb(t)::text AS row FROM tickets t ORDER BY id')).rows;
    const attachmentsBefore=(await pool.query("SELECT encode(data,'hex') AS data FROM ticket_attachments ORDER BY ticket_id")).rows;
    for(const r of manual.slice(0,3)){
      const review={version:r.version,confirm:r.capaNo,confirmedTestData:true,reviewedTitle:r.title,reviewedOwnerId:r.created_by,reason:'Administrator reviewed ID, title, owner: training only'};
      assert.equal((await mutateCapa(`/reports/${r.id}/classify-test`,review,other.cookie)).status,403);
      assert.equal((await mutateCapa(`/reports/${r.id}/classify-test`,{...review,confirmedTestData:false})).status,400);
      const classified=await mutateCapa(`/reports/${r.id}/classify-test`,review);assert.equal(classified.status,200,JSON.stringify(classified.body));
      assert.equal(classified.body.data.permissions.retire,true);assert.equal(classified.body.data.retired,0);
      assert.equal((await mutateCapa(`/reports/${r.id}/retire`,retirement(classified.body.data))).status,200);
      assert.equal((await request(`/api/capa/reports/${r.id}/pdf`)).status,200,'retired CAPA PDF stays available');
    }
    const remaining=await (await request('/api/capa/reports')).json();assert.equal(remaining.pagination.total,1);assert.equal(remaining.data[0].id,manual[3].id);assert.equal(remaining.data[0].isTestData,false);
    const counts=await (await request('/api/capa/dashboard')).json();assert.equal(counts.counts.total,1);assert.deepEqual(counts.dataSets,{real:1,test:0});
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM capa_v2_records')).rows[0].n,4);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM capa_v2_events WHERE action='classify_test'")).rows[0].n,3);
    assert.deepEqual((await pool.query('SELECT id,role FROM users ORDER BY id')).rows,adminRows.rows);
    assert.deepEqual((await pool.query('SELECT to_jsonb(t)::text AS row FROM tickets t ORDER BY id')).rows,ticketBefore);
    assert.deepEqual((await pool.query("SELECT encode(data,'hex') AS data FROM ticket_attachments ORDER BY ticket_id")).rows,attachmentsBefore);
    const shippedNative=await (await request('/js/capa-native.js')).text();assert.ok(shippedNative.includes('/classify-test'));assert.ok(shippedNative.includes('/retire'));
    const shippedRegister=await (await request('/js/capa.js')).text();assert.ok(shippedRegister.includes('Verify test data'));assert.ok(shippedRegister.includes("button('Delete'"));
    assert.equal((await fetch(origin+'/api/capa/test-data/seed',{method:'POST',headers:{Cookie:owner.cookie,'Content-Type':'application/json'},body:JSON.stringify({confirm:'CREATE 60 CAPA V2 TEST RECORDS'})})).status,403,'Production seed remains disabled pending separate approval');
    for (const path of ['/development-setup.html', '/js/development-setup.js', '/api/development/config', '/api/uauc/reports']) {
      assert.equal((await request(path)).status, 404);
    }
    for (const file of ['/js/app.js', '/js/capa.js', '/js/continuity.js', '/js/modules.js']) assert.equal((await request(file)).status, 200);
    const form = new FormData();
    for (const [key, value] of Object.entries({ title: 'Packaged submission', description: 'New isolated fixture request', department: 'HR', category: 'System Failure', system_category_id: 'general-it', priority: 'Medium' })) form.append(key, value);
    form.append('attachment', new Blob([png], { type: 'image/png' }), 'new.png');
    const submitted = await fetch(origin + '/api/tickets', { method: 'POST', headers: { Cookie: owner.cookie }, body: form });
    assert.equal(submitted.status, 201);
    const created = (await submitted.json()).ticket.id;
    assert.deepEqual(Buffer.from(await (await request(`/api/tickets/${created}/attachment`)).arrayBuffer()), png);
    assert.equal((await pool.query('SELECT title FROM tickets WHERE id=$1', [id])).rows[0].title, 'Preserved package ticket');
    assert.equal((await pool.query('SELECT body FROM ticket_comments WHERE ticket_id=$1', [id])).rows[0].body, 'Preserved fixture comment');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM tickets')).rows[0].n, 2);
    const diagnostic=stdout.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line)).find(row=>row.event==='DATABASE_TARGET');
    assert.equal(diagnostic.source,'DATABASE_URL');
    assert.equal(diagnostic.verification,'connected_read_only');
    assert.match(diagnostic.fingerprint,/^[a-f0-9]{64}$/);
    assert.match(diagnostic.connectedIdentity,/^[a-f0-9]{64}$/);
    assert.equal(stdout.includes('postgresql://'),false);
    assert.equal(stdout.includes(sessionSecret),false);
    assert.equal(stderr, '');
  });
