import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { freePort } from './mockLenog.js';

const sql=readFileSync(new URL('../ops/capa-production-preparation/install-capa-only.sql',import.meta.url),'utf8');
const schema=readFileSync(new URL('../schema/capa-postgres.sql',import.meta.url),'utf8').replace('-- Additive native CAPA schema. Apply explicitly only to a verified DEV target.','-- Existing six-table CAPA schema; definitions unchanged.').trim();
const native=['capa_counter','capa_records','capa_actions','capa_comments','capa_events','capa_receipts'];

test('console installer is plain SQL, retains the exact six-table schema and has no destructive/existing-table commands',()=>{
  assert.doesNotMatch(sql,/^\s*\\/m,'no psql meta commands');
  assert.match(sql,/DO \$capa_install\$/);assert.ok(sql.includes(schema),'prepared schema definitions unchanged');
  assert.doesNotMatch(sql,/^\s*(?:LOCK\s+TABLE|ALTER\s+TABLE|DROP\b|TRUNCATE\b|DELETE\s+FROM|UPDATE\s+|COPY\s+|GRANT\s+|REVOKE\s+)/mi);
  assert.deepEqual([...sql.matchAll(/^\s*INSERT\s+INTO\s+([^ (]+)/gmi)].map(m=>m[1]),['public.capa_counter']);
  assert.equal([...sql.matchAll(/CREATE TABLE IF NOT EXISTS public\./g)].length,6);
});

test('console installer executes atomically in isolated PostgreSQL and preserves existing business data', {timeout:60000},async t=>{
  assert.equal(spawnSync('initdb',['--version']).status,0,'Local PostgreSQL tools required; no silent skip');
  const root=mkdtempSync(join(tmpdir(),'capa-console-')),data=join(root,'postgres'),port=await freePort();
  const env=isolatedTestEnvironment();let running=false;const clients=[];
  const run=(bin,args)=>{const r=spawnSync(bin,args,{env,encoding:'utf8',timeout:20000});assert.equal(r.status,0,`${bin}: ${r.stderr}`);};
  t.after(async()=>{for(const c of clients)await c.end();if(running)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  run('initdb',['-D',data,'--auth=trust','-U','consolefixture','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(root,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  let sequence=0;
  const connect=async database=>{const c=new pg.Client({connectionString:`postgresql://consolefixture@127.0.0.1:${port}/${database}`});await c.connect();clients.push(c);return c;};
  const admin=await connect('postgres');
  const fixture=async()=>{
    const name=`console_${++sequence}`;await admin.query(`CREATE DATABASE ${name}`);const c=await connect(name);
    await c.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
    await c.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (1,'Preserved owner','owner@console.invalid','preserved-hash','user'); INSERT INTO tickets(id,title,description,created_by,status) VALUES (9,'Preserved nine','Original',1,'New'),(23,'Preserved twenty-three','Original',1,'Closed'),(25,'Preserved twenty-five','Original',1,'Done'); INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES (9,1,'Preserved comment'); INSERT INTO ticket_events(ticket_id,actor_id,action,to_status) VALUES (9,1,'submit','New'); INSERT INTO sessions(sid,expires,data) VALUES ('fixture-session',9999999999999,'{\"userId\":1}')");
    await c.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (9,'preserved.png','image/png',3,$1)",[Buffer.from([1,2,3])]);
    const tables=(await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(r=>r.tablename);
    const snapshot=async()=>{
      const rows={};for(const table of tables)rows[table]=(await c.query(`SELECT to_jsonb(t)::text AS row FROM public.${table} t ORDER BY to_jsonb(t)::text`)).rows;
      const metadata=(await c.query(`SELECT c.relname,c.relowner,c.relacl,a.attname,a.atttypid,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) AS default_value
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
        WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname,a.attnum`,[tables])).rows;
      const constraints=(await c.query('SELECT conrelid,conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid=ANY($1::regclass[]) ORDER BY conrelid,conname',[tables])).rows;
      return {rows,metadata,constraints};
    };
    return {c,name,snapshot,before:await snapshot()};
  };
  const installed=async c=>(await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'capa_%' ORDER BY tablename")).rows.map(r=>r.tablename);

  await t.test('exact console text succeeds without psql and preserves rows, columns, constraints, owners and ACLs',async()=>{
    const f=await fixture();const result=await f.c.query(sql);assert.equal(result.command,'DO');
    assert.deepEqual(await installed(f.c),[...native].sort());assert.deepEqual(await f.snapshot(),f.before);
    assert.equal((await f.c.query('SELECT next_number FROM capa_counter')).rows[0].next_number,'1');
    for(const table of native.filter(n=>n!=='capa_counter'))assert.equal((await f.c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n,0);
    assert.equal((await f.c.query("SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('capa_counter'::regclass,'capa_records'::regclass,'capa_actions'::regclass,'capa_comments'::regclass,'capa_events'::regclass,'capa_receipts'::regclass)")).rows[0].n,14);
    await assert.rejects(f.c.query(sql),/Existing CAPA objects/);assert.deepEqual(await f.snapshot(),f.before);
    assert.equal((await f.c.query('SELECT next_number FROM capa_counter')).rows[0].next_number,'1');
  });
  await t.test('wrong existing user ID type refuses before installing anything',async()=>{
    const name=`console_${++sequence}`;await admin.query(`CREATE DATABASE ${name}`);const c=await connect(name);await c.query('CREATE TABLE public.users(id text PRIMARY KEY)');
    await assert.rejects(c.query(sql),/must be integer/);assert.deepEqual(await installed(c),[]);
  });
  await t.test('late DDL error automatically rolls back every new CAPA object and counter row',async()=>{
    const f=await fixture();await f.c.query("CREATE FUNCTION fixture_fail_index() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture late failure'; END $$; CREATE EVENT TRIGGER fixture_fail_index ON ddl_command_start WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION fixture_fail_index()");
    await assert.rejects(f.c.query(sql),/fixture late failure/);assert.deepEqual(await installed(f.c),[]);assert.deepEqual(await f.snapshot(),f.before);
    assert.equal((await f.c.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('capa_pg_retain','capa_pg_number_immutable')")).rows[0].n,0);
  });
  await t.test('installer takes no Ticketing table locks',async()=>{
    const f=await fixture(),other=await connect(f.name);await other.query('BEGIN');
    await other.query('LOCK TABLE tickets,ticket_comments,ticket_events,ticket_attachments,sessions IN ACCESS EXCLUSIVE MODE');
    try{await f.c.query(sql);}finally{await other.query('ROLLBACK');}
    assert.deepEqual(await f.snapshot(),f.before);assert.equal((await installed(f.c)).length,6);
  });
  await t.test('necessary user-reference locks time out safely rather than waiting indefinitely',async()=>{
    const f=await fixture(),writer=await connect(f.name);await writer.query('BEGIN');await writer.query('LOCK TABLE public.users IN ROW EXCLUSIVE MODE');
    try{await assert.rejects(f.c.query(sql),error=>error.code==='55P03');}finally{await writer.query('ROLLBACK');}
    assert.deepEqual(await installed(f.c),[]);assert.deepEqual(await f.snapshot(),f.before);
  });
  await t.test('concurrent installer advisory lock refuses immediately without touching existing data',async()=>{
    const f=await fixture(),other=await connect(f.name);await other.query("BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('native-capa-schema',0))");
    try{await assert.rejects(f.c.query(sql),/Another CAPA installer/);}finally{await other.query('ROLLBACK');}
    assert.deepEqual(await installed(f.c),[]);assert.deepEqual(await f.snapshot(),f.before);
  });
});
