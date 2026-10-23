import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { capaV2App, fields } from './capaV2Fixture.js';
import { capaV2Store } from '../src/capa-v2/store.js';
import { seedCapaV2TestData } from '../src/capa-v2/testData.js';

test('V2 submit, retry, retrieve, locked details, role visibility and persistent restart',async t=>{
  const app=await capaV2App(t),key=randomUUID();
  assert.equal((await app.request('/reports',{actor:null})).status,401);
  const create=await app.request('/reports',{method:'POST',key,body:fields});
  assert.equal(create.status,201);const record=create.body.data;
  assert.equal(record.status,'Open');assert.equal(record.isTestData,false);
  assert.equal((await app.request('/reports',{method:'POST',key,body:fields})).body.data.id,record.id);
  assert.equal((await app.request('/reports',{method:'POST',key,body:{...fields,title:'different'}})).status,409);
  assert.equal((await app.request(`/reports/${record.id}`,{method:'PATCH',body:{...fields,version:1}})).status,403);
  assert.equal((await app.request('/reports',{actor:'manager'})).body.pagination.total,0);
  assert.equal((await app.request(`/reports/${record.id}`,{actor:'outsider'})).status,404);
  assert.equal((await app.request('/reports',{actor:'admin'})).body.pagination.total,1);
  assert.equal((await app.request(`/reports/${record.id}`,{method:'DELETE',actor:'admin'})).status,405);
  await app.stop();await app.startV2();
  const detail=await app.request(`/reports/${record.id}`);
  assert.equal(detail.body.data.title,fields.title);assert.equal(detail.body.data.history.length,1);
});

test('V2 draft editing, conflict protection and one-way submission',async t=>{
  const app=await capaV2App(t);
  let r=(await app.request('/reports',{method:'POST',body:{...fields,draft:true}})).body.data;
  assert.equal(r.status,'Draft');
  assert.equal((await app.request(`/reports/${r.id}`,{actor:'admin',method:'PATCH',body:{...fields,version:r.version}})).status,403);
  let response=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,title:'Updated draft',version:r.version}});
  assert.equal(response.status,200);r=response.body.data;
  assert.equal((await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,version:1}})).status,409);
  response=await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{action:'submit',version:r.version}});
  assert.equal(response.status,200);r=response.body.data;assert.equal(r.status,'Open');
  assert.equal((await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,version:r.version}})).status,403);
});

