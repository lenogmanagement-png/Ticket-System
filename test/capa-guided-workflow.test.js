import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { chromium } from 'playwright-core';
import { issueFixtureSession } from './fixtureSession.js';
import { capaV2App, fields, isoFields } from './capaV2Fixture.js';
import { generateCapaPdf, generateIsoFormProof } from '../src/capa-v2/pdf.js';
const folder=new URL('../generated-artifacts/capa-guided/',import.meta.url);mkdirSync(folder,{recursive:true});
const proposal=(actionType='Corrective',description='Verify control')=>({clientKey:randomUUID(),actionType,description,proposedPersonnel:'assignee',dueDate:fields.dueDate});
const snapshot=app=>JSON.stringify(['users','tickets','ticket_attachments','capa_v2_records','capa_v2_actions','capa_v2_events','capa_v2_issued_reports','capa_v2_counter'].map(table=>[table,app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function change(app,r,path,body,actor='owner',method='PATCH'){
 const response=await app.request(`/reports/${r.id}${path}`,{actor,method,body:{version:r.version,...body}});assert.equal(response.status,method==='POST'?201:200,JSON.stringify(response));return response.body.data;
}
async function getPdf(app,r,actor='owner',suffix='/pdf?preview=1'){
 const response=await fetch(`${app.origin}/api/capa/reports/${r.id}${suffix}`,{headers:actor?{Cookie:app.users[actor].cookie}:{}});return {response,bytes:Buffer.from(await response.arrayBuffer())};
}
test('supplied controlled master is untouched, two-page layout and static PDF art are retained; overflow never truncates',async()=>{
 const reference=readFileSync(new URL('../templates/capa/CAPA Report Template.pdf',import.meta.url));
 assert.equal(hash(await generateIsoFormProof()),hash(reference));
 const report={...fields,capa_no:'CAPA-V2-000001',date_issued:fields.dateIssued,root_cause:fields.rootCause,reportFields:{...isoFields,preventiveRequired:'YES'},status:'Open',nativeActions:Array.from({length:10},(_,i)=>({action_type:i<5?'Corrective':'Preventive',action_number:i%5+1,description:`Control ${i+1}`,assigned_name:'assignee',due_date:fields.dueDate,status:'Pending'}))};
 const bytes=await generateCapaPdf(report);writeFileSync(new URL('filled.pdf',folder),bytes);
 const doc=await PDFDocument.load(bytes);assert.equal(doc.getPageCount(),2);assert.deepEqual(doc.getPage(0).getSize(),{width:595.44,height:841.68});
 const text=execFileSync('pdftotext',['-layout',new URL('filled.pdf',folder).pathname,'-'],{encoding:'utf8'});assert.match(text,/Rev 0/);assert.match(text,/Control 5/);assert.match(text,/Control 10/);assert.match(text,/22\/10\/2026/);assert.match(text,/20\/10\/2026/);assert.doesNotMatch(text,/Approval pending|Not recorded|NC closed/);
 const bbox=execFileSync('pdftotext',['-bbox',new URL('filled.pdf',folder).pathname,'-'],{encoding:'utf8'});
 const words=[...bbox.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]+)<\/word>/g)].map(match=>({x:+match[1],top:+match[2],right:+match[3],bottom:+match[4],text:match[5]}));
 for(const[text,bottom]of [['Operations',227.12],['Inspector',238.22],['20/10/2026',281.12],['21/10/2026',292.22]]){const word=words.find(word=>word.text===text&&word.top>200&&word.top<300);assert.ok(word);assert.ok(word.bottom<bottom,`${text} crosses the original row border`);}
 await assert.rejects(generateCapaPdf({...report,description:'LONG '.repeat(500)}),/approved continuation method/i);
 await assert.rejects(generateCapaPdf({...report,nativeActions:[...report.nativeActions,{...report.nativeActions[0],action_number:6}]}),/maximum five/);
 await assert.rejects(generateCapaPdf({...report,reportFields:{...isoFields,executiveSummary:'LONG '.repeat(500)}}),/Executive Summary exceeds/);
 // Both pages of the original form must retain every dark pixel; only filled
 // blank space can differ. This catches white masks, shifted borders and logos.
 execFileSync('pdftoppm',['-r','100','-png',fileURLToPath(new URL('../templates/capa/CAPA Report Template.pdf',import.meta.url)),new URL('reference',folder).pathname]);
 execFileSync('pdftoppm',['-r','100','-png',new URL('filled.pdf',folder).pathname,new URL('filled',folder).pathname]);
 const results=[];
 for(let page=1;page<=2;page++){
  const original=execFileSync('convert',[new URL(`reference-${page}.png`,folder).pathname,'-colorspace','gray','-depth','8','gray:-']);
  const filled=execFileSync('convert',[new URL(`filled-${page}.png`,folder).pathname,'-colorspace','gray','-depth','8','gray:-']);
  assert.equal(original.length,filled.length);let lost=0;for(let i=0;i<original.length;i++)if(original[i]<100&&filled[i]>180)lost++;assert.equal(lost,0);results.push({page,lostOriginalDarkPixels:lost});
 }
 writeFileSync(new URL('visual-verification.json',folder),JSON.stringify(results,null,2));
});
test('draft retention, automatic overflow preview, scoped PDF, PIC updates, review and immutable final issues',async t=>{
 const app=await capaV2App(t);
 const originalUsers=JSON.stringify(app.db.prepare('SELECT * FROM users').all());
 let r=(await app.request('/reports',{method:'POST',body:{draft:true,reportFields:{},proposedActions:[proposal('Corrective','')]}})).body.data;assert.equal(r.status,'Draft');assert.equal(r.title,'');
 const originalId=r.id;
 await app.stop();await app.startV2();r=(await app.request(`/reports/${r.id}`)).body.data;assert.equal(r.id,originalId);assert.equal(r.nativeActions[0].description,'');
 r=await change(app,r,'',{...fields,dueDate:'',reportFields:{...isoFields,namesInvolved:'Person One\nPerson Two',preventiveRequired:'YES'},proposedActions:[{...proposal(),id:r.nativeActions[0].id,clientKey:r.nativeActions[0].proposal_key},proposal('Corrective','Second corrective action'),proposal('Preventive','Prevent recurrence')]});
 assert.equal(r.nativeActions.length,3);assert.equal(r.due_date,fields.dueDate);
 r=await change(app,r,'',{...fields,description:'Overflow '.repeat(600),reportFields:r.reportFields});
 let before=snapshot(app),response;const expanded=await getPdf(app,r);assert.equal(expanded.response.status,200);assert.equal(expanded.response.headers.get('X-CAPA-Document-Status'),'proposed-pending-document-control');assert.equal(snapshot(app),before);
 r=await change(app,r,'',{...fields,reportFields:r.reportFields});
 const preview=await getPdf(app,r);assert.equal(preview.response.status,200);assert.equal((await PDFDocument.load(preview.bytes)).getPageCount(),2);
 assert.equal((await getPdf(app,r,'outsider')).response.status,404);assert.equal((await getPdf(app,r,null)).response.status,401);
 r=await change(app,r,'/workflow',{action:'submit'});assert.equal(r.status,'Open');assert.equal(r.reviewDetails.approvedBy,'');
 assert.equal((await app.request(`/reports/${r.id}/actions/${r.nativeActions[0].id}`,{actor:'assignee',method:'PATCH',body:{version:r.version,status:'Completed',progress:100,note:'Spoof'}})).status,404);
 for(const a of [...r.nativeActions]){
  r=await change(app,r,`/actions/${a.id}/assignment`,{description:a.description,actionType:a.action_type,assignedTo:app.users.assignee.id,dueDate:fields.dueDate},'admin');
  before=snapshot(app);response=await app.request(`/reports/${r.id}/actions/${a.id}`,{actor:'owner',method:'PATCH',body:{version:r.version,status:'Completed',progress:100,note:'Forbidden',actualCompletionDate:'2026-10-24'}});assert.equal(response.status,403);assert.equal(snapshot(app),before);
  r=await change(app,r,`/actions/${a.id}`,{status:'Completed',progress:100,note:'Verified evidence',evidence:'https://evidence.example/control',actualCompletionDate:'2026-10-24'},'assignee');assert.equal(r.nativeActions.find(item=>item.id===a.id).actual_completion_date,'2026-10-24');
 }
 assert.equal(r.status,'In Progress');r=await change(app,r,'/workflow',{action:'submitReview'});
 assert.equal((await app.request(`/reports/${r.id}/workflow`,{actor:'owner',method:'PATCH',body:{version:r.version,action:'approve'}})).status,403);
 r=await change(app,r,'/workflow',{action:'approve',approverComments:'Independent review accepted'},'reviewer');const approvedVersion=r.version,approved=await getPdf(app,r,'owner',`/issued/${r.version}/pdf`);assert.equal(r.status,'Approved');
 r=await change(app,r,'/workflow',{action:'close',closureRemarks:'All actions verified',approverComments:'Final approval recorded'},'reviewer');assert.equal(r.status,'Closed');const closed=await getPdf(app,r);writeFileSync(new URL('closed.pdf',folder),closed.bytes);
 const text=execFileSync('pdftotext',['-layout',new URL('closed.pdf',folder).pathname,'-'],{encoding:'utf8'});for(const value of ['All actions verified','Final approval recorded','reviewer','Completed'])assert.ok(text.includes(value),value);
 assert.equal(r.issuedReports.length,2);assert.ok(r.history.some(e=>e.action==='update_action'));before=snapshot(app);await getPdf(app,r);assert.equal(snapshot(app),before);
 assert.equal(hash((await getPdf(app,r,'owner',`/issued/${approvedVersion}/pdf`)).bytes),hash(approved.bytes));
 assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM users').all()),originalUsers);assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);
});
const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('guided browser form, draft recovery, two-page preview, register drawer and centered action update preserve context', {timeout:120000,skip:!executablePath},async t=>{
 const app=await capaV2App(t),errors=[];
 const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
 await context.addInitScript(()=>{window.print=()=>{window.__printCalled=true;};});
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.goto(app.origin+'/?login=admin&view=capa-submit');const form=page.locator('[data-capa-draft="create"]');await form.waitFor();
 assert.equal(await form.locator('.native-capa-iso-section:visible').count(),1);assert.equal(await form.locator('[name="dueDate"]').count(),0);
 await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/Draft .*saved/}).waitFor();assert.equal(app.db.prepare('SELECT status FROM capa_v2_records').get().status,'Draft');
 await form.locator('[name="capaNumber"]').fill('001');
 for(const name of ['title','department','dateIssued'])await form.locator(`[name="${name}"]`).fill(fields[name]);await form.locator('[name="reportFields.sourceOfProblem"]').fill(isoFields.sourceOfProblem);
 await form.getByRole('button',{name:'Next Section',exact:true}).click();await form.locator('[name="description"]').fill(fields.description);
 for(const name of ['errorDetectedBy','occurrenceDate','identificationDate','eventType','impact'])await form.locator(`[name="reportFields.${name}"]`).fill(isoFields[name]);
 await form.locator('[name="personnel-0"]').fill('Person One');await form.getByRole('button',{name:'Add person',exact:true}).click();await form.locator('[name="personnel-1"]').fill('Person Two');
 await form.getByRole('button',{name:'Next Section',exact:true}).click();await form.locator('[name="rootCause"]').fill(fields.rootCause);for(const name of ['executiveSummary','issueSummary'])await form.locator(`[name="reportFields.${name}"]`).fill(isoFields[name]);
 await form.getByRole('button',{name:'Next Section',exact:true}).click();await form.getByRole('button',{name:'+ Add Corrective Action',exact:true}).click();await form.locator('[name="reportFields.preventiveRequired"][value="YES"]').check();
 for(const entry of await form.locator('.native-capa-proposed-action:visible').all())for(const[name,value]of Object.entries({description:'Verify control',proposedPersonnel:'assignee',dueDate:fields.dueDate}))await entry.locator(`[data-action-field="${name}"]`).fill(value);
 await form.locator('[name="reportFields.preventiveRequired"][value="NO"]').check();assert.equal(await form.locator('[data-action-type="Preventive"]').isVisible(),false);
 await form.getByRole('button',{name:'Next Section',exact:true}).click();await form.getByRole('button',{name:'Next Section',exact:true}).click();assert.match(await form.locator('.capa-review-summary').innerText(),/Person Two/);
 await form.getByRole('button',{name:'Preview CAPA Report',exact:true}).click();const preview=page.locator('.capa-pdf-preview');await preview.locator('canvas').first().waitFor();await preview.getByRole('button',{name:'Next page',exact:true}).click();await preview.getByRole('img',{name:'Report page 2 of 2',exact:true}).waitFor();await preview.getByRole('button',{name:'Zoom in',exact:true}).click();await preview.getByText(/Zoom 125%/).waitFor();
 await preview.getByRole('button',{name:'Print PDF',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.capa-print-frame')?.contentWindow.__printCalled);assert.equal(await page.locator('.capa-print-frame').contentFrame().locator('img').count(),2);
 const download=page.waitForEvent('download');await preview.getByRole('button',{name:'Download PDF',exact:true}).click();assert.match((await download).suggestedFilename(),/Report.pdf/);await preview.getByRole('button',{name:'Close Preview',exact:true}).click();
 await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('button:not(:disabled)').filter({hasText:/^Save as Draft$/}).waitFor();await page.reload();await form.waitFor();await form.locator('[name="title"]').waitFor({state:'attached'});assert.equal(await form.locator('[name="title"]').inputValue(),fields.title);
 await page.goto(app.origin+'/?login=admin&view=capa-register');await page.getByRole('button',{name:'View report',exact:true}).click();await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();const edit=page.locator('[data-capa-draft="edit"]');await edit.waitFor();await edit.getByRole('button',{name:'6. Review & Submit',exact:true}).click();await edit.getByRole('button',{name:'Submit CAPA',exact:true}).click();await edit.waitFor({state:'detached'});assert.equal(app.db.prepare('SELECT status FROM capa_v2_records').get().status,'Open');assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);
 await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();await page.getByRole('button',{name:'View report',exact:true}).click();const drawer=page.locator('.capa-report-drawer');await drawer.waitFor();assert.equal(await page.locator('.capa-table').count(),1);assert.match(await drawer.innerText(),/General Information|Person Two/);
 await page.screenshot({path:new URL('drawer-desktop.png',folder).pathname});await drawer.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();
 let r=(await app.request('/reports')).body.data[0];const a=r.nativeActions[0];r=await change(app,r,`/actions/${a.id}/assignment`,{description:a.description,assignedTo:app.users.owner.id,dueDate:fields.dueDate,actionType:'Corrective'},'admin');
 await page.getByRole('button',{name:'View report',exact:true}).click();await drawer.getByRole('button',{name:'Update Action',exact:true}).click();const modal=page.locator('.capa-action-dialog');await modal.waitFor();
 assert.equal(await drawer.isVisible(),true);await modal.locator('[name="status"]').selectOption('In Progress');await modal.locator('[name="progress"]').fill('50');await modal.locator('[name="note"]').fill('Browser progress');
 await page.screenshot({path:new URL('action-modal-desktop.png',folder).pathname});
 const requests=[];page.on('request',request=>requests.push(request.url()));
 await modal.getByRole('button',{name:'Save Update',exact:true}).click();await modal.waitFor({state:'detached'});assert.match(await drawer.locator(`[data-action-id="${a.id}"]`).innerText(),/In Progress/);assert.equal(requests.filter(url=>url.includes('/api/capa/reports?')).length,0);
 await drawer.getByRole('button',{name:'Update Action',exact:true}).click();await modal.locator('[name="note"]').fill('Unsaved note');let prompted=false;page.once('dialog',async d=>{prompted=true;await d.dismiss();});await modal.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(prompted,true);assert.equal(await modal.isVisible(),true);
 for(const session of app.db.prepare('SELECT sid,data FROM sessions').all())if(JSON.parse(session.data).userId===app.users.owner.id)app.db.prepare('UPDATE sessions SET expires=? WHERE sid=?').run(Date.now()-1,session.sid);
 assert.equal(await page.evaluate(()=>refreshSessionRole()),false);assert.equal(await modal.evaluate(e=>e.open),false);assert.equal(await page.locator('.session-notice').isVisible(),true);assert.equal(await modal.locator('[name="note"]').inputValue(),'Unsaved note');
 await context.addCookies([{name:'connect.sid',value:app.users.outsider.cookie.slice('connect.sid='.length),url:app.origin}]);assert.equal(await page.evaluate(()=>refreshSessionRole()),false);assert.equal(await modal.isVisible(),false);
 const renewed=issueFixtureSession(app.db,app.users.owner.id,app.secret);await context.addCookies([{name:'connect.sid',value:renewed.slice('connect.sid='.length),url:app.origin}]);assert.equal(await page.evaluate(()=>refreshSessionRole()),true);await modal.waitFor();assert.equal(await modal.locator('[name="note"]').inputValue(),'Unsaved note');
 page.once('dialog',d=>d.accept());await modal.getByRole('button',{name:'Cancel',exact:true}).click();
 await page.setViewportSize({width:390,height:844});await page.screenshot({path:new URL('drawer-mobile.png',folder).pathname});assert.ok(await drawer.evaluate(e=>e.getBoundingClientRect().width)<=390);
 assert.deepEqual(errors,[]);
});
