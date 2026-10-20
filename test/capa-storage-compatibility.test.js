import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { independentCapaPostgresUrl } from '../src/capa/developmentTarget.js';
import { createCapaPostgresStore } from '../src/capa/postgresStore.js';
import { createCapaRuntime } from '../src/integrations/capa/runtime.js';
import { developmentPreviewConfig } from '../src/developmentPreview.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { isolatedApp } from './isolatedApp.js';
import { sessionFixture, issueFixtureSession } from './fixtureSession.js';
import { freePort } from './mockLenog.js';
import { targetId } from '../src/launchTarget.js';

// Storage routing only: no CAPA creation, numbering or approval workflows repeated.
test('CAPA connection is explicit, aliases cannot conflict, Ticketing URL is never a fallback',()=>{
  const primary='postgresql://test@127.0.0.1:5432/ticketing',capa='postgresql://test@127.0.0.1:5432/capa';
  assert.equal(independentCapaPostgresUrl({DATABASE_URL:primary}),undefined);
  assert.equal(independentCapaPostgresUrl({DATABASE_URL:primary,CAPA_DATABASE_URL:capa}),capa);
  assert.equal(independentCapaPostgresUrl({TICKETING_DEV_CAPA_DATABASE_URL:capa}),capa);
  assert.throws(()=>independentCapaPostgresUrl({CAPA_DATABASE_URL:capa,TICKETING_DEV_CAPA_DATABASE_URL:primary}),/Conflicting/);
  assert.throws(()=>createCapaPostgresStore({DATABASE_URL:primary}),/explicit.*CAPA/i);
});

test('Production always leaves CAPA disconnected without querying Ticketing or parsing leaked DEV connections',async()=>{
  for(const flags of [{NODE_ENV:'production'},{NODE_ENV:'development',REPLIT_DEPLOYMENT:'1'},{NODE_ENV:'development',REPLIT_DEPLOYMENT:'true'}]){
    for(const kind of ['postgres','sqlite']){
      const result=await createCapaRuntime({root:'/unused',database:{kind,prepare(){assert.fail('Primary database must not be queried by disabled CAPA');}},env:{...flags,
        CAPA_DATABASE_URL:'invalid-unused-url',TICKETING_DEV_CAPA_DATABASE_URL:'conflicting-unused-url',TICKETING_DEV_CAPA_NATIVE:'1',TICKETING_DEV_CAPA_SIMULATOR:'1',LENOG_CAPA_ENABLED:'true'}});
      assert.equal(result.native,undefined);assert.equal(result.database,undefined);assert.equal(result.simulation,null);
      await assert.rejects(result.adapter.list({}),error=>error.code==='CAPA_NOT_CONNECTED');
    }
  }
});

test('Preview and test environments discard inherited CAPA settings without changing primary storage',()=>{
  const source={CAPA_DATABASE_URL:'postgresql://unused@production.invalid/capa',CAPA_DEV_POSTGRES_TARGET_ID:'stale',DEV_APP_ORIGIN:'http://localhost:5000'};
  const config=developmentPreviewConfig(source,'/tmp/compatibility-config');
  assert.equal(config.environment.DATABASE_BACKEND,'sqlite');
  assert.equal(config.environment.CAPA_DATABASE_URL,undefined);assert.equal(config.environment.CAPA_DEV_POSTGRES_TARGET_ID,undefined);
  assert.equal(isolatedTestEnvironment(source).CAPA_DATABASE_URL,undefined);
});

