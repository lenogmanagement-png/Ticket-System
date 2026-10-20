import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeCapaApp, capaFields, requestKey } from './nativeCapaFixture.js';
import { verifyCapaDevelopmentTarget } from '../src/capa/developmentTarget.js';
import { createCapaRuntime } from '../src/integrations/capa/runtime.js';
import { isolatedApp } from './isolatedApp.js';

test('native CAPA: atomic unique creation, scoped retrieval, filters, editing, comments, dashboard and retained Ticketing rows', async t => {
  const app = await nativeCapaApp(t);
  const ticket = app.db.prepare("INSERT INTO tickets(title,description,created_by) VALUES ('Preserved ticket','Do not duplicate',?)").run(app.users.owner.id).lastInsertRowid;
  app.db.prepare("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES (?,?,'Original comment')").run(ticket, app.users.owner.id);
  app.db.prepare("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (?,'original.png','image/png',3,?)").run(ticket, Buffer.from([1,2,3]));
  const snapshot = () => ['tickets','ticket_comments','ticket_events','ticket_attachments','users'].map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all());
  const before = snapshot();
  assert.equal((await app.request('/reports', { actor: null })).status, 401);
  assert.equal((await app.request('/config')).body.mode, 'native');
  assert.deepEqual((await app.request('/options')).body.users, [], 'ordinary users do not receive the assignment directory');
  assert.equal((await app.request('/options', { actor:'manager' })).body.users.length, 4);
  assert.equal((await app.request('/reports', { method: 'POST', body: capaFields })).status, 400);
  const key = requestKey();
  const same = await Promise.all(Array.from({length:4}, () => app.request('/reports', { method: 'POST', body: capaFields, key })));
  assert.ok(same.every(result => result.status === 201));
  assert.equal(new Set(same.map(result => result.body.data.id)).size, 1);
  const record = same[0].body.data;
  assert.equal(record.capaNo, 'CAPA-000001');
  assert.equal(record.status, 'Open');
  assert.equal((await app.request('/reports', { method: 'POST', body: { ...capaFields, title: 'Changed' }, key })).status, 409);
  for (const changes of [{ title: '' }, { dueDate: '2026-02-30' }, { capaType: 'Invented' }, { description: {} }]) {
    assert.equal((await app.request('/reports', { method: 'POST', body: { ...capaFields, ...changes }, key: requestKey() })).status, 400);
  }
  const others = await Promise.all(Array.from({length:12}, (_, i) => app.request('/reports', { actor: 'manager', method: 'POST', body: { ...capaFields, title: `Other CAPA ${i}`, capaType: 'Preventive' }, key: requestKey() })));
  assert.equal(new Set([record.capaNo, ...others.map(result => result.body.data.capaNo)]).size, 13);
  assert.equal((await app.request('/reports')).body.pagination.total, 1);
  assert.equal((await app.request(`/reports/${record.id}`, { actor: 'outsider' })).status, 404);
  const page1 = (await app.request('/reports?pageSize=5&page=1', { actor: 'manager' })).body;
  const page2 = (await app.request('/reports?pageSize=5&page=2', { actor: 'manager' })).body;
  assert.equal(page1.pagination.total, 13);
  assert.equal(new Set([...page1.data, ...page2.data].map(row => row.id)).size, 10);
  for (const query of ['q=Native', 'status=Open&capaType=Corrective', 'issuedBy=owner&issuedTo=Operation', 'dateIssuedFrom=2026-10-20&dateIssuedTo=2026-10-20']) {
    assert.equal((await app.request(`/reports?${query}`)).body.pagination.total, 1);
  }
  for (const query of ['page=0','pageSize=101','status=bad','q[x]=bad','dateIssuedFrom=2026-02-30']) assert.equal((await app.request(`/reports?${query}`)).status, 400);
  const edited = await app.request(`/reports/${record.id}`, { method: 'PATCH', body: { ...capaFields, title: 'Edited native CAPA', version: record.version } });
  assert.equal(edited.status, 200); assert.equal(edited.body.data.version, 2);
  assert.equal((await app.request(`/reports/${record.id}`, { method: 'PATCH', body: { ...capaFields, version: 1 } })).status, 409);
  const commentKey = requestKey();
  for (let i=0; i<2; i++) assert.equal((await app.request(`/reports/${record.id}/comments`, { method: 'POST', body: {body:'Track this comment'}, key: commentKey })).status, 201);
  const detail = (await app.request(`/reports/${record.id}`)).body.data;
  assert.equal(detail.comments.length, 1);
  assert.deepEqual(detail.history.map(event => event.action), ['create','edit','comment']);
  assert.equal(JSON.parse(detail.history[1].before_json).title, capaFields.title);
  assert.equal(JSON.parse(detail.history[1].after_json).title, 'Edited native CAPA');
  assert.equal((await app.request('/dashboard')).body.counts.total, 1);
  assert.equal((await app.request('/dashboard', {actor:'reviewer'})).body.counts.total, 13);
  assert.equal((await app.request(`/reports/${record.id}`, {method:'DELETE',actor:'reviewer'})).status, 405);
  assert.deepEqual(snapshot(), before);
  await app.stop(); await app.startNative();
  assert.equal((await app.request(`/reports/${record.id}`)).body.data.comments[0].body, 'Track this comment');
  const afterRestart = await app.request('/reports', { method:'POST', body:capaFields, key:requestKey() });
  assert.equal(afterRestart.body.data.capaNo, 'CAPA-000014', 'number allocation survives process restart');
  assert.equal((await app.request('/reports', {headers:{'X-LENOG-CAPA-Test-Scenario':'normal'}})).status, 400);
});

