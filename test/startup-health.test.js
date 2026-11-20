import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';

async function waitForRoot(origin) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { return await fetch(origin + '/', { signal: AbortSignal.timeout(500) }); }
    catch { await delay(30); }
  }
  throw new Error('Public root did not open during initialization.');
}

test('publishing root responds during slow core/CAPA startup while APIs/readiness stay gated', {timeout:15000}, async t => {
  const app = await isolatedApp(t), serverPath = join(app.root,'server.js');
  let source = readFileSync(serverPath,'utf8');
  source = source.replace('    await db.ready();', '    await new Promise(resolve => setTimeout(resolve, 2000)); await db.ready();');
  source = source.replace('    capaRuntime = v2 ?', '    await new Promise(resolve => setTimeout(resolve, 1000)); capaRuntime = v2 ?');
  writeFileSync(serverPath,source);
  const started = app.start({SSO_ISSUER:'https://unavailable-portal.invalid', SSO_CLIENT_ID:'fixture', SSO_CLIENT_SECRET:'fixture-secret'});
  const response = await waitForRoot(app.origin);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('set-cookie'),null);
  assert.match(await response.text(),/portal-redirect/);
  assert.equal((await fetch(app.origin+'/healthz')).status,503,'readiness never claims initialization is complete');
  assert.equal((await fetch(app.origin+'/api/tickets')).status,503,'requests cannot bypass core schema/security validation');
  await started;
  assert.equal((await fetch(app.origin+'/healthz')).status,200);
});

test('root with valid or stale cookies bypasses failing session storage and Portal refresh', {timeout:15000}, async t => {
  const app = await isolatedApp(t);
  app.db.exec("INSERT INTO users(id,name,email,password_hash,role) VALUES(1,'Fixture admin','admin@fixture.invalid','unused','admin')");
  const cookie = issueFixtureSession(app.db,1,app.secret);
  const sessionPath = join(app.root,'src/sessionStore.js');
  writeFileSync(sessionPath,readFileSync(sessionPath,'utf8').replace('  async get(sid, cb) {', "  async get(sid, cb) { return cb(new Error('Synthetic session outage'));"));
  const serverPath = join(app.root,'server.js');
  writeFileSync(serverPath,readFileSync(serverPath,'utf8').replace('app.use(asyncHandler(refreshPortalSession));', "app.use((_req,_res,next)=>next(new Error('Synthetic Portal outage')));"));
  await app.start();
  for(const supplied of [undefined,cookie,'connect.sid=stale-session']) {
    const start = performance.now();
    const response = await fetch(app.origin+'/',{headers:supplied?{Cookie:supplied}:{},signal:AbortSignal.timeout(1000)});
    assert.equal(response.status,200);assert.equal(response.headers.get('set-cookie'),null);
    assert.ok(performance.now()-start<1000);
  }
  assert.equal((await fetch(app.origin+'/api/auth/me',{headers:{Cookie:cookie}})).status,500,'fault injection affects protected requests, not the public entry document');
});