test('separate CAPA PostgreSQL preserves both supported Ticketing storage backends and Production remains off', {timeout:60000},async t=>{
  assert.equal(spawnSync('initdb',['--version']).status,0,'Local PostgreSQL tools required');
  const root=mkdtempSync(join(tmpdir(),'capa-storage-compat-')),data=join(root,'postgres'),port=await freePort();
  const env=isolatedTestEnvironment();let running=false,primary,capa;
  const run=(command,args)=>{const r=spawnSync(command,args,{env,encoding:'utf8',timeout:20000});assert.equal(r.status,0,`${command}: ${r.stderr}`);};
  t.after(async()=>{await primary?.end();await capa?.end();if(running)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  run('initdb',['-D',data,'--auth=trust','-U','compat','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(root,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  const primaryUrl=`postgresql://compat@127.0.0.1:${port}/postgres`,capaUrl=`postgresql://compat@127.0.0.1:${port}/capa`;
  primary=new pg.Pool({connectionString:primaryUrl});await primary.query('CREATE DATABASE capa');capa=new pg.Pool({connectionString:capaUrl});
  await primary.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
  await primary.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (101,'Storage owner','storage@compat.invalid','unchanged-hash','user')");
  await primary.query("INSERT INTO tickets(id,title,description,created_by,status) VALUES (42,'Original Ticketing','Preserve','101','Closed'); INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES (42,101,'Original comment'); INSERT INTO ticket_events(ticket_id,actor_id,action,to_status) VALUES (42,101,'submit','New')");
  await primary.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (42,'original.png','image/png',3,$1)",[Buffer.from([1,2,3])]);
  const snapshot=async()=>{const r={};for(const table of ['users','tickets','ticket_comments','ticket_events','ticket_attachments','sso_identities'])r[table]=(await primary.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;return r;};
  const original=await snapshot();
  const request=async(app,path,cookie)=>{const r=await fetch(app.origin+path,{headers:{Cookie:cookie}});return {status:r.status,body:await r.json()};};
  await t.test('published-mode startup preserves PostgreSQL Ticketing, attachments and sessions without CAPA tables',async t=>{
    const app=await isolatedApp(t);const session=sessionFixture(101,app.secret);
    await primary.query('INSERT INTO sessions(sid,expires,data) VALUES ($1,$2,$3)',[session.sid,session.expires,session.data]);
    await app.start({NODE_ENV:'production',REPLIT_DEPLOYMENT:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:primaryUrl,CAPA_DATABASE_URL:'invalid-unused-url',TICKETING_DEV_CAPA_NATIVE:'1'});
    assert.equal((await request(app,'/api/auth/me',session.cookie)).body.user.id,101);
    assert.equal((await request(app,'/api/tickets/42',session.cookie)).status,200);
    assert.deepEqual((await primary.query('SELECT data FROM ticket_attachments WHERE ticket_id=42')).rows[0].data,Buffer.from([1,2,3]));
    assert.deepEqual(await snapshot(),original);
    assert.equal((await primary.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'capa_%'")).rows[0].n,0);
    assert.equal((await primary.query('SELECT data FROM sessions WHERE sid=$1',[session.sid])).rows[0].data,session.data);
  });
  // CAPA fixture setup in a different blank database, never copied Ticketing data.
  await capa.query("CREATE TABLE users(id integer PRIMARY KEY,name text,email text,role text,status text,deleted_at text); CREATE TABLE sso_identities(issuer text,sub text,user_id integer); INSERT INTO users VALUES (1,'Storage owner','storage@compat.invalid','user','active',NULL)");
  await capa.query(readFileSync(new URL('../schema/capa-postgres.sql',import.meta.url),'utf8'));
  await capa.query("INSERT INTO capa_records(capa_no,title,description,capa_type,department,date_issued,due_date,created_by) VALUES ('CAPA-000001','CAPA storage marker','Fixture only','Corrective','Development','2026-10-20','2026-11-20',1)");
  await t.test('PostgreSQL Ticketing and a distinct CAPA connection route reads and close independently',async t=>{
    const app=await isolatedApp(t);const session=sessionFixture(101,app.secret);
    await primary.query('INSERT INTO sessions(sid,expires,data) VALUES ($1,$2,$3)',[session.sid,session.expires,session.data]);
    await app.start({NODE_ENV:'development',TICKETING_DEV_PREVIEW:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:primaryUrl,CAPA_DATABASE_URL:capaUrl,TICKETING_DEV_CAPA_NATIVE:'1',CAPA_DEV_POSTGRES_TARGET_ID:targetId(capaUrl)});
    assert.equal((await request(app,'/api/tickets/42',session.cookie)).status,200);
    const r=await request(app,'/api/capa/reports',session.cookie);assert.equal(r.status,200);assert.equal(r.body.data[0].title,'CAPA storage marker');
    assert.equal((await request(app,'/api/auth/me',session.cookie)).body.user.id,101);
    assert.deepEqual(await snapshot(),original);
    const adapter={kind:'postgres',prepare(sql){return {all:async(...params)=>{let n=0;return (await primary.query(sql.replaceAll('?',()=>`$${++n}`),params)).rows;}};}};
    const runtime=await createCapaRuntime({root:app.root,database:adapter,env:{NODE_ENV:'development',REPLIT_DEPLOYMENT:'0',TICKETING_DEV_PREVIEW:'1',TICKETING_DEV_CAPA_NATIVE:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:primaryUrl,CAPA_DATABASE_URL:capaUrl,CAPA_DEV_POSTGRES_TARGET_ID:targetId(capaUrl)}});
    assert.notEqual(runtime.database,adapter);await runtime.close();assert.equal((await primary.query('SELECT 1 AS ok')).rows[0].ok,1);
  });
  await t.test('SQLite Ticketing/authentication and attachments stay on the original file with CAPA PostgreSQL',async t=>{
    const app=await isolatedApp(t,{developmentPreview:true});app.db.prepare("INSERT INTO users(id,name,email,password_hash,role) VALUES (101,'Storage owner','storage@compat.invalid','unchanged-hash','user')").run();
    app.db.prepare("INSERT INTO tickets(id,title,description,created_by) VALUES (42,'SQLite ticket','Preserve',101)").run();
    app.db.prepare("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (42,'original.png','image/png',3,?)").run(Buffer.from([1,2,3]));
    const cookie=issueFixtureSession(app.db,101,app.secret);
    const before=Object.fromEntries(['users','tickets','ticket_attachments','sessions','sso_identities'].map(table=>[table,app.db.prepare(`SELECT ${table==='sessions'?'sid,data':'*'} FROM ${table} ORDER BY rowid`).all()]));
    await app.start({NODE_ENV:'development',TICKETING_DEV_PREVIEW:'1',TICKETING_DEV_CAPA_NATIVE:'1',CAPA_DATABASE_URL:capaUrl,CAPA_DEV_POSTGRES_TARGET_ID:targetId(capaUrl)});
    assert.equal((await request(app,'/api/tickets/42',cookie)).status,200);assert.equal((await request(app,'/api/auth/me',cookie)).body.user.id,101);
    const r=await request(app,'/api/capa/reports',cookie);assert.equal(r.status,200);assert.equal(r.body.data[0].title,'CAPA storage marker');
    for(const [table,rows]of Object.entries(before))assert.deepEqual(app.db.prepare(`SELECT ${table==='sessions'?'sid,data':'*'} FROM ${table} ORDER BY rowid`).all(),rows);
    assert.deepEqual(await snapshot(),original);
  });
});