test('native CAPA: authorized assignment/progress, independent review, approval, closure and reopening are audited', async t => {
  const app = await nativeCapaApp(t);
  const record = (await app.request('/reports', {method:'POST',body:capaFields,key:requestKey()})).body.data;
  const path=`/reports/${record.id}`;
  const detail=async actor => (await app.request(path,{actor:actor||'owner'})).body.data;
  const workflow=async(actor,action,note='')=>app.request(path+'/workflow',{actor,method:'PATCH',body:{version:(await detail(actor)).version,action,note}});
  const assignment = { description:'Perform updated inspection',assignedTo:app.users.owner.id,dueDate:'2026-11-01',version:1 };
  assert.equal((await app.request(path+'/actions',{method:'POST',body:assignment,key:requestKey()})).status,403);
  const key=requestKey();
  for(let i=0;i<2;i++) assert.equal((await app.request(path+'/actions',{actor:'manager',method:'POST',body:assignment,key})).status,201);
  let current=await detail();assert.equal(current.nativeActions.length,1);
  const actionId=current.nativeActions[0].id;
  assert.equal((await workflow('owner','submitReview')).status,403);
  assert.equal((await app.request(`${path}/actions/${actionId}`,{actor:'manager',method:'PATCH',body:{version:current.version,status:'Completed',progress:100,note:'Done'}})).status,403);
  const action=async(status,progress,note='')=>app.request(`${path}/actions/${actionId}`,{method:'PATCH',body:{version:(await detail()).version,status,progress,note}});
  assert.equal((await action('Completed',100)).status,400);
  assert.equal((await action('In Progress',50,'Inspection started')).status,200);
  assert.equal((await detail()).status,'In Progress');
  assert.equal((await action('Completed',100,'Inspection verified with evidence')).status,200);
  assert.equal((await workflow('owner','submitReview')).status,200);
  assert.equal((await workflow('owner','approve')).status,403);
  assert.equal((await workflow('reviewer','reject')).status,400);
  assert.equal((await workflow('reviewer','reject','More detail required')).status,200);
  assert.equal((await workflow('owner','submitReview')).status,200);
  assert.equal((await workflow('reviewer','approve','Independent check complete')).status,200);
  assert.equal((await action('In Progress',50)).status,403);
  assert.equal((await workflow('owner','close')).status,403);
  assert.equal((await workflow('reviewer','close','Closed after approval')).status,200);
  const dashboard=(await app.request('/dashboard')).body;
  assert.equal(dashboard.counts.closed,1);assert.equal(dashboard.byStatus.Closed,1);assert.equal(dashboard.counts.open,0);
  assert.equal((await app.request(path+'/comments',{method:'POST',body:{body:'Closed record'},key:requestKey()})).status,409);
  assert.equal((await workflow('manager','reopen','Recheck')).status,403);
  assert.equal((await workflow('reviewer','reopen','Recheck preventive controls')).status,200);
  assert.ok((await detail()).history.some(event=>event.action==='reopen'&&event.actor_id===app.users.reviewer.id));
  // Audit failures roll back the comment and its receipt, rather than losing traceability.
  app.db.exec("CREATE TRIGGER fail_capa_audit BEFORE INSERT ON capa_events WHEN NEW.action='comment' BEGIN SELECT RAISE(ABORT,'Fixture audit failure'); END");
  assert.equal((await app.request(path+'/comments',{method:'POST',body:{body:'Must roll back'},key:requestKey()})).status,500);
  assert.equal((await detail()).comments.length,0);
  const counter=app.db.prepare('SELECT next_number FROM capa_counter').get().next_number;
  app.db.exec("CREATE TRIGGER fail_capa_creation BEFORE INSERT ON capa_events WHEN NEW.action='create' BEGIN SELECT RAISE(ABORT,'Fixture audit failure'); END");
  assert.equal((await app.request('/reports',{method:'POST',body:capaFields,key:requestKey()})).status,500);
  assert.equal(app.db.prepare('SELECT next_number FROM capa_counter').get().next_number,counter,'failed audited creation rolls back number allocation');
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_records').get().n,1);
});