for(const postgres of [false,true]) test(`${postgres?'PostgreSQL':'SQLite'} existing schema boots without the optional routing migration, preserves tickets and permits Admin Triage submissions`, {skip:postgres&&!postgresAvailable,timeout:30000}, async t => {
  const app = postgres ? await performanceApp(t) : await isolatedApp(t);
  let cookie;
  if(postgres) cookie=app.cookie;
  else {
    app.db.exec("INSERT INTO users(id,name,email,password_hash,role) VALUES(1,'Fixture admin','admin@fixture.invalid','unused','admin'); INSERT INTO tickets(id,title,description,created_by) VALUES(42,'Retained legacy ticket','Original description',1)");
    cookie=issueFixtureSession(app.db,1,app.secret);
  }
  const read = async sql => postgres ? (await app.pool.query(sql)).rows : app.db.prepare(sql).all();
  if(postgres) {
    // This is a private temporary PostgreSQL cluster created by performanceApp.
    await app.pool.query(`DROP TABLE ticket_notifications,ticket_notification_preferences,system_category_events;
      ALTER TABLE tickets DROP COLUMN system_category_id, DROP COLUMN routing_queue;
      DROP TABLE system_categories`);
    // Its already-running instance must revalidate on restart, just like Publishing.
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const { sessionFixture } = await import('./fixtureSession.js');
    const { isolatedTestEnvironment } = await import('./isolatedEnvironment.js');
    const { freePort } = await import('./mockLenog.js');
    const port = await freePort(), session = sessionFixture(1,'legacy-schema-test-secret');
    await app.pool.query('INSERT INTO sessions(sid,expires,data) VALUES($1,$2,$3)',[session.sid,session.expires,session.data]);cookie=session.cookie;
    const options=app.pool.options;
    const child=spawn(process.execPath,[join(app.root,'server.js')],{cwd:app.root,env:{...isolatedTestEnvironment(),NODE_ENV:'production',REPLIT_DEPLOYMENT:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:options.connectionString,PORT:String(port),SESSION_SECRET:'legacy-schema-test-secret',LENOG_CAPA_V2_ENABLED:'1'},stdio:['ignore','pipe','pipe']});
    let errors='';child.stderr.on('data',b=>errors+=b);
    t.after(async()=>{if(child.exitCode===null){const stopped=once(child,'exit');child.kill();await stopped;}});
    await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('exit',code=>reject(new Error(`Legacy startup ${code}: ${errors}`)));});
    app.origin=`http://127.0.0.1:${port}`;
    assert.match(errors,/SYSTEM_CATEGORY_SCHEMA_REQUIRED/,'startup identifies missing feature schema');
  } else {
    app.db.exec(`DROP TABLE ticket_notifications; DROP TABLE ticket_notification_preferences; DROP TABLE system_category_events;
      DROP INDEX idx_tickets_system_category; ALTER TABLE tickets DROP COLUMN system_category_id; ALTER TABLE tickets DROP COLUMN routing_queue; DROP TABLE system_categories;`);
    await app.start();
  }
  const before = await read('SELECT * FROM tickets ORDER BY id');
  const eventCount = (await read('SELECT count(*) AS n FROM ticket_events'))[0].n;
  const request = (path,method='GET',body) => fetch(app.origin+path,{method,headers:{Cookie:cookie,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  assert.equal((await request('/')).status,200);
  const health=await request('/healthz');assert.equal(health.status,200);assert.equal((await health.json()).system_category_routing,'setup_required');
  for(const path of ['/api/tickets','/api/tickets/export.csv','/api/dashboard']) assert.equal((await request(path)).status,200,path);
  const id=before.find(t=>t.status==='New').id;
  assert.equal((await request('/api/tickets/'+id)).status,200);
  for(const path of ['/api/system-categories','/api/notifications']) {
    const response=await request(path);assert.equal(response.status,503);assert.equal((await response.json()).code,'SYSTEM_CATEGORY_SCHEMA_REQUIRED');
  }
  const submission=await request('/api/tickets','POST',{title:'Do not misroute',description:'Synthetic request',department:'HR',category:'Bug Fix',system_category_id:'project-hub'});
  assert.equal(submission.status,201,await submission.clone().text());
  const created=(await submission.json()).ticket;
  assert.equal(created.assigned_to,null);
  assert.equal(created.system_category_id,undefined);
  assert.deepEqual((await read('SELECT * FROM tickets ORDER BY id')).filter(t=>t.id!==created.id),before);
  assert.equal(Number((await read('SELECT count(*) AS n FROM ticket_events'))[0].n),Number(eventCount)+1);
  assert.equal((await request('/api/tickets/'+id+'/acknowledge','POST',{})).status,200,'existing workflows do not require the new tables');
  assert.equal((await request('/api/tickets/'+id+'/comments','POST',{body:'Legacy remark'})).status,201);
  const columns=postgres ? await read("SELECT column_name FROM information_schema.columns WHERE table_name='tickets'") : app.db.pragma('table_info(tickets)');
  assert.ok(!columns.some(c=>(c.column_name||c.name)==='system_category_id'),'startup did not migrate records/schema');
});
