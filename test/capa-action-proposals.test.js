import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync,writeFileSync } from 'node:fs';
import { execFileSync,spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App,fields,isoFields,fillIsoFields,fillCapaBase,reviewCapa,showCapaField,saveCapaDraft } from './capaV2Fixture.js';

const folder=new URL('../generated-artifacts/capa-action-proposals/',import.meta.url);mkdirSync(folder,{recursive:true});
const proposal=(actionType='Corrective',overrides={})=>({clientKey:randomUUID(),actionType,description:`Proposed ${actionType.toLowerCase()} control`,proposedPersonnel:'assignee',dueDate:'2026-11-10',...overrides});
const editable=record=>({title:record.title,description:record.description,department:record.department,capaType:record.capaType,dateIssued:record.dateIssued,dueDate:record.due_date,rootCause:record.rootCause,reportFields:record.reportFields,version:record.version});
const fromSaved=action=>({id:action.id,clientKey:action.proposal_key,actionType:action.action_type,description:action.description,proposedPersonnel:action.proposed_personnel,dueDate:action.due_date});
const snapshot=app=>JSON.stringify(['capa_v2_records','capa_v2_actions','capa_v2_action_types','capa_v2_events','capa_v2_counter','capa_v2_receipts','capa_v2_report_details','tickets','ticket_attachments','users'].map(name=>[name,app.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
async function pdf(app,record,name){const response=await fetch(`${app.origin}/api/capa/reports/${record.id}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(response.status,200);const path=new URL(name,folder);writeFileSync(path,Buffer.from(await response.arrayBuffer()));return execFileSync('pdftotext',['-layout',path.pathname,'-'],{encoding:'utf8'});}

test('employee proposals use existing action rows; atomic create retries, PDF, tracking, confirmed assignments and locked findings',async t=>{
  const app=await capaV2App(t),action=proposal(),key=randomUUID();
  const body={...fields,proposedActions:[action]};
  const results=await Promise.all([app.request('/reports',{method:'POST',body,key}),app.request('/reports',{method:'POST',body,key})]);
  for(const result of results)assert.equal(result.status,201,JSON.stringify(result));
  let record=results[0].body.data;assert.equal(record.id,results[1].body.data.id);assert.equal(record.nativeActions.length,1);
  const saved=record.nativeActions[0];assert.equal(saved.proposal_state,'Proposed');assert.equal(saved.assigned_to,null);assert.equal(saved.assigned_name,'assignee');assert.equal(saved.status,'Proposed');assert.equal(saved.canUpdate,false);assert.equal(record.due_date,fields.dueDate);assert.equal(saved.due_date,'2026-11-10');
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_actions').get().n,1);
  const path=`/reports/${record.id}`;
  assert.equal((await app.request(path,{actor:'assignee'})).status,404,'naming someone does not grant access');
  assert.equal((await app.request(`${path}/actions/${saved.id}`,{method:'PATCH',body:{version:record.version,status:'In Progress',progress:10}})).status,403,'creator backing FK confers no progress permission');
  assert.equal((await app.request(`${path}/actions/${saved.id}`,{actor:'admin',method:'PATCH',body:{version:record.version,status:'In Progress',progress:10}})).status,403,'even an admin must confirm assignment first');
  assert.equal((await app.request(`${path}/actions/${saved.id}/assignment`,{method:'PATCH',body:{version:record.version,description:saved.description,assignedTo:app.users.assignee.id,dueDate:saved.due_date}})).status,403);
  const before=snapshot(app),text=await pdf(app,record,'proposed-single.pdf');assert.match(text,/Proposed corrective control/);assert.match(text,/assignee/);assert.match(text,/10\/11\/2026/);assert.match(text,/Proposed/);assert.match(text,/Whether Preventive Action Is Required\s+YES \/ NO/);assert.equal(snapshot(app),before);
  const tracking=(await app.request('/reports')).body.data.find(r=>r.id===record.id);assert.match(tracking.responsiblePersonnel,/assignee \(proposed\)/);assert.equal(tracking.nativeActions[0].id,saved.id);
  assert.equal((await app.request(path,{method:'PATCH',body:{...editable(record),proposedActions:[action]}})).status,403);
  let result=await app.request(`${path}/actions/${saved.id}/assignment`,{actor:'admin',method:'PATCH',body:{version:record.version,description:saved.description,assignedTo:app.users.assignee.id,dueDate:saved.due_date,actionType:'Corrective'}});assert.equal(result.status,200,JSON.stringify(result));record=result.body.data;
  assert.equal(record.nativeActions[0].id,saved.id);assert.equal(record.nativeActions[0].proposal_state,'Assigned');assert.ok(record.history.some(event=>event.action==='confirm_assignment'));
  assert.equal((await app.request(path,{actor:'assignee'})).status,200);
  result=await app.request(`${path}/actions/${saved.id}`,{actor:'assignee',method:'PATCH',body:{version:record.version,status:'Completed',progress:100,note:'Control verified',evidence:'https://evidence.example/control'}});assert.equal(result.status,200,JSON.stringify(result));record=result.body.data;
  for(const [workflow,actor]of [['submitReview','owner'],['approve','reviewer'],['close','reviewer']]){result=await app.request(`${path}/workflow`,{actor,method:'PATCH',body:{version:record.version,action:workflow,...(workflow==='close'?{closureRemarks:'Actions accepted and closure verified'}:{})}});assert.equal(result.status,200,JSON.stringify(result));record=result.body.data;}
  assert.equal(record.status,'Closed');assert.equal(record.nativeActions[0].id,saved.id);assert.equal(record.issuedReports.length,2);
});

test('incomplete drafts, multiple actions, safe YES/NO retention, soft withdrawal, optimistic saves and final validation',async t=>{
  const app=await capaV2App(t);let result=await app.request('/reports',{method:'POST',body:{draft:true,reportFields:{preventiveRequired:'YES'},proposedActions:[proposal('Corrective',{description:'',proposedPersonnel:'',dueDate:''}),proposal('Preventive',{description:'',dueDate:''})]}});
  assert.equal(result.status,201,JSON.stringify(result));let record=result.body.data;const path=`/reports/${record.id}`;assert.equal(record.nativeActions[0].description,'');assert.equal(record.nativeActions[0].due_date,'');
  await app.stop();await app.startV2();record=(await app.request(path)).body.data;assert.equal(record.nativeActions.length,2);assert.equal(record.nativeActions[0].due_date,'');
  const proposed=record.nativeActions.map((a,i)=>({...fromSaved(a),description:`Saved action ${i+1}`,proposedPersonnel:'assignee',dueDate:'2026-11-12'}));proposed.push(proposal('Corrective',{description:'Second corrective action'}),proposal('Preventive',{description:'Second preventive action'}));
  result=await app.request(path,{method:'PATCH',body:{...fields,version:record.version,reportFields:{...isoFields,preventiveRequired:'YES'},proposedActions:proposed}});assert.equal(result.status,200,JSON.stringify(result));record=result.body.data;assert.equal(record.nativeActions.length,4);const ids=record.nativeActions.map(a=>a.id);
  const before=snapshot(app),no={...editable(record),reportFields:{...record.reportFields,preventiveRequired:'NO'}};
  assert.equal((await app.request(path,{method:'PATCH',body:no})).status,409);assert.equal(snapshot(app),before,'NO confirmation rejection rolls back report, version and actions');
  result=await app.request(path,{method:'PATCH',body:{...no,confirmPreventiveNo:true}});assert.equal(result.status,200,JSON.stringify(result));record=result.body.data;assert.equal(record.reportFields.preventiveRequired,'NO');assert.deepEqual(record.nativeActions.map(a=>a.id),ids);
  assert.equal((await app.request(path,{method:'PATCH',body:{...no,confirmPreventiveNo:true}})).status,409,'stale retries cannot duplicate actions');
  const text=await pdf(app,record,'retained-no-multiple.pdf');assert.match(text,/Whether Preventive Action Is Required\s+YES \/ NO/);assert.match(text,/Second preventive action/);assert.match(text,/Second corrective action/);
  const removed=record.nativeActions.find(a=>a.description==='Second corrective action');
  result=await app.request(path,{method:'PATCH',body:{...editable(record),removedActionIds:[removed.id]}});assert.equal(result.status,200);record=result.body.data;assert.equal(record.nativeActions.length,3);assert.equal(app.db.prepare('SELECT proposal_state FROM capa_v2_actions WHERE id=?').get(removed.id).proposal_state,'Withdrawn');assert.ok(record.history.some(event=>event.action==='withdraw_proposed_action'));
  const updated=record.nativeActions.map(fromSaved);result=await app.request(path,{method:'PATCH',body:{...editable(record),proposedActions:updated}});assert.equal(result.status,200);record=result.body.data;assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_actions').get().n,4,'upserts preserve IDs and retained withdrawn rows');
  result=await app.request(`${path}/workflow`,{method:'PATCH',body:{version:record.version,action:'submit'}});assert.equal(result.status,200,JSON.stringify(result));assert.equal(result.body.data.status,'Open');
  for(const body of [
    {...fields,reportFields:{...isoFields,preventiveRequired:'YES'}},
    {...fields,reportFields:{...isoFields,preventiveRequired:'YES'},proposedActions:[proposal()]},
    {...fields,proposedActions:[proposal('Corrective',{description:''})]},
    {...fields,proposedActions:[proposal('Corrective',{dueDate:''})]},
    {...fields,proposedActions:[proposal('Corrective',{dueDate:'2026-02-30'})]},
    {...fields,proposedActions:[proposal('Corrective',{dueDate:'2026-10-01'})]},
    {...fields,proposedActions:[proposal('Corrective',{assignedTo:app.users.assignee.id})]},
  ]){const prior=snapshot(app);assert.equal((await app.request('/reports',{method:'POST',body})).status,400,JSON.stringify(body));assert.equal(snapshot(app),prior,'invalid final submission is fully rolled back');}
  const valid={...fields,reportFields:{...isoFields,preventiveRequired:'YES'},proposedActions:[proposal(),proposal('Corrective'),proposal('Preventive'),proposal('Preventive')]};result=await app.request('/reports',{method:'POST',body:valid});assert.equal(result.status,201,JSON.stringify(result));assert.equal(result.body.data.nativeActions.length,4);await pdf(app,result.body.data,'submitted-yes-multiple.pdf');
});

test('partial action/audit failures roll back parent data, numbering, action rows, types, version and receipts',async t=>{
  const app=await capaV2App(t);
  app.db.exec("CREATE TRIGGER proposal_audit_failure BEFORE INSERT ON capa_v2_events WHEN NEW.action='propose_action' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END");
  let before=snapshot(app);assert.equal((await app.request('/reports',{method:'POST',body:{...fields,proposedActions:[proposal(),proposal('Preventive')]}})).status,500);assert.equal(snapshot(app),before);
  app.db.exec('DROP TRIGGER proposal_audit_failure');
  let record=(await app.request('/reports',{method:'POST',body:{...fields,draft:true}})).body.data;before=snapshot(app);
  const response=await app.request(`/reports/${record.id}`,{method:'PATCH',body:{...editable(record),title:'Must roll back',proposedActions:[proposal(),proposal('Preventive',{id:999999})]}});assert.equal(response.status,404);assert.equal(snapshot(app),before);
});

test('removing a saved proposal retains its row/history and never renumbers subsequent ISO actions',async t=>{
  const app=await capaV2App(t);let record=(await app.request('/reports',{method:'POST',body:{...fields,draft:true,proposedActions:['First action','Second action','Third action'].map(description=>proposal('Corrective',{description}))}})).body.data;
  const path=`/reports/${record.id}`,removed=record.nativeActions[1];assert.deepEqual(record.nativeActions.map(action=>action.action_number),[1,2,3]);
  let result=await app.request(path,{method:'PATCH',body:{...editable(record),removedActionIds:[removed.id]}});assert.equal(result.status,200);record=result.body.data;assert.deepEqual(record.nativeActions.map(action=>action.action_number),[1,3]);
  result=await app.request(path,{method:'PATCH',body:{...editable(record),proposedActions:[...record.nativeActions.map(fromSaved),proposal('Corrective',{description:'Fourth action'})]}});assert.equal(result.status,200);record=result.body.data;assert.deepEqual(record.nativeActions.map(action=>action.action_number),[1,3,4]);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_actions WHERE capa_id=?').get(record.id).n,4);
  const text=await pdf(app,record,'stable-action-numbers.pdf');assert.match(text,/Third action/);assert.match(text,/Fourth action/);assert.doesNotMatch(text,/Second action/);
});

test('older action schemas retain legacy exports and draft editing while proposal writes require the additive upgrade',async t=>{
  const app=await capaV2App(t);let record=(await app.request('/reports',{method:'POST',body:{...fields,draft:true}})).body.data;
  app.db.prepare('INSERT INTO capa_v2_actions(capa_id,description,assigned_to,due_date) VALUES (?,?,?,?)').run(record.id,'Retained legacy assignment',app.users.assignee.id,fields.dueDate);
  await app.stop();app.db.exec('DROP INDEX idx_capa_v2_proposal_key');for(const column of ['proposal_state','proposed_personnel','proposed_due_date','proposal_key'])app.db.exec(`ALTER TABLE capa_v2_actions DROP COLUMN ${column}`);await app.startV2();
  assert.equal((await app.request('/config')).body.proposedActionsAvailable,false);record=(await app.request(`/reports/${record.id}`)).body.data;assert.equal(record.nativeActions[0].assigned_name,'assignee');
  let result=await app.request(`/reports/${record.id}`,{method:'PATCH',body:{...editable(record),title:'Legacy draft still editable'}});assert.equal(result.status,200);record=result.body.data;
  const before=snapshot(app);result=await app.request(`/reports/${record.id}`,{method:'PATCH',body:{...editable(record),proposedActions:[proposal()]}});assert.equal(result.status,503);assert.equal(snapshot(app),before);
  assert.match(await pdf(app,record,'legacy-without-upgrade.pdf'),/Retained legacy assignment/);
});

const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('desktop/mobile repeatable submission forms, radio confirmation, draft editing, tracking and locked submission',{timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  for(const width of [1440,390]){
    const context=await browser.newContext({viewport:{width,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.goto(app.origin+'/?login=admin&view=capa-submit');let form=page.locator('[data-capa-draft="create"]');await form.waitFor();
    await fillCapaBase(form);
    await fillIsoFields(form);assert.equal(await form.locator('select[name="reportFields.preventiveRequired"]').count(),0);
    await form.getByRole('button',{name:'+ Add Corrective Action',exact:true}).click();
    const fillEntry=async(entry,description)=>{for(const[name,value]of Object.entries({description,proposedPersonnel:'assignee',dueDate:'2026-11-12'}))await entry.locator(`[data-action-field="${name}"]`).fill(value);};
    await fillEntry(form.locator('[data-action-type="Corrective"] .native-capa-proposed-action').last(),'Browser second corrective');
    await form.getByRole('radio',{name:'YES',exact:true}).check();await fillEntry(form.locator('[data-action-type="Preventive"] .native-capa-proposed-action').first(),'Browser first preventive');
    await form.getByRole('button',{name:'+ Add Preventive Action',exact:true}).click();await fillEntry(form.locator('[data-action-type="Preventive"] .native-capa-proposed-action').last(),'Browser second preventive');
    await page.screenshot({path:new URL(`form-${width}.png`,folder).pathname,fullPage:true});await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/Draft CAPA-\d+ saved/}).waitFor();await page.goto(app.origin+'/?login=admin&view=capa-register');let newest=(await app.request('/reports')).body.data[0];await page.locator(`[data-capa-id="${newest.id}"]`).getByRole('button',{name:'View report',exact:true}).click();await page.getByRole('button',{name:'Edit CAPA',exact:true}).waitFor();
    let record=(await app.request('/reports')).body.data[0];assert.equal(record.nativeActions.length,4);const ids=record.nativeActions.map(a=>a.id);
    await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();form=page.locator('[data-capa-draft="edit"]');await showCapaField(form,'reportFields.preventiveRequired');assert.equal(await form.locator('.native-capa-proposed-action').count(),4);
    page.once('dialog',dialog=>dialog.dismiss());await form.getByRole('radio',{name:'NO',exact:true}).click();assert.equal(await form.getByRole('radio',{name:'YES',exact:true}).isChecked(),true);
    page.once('dialog',dialog=>dialog.accept());await form.getByRole('radio',{name:'NO',exact:true}).check();assert.equal(await form.locator('[data-action-type="Preventive"]').isVisible(),false);assert.match(await form.textContent(),/Preventive actions are retained/);
    await reviewCapa(form);await saveCapaDraft(form);await form.waitFor({state:'detached'});record=(await app.request(`/reports/${record.id}`)).body.data;assert.equal(record.reportFields.preventiveRequired,'NO');assert.deepEqual(record.nativeActions.map(a=>a.id),ids);
    await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();form=page.locator('[data-capa-draft="edit"]');await showCapaField(form,'reportFields.preventiveRequired');await form.getByRole('radio',{name:'YES',exact:true}).check();assert.equal(await form.locator('[data-action-type="Preventive"] textarea').first().inputValue(),'Browser first preventive');
    page.once('dialog',dialog=>dialog.accept());await form.locator('[data-action-type="Corrective"]').getByRole('button',{name:'Remove Action',exact:true}).click();await reviewCapa(form);await saveCapaDraft(form);await form.waitFor({state:'detached'});
    await page.locator('.capa-report-drawer').getByRole('button',{name:'Submit CAPA',exact:true}).click();const workflow=page.locator('[data-capa-draft="workflow-submit"]');await workflow.getByRole('button',{name:'Save',exact:true}).click();await workflow.waitFor({state:'detached'});assert.equal(await page.getByRole('button',{name:'Edit CAPA',exact:true}).count(),0);
    record=(await app.request(`/reports/${record.id}`)).body.data;assert.equal(record.status,'Open');assert.equal(record.nativeActions.length,3);
    await page.goto(app.origin+'/?login=admin&view=capa-actions');await page.locator(`[data-capa-id="${record.id}"]`).waitFor();assert.match(await page.locator(`[data-capa-id="${record.id}"]`).textContent(),/assignee \(proposed\)/);await page.screenshot({path:new URL(`tracking-${width}.png`,folder).pathname,fullPage:true});assert.deepEqual(errors,[]);await context.close();
  }
});