test('native CAPA startup refuses an uninstalled schema and conflicting modes without creating records or tables', async t => {
  const app=await isolatedApp(t,{developmentPreview:true});
  const env={NODE_ENV:'development',REPLIT_DEPLOYMENT:'0',TICKETING_DEV_PREVIEW:'1',TICKETING_DEV_CAPA_NATIVE:'1',DATABASE_BACKEND:'sqlite',DATABASE_PATH:app.db.name};
  const database={kind:'sqlite',storageMode:'sqlite',prepare:sql=>app.db.prepare(sql)};
  await assert.rejects(createCapaRuntime({env,root:app.root,database}),/no such table/);
  await assert.rejects(createCapaRuntime({env:{...env,TICKETING_DEV_CAPA_SIMULATOR:'1'},root:app.root,database}),/never both/);
  assert.deepEqual(app.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'capa_%'").all(),[]);
});

test('native CAPA refuses production, remote URLs, historical paths and non-isolated database backends', () => {
  const base={NODE_ENV:'production',REPLIT_DEPLOYMENT:'1',TICKETING_DEV_PREVIEW:'1',DATABASE_BACKEND:'postgres',DATABASE_PATH:'/production/ticketing.db'};
  for(const env of [base,{...base,NODE_ENV:'development',REPLIT_DEPLOYMENT:'0',DATABASE_URL:'postgres://forbidden'}]) {
    assert.throws(()=>verifyCapaDevelopmentTarget({env,root:'/home/runner/workspace',database:{kind:'postgres'}}));
  }
});

test('native CAPA: delegated action visibility, reassignment, self-review protection and cross-origin denial', async t => {
  const app = await nativeCapaApp(t);
  const created = await app.request('/reports',{actor:'manager',method:'POST',body:capaFields,key:requestKey()});
  const path=`/reports/${created.body.data.id}`;
  const get=async actor=>(await app.request(path,{actor})).body.data;
  const action=await app.request(path+'/actions',{actor:'manager',method:'POST',body:{version:1,description:'Independent action',assignedTo:app.users.owner.id,dueDate:'2026-11-01'},key:requestKey()});
  const actionId=action.body.data.nativeActions[0].id;
  assert.equal((await app.request(path,{actor:'owner'})).status,200,'assigned user can view a CAPA created by Management');
  assert.equal((await app.request(path,{actor:'outsider'})).status,404);
  const reassigned=await app.request(`${path}/actions/${actionId}/assignment`,{actor:'manager',method:'PATCH',body:{version:action.body.data.version,description:'Reassigned work',assignedTo:app.users.outsider.id,dueDate:'2026-11-02'}});
  assert.equal(reassigned.status,200);
  assert.equal((await app.request(path,{actor:'owner'})).status,404,'former assignee loses record access');
  assert.equal((await app.request(path,{actor:'outsider'})).status,200);
  const current=await get('outsider');
  assert.equal((await app.request(`${path}/actions/${actionId}`,{actor:'outsider',method:'PATCH',body:{version:current.version,status:'Completed',progress:100,note:'Verified completion'}})).status,200);
  assert.equal((await app.request(path+'/workflow',{actor:'manager',method:'PATCH',body:{version:(await get('manager')).version,action:'submitReview'}})).status,200);
  assert.equal((await app.request('/dashboard',{actor:'reviewer'})).body.byStatus['Pending Review'],1);
  assert.equal((await app.request(path+'/workflow',{actor:'manager',method:'PATCH',body:{version:(await get('manager')).version,action:'approve'}})).status,403,'staff cannot approve their own CAPA');
  const attack=await app.request('/reports',{method:'POST',body:capaFields,key:requestKey(),headers:{Origin:'https://untrusted.test'}});
  assert.equal(attack.status,403);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_records').get().n,1);
});