test('V2 multiple actions, evidence requirements, admin-only review and self-approval protection',async t=>{
  const app=await capaV2App(t);
  let r=(await app.request('/reports',{actor:'admin',method:'POST',body:fields})).body.data;
  const path=`/reports/${r.id}`;
  assert.equal((await app.request(`${path}/actions`,{actor:'manager',method:'POST',body:{}})).status,404);
  for(let i=0;i<2;i++) {
    const added=await app.request(`${path}/actions`,{actor:'reviewer',method:'POST',body:{description:`Action ${i}`,dueDate:fields.dueDate,assignedTo:app.users.assignee.id,version:r.version}});
    assert.equal(added.status,201);r=added.body.data;
  }
  assert.equal((await app.request(path,{actor:'assignee'})).status,200);
  for(const action of r.nativeActions) {
    const body={version:r.version,status:'Completed',progress:100,note:'Completed inspection'};
    assert.equal((await app.request(`${path}/actions/${action.id}`,{actor:'assignee',method:'PATCH',body})).status,400);
    assert.equal((await app.request(`${path}/actions/${action.id}`,{actor:'assignee',method:'PATCH',body:{...body,evidenceException:'I waive it'}})).status,403);
    const result=await app.request(`${path}/actions/${action.id}`,{actor:'assignee',method:'PATCH',body:{...body,evidence:'https://evidence.example/inspection'}});
    assert.equal(result.status,200);r=result.body.data;
  }
  let result=await app.request(`${path}/workflow`,{actor:'admin',method:'PATCH',body:{version:r.version,action:'submitReview'}});
  assert.equal(result.status,200);r=result.body.data;
  assert.equal((await app.request(`${path}/workflow`,{actor:'admin',method:'PATCH',body:{version:r.version,action:'approve'}})).status,403);
  assert.equal((await app.request(`${path}/workflow`,{actor:'assignee',method:'PATCH',body:{version:r.version,action:'approve'}})).status,403);
  result=await app.request(`${path}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'approve'}});
  assert.equal(result.status,200);r=result.body.data;
  result=await app.request(`${path}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'close',closureRemarks:'All controls verified before closure'}});
  assert.equal(result.status,200);r=result.body.data;assert.equal(r.status,'Closed');
  assert.equal((await app.request(`${path}/workflow`,{actor:'assignee',method:'PATCH',body:{version:r.version,action:'reopen',note:'retry'}})).status,403);
  result=await app.request(`${path}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'reopen',note:'Follow up'}});
  assert.equal(result.status,200);
});

test('V2 seed is explicit, CAPA-only, repeatable, 40 Open/20 Closed, retained across restart',async t=>{
  const app=await capaV2App(t);
  const snapshot=()=>JSON.stringify(app.db.prepare('SELECT * FROM users ORDER BY id').all());
  const before=snapshot();
  assert.equal((await app.request('/test-data/seed',{actor:'admin',method:'POST',body:{confirm:'CREATE 60 CAPA V2 TEST RECORDS'}})).status,403);
  // Direct function exercises the separately gated operation, never application startup.
  const db={kind:'sqlite',prepare:sql=>app.db.prepare(sql),transaction:callback=>async()=>{
    app.db.exec('BEGIN IMMEDIATE');try{const result=await callback();app.db.exec('COMMIT');return result;}catch(e){app.db.exec('ROLLBACK');throw e;}
  }};
  assert.equal((await seedCapaV2TestData(capaV2Store(db),app.users.admin.id)).inserted,60);
  assert.equal((await seedCapaV2TestData(capaV2Store(db),app.users.admin.id)).inserted,0);
  assert.equal(snapshot(),before);
  assert.deepEqual(app.db.prepare('SELECT status,count(*) AS n FROM capa_v2_records GROUP BY status ORDER BY status').all(),[{status:'Closed',n:20},{status:'Open',n:40}]);
  assert.equal((await app.request('/reports?dataSet=test&pageSize=100',{actor:'admin'})).body.data.every(r=>r.isTestData && r.testLabel==='TEST DATA'),true);
  assert.equal((await app.request('/reports?dataSet=real',{actor:'admin'})).body.pagination.total,0);
  await app.stop();await app.startV2();
  assert.equal((await app.request('/reports?dataSet=test',{actor:'admin'})).body.pagination.total,60);
});

test('V2 absent schema does not prevent Ticketing startup',async t=>{
  const {isolatedApp}=await import('./isolatedApp.js');const app=await isolatedApp(t);
  await app.start({TICKETING_DEV_CAPA_V2:'1'});
  assert.equal((await fetch(app.origin+'/healthz')).status,200);
  assert.equal((await fetch(app.origin+'/api/capa/config')).status,503);
});

test('V2 documented administrator evidence exception and reject workflow are audited',async t=>{
  const app=await capaV2App(t);
  let r=(await app.request('/reports',{method:'POST',body:fields})).body.data;
  const path=`/reports/${r.id}`;
  let response=await app.request(`${path}/actions`,{actor:'admin',method:'POST',body:{version:r.version,description:'Recheck control',assignedTo:app.users.owner.id,dueDate:fields.dueDate}});
  r=response.body.data;const actionPath=`${path}/actions/${r.nativeActions[0].id}`;
  const body={version:r.version,status:'Completed',progress:100,note:'',evidenceException:'Paper evidence retained in signed inspection log'};
  assert.equal((await app.request(actionPath,{actor:'admin',method:'PATCH',body})).status,400);
  assert.equal((await app.request(actionPath,{actor:'admin',method:'PATCH',body:{...body,note:'Reviewed signed log',evidence:'javascript:alert(1)'}})).status,400);
  response=await app.request(actionPath,{actor:'admin',method:'PATCH',body:{...body,note:'Reviewed signed inspection log'}});
  assert.equal(response.status,200);r=response.body.data;
  assert.equal(r.nativeActions[0].evidence_exception,body.evidenceException);
  assert.match(r.history.at(-1).after_json,/Paper evidence/);
  response=await app.request(`${path}/workflow`,{method:'PATCH',body:{version:r.version,action:'submitReview'}});r=response.body.data;
  assert.equal((await app.request(`${path}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'reject',note:''}})).status,400);
  response=await app.request(`${path}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:r.version,action:'reject',note:'Add a second verification action'}});
  assert.equal(response.status,200);r=response.body.data;assert.equal(r.status,'In Progress');assert.equal(r.history.at(-1).action,'reject');
});
