import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App, fields } from './capaV2Fixture.js';
import { seedCapaV2TestData } from '../src/capa-v2/testData.js';
import { capaV2Store } from '../src/capa-v2/store.js';
import { displayCapaReference } from '../src/capa-v2/pdf.js';
const snapshot = (app, includeCapa=true) => JSON.stringify(app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'sessions' ORDER BY name").all().filter(({name})=>includeCapa||!name.startsWith('capa_v2_')).map(({name})=>[name,app.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
async function seed(app) {
  const db={kind:'sqlite',prepare:sql=>app.db.prepare(sql),transaction:callback=>async()=>{
    app.db.exec('BEGIN IMMEDIATE');try{const result=await callback();app.db.exec('COMMIT');return result;}catch(error){app.db.exec('ROLLBACK');throw error;}
  }};
  return seedCapaV2TestData(capaV2Store(db),app.users.admin.id);
}
const retire=(app,r,body={},actor='admin')=>app.request(`/reports/${r.id}/retire`,{actor,method:'PATCH',body:{version:r.version,confirm:displayCapaReference(r.capaNo),reason:'Training exercise finished',...body}});

test('only administrators retire flagged test records; explicit confirmation, atomic history, active counts, retained data and numbers',async t=>{
  const app=await capaV2App(t);
  const real=(await app.request('/reports',{method:'POST',body:{...fields,title:'TEST in a genuine operational title'}})).body.data;
  // Existing CAPA-001/002/003 references are eligible only by the saved flag.
  const flagged=[];
  for(let i=0;i<3;i++){
    const r=(await app.request('/reports',{method:'POST',body:fields})).body.data;
    app.db.prepare('UPDATE capa_v2_records SET is_test_data=1 WHERE id=?').run(r.id);
    let result=await app.request(`/reports/${r.id}/actions`,{actor:'admin',method:'POST',body:{version:r.version,description:'Retain action and evidence relationship',assignedTo:app.users.assignee.id,dueDate:fields.dueDate}});
    assert.equal(result.status,201);let saved=result.body.data;
    result=await app.request(`/reports/${r.id}/comments`,{method:'POST',body:{body:'Keep this saved comment'}});assert.equal(result.status,201);
    saved=result.body.data;flagged.push(saved);
  }
  const r=flagged[0];
  const before=snapshot(app),ticketing=snapshot(app,false);
  for(const actor of ['owner','assignee','manager','outsider',null])assert.equal((await retire(app,r,{},actor)).status,actor?403:401);
  assert.equal((await retire(app,real)).status,403);
  for(const body of [{confirm:''},{confirm:'CAPA-999'},{reason:''},{reason:' '.repeat(10)},{reason:'x'.repeat(1001)}])assert.equal((await retire(app,r,body)).status,400);
  assert.equal((await retire(app,r,{version:0})).status,409);
  assert.equal(snapshot(app),before,'denied or unconfirmed requests cannot change any business data');
  assert.equal((await app.request('/reports',{actor:'owner'})).body.data.find(x=>x.id===r.id).permissions.retire,false);
  const retained=JSON.stringify(app.db.prepare('SELECT * FROM capa_v2_actions WHERE capa_id=?').all(r.id));
  const oldEvents=app.db.prepare('SELECT * FROM capa_v2_events WHERE capa_id=? ORDER BY id').all(r.id);
  const counter=app.db.prepare('SELECT next_number FROM capa_v2_counter').get().next_number;
  for(const record of flagged){const response=await retire(app,record);assert.equal(response.status,200,JSON.stringify(response));assert.equal(response.body.data.retired,1);assert.equal(Object.values(response.body.data.permissions).some(Boolean),false);}
  const record=(await app.request(`/reports/${r.id}`,{actor:'admin'})).body.data;
  const event=record.history.at(-1);assert.equal(event.action,'retire_test');assert.equal(event.actor_id,app.users.admin.id);assert.ok(event.created_at);assert.equal(event.note,'Training exercise finished');
  assert.deepEqual(app.db.prepare('SELECT * FROM capa_v2_events WHERE capa_id=? ORDER BY id').all(r.id).slice(0,-1),oldEvents);
  assert.equal(record.comments[0].body,'Keep this saved comment');assert.equal(record.nativeActions[0].canUpdate,false);
  assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM capa_v2_actions WHERE capa_id=?').all(r.id)),retained);
  const records=(await app.request('/reports',{actor:'admin'})).body;assert.equal(records.pagination.total,1);assert.equal(records.data[0].id,real.id);
  const dash=(await app.request('/dashboard',{actor:'admin'})).body;assert.equal(dash.counts.total,1);assert.equal(dash.byStatus.Open,1);assert.deepEqual(dash.dataSets,{real:1,test:0});
  assert.equal((await app.request('/reports',{actor:'assignee'})).body.pagination.total,0,'active Action Tracking uses the same scoped active register');
  const after=snapshot(app);
  assert.equal((await retire(app,r)).status,409);
  assert.equal((await app.request(`/reports/${r.id}/comments`,{method:'POST',body:{body:'Cannot alter retired CAPA'}})).status,409);
  assert.equal((await app.request(`/reports/${r.id}/workflow`,{actor:'admin',method:'PATCH',body:{version:record.version,action:'submitReview'}})).status,409);
  assert.equal((await app.request(`/reports/${r.id}/actions`,{actor:'admin',method:'POST',body:{}})).status,409);
  assert.equal((await app.request(`/reports/${r.id}/actions/${record.nativeActions[0].id}`,{actor:'assignee',method:'PATCH',body:{version:record.version}})).status,409);
  assert.equal(snapshot(app),after);
  const pdf=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(pdf.status,200);assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,5).toString(),'%PDF-');
  assert.equal((await app.request(`/reports/${real.id}`)).body.data.retired,0);
  const next=(await app.request('/reports',{method:'POST',body:fields})).body.data;assert.equal(next.capaNo,`CAPA-V2-${String(counter).padStart(6,'0')}`);
  assert.equal(snapshot(app,false),ticketing,'Ticketing, users and related records are untouched');
  await app.stop();await app.startV2();assert.equal((await app.request(`/reports/${r.id}`)).body.data.retired,1);
});

