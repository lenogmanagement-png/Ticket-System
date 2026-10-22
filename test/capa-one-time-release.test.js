import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { freePort } from './mockLenog.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { loadCommissioningPlan, commissionMissingProtections, verifyRecoveryEvidence } from '../src/capa/oneTimeCommissioning.js';
import { commissioningBindings } from '../scripts/commission-capa-release.js';
import { targetId } from '../src/launchTarget.js';
import { isolatedApp } from './isolatedApp.js';
import { sessionFixture } from './fixtureSession.js';

test('one-time release binding and current recovery evidence fail closed',()=>{
  const {plan}=loadCommissioningPlan();
  const url='postgresql://role:private@production.invalid/neondb?sslmode=require';
  const env={NODE_ENV:'production',REPLIT_DEPLOYMENT:'1',REPL_ID:plan.projectId,DATABASE_BACKEND:'postgres',DATABASE_URL:url};
  assert.equal(commissioningBindings(env,plan).primary,url);
  for (const patch of [{REPLIT_DEPLOYMENT:'0'},{REPL_ID:'other'},{DATABASE_BACKEND:'sqlite'},
    {CAPA_DATABASE_URL:'postgresql://role@other.invalid/neondb'},{TICKETING_DEV_CAPA_NATIVE:'1'}]) {
    assert.throws(()=>commissioningBindings({...env,...patch},plan));
  }
  const evidence={source:'Replit Production recovery settings',projectId:plan.projectId,targetId:targetId(url),
    observedAt:new Date().toISOString(),retentionDays:7,recoveryAvailable:true,evidenceReference:'isolated-test-evidence'};
  assert.equal(verifyRecoveryEvidence(evidence,{projectId:plan.projectId,connectionString:url}).retentionDays,7);
  for (const patch of [{recoveryAvailable:false},{retentionDays:0},{targetId:'wrong'},
    {observedAt:'2020-01-01T00:00:00Z'},{evidenceReference:''}]) {
    assert.throws(()=>verifyRecoveryEvidence({...evidence,...patch},{projectId:plan.projectId,connectionString:url}));
  }
});

