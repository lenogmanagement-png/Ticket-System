import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App, fields, fillIsoFields,fillCapaBase,reviewCapa,showCapaField } from './capaV2Fixture.js';
import { assertCapaV2Statement } from '../src/capa-v2/store.js';
const folder = new URL('../generated-artifacts/capa-official/',import.meta.url);mkdirSync(folder,{recursive:true});
const hash = value => createHash('sha256').update(value).digest('hex');
const info = {sourceOfProblem:'Internal equipment check',errorDetectedBy:'Inspection officer',namesInvolved:'Test Operator\nTest Supervisor',occurrenceDate:'2026-10-20',identifiedBy:'Inspection officer',identificationDate:'2026-10-21',eventType:'Internal process nonconformity',impact:'Inspection delayed',executiveSummary:'The routine check found an inspection gap. Equipment was isolated and follow-up actions assigned.',issueSummary:'Backup ownership was missing.',preventiveRequired:'NO'};
async function pdf(app,id,{preview=false,actor='owner',issued}={}) {
 const path=issued?`/issued/${issued}/pdf`:`/pdf${preview?'?preview=1':''}`;
 const response=await fetch(`${app.origin}/api/capa/reports/${id}${path}`,{headers:actor?{Cookie:app.users[actor].cookie}:{}});
 const bytes=Buffer.from(await response.arrayBuffer());return{response,bytes};
}
function extracted(bytes,name) {
 const file=new URL(name,folder);writeFileSync(file,bytes);
 return execFileSync('pdftotext',['-layout',file.pathname,'-'],{encoding:'utf8'});
}
async function change(app,record,suffix,body,actor='owner',method='PATCH') {
 const result=await app.request(`/reports/${record.id}${suffix}`,{actor,method,body:{...body,version:record.version}});
 assert.ok([200,201].includes(result.status),JSON.stringify(result));return result.body.data;
}
function snapshot(app) {
 return JSON.stringify(app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'sessions' ORDER BY name").all().map(({name})=>[name,app.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}
test('official fields persist through edit/restart, locked submission and protected admin data; legacy clients preserve metadata',async t=>{
 const app=await capaV2App(t);
 const config=(await app.request('/config')).body;assert.ok(config.officialReportFields.executiveSummary);
 let r=(await app.request('/reports',{method:'POST',body:{...fields,draft:true,reportFields:info}})).body.data;
 assert.deepEqual(r.reportFields,{...info,closureRemarks:'',comments:''});
 r=await change(app,r,'',{...fields,reportFields:{...info,impact:'Updated saved impact'}});
 assert.equal(r.reportFields.impact,'Updated saved impact');
 r=await change(app,r,'',{...fields,title:'Legacy client update'});assert.equal(r.reportFields.sourceOfProblem,info.sourceOfProblem);
 await app.stop();await app.startV2();
 r=(await app.request(`/reports/${r.id}`)).body.data;assert.equal(r.reportFields.impact,'Updated saved impact');
 const before=snapshot(app);
 for(const reportFields of [{...info,approvedBy:'Fake approval'},{...info,occurrenceDate:'2026-02-30'},{...info,executiveSummary:'x'.repeat(10001)}]) {
  assert.equal((await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,reportFields,version:r.version}})).status,400);
 }
 assert.equal(snapshot(app),before);
 r=await change(app,r,'/workflow',{action:'submit'});
 assert.equal((await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,reportFields:info,version:r.version}})).status,403);
 const output=await pdf(app,r.id,{preview:true});assert.equal(output.response.status,200);assert.match(output.response.headers.get('content-disposition'),/^inline/);
 const text=extracted(output.bytes,'optional-fields-open.pdf');
 for(const value of ['Rev 0','CORRECTIVE AND PREVENTIVE (CAPA) REPORT','Legacy client update','Updated saved impact',info.sourceOfProblem,info.namesInvolved.split('\n')[0]])assert.ok(text.includes(value),value);
 assert.doesNotMatch(text,/Wrong invoice|Yap Kah Lok|Darren Danise|Nur Shafikah|Memeherne|24 April 2026/);
});