test('the 60 seeded test records retire individually including Closed examples; reseeding never restores retired CAPAs',async t=>{
  const app=await capaV2App(t);assert.equal((await seed(app)).inserted,60);
  const records=(await app.request('/reports?dataSet=test&pageSize=100',{actor:'admin'})).body.data;
  assert.equal(records.length,60);assert.ok(records.every(r=>r.isTestData&&r.permissions.retire));
  for(const record of [records[0],records.at(-1)])assert.equal((await retire(app,record)).status,200);
  const dashboard=(await app.request('/dashboard',{actor:'admin'})).body;
  assert.equal(dashboard.counts.total,58);assert.equal(dashboard.byStatus.Open,39);assert.equal(dashboard.byStatus.Closed,19);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,60);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_actions').get().n,60);
  assert.equal((await seed(app)).inserted,0);assert.equal((await app.request('/reports?dataSet=test',{actor:'admin'})).body.pagination.total,58);
});

const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('Register Delete is administrator-only, Cancel preserves data, Confirm Delete requires a reason on desktop and phone',{timeout:60000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);await seed(app);
  const real=(await app.request('/reports',{method:'POST',body:{...fields,title:'TEST genuine CAPA'}})).body.data;
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const folder=new URL('../generated-artifacts/capa-retirement/',import.meta.url);mkdirSync(folder,{recursive:true});
  for(const actor of ['owner','admin'])for(const width of [1440,390]){
    const context=await browser.newContext({viewport:{width,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users[actor].cookie.slice('connect.sid='.length),url:app.origin}]);
    const page=await context.newPage();await page.goto(app.origin+'/?login=admin&view=capa-register');
    await page.locator(`[data-capa-id="${real.id}"]`).waitFor();
    assert.equal(await page.locator(`[data-capa-id="${real.id}"]`).getByRole('button',{name:'Delete',exact:true}).count(),0);
    if(actor==='owner'){assert.equal(await page.getByRole('button',{name:'Delete',exact:true}).count(),0);await context.close();continue;}
    const deleteButton=page.getByRole('button',{name:'Delete',exact:true}).first();await deleteButton.click();
    let dialog=page.getByRole('dialog');await dialog.waitFor();assert.match(await dialog.textContent(),/TEST-CAPA-\d+/);assert.match(await dialog.textContent(),/simulated CAPA/);assert.match(await dialog.textContent(),/removed from the active CAPA Register/);
    const before=snapshot(app);await dialog.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(snapshot(app),before);
    await deleteButton.click();dialog=page.getByRole('dialog');await dialog.getByRole('button',{name:'Confirm Delete',exact:true}).click();assert.equal(snapshot(app),before,'blank reason cannot submit');
    await dialog.locator('[name="reason"]').fill('Browser test: exercise finished');await page.screenshot({path:new URL(`confirmation-${width}.png`,folder).pathname,fullPage:true});
    await dialog.getByRole('button',{name:'Confirm Delete',exact:true}).click();await page.getByText(/retired from the active CAPA Register\./).waitFor();
    assert.equal(await page.getByRole('dialog').count(),0);assert.equal(app.db.prepare("SELECT count(*) AS n FROM capa_v2_events WHERE action='retire_test'").get().n,width===1440?1:2);
    await context.close();
  }
});
