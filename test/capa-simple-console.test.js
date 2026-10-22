import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { freePort } from './mockLenog.js';
import { createCapaRuntime } from '../src/integrations/capa/runtime.js';
import { verifyCapaProtections } from '../src/capa/protectionReadiness.js';

const sql=readFileSync(new URL('../ops/capa-production-preparation/initialize-capa-console.sql',import.meta.url),'utf8');
const native=readFileSync(new URL('../schema/capa-postgres.sql',import.meta.url),'utf8');
const partial=native.split('CREATE OR REPLACE FUNCTION')[0].replace(/INSERT INTO public.capa_counter[^;]+;/,'');

test('new Console batch uses ordinary SQL only and no replacement, table DDL or grants',()=>{
  assert.doesNotMatch(sql,/^\s*(?:DO\b|CREATE OR REPLACE|CREATE TABLE|ALTER TABLE|DROP|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE|\\)/mi);
  assert.equal([...sql.matchAll(/^INSERT INTO/gm)].length,1);
  assert.equal([...sql.matchAll(/^CREATE FUNCTION/gm)].length,2);
  assert.equal([...sql.matchAll(/^CREATE TRIGGER/gm)].length,14);
});

test('plain Console initialization and new activation safeguards in disposable PostgreSQL',{timeout:60000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'capa-simple-')),data=join(root,'pg'),port=await freePort();
  const env=isolatedTestEnvironment();let running=false,c;
  const run=(bin,args)=>{const r=spawnSync(bin,args,{env,encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stderr);};
  t.after(async()=>{await c?.end();if(running)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  run('initdb',['-D',data,'--auth=trust','-U','simplefixture','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(root,'pg.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  const url=`postgresql://simplefixture@127.0.0.1:${port}/postgres`;
  c=new pg.Client({connectionString:url});await c.connect();
  await c.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
  await c.query("INSERT INTO users(id,name,email,password_hash,role) VALUES(1,'Existing','existing@simple.invalid','preserved','user'); INSERT INTO tickets(title,description,created_by) SELECT 'Existing '||n,'Preserve',1 FROM generate_series(1,33)n; INSERT INTO sessions(sid,expires,data) VALUES('existing',9999999999999,'{\"userId\":1}')");
  await c.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES(1,'existing.png','image/png',3,$1)",[Buffer.from([1,2,3])]);
  await c.query(partial);
  const snapshot=async()=>{const r={};for(const table of ['users','tickets','sessions','ticket_attachments'])r[table]=(await c.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;r.acls=(await c.query("SELECT relname,relowner,relacl FROM pg_class WHERE relnamespace='public'::regnamespace ORDER BY relname")).rows;return r;};
  const before=await snapshot();
  const options={root,database:{kind:'postgres'},env:{NODE_ENV:'production',REPLIT_DEPLOYMENT:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:url,LENOG_CAPA_NATIVE_ENABLED:'1'}};
  await t.test('counter initialization and native protections succeed with no operational data or collateral writes',async()=>{
    const result=await c.query(sql);assert.equal(result.at(-1).command,'COMMIT');
    assert.deepEqual(result.find(r=>r.command==='INSERT').rows,[{singleton:1,next_number:'1'}]);
    assert.deepEqual(await snapshot(),before);
    for(const table of ['capa_records','capa_actions','capa_comments','capa_events','capa_receipts'])assert.equal((await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n,0);
    const runtime=await createCapaRuntime(options);assert.equal(runtime.native,true);await verifyCapaProtections(runtime.database);await runtime.close();
  });
  await t.test('disabled protection refuses activation and preserves Ticketing startup',async()=>{
    await c.query('ALTER TABLE capa_events DISABLE TRIGGER capa_events_append_only');
    const runtime=await createCapaRuntime(options);assert.equal(runtime.native,undefined);
    await c.query('ALTER TABLE capa_events ENABLE TRIGGER capa_events_append_only');
  });
  await t.test('tampered protection function refuses activation',async()=>{
    await c.query("BEGIN; CREATE OR REPLACE FUNCTION capa_pg_retain() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN OLD; END;'");
    // Direct checker on this transaction sees tampering; no extra connection needed.
    const db={prepare(text){return {all:async(...values)=>{let n=0;return (await c.query(text.replaceAll('?',()=>`$${++n}`),values)).rows;}};}};
    try{await assert.rejects(verifyCapaProtections(db),/protections/);}finally{await c.query('ROLLBACK');}
  });
  await t.test('retry fails without resetting counter or changing data',async()=>{
    await assert.rejects(c.query(sql),e=>e.code==='23514'||e.code==='23505');await c.query('ROLLBACK');
    assert.equal((await c.query('SELECT next_number FROM capa_counter')).rows[0].next_number,'1');assert.deepEqual(await snapshot(),before);
  });
  // A different schema on the same disposable cluster models a fresh partial DB.
  await c.query('CREATE SCHEMA fixture_partial');
  await c.query('CREATE DATABASE failure_fixture');
  const failure=new pg.Client({connectionString:url.replace('/postgres','/failure_fixture')});await failure.connect();
  try{
    await failure.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));await failure.query(partial);
    await t.test('late trigger error rolls back counter and all newly created functions/triggers',async()=>{
      await failure.query("CREATE FUNCTION fixture_fail() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''injected late failure''; END;'; CREATE EVENT TRIGGER fixture_fail ON ddl_command_start WHEN TAG IN ('CREATE TRIGGER') EXECUTE FUNCTION fixture_fail()");
      await assert.rejects(failure.query(sql),/injected late failure/);await failure.query('ROLLBACK');
      assert.equal((await failure.query('SELECT count(*)::int AS n FROM capa_counter')).rows[0].n,0);
      assert.equal((await failure.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'capa_pg_%'")).rows[0].n,0);
    });
  }finally{await failure.end();}
});