test('official corrective/preventive tables update, long cells repeat headers, real approval/closure archive immutable PDFs', {timeout:120000},async t=>{
 const app=await capaV2App(t);
 let r=(await app.request('/reports',{method:'POST',body:{...fields,draft:true,reportFields:{...info,preventiveRequired:'NO'}}})).body.data;
 r=await change(app,r,'/workflow',{action:'submit'});
 for(let i=0;i<4;i++) r=await change(app,r,'/actions',{description:`Saved ${i<2?'corrective':'preventive'} action ${i+1}`,actionType:i<2?'Corrective':'Preventive',assignedTo:app.users.assignee.id,dueDate:fields.dueDate},'admin','POST');
 assert.deepEqual(r.nativeActions.map(a=>a.action_type),['Corrective','Corrective','Preventive','Preventive']);
 let out=await pdf(app,r.id),text=extracted(out.bytes,'multiple-action-open.pdf');
 assert.match(text,/Corrective Action/);assert.match(text,/Preventive Action/);assert.match(text,/Saved preventive action 3/);
 assert.equal(text.split('\f').filter(p=>p.trim()).length,2);
 for(const a of r.nativeActions)r=await change(app,r,`/actions/${a.id}`,{status:'Completed',progress:100,note:`Verified action ${a.id}`,evidence:`https://evidence.example/control/${a.id}`},'assignee');
 out=await pdf(app,r.id);text=extracted(out.bytes,'multiple-action-completed.pdf');assert.match(text,/Completed/);assert.match(text,/Saved preventive action 4/);assert.doesNotMatch(text,/Supporting Information|Verified action 4/);
 assert.equal(r.nativeActions[3].completion_note,'Verified action 4');assert.equal(r.nativeActions[3].evidence_url,'https://evidence.example/control/4');
 r=await change(app,r,'/workflow',{action:'submitReview'});
 assert.equal((await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'approve',note:'Employee cannot approve'}})).status,403);
 r=await change(app,r,'/workflow',{action:'approve',note:'Approved after independent verification'},'reviewer');
 const approvalVersion=r.version;
 r=await change(app,r,'/workflow',{action:'close',note:'All controls verified; equipment returned to service'},'reviewer');
 assert.equal(r.issuedReports.length,2);
 const closeVersion=r.version;
 out=await pdf(app,r.id);text=extracted(out.bytes,'official-closed-report.pdf');
 const approvalBlock=text.split('Approved By and Date:')[1];
 assert.match(approvalBlock,/reviewer/);assert.match(approvalBlock,/Approved after independent verification/);
 assert.match(text,/All controls verified; equipment returned to service/);
 const archived=await pdf(app,r.id,{issued:closeVersion});assert.equal(archived.response.status,200);
 const originalHash=hash(archived.bytes);const before=snapshot(app);
 for(const actor of [null,'outsider','manager'])for(const options of [{preview:true},{issued:approvalVersion},{issued:closeVersion}]) {
  const rejected=await pdf(app,r.id,{...options,actor});assert.equal(rejected.response.status,actor?404:401);assert.ok(!rejected.bytes.toString().startsWith('%PDF'));
 }
 for(const [method,path]of [['POST',`/reports/${r.id}/issued/${closeVersion}/pdf`],['DELETE',`/reports/${r.id}/issued/${closeVersion}/pdf`]])assert.ok((await app.request(path,{actor:'admin',method})).status>=400);
 assert.equal(snapshot(app),before,'preview/download must preserve every business table');
 r=await change(app,r,'/workflow',{action:'reopen',note:'Additional independent follow-up required'},'reviewer');
 out=await pdf(app,r.id);text=extracted(out.bytes,'official-reopened-report.pdf');
 assert.doesNotMatch(text.split('Approved By and Date:')[1],/reviewer/);
 assert.equal(hash((await pdf(app,r.id,{issued:closeVersion})).bytes),originalHash,'retained issued PDF must never change after reopen');
 for(const sql of ['UPDATE capa_v2_issued_reports SET pdf_base64 = ? WHERE capa_id = ?','DELETE FROM capa_v2_issued_reports WHERE capa_id = ?'])assert.throws(()=>assertCapaV2Statement(sql));
});

