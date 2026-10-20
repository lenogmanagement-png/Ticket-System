import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { isolatedApp } from './isolatedApp.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { issueFixtureSession } from './fixtureSession.js';
import { freePort } from './mockLenog.js';
import { targetId } from '../src/launchTarget.js';

// No inherited workspace connection is used. Only disposable /tmp storage and
// independent signed-session identities exercise the real Development server.
const fields = { title: 'Independent acceptance', description: 'Development acceptance fixture only', department: 'Development', capaType: 'Corrective', dateIssued: '2026-10-20', dueDate: '2026-11-20', rootCause: 'Acceptance verification' };
const actors = [ ['owner','user'], ['manager','personnel'], ['worker','user'], ['reviewer','personnel'], ['admin','admin'], ['outsider','user'], ['staffWorker','personnel'] ];

test('final independent-user acceptance: native CAPA with SQLite authentication and PostgreSQL records', {timeout:60000}, async t => {
  assert.equal(spawnSync('initdb',['--version']).status,0,'PostgreSQL tools required; acceptance cannot silently skip');
  const directory=mkdtempSync(join(tmpdir(),'capa-independent-'));
  const pgData=join(directory,'postgres');const pgPort=await freePort();
  const environment=isolatedTestEnvironment();
  let running=false,pool;
  const run=(command,args)=>{
    const result=spawnSync(command,args,{env:environment,encoding:'utf8',timeout:20000});
    assert.equal(result.status,0,`${command} failed: ${result.stderr}`);
  };
  // Register before isolatedApp so it stops its application before PG is stopped.
  t.after(async()=>{await pool?.end();if(running)run('pg_ctl',['-D',pgData,'-m','fast','-w','stop']);rmSync(directory,{recursive:true,force:true});});
  run('initdb',['-D',pgData,'--auth=trust','-U','capaacceptance','--no-locale']);
  run('pg_ctl',['-D',pgData,'-l',join(directory,'postgres.log'),'-o',`-p ${pgPort} -h 127.0.0.1 -k ${directory}`,'-w','start']);running=true;
  const url=`postgresql://capaacceptance@127.0.0.1:${pgPort}/postgres`;
  pool=new pg.Pool({connectionString:url});
  // Fixture setup only: no installer, migration, fingerprint or simulator tests.
  await pool.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
  await pool.query(readFileSync(new URL('../schema/capa-postgres.sql',import.meta.url),'utf8'));
  const app=await isolatedApp(t,{developmentPreview:true});
  const identities={};
  for(const [index,[name,role]] of actors.entries()){
    const sqliteId=101+index,pgId=11+index,email=`${name}@acceptance.invalid`;
    app.db.prepare('INSERT INTO users(id,name,email,password_hash,role) VALUES (?,?,?,?,?)').run(sqliteId,name,email,'unused-fixture-only',role);
    app.db.prepare('INSERT INTO sso_identities(issuer,sub,user_id) VALUES (?,?,?)').run('https://acceptance.invalid',name,sqliteId);
    await pool.query('INSERT INTO users(id,name,email,password_hash,role) VALUES ($1,$2,$3,$4,$5)',[pgId,name,email,'unused-fixture-only',role]);
    await pool.query('INSERT INTO sso_identities(issuer,sub,user_id) VALUES ($1,$2,$3)',['https://acceptance.invalid',name,pgId]);
    identities[name]={sqliteId,pgId,role,cookie:issueFixtureSession(app.db,sqliteId,app.secret)};
  }
  const ticket=app.db.prepare("INSERT INTO tickets(title,description,status,created_by) VALUES ('Preserved ticket','Unchanged ticket content','Closed',?)").run(identities.owner.sqliteId).lastInsertRowid;
  app.db.prepare("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES (?,?,'Preserved comment')").run(ticket,identities.owner.sqliteId);
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES (?,'submit','New',?)").run(ticket,identities.owner.sqliteId);
  app.db.prepare("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (?,'preserved.png','image/png',3,?)").run(ticket,Buffer.from([1,2,3]));
  const preservedSqlite=()=>Object.fromEntries(['users','tickets','ticket_comments','ticket_events','ticket_attachments','sso_identities','submission_receipts','login_attempts'].map(table=>[table,app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
  const beforeSqlite=preservedSqlite();
  const sessions=()=>app.db.prepare('SELECT sid,data FROM sessions ORDER BY sid').all();const beforeSessions=sessions();
  const accountSnapshot=async()=>(await pool.query('SELECT to_jsonb(u)::text AS row FROM users u ORDER BY id')).rows;
  const beforeAccounts=await accountSnapshot();
  const config={NODE_ENV:'development',TICKETING_DEV_PREVIEW:'1',TICKETING_DEV_CAPA_NATIVE:'1',TICKETING_DEV_CAPA_DATABASE_URL:url,CAPA_DEV_POSTGRES_TARGET_ID:targetId(url)};
  await app.start(config);
  const api=async(path,{actor='owner',method='GET',body,key,cookie}={})=>{
    const response=await fetch(app.origin+path,{method,headers:{...(actor?{Cookie:cookie||identities[actor].cookie}:{}),...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});
    return {status:response.status,body:await response.json()};
  };
  const capa=(path,options)=>api('/api/capa'+path,options);
  let record;
  const detail=async(actor='owner')=>{const response=await capa(`/reports/${record.id}`,{actor});assert.equal(response.status,200);return response.body.data;};
  const nativeState=async()=>{
    const result={};for(const table of ['capa_records','capa_actions','capa_comments','capa_events','capa_receipts','capa_counter'])result[table]=(await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;
    return result;
  };
  const denied=async(path,options,status)=>{const before=await nativeState();assert.equal((await capa(path,options)).status,status,`denial: ${options.actor||'owner'} ${path}`);assert.deepEqual(await nativeState(),before,'denied requests must leave records, versions and audit unchanged');};
  const workflow=async(action,actor,note='')=>{record=await detail(actor);const response=await capa(`/reports/${record.id}/workflow`,{actor,method:'PATCH',body:{version:record.version,action,note}});assert.equal(response.status,200,`${actor}: ${action}`);record=response.body.data;};

  await t.test('seven independent identities retain their authenticated roles; anonymous access denied',async()=>{
    for(const [name]of actors){const response=await api('/api/auth/me',{actor:name});assert.equal(response.status,200);assert.equal(response.body.user.id,identities[name].sqliteId);assert.equal(response.body.user.role,identities[name].role);}
    assert.equal((await capa('/reports',{actor:null})).status,401);
    assert.equal((await capa('/reports',{cookie:'connect.sid=invalid'})).status,401);
  });
  await t.test('owner creates and edits; unrelated users cannot see or modify the record',async()=>{
    const created=await capa('/reports',{method:'POST',key:randomUUID(),body:fields});assert.equal(created.status,201);record=created.body.data;assert.equal(record.created_by,identities.owner.pgId);
    const edited=await capa(`/reports/${record.id}`,{method:'PATCH',body:{...fields,title:'Owner edit',version:record.version}});assert.equal(edited.status,200);record=edited.body.data;
    for(const actor of ['worker','outsider']){
      assert.equal((await capa('/reports',{actor})).body.pagination.total,0);
      assert.equal((await capa('/dashboard',{actor})).body.counts.total,0);
      assert.equal((await capa(`/reports/${record.id}`,{actor})).status,404);
      await denied(`/reports/${record.id}`,{actor,method:'PATCH',body:{...fields,version:record.version}},404);
      await denied(`/reports/${record.id}/comments`,{actor,method:'POST',key:randomUUID(),body:{body:'Unauthorized'}},404);
    }
    assert.equal((await capa('/reports',{actor:'reviewer'})).body.pagination.total,1);
  });
  await t.test('only management assigns; assignees gain scoped access and can update only their own actions',async()=>{
    await denied(`/reports/${record.id}/actions`,{actor:'owner',method:'POST',key:randomUUID(),body:{version:record.version,description:'Unauthorized',assignedTo:identities.worker.pgId,dueDate:fields.dueDate}},403);
    for(const actor of ['worker','staffWorker']){
      const assigned=await capa(`/reports/${record.id}/actions`,{actor:'manager',method:'POST',key:randomUUID(),body:{version:record.version,description:`Action for ${actor}`,assignedTo:identities[actor].pgId,dueDate:fields.dueDate}});assert.equal(assigned.status,201);record=assigned.body.data;
    }
    assert.equal((await capa('/reports',{actor:'worker'})).body.pagination.total,1);
    assert.equal((await capa('/dashboard',{actor:'worker'})).body.counts.total,1);
    assert.deepEqual((await capa('/options',{actor:'worker'})).body.users,[]);
    await denied(`/reports/${record.id}`,{actor:'worker',method:'PATCH',body:{...fields,version:record.version}},403);
    const firstAction=record.nativeActions[0];
    await denied(`/reports/${record.id}/actions/${firstAction.id}`,{actor:'reviewer',method:'PATCH',body:{version:record.version,status:'Completed',progress:100,note:'Unauthorized'}},403);
    await denied(`/reports/${record.id}/workflow`,{actor:'owner',method:'PATCH',body:{version:record.version,action:'submitReview'}},403);
    for(const actor of ['worker','staffWorker']){
      const action=record.nativeActions.find(a=>a.assigned_to===identities[actor].pgId);
      const completed=await capa(`/reports/${record.id}/actions/${action.id}`,{actor,method:'PATCH',body:{version:record.version,status:'Completed',progress:100,note:`Completed by ${actor}`}});assert.equal(completed.status,200);record=completed.body.data;
    }
    const commented=await capa(`/reports/${record.id}/comments`,{actor:'worker',method:'POST',key:randomUUID(),body:{body:'Independent assignee evidence'}});assert.equal(commented.status,201);record=commented.body.data;
  });
  await t.test('independent reviewer approves; responsible staff cannot approve; management closes',async()=>{
    await workflow('submitReview','owner');assert.equal(record.status,'Pending Review');
    for(const actor of ['owner','worker','staffWorker'])await denied(`/reports/${record.id}/workflow`,{actor,method:'PATCH',body:{version:record.version,action:'approve'}},403);
    await denied(`/reports/${record.id}`,{actor:'manager',method:'PATCH',body:{...fields,version:record.version}},403);
    await workflow('approve','reviewer');assert.equal(record.status,'Approved');
    await denied(`/reports/${record.id}/workflow`,{actor:'owner',method:'PATCH',body:{version:record.version,action:'close'}},403);
    await workflow('close','manager');assert.equal(record.status,'Closed');
    await denied(`/reports/${record.id}/comments`,{actor:'worker',method:'POST',key:randomUUID(),body:{body:'Closed comment'}},409);
    await denied(`/reports/${record.id}`,{actor:'admin',method:'PATCH',body:{...fields,version:record.version}},403);
  });
  await t.test('only administrator reopens with a reason; reopened records become editable',async()=>{
    for(const actor of ['owner','worker','manager','reviewer'])await denied(`/reports/${record.id}/workflow`,{actor,method:'PATCH',body:{version:record.version,action:'reopen',note:'Unauthorized reopen'}},403);
    await denied(`/reports/${record.id}/workflow`,{actor:'admin',method:'PATCH',body:{version:record.version,action:'reopen',note:''}},400);
    await workflow('reopen','admin','Independent verification requires follow-up');assert.equal(record.status,'In Progress');
    const edited=await capa(`/reports/${record.id}`,{method:'PATCH',body:{...fields,title:'Reopened follow-up',version:record.version}});assert.equal(edited.status,200);record=edited.body.data;
  });
  await t.test('staff creators also cannot self-approve; independent rejection/review is audited',async()=>{
    const main=record;
    const created=await capa('/reports',{actor:'manager',method:'POST',key:randomUUID(),body:{...fields,title:'Staff-originated CAPA'}});assert.equal(created.status,201);record=created.body.data;
    const assigned=await capa(`/reports/${record.id}/actions`,{actor:'manager',method:'POST',key:randomUUID(),body:{version:record.version,description:'Separate assignee',assignedTo:identities.worker.pgId,dueDate:fields.dueDate}});assert.equal(assigned.status,201);record=assigned.body.data;
    const completed=await capa(`/reports/${record.id}/actions/${record.nativeActions[0].id}`,{actor:'worker',method:'PATCH',body:{version:record.version,status:'Completed',progress:100,note:'Independent work'}});assert.equal(completed.status,200);record=completed.body.data;
    await workflow('submitReview','manager');
    await denied(`/reports/${record.id}/workflow`,{actor:'manager',method:'PATCH',body:{version:record.version,action:'approve'}},403);
    await workflow('reject','reviewer','Additional evidence required');assert.equal(record.status,'In Progress');
    await workflow('submitReview','manager');await workflow('approve','reviewer');
    record=main;
  });
  await t.test('audit accurately attributes every accepted action; forbidden requests leave no mutations',async()=>{
    record=await detail();
    assert.deepEqual(record.history.map(e=>[e.action,e.actor_id]),[
      ['create',identities.owner.pgId],['edit',identities.owner.pgId],
      ['assign_action',identities.manager.pgId],['assign_action',identities.manager.pgId],
      ['update_action',identities.worker.pgId],['update_action',identities.staffWorker.pgId],
      ['comment',identities.worker.pgId],['submitReview',identities.owner.pgId],
      ['approve',identities.reviewer.pgId],['close',identities.manager.pgId],
      ['reopen',identities.admin.pgId],['edit',identities.owner.pgId],
    ]);
    for(const event of record.history){assert.ok(event.created_at);assert.ok(JSON.parse(event.after_json));if(event.action!=='create'&&event.action!=='assign_action'&&event.action!=='comment')assert.ok(JSON.parse(event.before_json));}
    const reopened=record.history.find(e=>e.action==='reopen');assert.equal(JSON.parse(reopened.before_json).status,'Closed');assert.equal(JSON.parse(reopened.after_json).status,'In Progress');assert.equal(reopened.note,'Independent verification requires follow-up');
    const privateDetail=await capa(`/reports/${record.id}`,{actor:'outsider'});assert.equal(privateDetail.status,404);
  });
  await t.test('restart retains CAPA records, audit and identity sessions; Ticketing/authentication remain unchanged',async()=>{
    const beforeNative=await nativeState(),saved=await detail();
    await app.stop();await app.start(config);
    assert.deepEqual(await detail(),saved);assert.deepEqual(await nativeState(),beforeNative);
    for(const [actor] of actors){const me=await api('/api/auth/me',{actor});assert.equal(me.status,200);assert.equal(me.body.user.id,identities[actor].sqliteId);assert.equal(me.body.user.role,identities[actor].role);}
    assert.equal((await api(`/api/tickets/${ticket}`)).status,200);
    assert.deepEqual(preservedSqlite(),beforeSqlite,'Ticketing records, attachments, account hashes/roles and SSO links unchanged');
    assert.deepEqual(sessions(),beforeSessions,'same authentication session identities/data; ordinary expiry touches are allowed');
    assert.deepEqual(await accountSnapshot(),beforeAccounts,'PostgreSQL account records unchanged');
    assert.equal((await capa('/reports',{actor:'outsider'})).body.pagination.total,0);
    assert.equal((await capa('/reports',{actor:'worker'})).body.pagination.total,2);
  });
});
