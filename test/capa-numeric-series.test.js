import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { capaV2App, fields, isoFields, fillCapaBase, fillIsoFields, reviewCapa } from './capaV2Fixture.js';
const folder='generated-artifacts/capa-numeric-series';mkdirSync(folder,{recursive:true});
const seedHistory=app=>['CAPA-001','CAPA-004','CAPA-005'].map((ref,index)=>{
 const id=app.db.prepare("INSERT INTO capa_v2_records(capa_no,title,description,capa_type,department,date_issued,due_date,root_cause,created_by,status) VALUES (?,'Historical','Preserved description','Corrective','Operations','2026-10-22','2026-11-22','Preserved cause',?,'Closed')").run(ref,app.users.owner.id).lastInsertRowid;
 app.db.prepare("INSERT INTO capa_v2_actions(capa_id,description,assigned_to,due_date) VALUES (?,'Preserved action',?,'2026-11-22')").run(id,app.users.assignee.id);
 app.db.prepare("INSERT INTO capa_v2_events(capa_id,actor_id,action,after_json) VALUES (?,?,'approve',?)").run(id,app.users.admin.id,JSON.stringify({approvedBy:'Historical Approver',approvalDate:'2026-10-22'}));
 app.db.prepare("INSERT INTO capa_v2_issued_reports(capa_id,record_version,issued_by,issued_at,issue_event,template_document,pdf_base64) VALUES (?,1,?,'2026-10-22','approve','Original retained issue',?)").run(id,app.users.admin.id,readFileSync('templates/capa/CAPA Report Template.pdf').toString('base64'));
 return id;
});
const historySnapshot=(app,ids)=>JSON.stringify(['capa_v2_records','capa_v2_actions','capa_v2_events','capa_v2_issued_reports'].map(table=>[table,app.db.prepare(`SELECT * FROM ${table} WHERE ${table==='capa_v2_records'?'id':'capa_id'} IN (${ids.map(()=>'?').join(',')}) ORDER BY rowid`).all(...ids)]));
test('new 001 beside historical CAPA-001; default suggestion, autosave, register, view and controlled PDF; all historical relationships preserved',{timeout:60000},async t=>{
 const app=await capaV2App(t),ids=seedHistory(app),before=historySnapshot(app,ids);
 assert.equal((await app.request('/next-number')).body.capaNo,'001');assert.equal((await app.request('/number-availability?number=001')).status,200);
 const browser=await chromium.launch({executablePath:execFileSync('which',['chromium'],{encoding:'utf8'}).trim(),headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);const page=await context.newPage();await page.goto(app.origin+'/?login=admin&view=capa-submit');const form=page.locator('[data-capa-draft="create"]'),input=form.locator('[name="capaNumber"]');await input.waitFor();
 assert.equal(await input.inputValue(),'001');assert.doesNotMatch(await form.locator('[data-capa-number]').innerText(),/CAPA-/);await input.focus();await input.blur();await form.getByText('Number available.',{exact:true}).waitFor();await page.screenshot({path:`${folder}/step1-1440.png`});
 await fillCapaBase(form);await fillIsoFields(form);await reviewCapa(form);
 await form.locator('.capa-draft-status').filter({hasText:/Draft 001 saved/}).waitFor();
 const record=app.db.prepare("SELECT * FROM capa_v2_records WHERE capa_no='001'").get();assert.ok(record);assert.ok(!ids.includes(record.id));assert.equal(record.status,'Draft');assert.equal((await app.request('/next-number')).body.capaNo,'002');
 await page.reload();await input.waitFor();assert.equal(await input.inputValue(),'001');assert.equal(await form.locator('[name="description"]').inputValue(),fields.description);
 await reviewCapa(form);await form.getByRole('button',{name:'Submit CAPA',exact:true}).click();await page.getByRole('button',{name:'Download PDF',exact:true}).waitFor();
 assert.equal((await app.request(`/reports/${record.id}`)).body.data.capaNo,'001');assert.equal((await app.request('/reports')).body.data.find(r=>r.id===record.id).capaNo,'001');
 const pdf=await fetch(`${app.origin}/api/capa/reports/${record.id}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(pdf.status,200);assert.match(pdf.headers.get('content-disposition'),/001_Report.pdf/);const bytes=Buffer.from(await pdf.arrayBuffer());writeFileSync(`${folder}/001_Report.pdf`,bytes);
 const doc=await getDocument({data:new Uint8Array(bytes)}).promise;try{assert.equal(doc.numPages,2);const items=(await(await doc.getPage(1)).getTextContent()).items;const cell=items.filter(i=>i.transform[4]>=355.78&&i.transform[4]<384&&841.68-i.transform[5]>=132&&841.68-i.transform[5]<159).map(i=>i.str).join(' ').trim();assert.equal(cell,'001');}finally{await doc.destroy();}
 await page.goto(app.origin+'/?login=admin&view=capa-register');const row=page.locator(`[data-capa-id="${record.id}"]`);await row.waitFor();assert.match(await row.innerText(),/^001\b/);await row.getByRole('button',{name:'View report',exact:true}).click();assert.equal(await page.locator('.capa-detail-reference').innerText(),'001');
 assert.equal(historySnapshot(app,ids),before,'records, actions, approvals, archived reports and audit rows remain byte identical');
 const duplicate=await app.request('/reports',{method:'POST',body:{...fields,capaNumber:'001'}});assert.equal(duplicate.status,409);assert.equal(duplicate.body.code,'CAPA_NUMBER_CONFLICT');assert.equal(historySnapshot(app,ids),before);
});
test('migration preserves a genuine existing numeric 001 and reports its conflict without any overwrite',async t=>{
 const app=await capaV2App(t),ids=seedHistory(app);
 const created=await app.request('/reports',{method:'POST',body:{...fields,capaNumber:'001',draft:true}});assert.equal(created.status,201);const rows=app.db.prepare('SELECT * FROM capa_v2_records ORDER BY id').all(),history=historySnapshot(app,ids);
 app.db.transaction(()=>app.db.exec(readFileSync('schema/capa-v2-manual-number-development.sql','utf8')))();assert.deepEqual(app.db.prepare('SELECT * FROM capa_v2_records ORDER BY id').all(),rows);assert.equal(historySnapshot(app,ids),history);
 assert.equal((await app.request('/number-availability?number=001')).status,409);assert.equal((await app.request('/next-number')).body.capaNo,'002');
 assert.throws(()=>app.db.prepare('UPDATE capa_v2_records SET capa_no=? WHERE id=?').run('004',ids[0]),/immutable/);
});
