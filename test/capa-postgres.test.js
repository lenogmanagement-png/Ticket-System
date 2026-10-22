import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, cpSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { freePort } from './mockLenog.js';
import { sessionFixture } from './fixtureSession.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { installCapaPostgresSchema } from '../src/capa/postgresSchema.js';
import { verifyCapaPostgresTarget } from '../src/capa/developmentTarget.js';
import { targetId } from '../src/launchTarget.js';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
import { developmentPreviewConfig } from '../src/developmentPreview.js';

const available = spawnSync('initdb',['--version']).status === 0;
const fields = { title:'PG storage verification',description:'Permanent native record',department:'Operation',capaType:'Corrective',dateIssued:'2026-10-20',dueDate:'2026-11-20',rootCause:'Verified native query compatibility' };
const run = (cmd,args,env) => {
  const result=spawnSync(cmd,args,{env,encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,`${cmd}: ${result.stderr || result.stdout}`);
};

test('PostgreSQL CAPA storage: additive schema, real native queries, concurrency, retries and restart persistence',
 {timeout:120000,skip:available?false:'Local PostgreSQL binaries required'},async t=>{
  // This cluster is disposable test-only storage, never the workspace URL.
  const root=mkdtempSync(join(tmpdir(),'lenog-capa-pg-'));
  const pgData=join(root,'postgres'); const pgPort=await freePort();
  const envBase=isolatedTestEnvironment();
  let running=false;let pool;const servers=[];
  const stop=async server=>{if(server?.exitCode===null){const exited=once(server,'exit');server.kill('SIGTERM');await exited;}};
  const pgStart=()=>{run('pg_ctl',['-D',pgData,'-l',join(root,'postgres.log'),'-o',`-p ${pgPort} -h 127.0.0.1 -k ${root}`,'-w','start'],envBase);running=true;};
  const pgStop=()=>{run('pg_ctl',['-D',pgData,'-m','fast','-w','stop'],envBase);running=false;};
  t.after(async()=>{for(const server of servers)await stop(server);await pool?.end();if(running)pgStop();rmSync(root,{recursive:true,force:true});});
  run('initdb',['-D',pgData,'--auth=trust','-U','capatest','--no-locale'],envBase);pgStart();
  const url=`postgresql://capatest@127.0.0.1:${pgPort}/postgres`;
  const env={...envBase,NODE_ENV:'development',REPLIT_DEPLOYMENT:'0',TICKETING_DEV_PREVIEW:'1',TICKETING_DEV_CAPA_NATIVE:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:url,TICKETING_DEV_CAPA_DATABASE_URL:url,CAPA_DEV_POSTGRES_TARGET_ID:targetId(url),SESSION_SECRET:'isolated-capa-postgres-session-secret'};
  pool=new pg.Pool({connectionString:url});
  await pool.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
  await pool.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (1,'Owner','pg-owner@test.invalid','unused','user'),(2,'Manager','pg-manager@test.invalid','unused','personnel'),(3,'Reviewer','pg-reviewer@test.invalid','unused','admin')");
  await pool.query("INSERT INTO tickets(id,title,description,created_by,status) VALUES (42,'Existing ticket','Original content',1,'Closed'); INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES (42,1,'Original comment'); INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES (42,'submit','New',1)");
  await pool.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (42,'preserved.png','image/png',3,$1)",[Buffer.from([1,2,3])]);
  const original=async()=>{
    const result={};for(const table of ['users','tickets','ticket_comments','ticket_events','ticket_attachments','sso_identities'])result[table]=(await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;
    return result;
  };
  const before=await original();
  const install=async()=>{const client=await pool.connect();try{return await installCapaPostgresSchema({client,env});}finally{client.release();}};
  await t.test('additive schema preserves all existing rows and is safe to apply repeatedly',async()=>{
    await install();await install();
    assert.deepEqual(await original(),before);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM capa_records')).rows[0].n,0);
    const constraints=(await pool.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid IN ('capa_records'::regclass,'capa_events'::regclass) AND NOT tgisinternal")).rows[0].n;
    assert.equal(constraints,6,'retention, immutable reference and append-only history guards are installed');
  });
  for(const file of ['src','public','server.js','package.json'])cpSync(new URL(`../${file}`,import.meta.url),join(root,file),{recursive:true});
  symlinkSync(new URL('../node_modules',import.meta.url).pathname,join(root,'node_modules'),'dir');
  const cookies={};
  for(const [role,userId] of [['owner',1],['manager',2],['reviewer',3]]){
    const session=sessionFixture(userId,env.SESSION_SECRET);cookies[role]=session.cookie;
    await pool.query('INSERT INTO sessions(sid,expires,data) VALUES ($1,$2,$3)',[session.sid,session.expires,session.data]);
  }
  const start=async()=>{
    const port=await freePort();const server=spawn(process.execPath,[join(root,'server.js')],{cwd:root,env:{...env,PORT:String(port)},stdio:['ignore','pipe','pipe']});servers.push(server);
    let errors='';server.stderr.on('data',bytes=>errors+=bytes);
    await new Promise((resolve,reject)=>{const deadline=setTimeout(()=>reject(new Error('PG app startup timeout: '+errors)),10000);server.stdout.once('data',()=>{clearTimeout(deadline);resolve();});server.once('exit',code=>{clearTimeout(deadline);reject(new Error(`PG app exited ${code}: ${errors}`));});});
    return {server,origin:`http://127.0.0.1:${port}`};
  };
  let a=await start(),b=await start();
  const request=async(app,path,{actor='owner',method='GET',body,key}={})=>{
    const response=await fetch(app.origin+'/api/capa'+path,{method,headers:{Cookie:cookies[actor],...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});
    return {status:response.status,body:await response.json()};
  };
  let record,actionId;
  await t.test('CAPA INSERT RETURNING, dates, search, counts, actions, comments and audit queries work on PostgreSQL',async()=>{
    const created=await request(a,'/reports',{method:'POST',body:fields,key:randomUUID()});assert.equal(created.status,201,JSON.stringify(created.body));record=created.body.data;
    assert.equal(record.capaNo,'CAPA-000001');assert.equal(record.dateIssued,'2026-10-20');assert.equal(record.due_date,'2026-11-20');assert.ok(Number.isInteger(record.id));
    const key=randomUUID();
    const assigned=await request(a,`/reports/${record.id}/actions`,{actor:'manager',method:'POST',key,body:{version:record.version,description:'PG action',assignedTo:1,dueDate:'2026-11-01'}});
    assert.equal(assigned.status,201,JSON.stringify(assigned.body));record=assigned.body.data;actionId=record.nativeActions[0].id;assert.ok(Number.isInteger(actionId));
    const updated=await request(a,`/reports/${record.id}/actions/${actionId}`,{method:'PATCH',body:{version:record.version,status:'In Progress',progress:50,note:'Stored in PostgreSQL'}});
    assert.equal(updated.status,200,JSON.stringify(updated.body));record=updated.body.data;assert.equal(record.status,'In Progress');
    const comment=await request(a,`/reports/${record.id}/comments`,{method:'POST',key:randomUUID(),body:{body:'Persistent PG comment'}});
    assert.equal(comment.status,201);record=comment.body.data;assert.ok(Number.isInteger(record.comments[0].id));assert.ok(record.history.every(event=>Number.isInteger(event.id)));
    for(const query of ['q=storage&status=In%20Progress','capaType=Corrective&dateIssuedFrom=2026-10-20&dateIssuedTo=2026-10-20','issuedBy=Owner&issuedTo=Operation&pageSize=1'])assert.equal((await request(a,'/reports?'+query)).body.pagination.total,1);
    assert.equal((await request(a,'/dashboard')).body.byStatus['In Progress'],1);
  });
  await t.test('cross-instance retries deduplicate creates/comments/actions and atomic numbering stays unique',async()=>{
    const sameKey=randomUUID();
    const repeated=await Promise.all(Array.from({length:16},(_,i)=>request(i%2?a:b,'/reports',{method:'POST',body:fields,key:sameKey})));
    assert.ok(repeated.every(result=>result.status===201),JSON.stringify(repeated.filter(result=>result.status!==201)));
    assert.equal(new Set(repeated.map(result=>result.body.data.id)).size,1);
    assert.equal((await request(a,'/reports',{method:'POST',body:{...fields,title:'Different content'},key:sameKey})).status,409);
    const fresh=await Promise.all(Array.from({length:16},(_,i)=>request(i%2?a:b,'/reports',{method:'POST',body:{...fields,title:`Concurrent ${i}`},key:randomUUID()})));
    assert.ok(fresh.every(result=>result.status===201),JSON.stringify(fresh.filter(result=>result.status!==201)));
    assert.equal(new Set(fresh.map(result=>result.body.data.capaNo)).size,16);
    const commentKey=randomUUID();
    const comments=await Promise.all(Array.from({length:8},(_,i)=>request(i%2?a:b,`/reports/${record.id}/comments`,{method:'POST',key:commentKey,body:{body:'Repeated comment'}})));
    assert.ok(comments.every(result=>result.status===201));
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM capa_comments WHERE body='Repeated comment'")).rows[0].n,1);
    record=(await request(a,`/reports/${record.id}`)).body.data;
    const actionKey=randomUUID();
    const actions=await Promise.all(Array.from({length:8},(_,i)=>request(i%2?a:b,`/reports/${record.id}/actions`,{actor:'manager',method:'POST',key:actionKey,body:{version:record.version,description:'Repeated assignment',assignedTo:1,dueDate:'2026-11-02'}})));
    assert.ok(actions.every(result=>result.status===201),JSON.stringify(actions.filter(result=>result.status!==201)));
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM capa_actions WHERE description='Repeated assignment'")).rows[0].n,1);
    const first=(await request(a,'/reports?pageSize=5&page=1')).body;
    const second=(await request(a,'/reports?pageSize=5&page=2')).body;
    assert.equal(new Set([...first.data,...second.data].map(row=>row.id)).size,10);
  });
  await t.test('row locks prevent stale concurrent versioned edits and audit failures roll back records and receipts without changing the legacy counter',async()=>{
    record=(await request(a,`/reports/${record.id}`)).body.data;
    const edits=await Promise.all([a,b].map((app,i)=>request(app,`/reports/${record.id}`,{method:'PATCH',body:{...fields,title:`Versioned edit ${i}`,version:record.version}})));
    assert.deepEqual(edits.map(result=>result.status).sort(),[200,409]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM capa_events WHERE action='edit'")).rows[0].n,1);
    const beforeCounter=(await pool.query('SELECT next_number FROM capa_counter')).rows[0].next_number;
    const beforeRecords=(await pool.query('SELECT count(*) FROM capa_records')).rows[0].count;
    const beforeReceipts=(await pool.query('SELECT count(*) FROM capa_receipts')).rows[0].count;
    await pool.query("CREATE FUNCTION capa_fixture_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='create' AND NEW.after_json LIKE '%FAIL PG AUDIT%' THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER capa_fixture_audit_failure BEFORE INSERT ON capa_events FOR EACH ROW EXECUTE FUNCTION capa_fixture_audit_failure()");
    const failed=await request(a,'/reports',{method:'POST',body:{...fields,title:'FAIL PG AUDIT'},key:randomUUID()});assert.equal(failed.status,500);
    assert.equal((await pool.query('SELECT next_number FROM capa_counter')).rows[0].next_number,beforeCounter);
    assert.equal((await pool.query('SELECT count(*) FROM capa_records')).rows[0].count,beforeRecords);
    assert.equal((await pool.query('SELECT count(*) FROM capa_receipts')).rows[0].count,beforeReceipts);
  });
  await t.test('additive reinstall and application/database restart retain CAPAs, numbering, retry receipts and all original Ticketing rows',async()=>{
    await stop(a.server);await stop(b.server);
    const nativeBefore=(await pool.query('SELECT to_jsonb(r)::text AS row FROM capa_records r ORDER BY id')).rows;
    await install();assert.deepEqual((await pool.query('SELECT to_jsonb(r)::text AS row FROM capa_records r ORDER BY id')).rows,nativeBefore);
    const next=BigInt((await pool.query('SELECT last_value FROM capa_records_id_seq')).rows[0].last_value)+1n;
    await pool.end();pgStop();pgStart();pool=new pg.Pool({connectionString:url});a=await start();
    const detail=await request(a,`/reports/${record.id}`);assert.equal(detail.status,200);assert.equal(detail.body.data.comments.length,2);assert.equal(detail.body.data.nativeActions.length,2);
    const retryKey=(await pool.query("SELECT request_key FROM capa_receipts WHERE operation='create' ORDER BY resource_id LIMIT 1")).rows[0].request_key;
    assert.equal((await request(a,'/reports',{method:'POST',key:retryKey,body:fields})).body.data.id,record.id);
    const created=await request(a,'/reports',{method:'POST',key:randomUUID(),body:fields});assert.equal(created.status,201);assert.equal(created.body.data.capaNo,`CAPA-${String(next).padStart(6,'0')}`);
    assert.deepEqual(await original(),before);
  });

  await t.test('split storage preserves SQLite authentication/Ticketing and maps CAPA identities through workflow and restart',async t=>{
    const app=await isolatedApp(t,{developmentPreview:true});
    const mixedCookies={};
    for(const [name,sqliteId,role] of [['owner',101,'user'],['manager',102,'personnel'],['reviewer',103,'admin'],['unmapped',104,'user']]){
      app.db.prepare('INSERT INTO users(id,name,email,password_hash,role) VALUES (?,?,?,?,?)').run(sqliteId,name,`pg-${name}@test.invalid`,'unused',role);
      mixedCookies[name]=issueFixtureSession(app.db,sqliteId,app.secret);
    }
    app.db.prepare("INSERT INTO tickets(title,description,created_by) VALUES ('SQLite preserved','Original',101)").run();
    const preserved=()=>Object.fromEntries(['users','tickets','ticket_comments','ticket_events','ticket_attachments','sso_identities'].map(table=>[table,app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    const originalSqlite=preserved();
    const config={NODE_ENV:'development',TICKETING_DEV_PREVIEW:'1',TICKETING_DEV_CAPA_NATIVE:'1',TICKETING_DEV_CAPA_DATABASE_URL:url,CAPA_DEV_POSTGRES_TARGET_ID:targetId(url)};
    await app.start(config);
    const ask=async(path,{actor='owner',method='GET',body,key}={})=>{
      const response=await fetch(app.origin+'/api/capa'+path,{method,headers:{Cookie:mixedCookies[actor],...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});
      return {status:response.status,body:await response.json()};
    };
    assert.equal((await ask('/dashboard',{actor:'unmapped'})).status,403);
    assert.deepEqual((await ask('/options',{actor:'manager'})).body.users.map(u=>u.id).sort(),[1,2,3]);
    const key=randomUUID();
    const created=await ask('/reports',{method:'POST',body:fields,key});assert.equal(created.status,201,JSON.stringify(created.body));let r=created.body.data;
    assert.equal(r.created_by,1,'PostgreSQL identity, not the unrelated SQLite numeric ID');
    assert.equal((await ask('/reports',{method:'POST',body:fields,key})).body.data.id,r.id);
    let result=await ask(`/reports/${r.id}`,{method:'PATCH',body:{...fields,title:'Mixed storage edited',version:r.version}});assert.equal(result.status,200);r=result.body.data;
    result=await ask(`/reports/${r.id}/actions`,{actor:'manager',method:'POST',key:randomUUID(),body:{version:r.version,description:'Mixed action',assignedTo:1,dueDate:'2026-11-01'}});assert.equal(result.status,201);r=result.body.data;
    result=await ask(`/reports/${r.id}/actions/${r.nativeActions[0].id}`,{method:'PATCH',body:{version:r.version,status:'Completed',progress:100,note:'Verified'}});assert.equal(result.status,200);r=result.body.data;
    result=await ask(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submitReview'}});assert.equal(result.status,200);r=result.body.data;
    assert.equal((await ask(`/reports/${r.id}/workflow`,{actor:'manager',method:'PATCH',body:{version:r.version,action:'approve'}})).status,200);
    r=(await ask(`/reports/${r.id}`)).body.data;
    result=await ask(`/reports/${r.id}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'close'}});assert.equal(result.status,200);r=result.body.data;
    assert.equal(r.status,'Closed');assert.ok(r.history.some(event=>event.action==='approve'));
    // Current authenticated role wins even when the PostgreSQL account is staff.
    app.db.prepare("UPDATE users SET role='user' WHERE id=102").run();
    assert.deepEqual((await ask('/options',{actor:'manager'})).body.users,[]);
    app.db.prepare("UPDATE users SET role='personnel' WHERE id=102").run();
    r=(await ask(`/reports/${r.id}`)).body.data;
    await app.stop();await app.start(config);
    assert.deepEqual((await ask(`/reports/${r.id}`)).body.data,r);
    assert.equal((await ask('/reports',{method:'POST',body:fields,key})).body.data.id,r.id);
    assert.ok((await ask('/dashboard')).body.byStatus.Closed>=1);
    // A linked identity and another account's fallback email must never merge actors.
    app.db.prepare("INSERT INTO sso_identities(issuer,sub,user_id) VALUES ('https://capa.test','collision',102)").run();
    await pool.query("INSERT INTO sso_identities(issuer,sub,user_id) VALUES ('https://capa.test','collision',1)");
    assert.equal((await ask('/dashboard')).status,403);
    assert.equal((await ask('/dashboard',{actor:'manager'})).status,403);
    app.db.prepare("DELETE FROM sso_identities WHERE issuer='https://capa.test'").run();
    await pool.query("DELETE FROM sso_identities WHERE issuer='https://capa.test'");
    assert.deepEqual(preserved(),originalSqlite);assert.deepEqual(await original(),before);
  });

});

test('PostgreSQL CAPA guard rejects production, ambiguous URLs and missing/mismatched DEV identity before connecting',()=>{
  const url='postgresql://app@127.0.0.1:5555/dev';
  const env={NODE_ENV:'development',REPLIT_DEPLOYMENT:'0',TICKETING_DEV_PREVIEW:'1',DATABASE_BACKEND:'postgres',DATABASE_URL:url,CAPA_DEV_POSTGRES_TARGET_ID:targetId(url)};
  assert.equal(verifyCapaPostgresTarget(env,{kind:'postgres'}).fingerprint,targetId(url));
  for(const patch of [{NODE_ENV:'production'},{REPLIT_DEPLOYMENT:'1'},{CAPA_DEV_POSTGRES_TARGET_ID:''},{CAPA_DEV_POSTGRES_TARGET_ID:'wrong'},{LENOG_DATABASE_URL:'postgresql://app@other.example/unknown'},{TICKETING_DEV_CAPA_SIMULATOR:'1'}])assert.throws(()=>verifyCapaPostgresTarget({...env,...patch},{kind:'postgres'}));
});

test('managed CAPA launcher keeps primary storage SQLite and rejects conflicting or deployment bindings',()=>{
  const source={DEV_CAPA_NATIVE:'1',DEV_CAPA_POSTGRES:'1',DATABASE_URL:'postgresql://app@helium/heliumdb',REPL_ID:'workspace',REPLIT_DEV_DOMAIN:'workspace.replit.dev',REPLIT_HELIUM_ENABLED:'true'};
  const {environment}=developmentPreviewConfig(source,'/tmp/development-config-fixture');
  assert.equal(environment.DATABASE_BACKEND,'sqlite');
  assert.equal(environment.DATABASE_URL,undefined);
  assert.equal(environment.TICKETING_DEV_CAPA_DATABASE_URL,source.DATABASE_URL);
  assert.equal(environment.CAPA_DEV_POSTGRES_TARGET_ID,targetId(source.DATABASE_URL));
  for(const patch of [{NODE_ENV:'production'},{REPLIT_DEPLOYMENT:'1'},{LENOG_DATABASE_URL:'postgresql://app@production.example/prod'},{DATABASE_URL:'postgresql://app@production.example/prod'},{DEV_CAPA_SIMULATOR:'1'},{REPLIT_DEV_DOMAIN:'published.replit.app'}])assert.throws(()=>developmentPreviewConfig({...source,...patch},'/tmp/development-config-fixture'));
});