const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('official form fields save, restore, preview and download at desktop/mobile widths with intact button spacing',{timeout:90000,skip:!executablePath},async t=>{
 const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 for(const width of [1440,390]) {
  const context=await browser.newContext({viewport:{width,height:1000},acceptDownloads:true});
  await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?login=admin&view=capa-submit');
  const form=page.locator('[data-capa-draft="create"]');await form.waitFor();
  await fillCapaBase(form);
  await fillIsoFields(form,info);
  await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/Draft \d+ saved/}).waitFor();await page.goto(app.origin+'/?login=admin&view=capa-register');const newest=(await app.request('/reports')).body.data[0];await page.locator(`[data-capa-id="${newest.id}"]`).getByRole('button',{name:'View report',exact:true}).click();
  await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();
  const edit=page.locator('[data-capa-draft="edit"]');
  assert.equal(await edit.locator('[name="reportFields.sourceOfProblem"]').inputValue(),info.sourceOfProblem);
  await reviewCapa(edit);
  const save=await edit.locator('[type="submit"]').boundingBox(),cancel=await edit.locator('..').getByRole('button',{name:'Cancel editing',exact:true}).boundingBox();assert.ok(cancel.y-save.y-save.height>=11.9);
  const before=snapshot(app);
  await page.getByRole('button',{name:'PDF Preview',exact:true}).click();
  await page.locator('dialog[open] canvas').first().waitFor();
  await page.locator('.capa-pdf-preview [role="status"]').filter({hasText:/Zoom 100%/}).waitFor();
  const pixels=await page.locator('dialog canvas').first().evaluate(canvas=>{const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let ink=0;for(let i=0;i<data.length;i+=4)if(data[i]<80&&data[i+1]<80&&data[i+2]<80&&data[i+3]>0)ink++;return ink;});
  await page.screenshot({path:new URL(`preview-${width}.png`,folder).pathname,fullPage:true});
  // Raster ink scales with viewport area; the ISO master's finer original
  // strokes are antialiased at phone widths rather than solid black pixels.
  assert.ok(pixels>(width>700?500:200),`${width}px preview renders report text and table pixels: ${pixels}`);
  await page.getByRole('button',{name:'Close Preview',exact:true}).click();
  const event=page.waitForEvent('download');await page.getByRole('button',{name:'Download PDF',exact:true}).click();const file=await event;assert.equal(await file.failure(),null);
  const bytes=readFileSync(await file.path());const text=extracted(bytes,`browser-official-${width}.pdf`);assert.ok(text.includes(info.sourceOfProblem));
  assert.equal(snapshot(app),before);assert.deepEqual(errors,[]);await context.close();
 }
});

test('CAPA remains operational before additive report tables are available; legacy saved records still export',async t=>{
 const app=await capaV2App(t);
 const result=await app.request('/reports',{method:'POST',body:fields});assert.equal(result.status,201);const id=result.body.data.id;
 await app.stop();
 // Disposable fixture simulates the previously published schema, with its saved CAPA intact.
 app.db.exec('DROP TABLE capa_v2_issued_reports; DROP TABLE capa_v2_report_details; DROP TABLE capa_v2_action_types;');
 const before=snapshot(app);await app.startV2();
 assert.equal((await app.request('/config')).body.officialReportFields,null);
 assert.equal((await app.request(`/reports/${id}`)).status,200);
 const output=await pdf(app,id);assert.equal(output.response.status,200);
 assert.match(extracted(output.bytes,'legacy-schema-report.pdf'),/1. Problem Description/);
 assert.equal(snapshot(app),before);
});

