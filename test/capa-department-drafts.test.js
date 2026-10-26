import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { PDFDocument, PDFArray } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { chromium } from 'playwright-core';
import { capaV2App, fields, isoFields, fillCapaBase, fillIsoFields, reviewCapa, showCapaField } from './capaV2Fixture.js';
import { generateCapaPdf, generateIsoFormProof, HEADER_DEPARTMENT_AREA } from '../src/capa-v2/pdf.js';
const affected='Operations; Engineering; Maintenance; HSE; Quality';
const longer='Quality, Health, Safety and Environmental Management';
const report=issuingDepartment=>({...fields,issuingDepartment,department:affected,capa_no:'CAPA-002',date_issued:fields.dateIssued,root_cause:fields.rootCause,reportFields:isoFields,nativeActions:[]});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function contents(bytes){const pdf=await getDocument({data:new Uint8Array(bytes)}).promise;try{return await Promise.all([1,2].map(async n=>(await (await pdf.getPage(n)).getTextContent()).items));}finally{await pdf.destroy();}}
const top=(item)=>841.68-item.transform[5];
test('controlled header uses issuing department only, measured two-line capacity, unchanged template and no false warnings',async()=>{
 const master=readFileSync(new URL('../templates/capa/CAPA Report Template.pdf',import.meta.url));assert.equal(hash(await generateIsoFormProof()),hash(master));
 for(const department of ['HSE',longer,'']){
  const bytes=await generateCapaPdf(report(department));const pages=await contents(bytes);
  for(const items of pages){
   const header=items.filter(item=>item.str.trim()&&top(item)>70.86&&top(item)<93.3&&item.transform[4]>269.48&&item.transform[4]<460.06);
   assert.equal(header.map(item=>item.str).join(' ').trim(),department);
   for(const item of header){assert.ok(item.transform[4]+item.width<=460.06);assert.equal(item.height,9);}
  }
  assert.equal(pages[0].filter(item=>top(item)>215&&top(item)<228&&item.transform[4]>=170).map(item=>item.str).join(' ').trim(),affected);
  const original=await PDFDocument.load(master),saved=await PDFDocument.load(bytes);
  for(let page=0;page<2;page++){
   const streams=p=>{const refs=p.node.Contents();return(refs instanceof PDFArray?refs.asArray():[refs]).map(ref=>Buffer.from(p.doc.context.lookup(ref).getContents()).toString('hex'));};
   for(const stream of streams(original.getPage(page)))assert.ok(streams(saved.getPage(page)).includes(stream));
  }
 }
 await assert.rejects(generateCapaPdf(report('Operations and Maintenance '.repeat(20))),/Header department \(issuing department\) exceeds/);
 assert.equal(HEADER_DEPARTMENT_AREA.height,21.24);
});
test('issuer account mapping is authoritative; long impacted departments and overflowing PDF fields save/recover independently',async t=>{
 const app=await capaV2App(t);app.db.prepare('UPDATE users SET department=? WHERE id=?').run('HSE',app.users.owner.id);
 let response=await app.request('/reports',{method:'POST',body:{...fields,department:affected,issuingDepartment:'Forged',draft:true}});assert.equal(response.status,201,JSON.stringify(response));let r=response.body.data;
 assert.equal(r.issuingDepartment,'HSE');assert.equal(r.department,affected);assert.equal(r.issuingDepartmentSource,'issuer_account');
 assert.equal((await app.request('/reports')).body.data[0].issuingDepartment,'HSE');
 const pdf=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(pdf.status,200);
 const many=affected+'; '+longer+'; Information Technology';assert.ok(many.length>100);
 response=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,department:many,description:'Original long information '.repeat(100),reportFields:isoFields,version:r.version}});assert.equal(response.status,200,JSON.stringify(response));r=response.body.data;
 assert.equal(r.department,many);assert.equal(r.description,'Original long information '.repeat(100).trim());
 const before=JSON.stringify(app.db.prepare('SELECT * FROM capa_v2_records').all());
 const blocked=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf?preview=1`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(blocked.status,400);assert.match((await blocked.json()).error,/Problem Description exceeds/);
 const final=await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submit'}});assert.equal(final.status,400);assert.equal(final.body.code,'CAPA_CONTINUATION_REQUIRED');assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM capa_v2_records').all()),before);
 await app.stop();await app.startV2();r=(await app.request(`/reports/${r.id}`)).body.data;assert.equal(r.department,many);
 response=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,department:affected,reportFields:isoFields,version:r.version}});assert.equal(response.status,200);r=response.body.data;
 app.db.prepare('UPDATE users SET department=? WHERE id=?').run(longer,app.users.owner.id);
 for(const suffix of ['/pdf','/pdf?preview=1'])assert.equal((await fetch(`${app.origin}/api/capa/reports/${r.id}${suffix}`,{headers:{Cookie:app.users.owner.cookie}})).status,200);
 app.db.prepare('UPDATE users SET department=? WHERE id=?').run('Operations and Maintenance '.repeat(20),app.users.owner.id);
 const overflowSave=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,department:affected,reportFields:isoFields,version:r.version}});assert.equal(overflowSave.status,200);r=overflowSave.body.data;
 const headerBlocked=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(headerBlocked.status,400);assert.match((await headerBlocked.json()).error,/Header department \(issuing department\) exceeds/);
 app.db.prepare('UPDATE users SET department=NULL WHERE id=?').run(app.users.owner.id);
 r=(await app.request(`/reports/${r.id}`)).body.data;assert.equal(r.issuingDepartment,'');assert.equal(r.issuingDepartmentSource,'missing');assert.equal(r.department,affected);
 const blank=await app.request('/reports',{method:'POST',body:{draft:true,capaNumber:'',reportFields:{}}});assert.equal(blank.status,201);assert.equal(blank.body.data.title,'');
});
test('browser saves and recovers full values, pauses failed autosaves, reports actual failure and previews/downloads/prints fitting data',{timeout:90000},async t=>{
 const app=await capaV2App(t);app.db.prepare('UPDATE users SET department=? WHERE id=?').run(longer,app.users.owner.id);
 const browser=await chromium.launch({executablePath:execFileSync('which',['chromium'],{encoding:'utf8'}).trim(),headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
 await context.addInitScript(()=>{window.print=()=>{window.__printCalled=true;};});
 const page=await context.newPage();await page.goto(app.origin+'/?login=admin&view=capa-submit');const form=page.locator('[data-capa-draft="create"]');await form.waitFor();
 assert.match(await form.locator('[data-capa-issuing-department]').innerText(),new RegExp(longer));
 await form.locator('[name="department"]').fill(affected+'; '+longer);
 let writes=0;const fail=route=>{writes++;return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({code:'CAPA_STORAGE_BUSY',error:'CAPA storage is busy. Retry the save.'})});};
 await page.route('**/api/capa/reports',async route=>route.request().method()==='POST'?fail(route):route.continue());
 await form.locator('.capa-draft-status').filter({hasText:/storage is busy/}).waitFor();assert.equal(writes,1);assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,0);
 await page.waitForTimeout(6000);assert.equal(writes,1,'failed autosave must stay paused on subsequent timer ticks');
 assert.doesNotMatch(await form.locator('.capa-draft-status').innerText(),/Draft .* saved\./);
 await page.unroute('**/api/capa/reports');await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/^Draft (?:CAPA-\d+)? saved\./}).waitFor();
 await page.reload();await form.waitFor();assert.equal(await form.locator('[name="department"]').inputValue(),affected+'; '+longer);
 await fillCapaBase(form,{...fields,department:affected});await fillIsoFields(form);
 await showCapaField(form,'description');const overflow='Complete preserved description '.repeat(100);await form.locator('[name="description"]').fill(overflow);
 await reviewCapa(form);await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/Draft CAPA-001 saved/}).waitFor();
 assert.equal(app.db.prepare('SELECT description FROM capa_v2_records').get().description,overflow.trim());
 await form.getByRole('button',{name:'Preview CAPA Report',exact:true}).click();await form.getByRole('alert').filter({hasText:/Problem Description exceeds/}).waitFor();assert.match(await form.locator('.capa-draft-status').innerText(),/saved/);
 await form.getByRole('button',{name:'Submit CAPA',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/saved\. Final submission blocked/}).waitFor();assert.equal(app.db.prepare('SELECT status FROM capa_v2_records').get().status,'Draft');
 await showCapaField(form,'description');await form.locator('[name="description"]').fill(fields.description);await reviewCapa(form);
 await form.getByRole('button',{name:'Preview CAPA Report',exact:true}).click();const preview=page.locator('.capa-pdf-preview');await preview.locator('canvas').first().waitFor();
 const download=page.waitForEvent('download');await preview.getByRole('button',{name:'Download PDF',exact:true}).click();const file=await download;assert.match(file.suggestedFilename(),/CAPA-001/);
 const path=join(app.root,'department-report.pdf');await file.saveAs(path);const pdfText=execFileSync('pdftotext',['-layout',path,'-'],{encoding:'utf8'});assert.match(pdfText,/Environmental[\s\S]*Management/);
 await preview.getByRole('button',{name:'Print PDF',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.capa-print-frame')?.contentWindow.__printCalled);assert.equal(await page.locator('.capa-print-frame').contentFrame().locator('img').count(),2);
});
