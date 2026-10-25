import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,writeFileSync } from 'node:fs';
import { execFileSync,spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App,fields,isoFields,fillIsoFields,fillCapaBase,reviewCapa,showCapaField,saveCapaDraft } from './capaV2Fixture.js';
import { generateCapaPdf } from '../src/capa-v2/pdf.js';
const folder=new URL('../generated-artifacts/capa-field-correction/',import.meta.url);mkdirSync(folder,{recursive:true});
const extract=(bytes,name)=>{const path=new URL(name,folder);writeFileSync(path,bytes);return execFileSync('pdftotext',['-layout',path.pathname,'-'],{encoding:'utf8'});};
const snapshot=app=>JSON.stringify(app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'sessions' ORDER BY name").all().map(({name})=>[name,app.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
test('official ISO date cell uses only the shared identification date; saved title and separate occurrence date survive edit/restart',async t=>{
 const app=await capaV2App(t);
 let r=(await app.request('/reports',{method:'POST',body:{...fields,title:'Existing shared CAPA title',draft:true,reportFields:{...isoFields,identifiedBy:'LEGACY_IDENTIFIER_PERSON'}}})).body.data;
 assert.equal((await app.request('/reports',{method:'POST',body:{...fields,title:''}})).status,400,'existing required title validation remains');
 assert.equal((await app.request('/reports',{method:'POST',body:{...fields,reportFields:{...isoFields,identificationDate:''}}})).status,400,'identification date is required for final submission');
 assert.equal((await app.request('/reports',{method:'POST',body:{...fields,reportFields:{...isoFields,identificationDate:'31/02/2026'}}})).status,400);
 let result=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,title:r.title,version:r.version,reportFields:{...r.reportFields,identificationDate:'2026-10-23'}}});assert.equal(result.status,200);r=result.body.data;
 await app.stop();await app.startV2();r=(await app.request(`/reports/${r.id}`)).body.data;
 assert.equal(r.title,'Existing shared CAPA title');assert.equal(r.reportFields.identifiedBy,'LEGACY_IDENTIFIER_PERSON');assert.equal(r.reportFields.identificationDate,'2026-10-23');assert.equal(r.reportFields.occurrenceDate,'2026-10-20');
 const before=snapshot(app);const response=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(response.status,200);
 const text=extract(Buffer.from(await response.arrayBuffer()),'saved-draft.pdf');
 assert.match(text,/Event Title:\s+Existing shared CAPA title/);assert.match(text,/Problem Identified By:\s+23\/10\/2026/);assert.match(text,/Date of Occurrence:\s+20\/10\/2026/);assert.doesNotMatch(text,/LEGACY_IDENTIFIER_PERSON/);
 assert.equal(snapshot(app),before,'PDF reads preserve every business table');
 const submission=await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submit'}});assert.equal(submission.status,200);assert.equal(submission.body.data.status,'Open');
 assert.equal((await app.request('/reports')).body.data[0].title,'Existing shared CAPA title');
});
test('older reports without an identification date retain their saved legacy field without inventing a PDF date',async()=>{
 const report={capa_no:'CAPA-V2-000003',title:'Saved legacy title',description:'Legacy finding',department:'Operations',date_issued:'2026-10-22',root_cause:'Saved cause',status:'Open',reportFields:{identifiedBy:'LEGACY_NAME_ONLY',occurrenceDate:'2026-10-20'},history:[],nativeActions:[]};
 const before=JSON.stringify(report);const text=extract(await generateCapaPdf(report),'legacy-missing-date.pdf');
 assert.doesNotMatch(text,/Problem Identified By:\s+\d{2}\//);assert.match(text,/Date of Occurrence:\s+20\/10\/2026/);assert.match(text,/Event Title:\s+Saved legacy title/);assert.doesNotMatch(text,/LEGACY_NAME_ONLY/);assert.equal(JSON.stringify(report),before);
});
const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('Submit/Edit expose one CAPA title and one Identification Date picker; date changes reload while legacy metadata remains',{timeout:60000,skip:!executablePath},async t=>{
 const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 for(const width of [1440,390]){
  const draft=(await app.request('/reports',{method:'POST',body:{...fields,draft:true,reportFields:{...isoFields,identifiedBy:'Preserved legacy person'}}})).body.data;
  const context=await browser.newContext({locale:'en-GB',viewport:{width,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);const page=await context.newPage();
  const check=async form=>{
   assert.equal(await form.locator('[name="title"]').count(),1);assert.equal(await form.getByLabel('CAPA Title / Event Title *',{exact:true}).count(),1);assert.doesNotMatch(await form.textContent(),/Report Title \/ Event Title|Problem Identified By/);
   assert.equal(await form.locator('[name="reportFields.identifiedBy"]').count(),0);const identification=form.locator('[name="reportFields.identificationDate"]');assert.equal(await identification.count(),1);assert.equal(await identification.getAttribute('type'),'date');assert.equal(await identification.getAttribute('lang'),'en-GB');assert.equal(await form.locator('[name="reportFields.occurrenceDate"]').getAttribute('type'),'date');
  };
  await page.goto(app.origin+'/?login=admin&view=capa-submit');const create=page.locator('[data-capa-draft="create"]');await create.waitFor();await check(create);
  await fillCapaBase(create);
  await fillIsoFields(create);await showCapaField(create,'title');await create.locator('[name="title"]').fill('');await reviewCapa(create);await create.getByRole('button',{name:'Submit CAPA',exact:true}).click();assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,width===1440?1:3);
  await showCapaField(create,'title');await create.locator('[name="title"]').fill(`New shared title ${width}`);await reviewCapa(create);await create.getByRole('button',{name:'Submit CAPA',exact:true}).click();await page.getByRole('button',{name:'Download PDF',exact:true}).waitFor();
  await page.goto(app.origin+'/?login=admin&view=capa-register');await page.locator(`[data-capa-id="${draft.id}"]`).getByRole('button',{name:'View report',exact:true}).click();await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();const edit=page.locator('[data-capa-draft="edit"]');await check(edit);
  assert.equal(await edit.locator('[name="title"]').inputValue(),fields.title);await showCapaField(edit,'reportFields.identificationDate');await edit.locator('[name="reportFields.identificationDate"]').fill('2026-10-23');
  const identification=edit.locator('[name="reportFields.identificationDate"]');
  assert.equal(await identification.locator('..').locator('.native-capa-date-display').textContent(),'23/10/2026');
  await identification.click();await page.keyboard.press('ArrowRight');await page.keyboard.press('Enter');
  assert.equal(await identification.inputValue(),'2026-10-24','native calendar selection updates the shared date');
  assert.equal(await identification.locator('..').locator('.native-capa-date-display').textContent(),'24/10/2026');
  await identification.press('Delete');assert.equal(await identification.inputValue(),'');
  await identification.fill('2026-10-23');
  await page.screenshot({path:new URL(`edit-${width}.png`,folder).pathname,fullPage:true});await reviewCapa(edit);await saveCapaDraft(edit);await edit.waitFor({state:'detached'});
  await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();const reopened=page.locator('[data-capa-draft="edit"]');await check(reopened);assert.equal(await reopened.locator('[name="reportFields.identificationDate"]').inputValue(),'2026-10-23');
  const saved=(await app.request(`/reports/${draft.id}`)).body.data;assert.equal(saved.reportFields.identifiedBy,'Preserved legacy person');assert.equal(saved.title,fields.title);assert.equal(saved.reportFields.occurrenceDate,isoFields.occurrenceDate);
  await context.close();
 }
});