test('saved CAPA-005 fixture renders three causes, hides blank entries and scrolls through both controlled PDF pages',{timeout:90000,skip:!executablePath},async t=>{
 const app=await capaV2App(t);
 for(let i=0;i<4;i++)assert.equal((await app.request('/reports',{method:'POST',body:{...fields,draft:true}})).status,201);
 const created=await app.request('/reports',{method:'POST',body:{...fields,draft:true,rootCause:'Missing checklist.\nNo owner.\nNo review.',reportFields:{...info,preventiveRequired:'YES'},proposedActions:Array.from({length:4},(_,i)=>({clientKey:randomUUID(),actionType:i<2?'Corrective':'Preventive',description:`Scroll verification ${i+1}`,proposedPersonnel:'assignee',dueDate:fields.dueDate}))}});assert.equal(created.status,201,JSON.stringify(created));
 assert.equal(created.body.data.id,5);
 let record=await change(app,created.body.data,'/workflow',{action:'submit'});
 for(const action of record.nativeActions)record=await change(app,record,`/actions/${action.id}/assignment`,{description:action.description,actionType:action.action_type,assignedTo:app.users.assignee.id,dueDate:fields.dueDate},'admin');
 const before=snapshot(app),master=readFileSync(new URL('../src/capa-v2/template/controlled-master.pdf',import.meta.url));
 const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 for(const width of [1440,390]){
  const context=await browser.newContext({viewport:{width,height:1000},acceptDownloads:true});
  await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
  // Simulate blank controlled-table slots in a response, keeping saved data intact.
  await page.route(`**/api/capa/reports/${record.id}`,async route=>{
   const response=await route.fetch(),body=await response.json();
   for(const action_type of ['Corrective','Preventive'])body.data.nativeActions.push({id:`empty-${action_type}`,action_type,description:'  ',assigned_name:'',proposed_personnel:'',due_date:'',status:'Pending',progress:0});
   await route.fulfill({response,json:body});
  });
  await page.goto(app.origin+'/?login=admin&view=capa-register');
  await page.locator(`[data-capa-id="${record.id}"]`).getByRole('button',{name:'View report',exact:true}).click();
  await page.locator('.native-capa-action').first().waitFor();
  assert.equal(await page.locator('.native-capa-action').count(),4);
  assert.equal(await page.locator('[data-action-id^="empty-"]').count(),0);
  const headings=await page.locator('.native-capa-action h4').allTextContents();assert.equal(headings.filter(x=>x.startsWith('Corrective')).length,2);assert.equal(headings.filter(x=>x.startsWith('Preventive')).length,2);
  await page.getByRole('button',{name:'PDF Preview',exact:true}).click();
  const preview=page.locator('.capa-pdf-preview'),scroller=preview.locator('.capa-pdf-pages');
  await preview.locator('[role="status"]').filter({hasText:/Zoom 100%/}).waitFor();
  await scroller.locator('canvas').first().waitFor();assert.equal(await scroller.locator('.capa-pdf-page').count(),2);
  const geometry=await scroller.evaluate(el=>({height:el.clientHeight,total:el.scrollHeight,pages:[...el.children].map(c=>({top:c.offsetTop,width:c.clientWidth,height:c.clientHeight}))}));
  assert.ok(geometry.total>geometry.height);assert.ok(geometry.pages[1].top>geometry.pages[0].top+100);assert.ok(Math.abs(geometry.pages[0].height/geometry.pages[0].width-Math.SQRT2)<.01);
  await scroller.hover();await page.mouse.wheel(0,geometry.total);
  await page.waitForFunction(()=>{const el=document.querySelector('.capa-pdf-pages'),canvas=el.children[1];return el.scrollTop>0&&canvas.getBoundingClientRect().top<el.getBoundingClientRect().bottom;});
  await preview.locator('span').filter({hasText:'Page 2 of 2'}).waitFor();
  await preview.getByRole('button',{name:'Zoom in',exact:true}).click();
  await preview.locator('[role="status"]').filter({hasText:/Zoom 125%/}).waitFor();
  await scroller.locator('canvas').first().waitFor();assert.equal(await scroller.locator('.capa-pdf-page').count(),2);assert.ok(await scroller.evaluate(el=>el.scrollTop>0));
  await preview.getByRole('button',{name:'Zoom out',exact:true}).click();await preview.locator('[role="status"]').filter({hasText:/Zoom 100%/}).waitFor();
  // Exercise print rendering without opening the OS print dialog.
  await page.evaluate(()=>{window.__printed=0;});
  // Each iframe has its own Window; install the stub immediately when attached.
  page.on('frameattached',frame=>{frame.evaluate(()=>{window.print=()=>window.top.__printed++;}).catch(()=>{});});
  await preview.getByRole('button',{name:'Print PDF',exact:true}).click();
  await preview.locator('[role="status"]').filter({hasText:'Print prepared from the previewed PDF.'}).waitFor();
  assert.equal(await page.locator('.capa-print-frame').evaluate(frame=>frame.contentDocument.images.length),2);await page.waitForFunction(()=>window.__printed===1);
  const downloading=page.waitForEvent('download');await preview.getByRole('button',{name:'Download PDF',exact:true}).click();const download=await downloading;
  assert.equal(await download.failure(),null);const text=extracted(readFileSync(await download.path()),`continuous-${width}.pdf`);for(let i=1;i<=4;i++)assert.ok(text.includes(`Scroll verification ${i}`));for(const cause of ['- Missing checklist.','- No owner.','- No review.'])assert.ok(text.includes(cause));
  await page.screenshot({path:new URL(`continuous-${width}.png`,folder).pathname});
  await preview.getByRole('button',{name:'Close Preview',exact:true}).click();await preview.waitFor({state:'detached'});
  assert.deepEqual(errors,[]);await context.close();
 }
 assert.equal(snapshot(app),before,'view, zoom, scrolling, printing and downloading preserve business data');
 assert.deepEqual(readFileSync(new URL('../src/capa-v2/template/controlled-master.pdf',import.meta.url)),master);
});

