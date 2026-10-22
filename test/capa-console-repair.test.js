import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { freePort } from './mockLenog.js';

const repair=readFileSync(new URL('../ops/capa-production-preparation/repair-capa-initialization.sql',import.meta.url),'utf8');
const verify=readFileSync(new URL('../ops/capa-production-preparation/verify-capa-repair.sql',import.meta.url),'utf8');
const native=readFileSync(new URL('../schema/capa-postgres.sql',import.meta.url),'utf8');
const partial=native.split('CREATE OR REPLACE FUNCTION')[0].replace(/INSERT INTO public.capa_counter[^;]+;/,'');
const tables=['capa_counter','capa_records','capa_actions','capa_comments','capa_events','capa_receipts'];

test('repair is one Console DO statement with only counter insertion and protection DDL',()=>{
  assert.match(repair,/DO \$capa_repair\$/);assert.match(repair,/\$capa_repair\$;\s*$/);
  assert.doesNotMatch(repair,/^\s*\\/m);
  assert.doesNotMatch(repair,/^\s*(?:CREATE\s+(?:TABLE|INDEX|SEQUENCE)|CREATE OR REPLACE|ALTER\s|DROP\s|DELETE\s|UPDATE\s|TRUNCATE\s|GRANT\s|REVOKE\s|COPY\s)/mi);
  assert.deepEqual([...repair.matchAll(/^\s*INSERT INTO (\S+)/gm)].map(m=>m[1]),['public.capa_counter(singleton,next_number)']);
  assert.doesNotMatch(verify,/\b(?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE)\b/i);
});

