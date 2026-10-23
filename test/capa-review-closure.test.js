import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync,writeFileSync } from 'node:fs';
import { execFileSync,spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App,fields,isoFields } from './capaV2Fixture.js';
import { reportDecisions } from '../src/capa-v2/reviewDetails.js';
import { generateCapaPdf } from '../src/capa-v2/pdf.js';

const folder=new URL('../generated-artifacts/capa-review-closure/',import.meta.url);mkdirSync(folder,{recursive:true});
const snapshot=app=>JSON.stringify(['capa_v2_records','capa_v2_actions','capa_v2_events','capa_v2_issued_reports','capa_v2_counter','tickets','ticket_attachments','users'].map(name=>[name,app.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
async function workflow(app,record,action,body={},actor='reviewer'){
  const result=await app.request(`/reports/${record.id}/workflow`,{actor,method:'PATCH',body:{version:record.version,action,...body}});assert.equal(result.status,200,JSON.stringify(result));return result.body.data;
}
async function pending(app,owner='owner'){
  const proposedActions=['Corrective','Preventive'].map(actionType=>({clientKey:randomUUID(),actionType,description:`Verify ${actionType.toLowerCase()} control`,proposedPersonnel:'assignee',dueDate:fields.dueDate}));
  let result=await app.request('/reports',{actor:owner,method:'POST',body:{...fields,reportFields:{...isoFields,preventiveRequired:'YES'},proposedActions}});assert.equal(result.status,201,JSON.stringify(result));let record=result.body.data;
  for(const proposal of [...record.nativeActions]){
    result=await app.request(`/reports/${record.id}/actions/${proposal.id}/assignment`,{actor:'admin',method:'PATCH',body:{version:record.version,description:proposal.description,assignedTo:app.users.assignee.id,dueDate:fields.dueDate,actionType:proposal.action_type}});assert.equal(result.status,200);record=result.body.data;
    result=await app.request(`/reports/${record.id}/actions/${proposal.id}`,{actor:'assignee',method:'PATCH',body:{version:record.version,status:'Completed',progress:100,note:'Completion verified',evidence:'https://evidence.example/verified'}});assert.equal(result.status,200);record=result.body.data;
  }
  return workflow(app,record,'submitReview',{},owner);
}
async function pdf(app,record,name,issuedVersion){
  const response=await fetch(`${app.origin}/api/capa/reports/${record.id}/${issuedVersion?`issued/${issuedVersion}/pdf`:'pdf'}`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(response.status,200);
  const bytes=Buffer.from(await response.arrayBuffer()),path=new URL(name,folder);writeFileSync(path,bytes);return {bytes,text:execFileSync('pdftotext',['-layout',path.pathname,'-'],{encoding:'utf8'})};
}

test('separate permanent review fields, authenticated name/date/timestamp, closure validation, audited amendments and immutable issues',async t=>{
  const app=await capaV2App(t);let record=await pending(app);assert.equal(record.reviewDetails.approvedBy,'');assert.equal(record.reviewDetails.approvalDate,null);assert.equal(record.reviewDetails.decision,'Pending review');
  let output=await pdf(app,record,'pending.pdf');assert.match(output.text,/Approval pending/);assert.doesNotMatch(output.text.split('Approved By and Date:')[1],/reviewer|APPROVAL_MARKER/);
  const beforeTime=Date.now();record=await workflow(app,record,'approve',{approverComments:'APPROVAL_MARKER — review accepted.\nSecond review paragraph.',closureRemarks:'Initial closure verification.'});
  const approval=record.history.find(event=>event.action==='approve'),review=JSON.parse(approval.after_json).review;
  assert.equal(review.actorName,'reviewer');assert.equal(review.actorId,app.users.reviewer.id);assert.equal(review.decision,'Approved');assert.equal(record.reviewDetails.approvedBy,'reviewer');assert.equal(record.reviewDetails.approvedById,app.users.reviewer.id);assert.equal(record.reviewDetails.approvalTimestamp,approval.created_at);assert.equal(record.reviewDetails.approvalDate,approval.created_at.slice(0,10).split('-').reverse().join('/'));
  assert.ok(Date.parse(approval.created_at.replace(' ','T')+'Z')>=beforeTime-1000);assert.ok(Date.parse(approval.created_at.replace(' ','T')+'Z')<=Date.now()+1000);
  const approvedBy=record.reviewDetails.approvedBy,approvalTimestamp=record.reviewDetails.approvalTimestamp;
  const issuedApproval=await pdf(app,record,'issued-approved.pdf',record.version);
  app.db.prepare('UPDATE users SET name=? WHERE id=?').run('Renamed Reviewer',app.users.reviewer.id); // disposable fixture only
  await app.stop();await app.startV2();record=(await app.request(`/reports/${record.id}`)).body.data;assert.equal(record.reviewDetails.approvedBy,approvedBy,'approver name is captured at the approval, not changed by a later account rename');
  let before=snapshot(app);let result=await app.request(`/reports/${record.id}/workflow`,{actor:'reviewer',method:'PATCH',body:{version:record.version,action:'close',closureRemarks:'   '}});assert.equal(result.status,400);assert.equal(snapshot(app),before);
  record=await workflow(app,record,'close',{closureRemarks:'CLOSURE_MARKER — all controls accepted.\nEquipment returned to service.',approverComments:'FINAL_COMMENTS_MARKER — independent review confirmed.'});assert.equal(record.status,'Closed');assert.equal(record.reviewDetails.approvedBy,approvedBy);assert.equal(record.reviewDetails.approvalTimestamp,approvalTimestamp);
  const closure=record.history.find(event=>event.action==='close');assert.match(JSON.parse(closure.after_json).review.closureRemarks,/CLOSURE_MARKER/);assert.match(JSON.parse(closure.after_json).review.approverComments,/FINAL_COMMENTS_MARKER/);
  const closeVersion=record.version,issuedClosed=await pdf(app,record,'issued-closed.pdf',closeVersion);before=snapshot(app);output=await pdf(app,record,'closed.pdf');assert.equal(snapshot(app),before);
  for(const marker of ['CLOSURE_MARKER','FINAL_COMMENTS_MARKER','reviewer',record.reviewDetails.approvalDate])assert.ok(output.text.includes(marker),marker);assert.doesNotMatch(output.text,/Renamed Reviewer/);
  const longRemarks='AMENDED_CLOSURE '+('All corrective and preventive controls have been reviewed. '.repeat(65))+' END_CLOSURE';
  const longComments='AMENDED_COMMENTS '+('Independent verification found the actions effective. '.repeat(65))+' END_COMMENTS';
  record=await workflow(app,record,'editReview',{closureRemarks:longRemarks,approverComments:longComments});assert.equal(record.status,'Closed');assert.equal(record.reviewDetails.approvalTimestamp,approvalTimestamp);assert.equal(record.issuedReports.length,2);assert.equal(record.history.at(-1).action,'editReview');
  output=await pdf(app,record,'closed-long-amendment.pdf');for(const marker of ['END_CLOSURE','END_COMMENTS'])assert.ok(output.text.includes(marker));
  assert.deepEqual((await pdf(app,record,'issued-closed-after-amendment.pdf',closeVersion)).bytes,issuedClosed.bytes);assert.deepEqual((await pdf(app,record,'issued-approved-after-amendment.pdf',approval.record_version||record.issuedReports[0].record_version)).bytes,issuedApproval.bytes);
  await app.stop();await app.startV2();record=(await app.request(`/reports/${record.id}`)).body.data;assert.equal(record.reviewDetails.closureRemarks,longRemarks);assert.equal(record.reviewDetails.approverComments,longComments);
  record=await workflow(app,record,'reopen',{note:'Verify follow-up effectiveness'});assert.equal(record.reviewDetails.approvedBy,'');assert.equal(record.reviewDetails.approvalTimestamp,'');assert.equal(record.reviewDetails.closureRemarks,'');output=await pdf(app,record,'reopened.pdf');assert.doesNotMatch(output.text,/AMENDED_CLOSURE|AMENDED_COMMENTS|reviewer/);
});

test('rejection comments are mandatory, review fields cannot be forged, and old approvals never populate pending review',async t=>{
  const app=await capaV2App(t);let record=await pending(app);const path=`/reports/${record.id}/workflow`;
  for(const body of [{action:'reject'},{action:'reject',approverComments:'   '},{action:'approve',approvedBy:'Forged name'},{action:'approve',approvalDate:'01/01/2000'},{action:'approve',approvalTimestamp:'2000-01-01 00:00:00'}]){const before=snapshot(app);const result=await app.request(path,{actor:'reviewer',method:'PATCH',body:{version:record.version,...body}});assert.equal(result.status,body.action==='reject'?400:403);assert.equal(snapshot(app),before);}
  for(const actor of ['owner','assignee','manager']){const before=snapshot(app);assert.ok([403,404].includes((await app.request(path,{actor,method:'PATCH',body:{version:record.version,action:'approve',approverComments:'Unauthorized review'}})).status));assert.equal(snapshot(app),before);}
  for(const protectedField of ['closureRemarks','approverComments','approvedBy','approvalDate','reviewDetails']){const before=snapshot(app);assert.equal((await app.request('/reports',{method:'POST',body:{...fields,[protectedField]:'Forged metadata'}})).status,403);assert.equal(snapshot(app),before);}
  record=await workflow(app,record,'reject',{approverComments:'REJECTION_MARKER — provide independent verification.'});assert.equal(record.status,'In Progress');assert.equal(record.reviewDetails.approvedBy,'');assert.equal(record.reviewDetails.approvalDate,null);assert.equal(record.reviewDetails.decisionBy,'reviewer');assert.match(record.reviewDetails.decision,/Rejected/);assert.match(record.history.at(-1).note,/REJECTION_MARKER/);
  const output=await pdf(app,record,'rejected.pdf');assert.match(output.text,/REJECTION_MARKER/);assert.match(output.text.split('Approved By and Date:')[1],/Not recorded/);
  record=await workflow(app,record,'submitReview',{},'owner');assert.equal(record.reviewDetails.approverComments,'');assert.equal(record.reviewDetails.approvedBy,'');assert.equal(record.reviewDetails.approvalTimestamp,'');
  const self=await pending(app,'admin');assert.equal((await app.request(`/reports/${self.id}/workflow`,{actor:'admin',method:'PATCH',body:{version:self.version,action:'approve'}})).status,403,'System Administrators still cannot approve their own report');
});

test('closure rechecks all mandatory actions and audit/archive failures cannot partially save a closure',async t=>{
  const app=await capaV2App(t);let record=await pending(app);record=await workflow(app,record,'approve');
  const path=`/reports/${record.id}/workflow`;const inserted=app.db.prepare('INSERT INTO capa_v2_actions(capa_id,description,assigned_to,due_date) VALUES (?,?,?,?)').run(record.id,'Unexpected incomplete mandatory control',app.users.assignee.id,fields.dueDate);
  let before=snapshot(app);assert.equal((await app.request(path,{actor:'reviewer',method:'PATCH',body:{version:record.version,action:'close',closureRemarks:'Must not close with incomplete actions'}})).status,400);assert.equal(snapshot(app),before);
  app.db.prepare("UPDATE capa_v2_actions SET status='Completed',progress=100,completion_note='Fixture accepted',evidence_exception='Fixture evidence verified' WHERE id=?").run(inserted.lastInsertRowid);
  app.db.exec("CREATE TRIGGER closure_audit_failure BEFORE INSERT ON capa_v2_events WHEN NEW.action='close' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");before=snapshot(app);
  assert.equal((await app.request(path,{actor:'reviewer',method:'PATCH',body:{version:record.version,action:'close',closureRemarks:'Must roll back with failed audit'}})).status,500);assert.equal(snapshot(app),before);app.db.exec('DROP TRIGGER closure_audit_failure');
  before=snapshot(app);assert.equal((await app.request(path,{actor:'reviewer',method:'PATCH',body:{version:record.version,action:'close',closureRemarks:'Unsupported PDF character 🧪'}})).status,500);assert.equal(snapshot(app),before,'failed PDF issue also rolls back status, version and review metadata');
  record=await workflow(app,record,'close',{closureRemarks:'Final verified closure'});assert.equal(record.status,'Closed');
  before=snapshot(app);assert.equal((await app.request(path,{method:'PATCH',body:{version:record.version,action:'editReview',closureRemarks:'Unauthorized correction'}})).status,403);assert.equal(snapshot(app),before);
});

test('legacy review notes remain readable and structured metadata does not invent missing approvals',async()=>{
  const report={capa_no:'CAPA-V2-000003',title:fields.title,description:fields.description,department:fields.department,date_issued:fields.dateIssued,root_cause:fields.rootCause,status:'Closed',reportFields:isoFields,nativeActions:[],history:[{id:1,action:'approve',actor_id:4,actor_name:'Historical Administrator',created_at:'2026-10-22 15:30:12',note:'Legacy approved comments'},{id:2,action:'close',actor_name:'Historical Closer',created_at:'2026-10-23 09:15:00',note:'Legacy closure remarks'}]};
  const review=reportDecisions(report);assert.equal(review.approvedBy,'Historical Administrator');assert.equal(review.approvalDate,'22/10/2026');assert.equal(review.closureRemarks,'Legacy closure remarks');assert.equal(review.approverComments,'Legacy approved comments');
  const path=new URL('legacy-closed.pdf',folder);writeFileSync(path,await generateCapaPdf(report));const text=execFileSync('pdftotext',['-layout',path.pathname,'-'],{encoding:'utf8'});assert.match(text,/Historical Administrator/);assert.match(text,/22\/10\/2026/);assert.match(text,/Legacy closure remarks/);
  const missing=reportDecisions({...report,history:[]});assert.equal(missing.approvedBy,'');assert.equal(missing.approvalDate,null);assert.equal(missing.approvalTimestamp,'');
  for(const status of ['Draft','Open','Pending Review']){const stale=reportDecisions({...report,status});assert.equal(stale.approvedBy,'');assert.equal(stale.approvalTimestamp,'');assert.equal(stale.closureRemarks,'');assert.equal(stale.approverComments,'');assert.equal(stale.decision,status==='Pending Review'?'Pending review':'Not recorded');}
});

const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('desktop/mobile Administrator review fields, rejection validation, closure remarks and saved Details',{timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  for(const width of [1440,390]){
    let record=await pending(app);const context=await browser.newContext({viewport:{width,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.reviewer.cookie.slice('connect.sid='.length),url:app.origin}]);const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.goto(app.origin+'/?login=admin&view=capa-register');await page.locator(`[data-capa-id="${record.id}"]`).getByRole('button',{name:'View report',exact:true}).click();
    await page.getByRole('button',{name:'Return for changes',exact:true}).click();let editor=page.locator('[data-capa-draft="workflow-reject"]');assert.equal(await editor.locator('[name="approverComments"]').getAttribute('required'),'');const version=record.version;await editor.getByRole('button',{name:'Save',exact:true}).click();assert.equal((await app.request(`/reports/${record.id}`)).body.data.version,version);
    await editor.locator('[name="approverComments"]').fill('Browser rejection comments');await editor.getByRole('button',{name:'Save',exact:true}).click();await editor.waitFor({state:'detached'});record=(await app.request(`/reports/${record.id}`)).body.data;assert.equal(record.status,'In Progress');assert.match(await page.locator('.native-capa-review-details').textContent(),/Browser rejection comments/);
    record=await workflow(app,record,'submitReview',{},'owner');await page.getByRole('button',{name:'Refresh CAPA',exact:true}).click();await page.getByRole('button',{name:'Approve CAPA',exact:true}).click();editor=page.locator('[data-capa-draft="workflow-approve"]');assert.equal(await editor.locator('[name="approvalDate"]').count(),0);assert.equal(await editor.locator('[name="approvedBy"]').count(),0);
    await editor.locator('[name="closureRemarks"]').fill('Browser staged closure remarks');await editor.locator('[name="approverComments"]').fill('Browser approval comments\nIndependent review complete.');await page.screenshot({path:new URL(`approval-${width}.png`,folder).pathname,fullPage:true});await editor.getByRole('button',{name:'Save',exact:true}).click();await editor.waitFor({state:'detached'});
    await page.getByRole('button',{name:'Close CAPA',exact:true}).click();editor=page.locator('[data-capa-draft="workflow-close"]');assert.equal(await editor.locator('[name="closureRemarks"]').inputValue(),'Browser staged closure remarks');assert.match(await editor.locator('[name="approverComments"]').inputValue(),/Browser approval comments/);
    await editor.locator('[name="closureRemarks"]').fill('');await editor.getByRole('button',{name:'Save',exact:true}).click();assert.equal((await app.request(`/reports/${record.id}`)).body.data.status,'Approved');await editor.locator('[name="closureRemarks"]').fill('Browser final closure remarks\nAll actions verified.');await editor.getByRole('button',{name:'Save',exact:true}).click();await editor.waitFor({state:'detached'});
    const details=page.locator('.native-capa-review-details');for(const marker of ['Browser final closure remarks','Browser approval comments','reviewer','Approved'])assert.ok((await details.textContent()).includes(marker));await page.screenshot({path:new URL(`closed-${width}.png`,folder).pathname,fullPage:true});
    await page.getByRole('button',{name:'Edit closure and approver comments',exact:true}).click();editor=page.locator('[data-capa-draft="workflow-editReview"]');assert.match(await editor.locator('[name="closureRemarks"]').inputValue(),/Browser final closure remarks/);await editor.locator('[name="approverComments"]').fill('Browser audited correction');await editor.getByRole('button',{name:'Save',exact:true}).click();await editor.waitFor({state:'detached'});assert.match(await details.textContent(),/Browser audited correction/);assert.deepEqual(errors,[]);await context.close();
  }
});