test('genuine root-cause overflow preserves saved draft text, edit permissions and subsequent PDF exports',async t=>{
 const app=await capaV2App(t),long='A detailed saved cause that genuinely exceeds the controlled cell. '.repeat(20);
 let r=(await app.request('/reports',{method:'POST',body:{...fields,draft:true,rootCause:long,reportFields:info}})).body.data;
 assert.ok(r.permissions.edit);assert.equal(r.rootCause,long.trim());
 const before=snapshot(app),rejected=await pdf(app,r.id,{preview:true});assert.equal(rejected.response.status,200);const fullText=extracted(rejected.bytes,'root-overflow-continued.pdf').replace(/\s+/g,' ');assert.ok(fullText.includes(long.trim()));assert.equal(snapshot(app),before);
 await app.stop();await app.startV2();
 r=(await app.request(`/reports/${r.id}`)).body.data;assert.equal(r.rootCause,long.trim());assert.ok(r.permissions.edit);
 const shorter='First cause.\nSecond cause.\nThird cause.';
 r=await change(app,r,'',{...fields,rootCause:shorter,reportFields:info});assert.equal(r.status,'Draft');assert.equal(r.rootCause,shorter);assert.ok(r.permissions.edit);
 const ready=snapshot(app);
 for(const preview of [true,false]){const output=await pdf(app,r.id,{preview});assert.equal(output.response.status,200);const text=extracted(output.bytes,`root-capacity-${preview?'preview':'download'}.pdf`);for(const line of shorter.split('\n'))assert.ok(text.includes(`- ${line}`));}
 assert.equal(snapshot(app),ready);
});
