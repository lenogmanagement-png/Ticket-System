import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,writeFileSync,cpSync,symlinkSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { freePort } from './mockLenog.js';
import { sessionFixture } from './fixtureSession.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { fields, isoFields } from './capaV2Fixture.js';
const available=spawnSync('initdb',['--version']).status===0;
test('V2 PostgreSQL: isolated cluster, unchanged tickets, multi-instance retries, actions, simulator and restart durability',
 {timeout:120000,skip:!available},async t=>{
  const root=mkdtempSync(join(tmpdir(),'capa-v2-pg-')),data=join(root,'postgres'),port=await freePort(),base=isolatedTestEnvironment();
  let running=false,pool;const servers=[];
  const command=(cmd,args)=>{const r=spawnSync(cmd,args,{env:base,encoding:'utf8',timeout:30000});assert.equal(r.status,0,r.stderr||r.stdout);};
  const stop=async server=>{if(server?.exitCode===null){const done=once(server,'exit');server.kill('SIGTERM');await done;}};
  t.after(async()=>{for(const server of servers)await stop(server);await pool?.end();if(running)command('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  command('initdb',['-D',data,'--auth=trust','-U','capatest','--no-locale']);
  command('pg_ctl',['-D',data,'-l',join(root,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  const url=`postgresql://capatest@127.0.0.1:${port}/postgres`;
  pool=new pg.Pool({connectionString:url});
  await pool.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
  await pool.query("INSERT INTO users(id,name,email,password_hash,role) VALUES (1,'Owner','owner@v2.test','unused','user'),(2,'Admin','admin@v2.test','unused','admin'),(3,'Reviewer','reviewer@v2.test','unused','admin')");
  await pool.query("INSERT INTO tickets(id,title,description,created_by,status) VALUES (42,'Preserved ticket','Original content',1,'Closed'); INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES(42,1,'Original comment'); INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(42,'submit','New',1)");
  await pool.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES(42,'original.png','image/png',3,$1)",[Buffer.from([1,2,3])]);
  const snapshot=async()=>{
    const rows={};for(const name of ['users','tickets','ticket_comments','ticket_events','ticket_attachments','sso_identities']) rows[name]=(await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${name} t ORDER BY to_jsonb(t)::text`)).rows;return rows;
  };
  const before=await snapshot();
  for(let i=0;i<2;i++) await pool.query(readFileSync(new URL('../schema/capa-v2-publish.sql',import.meta.url),'utf8'));
  assert.deepEqual(await snapshot(),before);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relname LIKE 'capa_v2_%')")).rows[0].n,0,'portable schema has no custom triggers');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'capa_v2_%'")).rows[0].n,0,'portable schema has no custom functions');
  const secret='isolated-v2-postgres-session-secret',cookies={};
  for(const [name,id] of [['owner',1],['admin',2],['reviewer',3]]) {const fixture=sessionFixture(id,secret);await pool.query('INSERT INTO sessions(sid,expires,data) VALUES($1,$2,$3)',[fixture.sid,fixture.expires,fixture.data]);cookies[name]=fixture.cookie;}
  for(const file of ['src','public','server.js','package.json']) cpSync(new URL(`../${file}`,import.meta.url),join(root,file),{recursive:true});
  symlinkSync(new URL('../node_modules',import.meta.url).pathname,join(root,'node_modules'),'dir');
  const start=async()=>{
    const appPort=await freePort();
    const server=spawn(process.execPath,[join(root,'server.js')],{cwd:root,env:{...base,NODE_ENV:'development',DATABASE_BACKEND:'postgres',DATABASE_URL:url,TICKETING_DEV_CAPA_V2:'1',LENOG_CAPA_V2_TEST_SEED_APPROVED:'1',SESSION_SECRET:secret,PORT:String(appPort)},stdio:['ignore','pipe','pipe']});servers.push(server);
    let errors='';server.stderr.on('data',bytes=>errors+=bytes);
    await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error(errors)),10000);server.stdout.once('data',()=>{clearTimeout(timeout);resolve();});server.once('exit',code=>{clearTimeout(timeout);reject(new Error(`App exit ${code}: ${errors}`));});});
    return {server,origin:`http://127.0.0.1:${appPort}`};
  };
  let a=await start(),b=await start();
  const request=async(app,path,{actor='owner',method='GET',body,key=randomUUID()}={})=>{
    const response=await fetch(app.origin+'/api/capa'+path,{method,headers:{Cookie:cookies[actor],'Content-Type':'application/json','Idempotency-Key':key},body:body?JSON.stringify(body):undefined});return {status:response.status,body:await response.json()};
  };
  const key=randomUUID();
  const responses=await Promise.all(Array.from({length:8},(_,i)=>request(i%2?a:b,'/reports',{method:'POST',key,body:{...fields,reportFields:{...isoFields,sourceOfProblem:'Managed PostgreSQL saved source'}}})));
  assert.ok(responses.every(r=>r.status===201),JSON.stringify(responses));
  assert.equal(new Set(responses.map(r=>r.body.data.id)).size,1);
  let r=responses[0].body.data;assert.equal(r.dateIssued,fields.dateIssued);assert.equal(r.isTestData,false);
  assert.equal(r.reportFields.sourceOfProblem,'Managed PostgreSQL saved source');
  // Disposable fixture only: force an audit constraint failure and verify that
  // no business write commits without its history, with no custom trigger.
  await pool.query("ALTER TABLE capa_v2_events ADD CONSTRAINT fixture_audit_failure CHECK (action <> 'comment')");
  const failedComment=await request(a,`/reports/${r.id}/comments`,{method:'POST',body:{body:'Must roll back with its failed audit'}});
  assert.equal(failedComment.status,500);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM capa_v2_comments')).rows[0].n,0);
  assert.equal((await pool.query('SELECT version FROM capa_v2_records WHERE id=$1',[r.id])).rows[0].version,r.version);
  await pool.query('ALTER TABLE capa_v2_events DROP CONSTRAINT fixture_audit_failure');

  const assigned=await request(a,`/reports/${r.id}/actions`,{actor:'admin',method:'POST',body:{version:r.version,description:'Verify inspection',actionType:'Preventive',assignedTo:1,dueDate:fields.dueDate}});
  assert.equal(assigned.status,201,JSON.stringify(assigned.body));r=assigned.body.data;
  const completed=await request(b,`/reports/${r.id}/actions/${r.nativeActions[0].id}`,{method:'PATCH',body:{version:r.version,status:'Completed',progress:100,note:'Inspection verified',evidence:'https://evidence.example/verified'}});
  assert.equal(completed.status,200,JSON.stringify(completed.body));r=completed.body.data;
  assert.equal((await request(a,'/reports?q=Inspect')).body.pagination.total,1);
  const conflict=await Promise.all([a,b].map(app=>request(app,`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submitReview'}})));
  assert.deepEqual(conflict.map(x=>x.status).sort(),[200,409]);
  const seed=()=>request(a,'/test-data/seed',{actor:'admin',method:'POST',body:{confirm:'CREATE 60 CAPA V2 TEST RECORDS'}});
  assert.equal((await seed()).body.inserted,60);assert.equal((await seed()).body.inserted,0);
  assert.deepEqual((await pool.query('SELECT status,count(*)::int AS n FROM capa_v2_records WHERE is_test_data=1 GROUP BY status ORDER BY status')).rows,[{status:'Closed',n:20},{status:'Open',n:40}]);
  assert.deepEqual(await snapshot(),before);
  await stop(a.server);a=await start();
  assert.equal((await request(a,`/reports/${r.id}`)).body.data.nativeActions[0].evidence_url,'https://evidence.example/verified');
  assert.equal((await request(a,'/reports?dataSet=test',{actor:'admin'})).body.pagination.total,60);
  const capaSnapshot=async()=>{
    const rows={};for(const name of ['records','actions','comments','events','receipts','counter','report_details','action_types','issued_reports']) rows[name]=(await pool.query(`SELECT to_jsonb(t)::text AS row FROM capa_v2_${name} t ORDER BY to_jsonb(t)::text`)).rows;return rows;
  };
  const capaBefore=await capaSnapshot();
  for(const app of [a,b]) {
    const pdf=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf`,{headers:{Cookie:cookies.owner}});
    assert.equal(pdf.status,200);assert.match(pdf.headers.get('content-type'),/^application\/pdf/);
    const path=join(root,'postgres-report.pdf');writeFileSync(path,Buffer.from(await pdf.arrayBuffer()));
    const parsed=spawnSync('pdftotext',['-layout',path,'-'],{encoding:'utf8'});
    assert.equal(parsed.status,0,parsed.stderr);
    assert.match(parsed.stdout,/Completed/);assert.doesNotMatch(parsed.stdout,/Supporting Information|https:\/\/evidence.example\/verified/);
    assert.match(parsed.stdout.split('Approved By and Date:')[1],/Not recorded/);
    assert.match(parsed.stdout,/Managed PostgreSQL/);assert.match(parsed.stdout,/saved/);assert.match(parsed.stdout,/source/);
    assert.match(parsed.stdout,/Preventive Action/);
    assert.equal((await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf`)).status,401);
  }
  assert.deepEqual(await capaSnapshot(),capaBefore,'PDF exports leave all CAPA tables unchanged');
  assert.deepEqual(await snapshot(),before,'PDF exports preserve populated Ticketing records, comments, evidence, users and identities');
  r=(await request(a,`/reports/${r.id}`)).body.data;
  r=(await request(a,`/reports/${r.id}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'approve',note:'PostgreSQL independent approval'}})).body.data;
  assert.equal(r.issuedReports.length,1);
  r=(await request(b,`/reports/${r.id}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'close',note:'PostgreSQL closure verified'}})).body.data;
  assert.equal(r.issuedReports.length,2);
  const issuedUrl=`${a.origin}/api/capa/reports/${r.id}/issued/${r.version}/pdf`;
  const issued=await fetch(issuedUrl,{headers:{Cookie:cookies.owner}});assert.equal(issued.status,200);
  const issuedBytes=Buffer.from(await issued.arrayBuffer());assert.equal(issuedBytes.subarray(0,5).toString(),'%PDF-');
  r=(await request(b,`/reports/${r.id}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'reopen',note:'PostgreSQL follow-up'}})).body.data;
  assert.deepEqual(Buffer.from(await (await fetch(issuedUrl,{headers:{Cookie:cookies.owner}})).arrayBuffer()),issuedBytes);
  assert.deepEqual(await snapshot(),before,'approval and immutable report retention preserve all Ticketing data');
  const testRecord=(await request(a,'/reports?dataSet=test',{actor:'admin'})).body.data[0];
  const retirement={version:testRecord.version,confirm:testRecord.capaNo.replace('V2-',''),reason:'PostgreSQL training complete'};
  assert.equal((await request(a,`/reports/${r.id}/retire`,{actor:'admin',method:'PATCH',body:{...retirement,version:r.version}})).status,403,'genuine CAPA remains protected');
  assert.equal((await request(a,`/reports/${testRecord.id}/retire`,{method:'PATCH',body:retirement})).status,403);
  await pool.query("ALTER TABLE capa_v2_events ADD CONSTRAINT fixture_retirement_audit_failure CHECK (action <> 'retire_test')");
  assert.equal((await request(a,`/reports/${testRecord.id}/retire`,{actor:'admin',method:'PATCH',body:retirement})).status,500);
  assert.equal((await request(a,`/reports/${testRecord.id}`,{actor:'admin'})).body.data.version,testRecord.version,'failed audit rolls retirement back');
  assert.equal((await request(a,'/reports?dataSet=test',{actor:'admin'})).body.pagination.total,60);
  await pool.query('ALTER TABLE capa_v2_events DROP CONSTRAINT fixture_retirement_audit_failure');
  const retired=await Promise.all([a,b].map(app=>request(app,`/reports/${testRecord.id}/retire`,{actor:'admin',method:'PATCH',body:retirement})));
  assert.deepEqual(retired.map(x=>x.status).sort(),[200,409],'concurrent retirement has exactly one audit event');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM capa_v2_events WHERE action='retire_test'")).rows[0].n,1);
  assert.equal((await request(a,'/reports?dataSet=test',{actor:'admin'})).body.pagination.total,59);
  assert.equal((await request(b,'/dashboard',{actor:'admin'})).body.dataSets.test,59);
  assert.equal((await seed()).body.inserted,0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM capa_v2_records WHERE is_test_data=1')).rows[0].n,60);
  assert.deepEqual(await snapshot(),before,'retirement preserves all Ticketing data');
  assert.equal((await fetch(a.origin+'/healthz')).status,200);
});
