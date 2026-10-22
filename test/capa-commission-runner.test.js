import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { freePort } from './mockLenog.js';
import { readOnlyInspection,executeApprovedInitializer } from '../scripts/commission-capa-production.js';
import { targetId } from '../src/launchTarget.js';
import { isolatedApp } from './isolatedApp.js';
import { sessionFixture } from './fixtureSession.js';

const native=readFileSync(new URL('../schema/capa-postgres.sql',import.meta.url),'utf8');
const partial=native.split('CREATE OR REPLACE FUNCTION')[0].replace(/INSERT INTO public.capa_counter[^;]+;/,'');
const sql=readFileSync(new URL('../ops/capa-production-preparation/initialize-capa-console.sql',import.meta.url));
const sha=createHash('sha256').update(sql).digest('hex');
test('one-shot runner: exact approved SQL, partial/committed detection, role checks and native Production writes',{timeout:90000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'capa-runner-')),data=join(root,'pg'),port=await freePort();
  const env=isolatedTestEnvironment();let running=false;const clients=[];
  const run=(bin,args)=>{const r=spawnSync(bin,args,{env,encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stderr);};
  t.after(async()=>{for(const client of clients)await client.end();if(running)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  run('initdb',['-D',data,'--auth=trust','-U','commissionowner','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(root,'pg.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  const connect=async database=>{const client=new pg.Client({connectionString:`postgresql://commissionowner@127.0.0.1:${port}/${database}`,options:'-c search_path=pg_catalog,public'});await client.connect();clients.push(client);return client;};
  const c=await connect('postgres'),url=`postgresql://commissionowner@127.0.0.1:${port}/postgres`;
  await c.query('SET search_path=public,pg_catalog');
  await c.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
  await c.query("INSERT INTO users(id,name,email,password_hash,role) VALUES(101,'Existing employee','existing@commission.invalid','preserved','user'); INSERT INTO tickets(title,description,created_by) SELECT 'Existing '||n,'Preserve',101 FROM generate_series(1,33)n");
  await c.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES(1,'original.png','image/png',3,$1)",[Buffer.from([1,2,3])]);await c.query(partial);
  await c.query('SET search_path=pg_catalog,public');
  await c.query('CREATE ROLE publishedruntime LOGIN; GRANT SELECT ON users TO publishedruntime');
  const options={runtimeRole:'publishedruntime',databaseName:'postgres',connectionString:url,approvedSha256:sha,confirmedTargetId:targetId(url),confirmedPitrDays:7};
  await t.test('read-only inspection identifies missing objects and actual runtime rights without writes',async()=>{
    const result=await readOnlyInspection(c,options);assert.equal(result.exactInitializerApplicable,true);assert.equal(result.tickets,33);assert.equal(result.protection.missing.length,14);assert.equal(result.missingFunctions.length,2);assert.ok(result.permissions.some(p=>!p.allowed));
    await assert.rejects(executeApprovedInitializer(c,options),/privileges are incomplete/);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM capa_counter')).rows[0].n,0);
  });
  await c.query('GRANT SELECT ON capa_records,capa_actions,capa_comments,capa_events,capa_receipts,capa_counter TO publishedruntime; GRANT INSERT ON capa_records,capa_actions,capa_comments,capa_events,capa_receipts TO publishedruntime; GRANT UPDATE ON capa_records,capa_actions,capa_counter TO publishedruntime; GRANT USAGE ON SEQUENCE capa_records_id_seq,capa_actions_id_seq,capa_comments_id_seq,capa_events_id_seq TO publishedruntime');
  await t.test('hash, database and recovery confirmations fail closed before any write',async()=>{
    await assert.rejects(executeApprovedInitializer(c,{...options,approvedSha256:'wrong'}),/hash mismatch/);
    await assert.rejects(executeApprovedInitializer(c,{...options,confirmedTargetId:'wrong'}),/PITR/);
    await assert.rejects(executeApprovedInitializer(c,{...options,confirmedPitrDays:0}),/PITR/);
    await assert.rejects(readOnlyInspection(c,{...options,databaseName:'neondb'}),/database name/);
  });
  await t.test('uncertain partial commit is detected; full initializer is not replayed',async()=>{
    await c.query('BEGIN; INSERT INTO capa_counter VALUES(1,1)');
    // Inspect directly inside this disposable test transaction, then rollback.
    const {inspectCapaCommissioning}=await import('../scripts/commission-capa-production.js');
    const result=await inspectCapaCommissioning(c,options);assert.equal(result.exactInitializerApplicable,false);assert.equal(result.ready,false);await c.query('ROLLBACK');
  });
  await t.test('exact initializer commits once and subsequent invocation performs no SQL writes',async()=>{
    const result=await executeApprovedInitializer(c,options);assert.equal(result.executed,true);assert.equal(result.after.ready,true);assert.equal(result.after.counts.capa_records,0);assert.equal(result.after.tickets,33);
    assert.equal((await executeApprovedInitializer(c,options)).executed,false);
  });
  await t.test('existing employee records and retrieves CAPA through Production mode using restricted role',async()=>{
    const app=await isolatedApp(t),session=sessionFixture(101,app.secret);
    await c.query('INSERT INTO sessions(sid,expires,data) VALUES($1,$2,$3)',[session.sid,session.expires,session.data]);
    await c.query('GRANT SELECT,INSERT,UPDATE,DELETE ON sessions TO publishedruntime; GRANT SELECT ON tickets,ticket_attachments,sso_identities TO publishedruntime');
    // Published primary pool retains its owner binding; only CAPA uses restricted role.
    await app.start({NODE_ENV:'production',REPLIT_DEPLOYMENT:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:url,CAPA_DATABASE_URL:url.replace('commissionowner@','publishedruntime@'),LENOG_CAPA_NATIVE_ENABLED:'1'});
    const post=()=>fetch(app.origin+'/api/capa/reports',{method:'POST',headers:{Cookie:session.cookie,'Content-Type':'application/json','Idempotency-Key':'focused-commission-record'},body:JSON.stringify({title:'Isolated release record',description:'Disposable fixture only',department:'Test',capaType:'Preventive',dateIssued:'2026-10-21',dueDate:'2026-11-21',rootCause:''})});
    const first=await post();assert.equal(first.status,201);const record=(await first.json()).data;assert.equal(record.capaNo,'CAPA-000001');
    const retry=await post();assert.equal((await retry.json()).data.id,record.id);
    const get=await fetch(app.origin+'/api/capa/reports/'+record.id,{headers:{Cookie:session.cookie}});assert.equal((await get.json()).data.title,'Isolated release record');
    assert.equal((await c.query('SELECT count(*)::int AS n FROM capa_records')).rows[0].n,1);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM tickets')).rows[0].n,33);
    assert.deepEqual((await c.query('SELECT data FROM ticket_attachments WHERE ticket_id=1')).rows[0].data,Buffer.from([1,2,3]));
    assert.equal((await c.query('SELECT data FROM sessions WHERE sid=$1',[session.sid])).rows[0].data,session.data);
    await assert.rejects(c.query('DELETE FROM capa_counter'),e=>e.code==='23514');
    await assert.rejects(c.query("UPDATE capa_records SET capa_no='changed'"),e=>e.code==='23514');
    await assert.rejects(c.query("UPDATE capa_events SET note='changed'"),e=>e.code==='23514');
    await app.stop();await app.start({NODE_ENV:'production',REPLIT_DEPLOYMENT:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:url,LENOG_CAPA_NATIVE_ENABLED:'1'});
    const persisted=await fetch(app.origin+'/api/capa/reports/'+record.id,{headers:{Cookie:session.cookie}});assert.equal((await persisted.json()).data.capaNo,'CAPA-000001');
  });
});
