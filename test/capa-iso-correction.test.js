import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync}from'node:fs';
import{spawnSync,execFileSync}from'node:child_process';
import{createHash}from'node:crypto';
import{chromium}from'playwright-core';
import{generateCapaPdf,generateIsoFormProof}from'../src/capa-v2/pdf.js';
import{capaV2App,fields,isoFields,fillIsoFields,fillCapaBase,reviewCapa,showCapaField}from'./capaV2Fixture.js';
const folder=new URL('../generated-artifacts/capa-iso-correction/',import.meta.url);mkdirSync(folder,{recursive:true});
const extract=(bytes,name)=>{const p=new URL(name,folder);writeFileSync(p,bytes);return execFileSync('pdftotext',['-layout',p.pathname,'-'],{encoding:'utf8'});};
const dataSnapshot=app=>JSON.stringify(['capa_v2_records','capa_v2_counter','capa_v2_events','capa_v2_report_details','tickets','ticket_attachments','ticket_comments','users'].map(t=>[t,app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
test('blank proof is byte-identical to the new supplied two-page Rev 0 master',async()=>{
 const proof=await generateIsoFormProof(),reference=readFileSync(new URL('../templates/capa/CAPA Report Template.pdf',import.meta.url));
 assert.deepEqual(proof,reference);const text=extract(proof,'blank-proof.pdf');assert.match(text,/Rev 0/);assert.equal(text.split('\f').filter(p=>p.trim()).length,2);assert.doesNotMatch(text,/NC closed|LENOG-OPN-DOC-10/);
});
test('incomplete drafts persist exact missing values, final submissions validate all initial ISO fields, locked records retain audit',{timeout:30000},async t=>{
 const app=await capaV2App(t);let result=await app.request('/reports',{method:'POST',body:{draft:true,reportFields:{}}});
 assert.equal(result.status,201,JSON.stringify(result));let r=result.body.data;assert.equal(r.title,'');assert.equal(r.description,'');assert.equal(r.dateIssued,'');assert.equal(r.due_date,'');
 await app.stop();await app.startV2();r=(await app.request(`/reports/${r.id}`)).body.data;assert.equal(r.title,'');
 let before=dataSnapshot(app);
 assert.equal((await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submit'}})).status,400);assert.equal(dataSnapshot(app),before);
 result=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,reportFields:{},version:r.version}});assert.equal(result.status,200);r=result.body.data;
 assert.equal((await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submit'}})).status,400);
 for(const missing of Object.keys(isoFields).filter(k=>k!=='identifiedBy')){const data={...isoFields,[missing]:''};assert.equal((await app.request('/reports',{method:'POST',body:{...fields,reportFields:data}})).status,400,missing);}
 before=dataSnapshot(app);
 assert.equal((await app.request('/reports',{method:'POST',body:{...fields,reportFields:{...isoFields,_draftInputs:fields}}})).status,400);assert.equal(dataSnapshot(app),before);
 result=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,reportFields:isoFields,version:r.version}});r=result.body.data;
 result=await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submit'}});assert.equal(result.status,200,JSON.stringify(result));r=result.body.data;assert.equal(r.status,'Open');
 assert.equal((await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,reportFields:isoFields,version:r.version}})).status,403);
 const row=app.db.prepare('SELECT fields_json FROM capa_v2_report_details WHERE capa_id=?').get(r.id);assert.ok(!JSON.parse(row.fields_json)._draftInputs);
});
test('controlled cells reject overflowing text and action counts without changing saved source data',async()=>{
 const report={capa_no:'CAPA-V2-000003',title:fields.title,description:'LONG_PROBLEM '+('Inspection control requires follow-up. '.repeat(130)),department:'Operations',date_issued:fields.dateIssued,root_cause:'Root one\nRoot two',status:'Open',reportFields:isoFields,nativeActions:[]};
 const before=JSON.stringify(report);await assert.rejects(generateCapaPdf(report),/approved continuation method/);assert.equal(JSON.stringify(report),before);
 await assert.rejects(generateCapaPdf({...report,description:fields.description,nativeActions:Array.from({length:6},()=>({action_type:'Corrective'}))}),/maximum five/);
});
const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('five guided steps and incomplete draft saves work on desktop and phone',{timeout:60000,skip:!executablePath},async t=>{
 const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 for(const width of [1440,390]){
  const context=await browser.newContext({viewport:{width,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?login=admin&view=capa-submit');const form=page.locator('[data-capa-draft="create"]');await form.waitFor();assert.equal(await form.locator('.capa-step-navigation button').count(),5);assert.equal(await form.locator('.native-capa-iso-section:visible').count(),1);
  await reviewCapa(form);await form.getByRole('button',{name:'Submit CAPA',exact:true}).click();assert.equal(await form.locator('.native-capa-iso-section').first().isVisible(),true);
  await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/Draft CAPA-\d+ saved/}).waitFor();
  await fillCapaBase(form);await fillIsoFields(form,{...isoFields,namesInvolved:'Person One\nPerson Two'});assert.equal(await form.locator('.native-capa-personnel-entry').count(),2);
  await reviewCapa(form);await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('button:not(:disabled)').filter({hasText:/^Save as Draft$/}).waitFor();await page.reload();await form.waitFor();assert.deepEqual(await form.locator('.native-capa-personnel-entry input').evaluateAll(inputs=>inputs.map(i=>i.value)),['Person One','Person Two']);
  await page.screenshot({path:new URL(`form-${width}.png`,folder).pathname,fullPage:true});assert.deepEqual(errors,[]);await context.close();
 }
});