test('one-time protection release: isolated PostgreSQL, durable reservation, partial state, actual runtime and no data writes',{timeout:90000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'capa-one-time-')), data=join(root,'pg'), port=await freePort();
  const env=isolatedTestEnvironment(), clients=[]; let running=false, serial=0;
  const run=(bin,args)=>{const r=spawnSync(bin,args,{env,encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stderr);};
  const connect=async url=>{const c=new pg.Client({connectionString:url,options:'-c search_path=pg_catalog,public'});await c.connect();clients.push(c);return c;};
  t.after(async()=>{await Promise.allSettled(clients.map(c=>c.end()));if(running)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  run('initdb',['-D',data,'--auth=trust','-U','releaseowner','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(root,'pg.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  const base=`postgresql://releaseowner@127.0.0.1:${port}/postgres`, admin=await connect(base);
  await admin.query('CREATE ROLE caparelease_runtime LOGIN');
  const {plan,hash}=loadCommissioningPlan();
  const partial=readFileSync(new URL('../schema/capa-postgres.sql',import.meta.url),'utf8')
    .split('CREATE OR REPLACE FUNCTION')[0].replace(/INSERT INTO public.capa_counter[^;]+;/,'');
  const fixture=async()=>{
    const name=`release_${++serial}`; await admin.query(`CREATE DATABASE ${name}`);
    const url=base.replace('/postgres',`/${name}`),client=await connect(url);
    await client.query('SET search_path=public,pg_catalog');
    await client.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
    await client.query("INSERT INTO users(id,name,email,password_hash,role) VALUES(1,'Existing','existing@release.invalid','unchanged','user'); INSERT INTO tickets(id,title,description,created_by) VALUES(42,'Preserve','Existing',1); INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES(42,'original.png','image/png',3,'abc')");
    await client.query(partial);
    await client.query('GRANT SELECT ON users,capa_records,capa_actions,capa_comments,capa_events,capa_receipts TO caparelease_runtime; GRANT INSERT ON capa_records,capa_actions,capa_comments,capa_events,capa_receipts TO caparelease_runtime; GRANT UPDATE ON capa_records,capa_actions TO caparelease_runtime; GRANT USAGE ON SEQUENCE capa_records_id_seq,capa_actions_id_seq,capa_comments_id_seq,capa_events_id_seq TO caparelease_runtime');
    await client.query('SET search_path=pg_catalog,public');
    const runtimeClient=await connect(url.replace('releaseowner@','caparelease_runtime@'));
    const evidence={source:'Replit Production recovery settings',projectId:plan.projectId,targetId:targetId(url),observedAt:new Date().toISOString(),retentionDays:7,recoveryAvailable:true,evidenceReference:'isolated-fixture-only'};
    const options={client,runtimeClient,connectionString:url,projectId:plan.projectId,databaseName:name,evidence,approvedPlanHash:hash,execute:true};
    const snapshot=async()=>{
      const values={};
      for(const table of ['users','tickets','ticket_attachments','sessions','sso_identities','capa_counter','capa_records','capa_actions','capa_comments','capa_events','capa_receipts']) {
        values[table]=(await client.query(`SELECT to_jsonb(t)::text AS row FROM public.${table} t ORDER BY to_jsonb(t)::text`)).rows;
      }
      values.sequences=[];
      for (const n of ['records','actions','comments','events']) values.sequences.push((await client.query(`SELECT last_value,is_called FROM public.capa_${n}_id_seq`)).rows);
      return values;
    };
    return {client,options,snapshot};
  };
  await t.test('inspection and wrong approval/recovery cause no metadata or data writes',async()=>{
    const f=await fixture(),before=await f.snapshot();
    const read=await commissionMissingProtections({...f.options,execute:false,evidence:undefined});
    assert.equal(read.status,'inspection');assert.equal(read.before.protection.missing.length,12);
    assert.equal(read.runtime.runtimeRole,'caparelease_runtime');
    await assert.rejects(commissionMissingProtections({...f.options,approvedPlanHash:'wrong'}),/approval/);
    await assert.rejects(commissionMissingProtections({...f.options,evidence:undefined}),/platform evidence/);
    assert.equal((await f.client.query("SELECT obj_description('public.capa_records'::regclass,'pg_class') AS marker")).rows[0].marker,null);
    assert.deepEqual(await f.snapshot(),before);
  });
  await t.test('only missing approved protections commit, counter stays empty, replay is read-only',async t=>{
    const f=await fixture();
    // Already-present matching function/trigger must not be recreated.
    await f.client.query("CREATE FUNCTION public.capa_pg_retain() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''CAPA records and audit history are retained'' USING ERRCODE = ''23514''; END;'; CREATE TRIGGER capa_no_delete BEFORE DELETE ON public.capa_records FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain()");
    await f.client.query("INSERT INTO public.capa_records(capa_no,title,description,capa_type,department,date_issued,due_date,created_by) VALUES('CAPA-000001','Existing CAPA','Preserve','Corrective','Test','2026-10-22','2026-11-22',1)");
    const before=await f.snapshot(),result=await commissionMissingProtections(f.options);
    assert.equal(result.executed,true);assert.equal(result.after.ready,true);
    assert.equal(result.marker.applied.length,12); // one missing function + eleven triggers
    assert.equal(result.marker.outcome,'committed');
    assert.deepEqual(await f.snapshot(),before);
    const replay=await commissionMissingProtections(f.options);
    assert.equal(replay.executed,false);assert.deepEqual(replay.marker,result.marker);
    await assert.rejects(f.client.query('DELETE FROM public.capa_records'),e=>e.code==='23514');
    await assert.rejects(f.client.query('TRUNCATE public.capa_events'),e=>e.code==='23514');
    const app=await isolatedApp(t),session=sessionFixture(1,app.secret);
    await f.client.query('INSERT INTO public.sessions(sid,expires,data) VALUES($1,$2,$3)',[session.sid,session.expires,session.data]);
    await app.start({NODE_ENV:'production',REPLIT_DEPLOYMENT:'1',DATABASE_BACKEND:'postgres',
      DATABASE_URL:f.options.connectionString,CAPA_DATABASE_URL:f.options.connectionString.replace('releaseowner@','caparelease_runtime@'),LENOG_CAPA_NATIVE_ENABLED:'1'});
    const ask=(path,options={})=>fetch(app.origin+path,{...options,headers:{Cookie:session.cookie,...options.headers}});
    assert.equal((await ask('/api/capa/config').then(r=>r.json())).mode,'native');
    const created=await ask('/api/capa/reports',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'one-time-release-create'},
      body:JSON.stringify({title:'Isolated HTTP check',description:'Fixture only',department:'Test',capaType:'Preventive',dateIssued:'2026-10-22',dueDate:'2026-11-22'})});
    assert.equal(created.status,201);const record=(await created.json()).data;
    assert.equal(record.capaNo,'CAPA-000002');
    assert.equal((await ask('/api/capa/reports/'+record.id).then(r=>r.json())).data.id,record.id);
    assert.equal((await ask('/api/tickets/42')).status,200);
  });
  await t.test('concurrent release processes cannot both claim the one-time operation',async()=>{
    const f=await fixture();
    const otherClient=await connect(f.options.connectionString);
    const otherRuntime=await connect(f.options.connectionString.replace('releaseowner@','caparelease_runtime@'));
    const results=await Promise.allSettled([commissionMissingProtections(f.options),
      commissionMissingProtections({...f.options,client:otherClient,runtimeClient:otherRuntime})]);
    assert.equal(results.filter(r=>r.status==='fulfilled' && r.value.executed).length,1);
    const marker=JSON.parse((await f.client.query("SELECT obj_description('public.capa_records'::regclass,'pg_class') AS marker")).rows[0].marker);
    assert.equal(marker.outcome,'committed');
  });
  await t.test('missing runtime privileges and conflicting functions stop without grants or marker',async()=>{
    const f=await fixture();
    await f.client.query('REVOKE INSERT ON public.capa_events FROM caparelease_runtime');
    await assert.rejects(commissionMissingProtections(f.options),/permissions missing/);
    await f.client.query('GRANT INSERT ON public.capa_events TO caparelease_runtime');
    await f.client.query("CREATE FUNCTION public.capa_pg_retain() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN OLD; END;'");
    await assert.rejects(commissionMissingProtections(f.options),/Conflicting/);
    assert.equal((await f.client.query("SELECT obj_description('public.capa_records'::regclass,'pg_class') AS marker")).rows[0].marker,null);
  });
  await t.test('failed protection transaction retains reservation; accidental retry cannot write',async()=>{
    const f=await fixture(),before=await f.snapshot();
    await f.client.query("CREATE FUNCTION public.fixture_reject_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated DDL failure'; END $$; CREATE EVENT TRIGGER fixture_reject_ddl ON ddl_command_start WHEN TAG IN ('CREATE FUNCTION') EXECUTE FUNCTION public.fixture_reject_ddl()");
    await assert.rejects(commissionMissingProtections(f.options),e=>e.code==='P0001');
    const reservation=JSON.parse((await f.client.query("SELECT obj_description('public.capa_records'::regclass,'pg_class') AS marker")).rows[0].marker);
    assert.equal(reservation.outcome,'reserved');
    await f.client.query('DROP EVENT TRIGGER fixture_reject_ddl');
    await assert.rejects(commissionMissingProtections(f.options),/previous attempt/);
    assert.deepEqual(await f.snapshot(),before);
  });
  await t.test('existing metadata is preserved and no commissioning endpoint/startup import exists',async()=>{
    const f=await fixture();await f.client.query("COMMENT ON TABLE public.capa_records IS 'Existing owner documentation'");
    await assert.rejects(commissionMissingProtections(f.options),/comment must be preserved/);
    const server=readFileSync(new URL('../server.js',import.meta.url),'utf8');
    assert.doesNotMatch(server,/oneTimeCommissioning|commission-capa-release/);
    assert.doesNotMatch(readFileSync(new URL('../.replit',import.meta.url),'utf8'),/commission-capa-release/);
  });
});