test('exact repair SQL against isolated PostgreSQL partial schema', {timeout:120000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'capa-repair-test-')),data=join(root,'pg'),port=await freePort();
  const env=isolatedTestEnvironment();let running=false,serial=0;const clients=[];
  const run=(bin,args)=>{const r=spawnSync(bin,args,{env,encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stderr);};
  t.after(async()=>{for(const c of clients)await c.end();if(running)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  run('initdb',['-D',data,'--auth=trust','-U','repairfixture','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(root,'pg.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  const connect=async name=>{const c=new pg.Client({connectionString:`postgresql://repairfixture@127.0.0.1:${port}/${name}`});await c.connect();clients.push(c);return c;};
  const admin=await connect('postgres');await admin.query('CREATE ROLE preserved_reader');
  const fixture=async()=>{
    const name=`repair_${++serial}`;await admin.query(`CREATE DATABASE ${name}`);const c=await connect(name);
    await c.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
    await c.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (1,'Preserved','preserved@repair.invalid','original-hash','admin'); INSERT INTO tickets(id,title,description,created_by) SELECT n,'Preserved ticket '||n,'Existing',1 FROM generate_series(1,33) n; INSERT INTO sessions(sid,expires,data) VALUES ('preserved',9999999999999,'{\"userId\":1}'); GRANT SELECT ON users,tickets TO preserved_reader");
    await c.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (1,'original.png','image/png',3,$1)",[Buffer.from([1,2,3])]);
    await c.query(partial);
    const snapshot=async()=>{
      const result={};
      const names=(await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(r=>r.tablename);
      for(const table of names) result[table]=(await c.query(`SELECT to_jsonb(t)::text AS row FROM public.${table} t ORDER BY to_jsonb(t)::text`)).rows;
      result.metadata=(await c.query("SELECT c.relname,c.relowner,c.relacl,a.attnum,a.attname,a.atttypid,a.attnotnull,a.attidentity,pg_get_expr(d.adbin,d.adrelid) AS expr FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE n.nspname='public' ORDER BY c.relname,a.attnum")).rows;
      result.constraints=(await c.query("SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY c.relname,k.conname")).rows;
      return result;
    };
    return {c,name,snapshot};
  };
  const protectionState=async c=>(await c.query("SELECT (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('capa_counter'::regclass,'capa_records'::regclass,'capa_actions'::regclass,'capa_comments'::regclass,'capa_events'::regclass,'capa_receipts'::regclass)) AS triggers,(SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN ('capa_pg_retain','capa_pg_number_immutable')) AS functions,(SELECT count(*)::int FROM capa_counter) AS counter")).rows[0];

  await t.test('exact repair and read-only verification succeed; only counter row changes',async()=>{
    const f=await fixture(),before=await f.snapshot();assert.equal((await f.c.query(repair)).command,'DO');
    const result=(await f.c.query(verify)).rows[0];
    for(const k of ['records','actions','comments','events','receipts'])assert.equal(result[k],'0');
    assert.equal(result.counter_rows,'1');assert.equal(result.singleton,1);assert.equal(result.next_number,'1');
    assert.equal(result.retention,'12');assert.equal(result.immutable,'1');assert.equal(result.audit,'1');assert.equal(result.functions,'2');assert.equal(result.enabled_triggers,'14');assert.equal(result.tickets,'33');
    const after=await f.snapshot();before.capa_counter=after.capa_counter;assert.deepEqual(after,before);
    await assert.rejects(f.c.query(repair),/Conflicting CAPA triggers/);
    assert.equal((await f.c.query(verify)).rows[0].next_number,'1');
    // Exercise only the repaired protections, not the previously completed workflow.
    await f.c.query("INSERT INTO capa_records(id,capa_no,title,description,capa_type,department,date_issued,due_date,created_by) VALUES (1,'CAPA-000001','Protection test','Isolated','Corrective','Test','2026-10-21','2026-11-21',1); INSERT INTO capa_actions(id,capa_id,description,assigned_to,due_date) VALUES (1,1,'Test',1,'2026-11-21'); INSERT INTO capa_comments(id,capa_id,author_id,body) VALUES (1,1,1,'Test'); INSERT INTO capa_events(id,capa_id,actor_id,action,after_json) VALUES (1,1,1,'test','{}'); INSERT INTO capa_receipts VALUES (1,'test','create','hash',1)");
    for(const table of tables){await assert.rejects(f.c.query(`DELETE FROM ${table}`),e=>e.code==='23514');await assert.rejects(f.c.query(`TRUNCATE ${table} CASCADE`),e=>e.code==='23514');}
    await assert.rejects(f.c.query("UPDATE capa_records SET capa_no='CAPA-000002' WHERE id=1"),e=>e.code==='23514');
    await assert.rejects(f.c.query("UPDATE capa_events SET note='tamper' WHERE id=1"),e=>e.code==='23514');
    await f.c.query("UPDATE capa_records SET capa_no=capa_no WHERE id=1");
  });
  for(const [label,mutate,pattern] of [
    ['existing business data',"INSERT INTO capa_records(capa_no,title,description,capa_type,department,date_issued,due_date,created_by) VALUES ('CAPA-000001','Existing','Existing','Corrective','Test','2026-10-21','2026-11-21',1)",/Unexpected existing CAPA data/],
    ['existing counter',"INSERT INTO capa_counter VALUES(1,7)",/Unexpected existing CAPA data/],
    ['column drift','ALTER TABLE capa_records ADD COLUMN unexpected text',/schema differs/],
    ['constraint drift','ALTER TABLE capa_records DROP CONSTRAINT capa_records_title_check',/schema differs/],
    ['index drift','DROP INDEX idx_capa_status',/schema differs/],
    ['sequence drift','ALTER SEQUENCE capa_records_id_seq INCREMENT 2',/schema differs/],
    ['previously used sequence',"SELECT nextval('capa_records_id_seq')",/Previously used CAPA identity/],
    ['conflicting function',"CREATE FUNCTION capa_pg_retain() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN OLD; END $$",/Conflicting native CAPA function/],
    ['function overload',"CREATE FUNCTION capa_pg_retain(integer) RETURNS integer LANGUAGE sql AS 'SELECT $1'",/Conflicting native CAPA function/],
    ['conflicting trigger',"CREATE FUNCTION fixture_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER unexpected BEFORE INSERT ON capa_records FOR EACH ROW EXECUTE FUNCTION fixture_trigger()",/Conflicting CAPA triggers/],
    ['extra CAPA relation','CREATE TABLE capa_unexpected(id integer)',/schema differs/],
  ]) await t.test(`fail closed: ${label}`,async()=>{
    const f=await fixture();await f.c.query(mutate);const before=await f.snapshot(),state=await protectionState(f.c);
    await assert.rejects(f.c.query(repair),pattern);assert.deepEqual(await f.snapshot(),before);assert.deepEqual(await protectionState(f.c),state);
  });
  await t.test('matching existing native protection functions reused without replacement or ACL changes',async()=>{
    const f=await fixture();await f.c.query(native.slice(native.indexOf('CREATE OR REPLACE FUNCTION'),native.indexOf('DO $$')));
    await f.c.query('REVOKE EXECUTE ON FUNCTION capa_pg_retain() FROM PUBLIC');
    const query="SELECT oid,proname,proowner,proacl,prosrc FROM pg_proc WHERE proname IN ('capa_pg_retain','capa_pg_number_immutable') ORDER BY proname";
    const before=(await f.c.query(query)).rows;await f.c.query(repair);assert.deepEqual((await f.c.query(query)).rows,before);
  });
  await t.test('late trigger DDL failure rolls back counter, functions and every trigger',async()=>{
    const f=await fixture();await f.c.query("CREATE FUNCTION fixture_late_failure() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture trigger DDL failure'; END $$; CREATE EVENT TRIGGER fixture_late_failure ON ddl_command_start WHEN TAG IN ('CREATE TRIGGER') EXECUTE FUNCTION fixture_late_failure()");
    const before=await f.snapshot();await assert.rejects(f.c.query(repair),/fixture trigger DDL failure/);
    assert.deepEqual(await protectionState(f.c),{triggers:0,functions:0,counter:0});assert.deepEqual(await f.snapshot(),before);
  });
  await t.test('Ticketing/users/session locks do not block repair',async()=>{
    const f=await fixture(),other=await connect(f.name);await other.query('BEGIN');await other.query('LOCK TABLE users,tickets,ticket_attachments,sessions IN ACCESS EXCLUSIVE MODE');
    try {await f.c.query(repair);}finally{await other.query('ROLLBACK');}
  });
  await t.test('concurrent schema operation refused without writes',async()=>{
    const f=await fixture(),other=await connect(f.name);await other.query("BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('native-capa-schema',0))");
    try {await assert.rejects(f.c.query(repair),/Another CAPA schema operation/);}finally{await other.query('ROLLBACK');}
    assert.deepEqual(await protectionState(f.c),{triggers:0,functions:0,counter:0});
  });
  await t.test('CAPA write lock contention times out without initialization',async()=>{
    const f=await fixture(),other=await connect(f.name);await other.query('BEGIN; LOCK TABLE capa_counter IN ROW EXCLUSIVE MODE');
    try {await assert.rejects(f.c.query(repair),e=>e.code==='55P03');}finally{await other.query('ROLLBACK');}
    assert.deepEqual(await protectionState(f.c),{triggers:0,functions:0,counter:0});
  });
});
