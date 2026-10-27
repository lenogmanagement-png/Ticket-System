import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument } from 'pdf-lib';
import { capaV2App,fields,isoFields,fillCapaBase,fillIsoFields,reviewCapa } from './capaV2Fixture.js';
import { generateCapaReport,generateIsoFormProof } from '../src/capa-v2/pdf.js';
import { reportPdfDetails } from '../src/capa-v2/reviewDetails.js';

const notes={closureRemarks:'CLOSURE_ENTRY: Equipment isolated.\nFollow-up inspection scheduled.',comments:'COMMENTS_ENTRY: Retain inspection evidence.\nContact operations for access.'};
const snapshot=app=>JSON.stringify(['tickets','users','capa_v2_actions'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
async function pdfText(bytes){const doc=await getDocument({data:new Uint8Array(bytes)}).promise;try{return (await Promise.all(Array.from({length:doc.numPages},async(_,i)=>(await(await doc.getPage(i+1)).getTextContent()).items.map(item=>item.str).join(' ')))).join(' ');}finally{await doc.destroy();}}

test('optional closure notes persist, legacy clients preserve them, and existing permission/workflow rules remain enforced',async t=>{
 const app=await capaV2App(t);
 let response=await app.request('/reports',{method:'POST',body:{...fields,draft:true,reportFields:{...isoFields,...notes}}});assert.equal(response.status,201);let r=response.body.data;
 const oldId=r.id;assert.equal(r.status,'Draft');assert.equal(r.reviewDetails.approvedBy,'');assert.equal(r.reviewDetails.approvalDate,null);
 const before=snapshot(app);
 const edit=async(reportFields)=>{const result=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,version:r.version,reportFields}});assert.equal(result.status,200,JSON.stringify(result));r=result.body.data;};
 await edit({...isoFields,...notes,comments:notes.comments+' Edited.'});assert.equal(r.reportFields.comments,notes.comments+' Edited.');
 await edit(isoFields);assert.equal(r.reportFields.closureRemarks,notes.closureRemarks);assert.equal(r.reportFields.comments,notes.comments+' Edited.');
 await app.stop();await app.startV2();r=(await app.request(`/reports/${oldId}`)).body.data;assert.equal(r.reportFields.closureRemarks,notes.closureRemarks);
 const preview=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf?preview=1`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(preview.status,200);const text=await pdfText(await preview.arrayBuffer());assert.match(text,/CLOSURE_ENTRY/);assert.match(text,/COMMENTS_ENTRY/);
 for(const body of [{reportFields:{...isoFields,approvedBy:'Forged'}},{approvedBy:'Forged'},{reportFields:[]},{reportFields:false}]){const denied=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,version:r.version,...body}});assert.ok([400,403].includes(denied.status));}
 const unauthorized=await app.request(`/reports/${r.id}`,{actor:'admin',method:'PATCH',body:{...fields,version:r.version,reportFields:isoFields}});assert.equal(unauthorized.status,403);
 assert.equal(snapshot(app),before,'notes never change actions, users or ticketing records');
 await edit({...isoFields,closureRemarks:'',comments:''});assert.equal(r.reportFields.closureRemarks,'');assert.equal(r.reportFields.comments,'');
 await edit({...isoFields,...notes});
 // No proposed actions are needed for this fixture; original submission rules apply.
 response=await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submit'}});assert.equal(response.status,200,JSON.stringify(response));r=response.body.data;assert.equal(r.status,'Open');
 assert.equal(r.reviewDetails.approvedBy,'');assert.equal(r.issuedReports.length,0);
 assert.equal((await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,version:r.version,reportFields:notes}})).status,403,'submitted record editing stays restricted');
 const change=async(path,body,actor='admin',method='PATCH')=>{const result=await app.request(`/reports/${r.id}${path}`,{actor,method,body:{version:r.version,...body}});assert.equal(result.status,method==='POST'?201:200,JSON.stringify(result));r=result.body.data;};
 await change('/actions',{description:'Verify original action workflow',assignedTo:app.users.assignee.id,dueDate:fields.dueDate,actionType:'Corrective'},'admin','POST');
 await change(`/actions/${r.nativeActions[0].id}`,{status:'Completed',progress:100,note:'Verified',evidence:'https://evidence.example/closure'},'assignee');
 await change('/workflow',{action:'submitReview'},'owner');await change('/workflow',{action:'approve'},'reviewer');
 await change('/workflow',{action:'close',closureRemarks:'Independent closure verified'},'reviewer');
 await change('/workflow',{action:'reopen',note:'Follow-up verification'});
 assert.equal(r.status,'In Progress');assert.equal(r.reportFields.closureRemarks,notes.closureRemarks);assert.equal(r.reportFields.comments,notes.comments);
 assert.equal(r.permissions.edit,false,'reopening keeps the existing edit policy');assert.equal(r.reviewDetails.approvedBy,'');
 // An old record without the new keys remains readable and exportable.
 response=await app.request('/reports',{method:'POST',body:{...fields,draft:true,reportFields:isoFields}});assert.equal(response.status,201);assert.equal(response.body.data.reportFields.closureRemarks,'');assert.equal(response.body.data.reportFields.comments,'');
});

test('closure fields use existing Rev 0 boxes, blank approval identity, and safe continuation for long notes',async()=>{
 const master=readFileSync('templates/capa/CAPA Report Template.pdf');assert.deepEqual(await generateIsoFormProof(),master);
 const report={capa_no:'001',status:'Draft',...fields,date_issued:fields.dateIssued,root_cause:fields.rootCause,reportFields:{...isoFields,...notes},nativeActions:[],history:[]};
 const result=await generateCapaReport(report);assert.equal(result.proposed,false);assert.equal((await PDFDocument.load(result.bytes)).getPageCount(),2);
 const text=await pdfText(result.bytes);assert.match(text,/CLOSURE_ENTRY/);assert.match(text,/COMMENTS_ENTRY/);assert.equal(reportPdfDetails(report).approvedBy,'');assert.equal(reportPdfDetails(report).approval,null);
 const long='Detailed closure verification and retained evidence. '.repeat(100);
 const expanded=await generateCapaReport({...report,reportFields:{...isoFields,closureRemarks:long,comments:long}});assert.ok(expanded.proposed);assert.ok(expanded.pageCount>2);
 assert.equal(expanded.layout.filter(cell=>cell.field==='Closure Remarks:').flatMap(cell=>cell.lines).join(''),long);
 assert.equal(expanded.layout.filter(cell=>cell.field==='Approver Comments').flatMap(cell=>cell.lines).join(''),long);
 assert.deepEqual(await generateIsoFormProof(),master);
});

const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('six existing-style sections support closure draft recovery, review, editing and disabled KIV on desktop/mobile',{timeout:90000,skip:!executablePath},async t=>{
 const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 for(const width of [1440,390]){
  const context=await browser.newContext({viewport:{width,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));await page.goto(app.origin+'/?login=admin&view=capa-submit');
  const form=page.locator('[data-capa-draft="create"]');await form.waitFor();await fillCapaBase(form);await fillIsoFields(form);
  const nav=form.locator('.capa-step-navigation button');assert.equal(await nav.count(),6);assert.deepEqual(await nav.allTextContents(),['1. General Information','2. Problem Description','3. Summary & Root Cause','4. Action Management','5. Closure Information','6. Review & Submit']);
  await nav.nth(3).click();const actionStyle=await form.locator('[data-action-field="description"]').first().evaluate(input=>{const s=getComputedStyle(input);return [s.fontFamily,s.fontSize,s.fontWeight,s.color,s.backgroundColor,s.borderColor,s.borderRadius,s.padding];});
  await form.getByRole('button',{name:'Next Section',exact:true}).click();assert.equal(await form.locator('.native-capa-iso-section:visible legend').first().innerText(),'STEP 5 — CLOSURE INFORMATION');
  const closure=form.locator('[name="reportFields.closureRemarks"]'),comments=form.locator('[name="reportFields.comments"]');assert.equal(await closure.getAttribute('required'),null);assert.equal(await comments.getAttribute('required'),null);
  const closureStyle=await closure.evaluate(input=>{const s=getComputedStyle(input);return [s.fontFamily,s.fontSize,s.fontWeight,s.color,s.backgroundColor,s.borderColor,s.borderRadius,s.padding];});assert.deepEqual(closureStyle,actionStyle);
  for(const label of ['Approved By (KIV)','Date (KIV)']){const kiv=form.getByLabel(label,{exact:true});assert.equal(await kiv.isDisabled(),true);assert.equal(await kiv.inputValue(),'');assert.equal(await kiv.getAttribute('readonly'),'');}
  if(width>800){const approved=await form.getByLabel('Approved By (KIV)',{exact:true}).boundingBox(),date=await form.getByLabel('Date (KIV)',{exact:true}).boundingBox();assert.ok(Math.abs(approved.y-date.y)<1);assert.ok(date.x>approved.x);}
  await closure.fill(notes.closureRemarks);await comments.fill(notes.comments);await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/Draft \d+ saved/}).waitFor();
  await page.reload();await form.waitFor();await nav.nth(4).click();assert.equal(await closure.inputValue(),notes.closureRemarks);assert.equal(await comments.inputValue(),notes.comments);
  await comments.fill(notes.comments+' Updated.');await reviewCapa(form);const summary=form.locator('.capa-review-section').filter({has:page.getByRole('heading',{name:'Closure Information',exact:true})});assert.match(await summary.innerText(),/CLOSURE_ENTRY/);assert.match(await summary.innerText(),/COMMENTS_ENTRY[\s\S]*Updated/);
  await form.getByRole('button',{name:'Previous Section',exact:true}).click();assert.equal(await comments.inputValue(),notes.comments+' Updated.');
  await reviewCapa(form);await form.getByRole('button',{name:'Submit CAPA',exact:true}).click();await page.getByRole('button',{name:'Download PDF',exact:true}).waitFor();
  const r=(await app.request('/reports')).body.data.find(record=>record.reportFields.comments===notes.comments+' Updated.');assert.ok(r);assert.equal(r.status,'Open');assert.equal((await app.request(`/reports/${r.id}`)).body.data.reviewDetails.approvedBy,'');
  assert.deepEqual(errors,[]);await context.close();
 }
});
