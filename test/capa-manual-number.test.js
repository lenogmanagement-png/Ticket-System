import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { capaV2App, fields, isoFields } from './capaV2Fixture.js';
import { manualNumber } from '../src/capa-v2/numbering.js';
const create=(app,number,extra={})=>app.request('/reports',{method:'POST',body:{...fields,capaNumber:number,...extra}});
test('manual numbers normalize zeros and reject nonnumeric/zero input',()=>{
 for(const input of ['1','01','001','0001'])assert.equal(manualNumber(input),'001');
 assert.equal(manualNumber('1000'),'1000');
 for(const input of ['CAPA-001','-1','1.0','1e3',' 1','0','000',1,'1234567890'])assert.throws(()=>manualNumber(input));
});
test('manual numbering: conflicts, race, recovery, final lock, PDF and audit reference',async t=>{
 const app=await capaV2App(t);
 const first=await create(app,'001');assert.equal(first.status,201,JSON.stringify(first));const r=first.body.data;
 assert.equal(r.capaNo,'001');assert.equal(r.history[0].after_json.includes('001'),true);
 for(const n of ['1','01','0001']){const duplicate=await create(app,n);assert.equal(duplicate.status,409);assert.equal(duplicate.body.code,'CAPA_NUMBER_CONFLICT');}
 assert.equal((await app.request('/number-availability?number=001')).status,409);
 assert.equal((await app.request('/number-availability?number=002')).body.available,true);
 const races=await Promise.all([create(app,'002'),create(app,'0002')]);assert.deepEqual(races.map(r=>r.status).sort(),[201,409]);
 const missing=await create(app,undefined);assert.equal(missing.status,400);assert.equal(missing.body.code,'CAPA_NUMBER_REQUIRED');
 const key=randomUUID();let draft=await app.request('/reports',{method:'POST',key,body:{draft:true,capaNumber:'',reportFields:{}}});assert.equal(draft.status,201);draft=draft.body.data;assert.equal(draft.capaNo,'');
 assert.equal((await app.request(`/draft-recovery/${key}`)).body.data.id,draft.id);
 const unnumbered=await app.request(`/reports/${draft.id}/workflow`,{method:'PATCH',body:{version:draft.version,action:'submit'}});assert.equal(unnumbered.body.code,'CAPA_NUMBER_REQUIRED');
 let edit=await app.request(`/reports/${draft.id}`,{method:'PATCH',body:{...fields,capaNumber:'003',reportFields:isoFields,version:draft.version}});assert.equal(edit.status,200,JSON.stringify(edit));draft=edit.body.data;
 await app.stop();await app.startV2();draft=(await app.request(`/reports/${draft.id}`)).body.data;assert.equal(draft.capaNo,'003');
 const final=await app.request(`/reports/${draft.id}/workflow`,{method:'PATCH',body:{version:draft.version,action:'submit'}});assert.equal(final.status,200,JSON.stringify(final));
 const locked=await app.request(`/reports/${draft.id}`,{method:'PATCH',body:{...fields,capaNumber:'004',version:final.body.data.version}});assert.equal(locked.status,403);
 assert.throws(()=>app.db.prepare('UPDATE capa_v2_records SET capa_no=? WHERE id=?').run('CAPA-004',draft.id),/immutable/);
 assert.throws(()=>app.db.prepare('UPDATE capa_v2_records SET capa_no=? WHERE id=?').run('CAPA-000001',r.id));
 for(const suffix of ['/pdf?preview=1','/pdf']){
  const pdf=await fetch(`${app.origin}/api/capa/reports/${draft.id}${suffix}`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(pdf.status,200);
  assert.match(pdf.headers.get('content-disposition'),/003/);
  const path=join(app.root||'/tmp',`manual-${randomUUID()}.pdf`);writeFileSync(path,Buffer.from(await pdf.arrayBuffer()));
  const text=execFileSync('pdftotext',['-layout',path,'-'],{encoding:'utf8'});assert.match(text,/003/);assert.match(text,/Rev 0/);
 }
 assert.equal((await app.request('/reports?q=003')).body.data[0].capaNo,'003');
});
test('historical aliases stay separate from official numbers; database catches same-series bypasses',async t=>{
 const app=await capaV2App(t);
 const insert=app.db.prepare("INSERT INTO capa_v2_records(capa_no,title,description,capa_type,department,date_issued,due_date,created_by,status) VALUES (?,'Legacy','Legacy','Corrective','Operations','2026-10-22','2026-11-22',?,'Draft')");
 const legacy=insert.run('CAPA-V2-000001',app.users.owner.id).lastInsertRowid;
 assert.equal((await create(app,'001')).status,201);
 assert.throws(()=>insert.run('CAPA-001',app.users.owner.id),/UNIQUE/);
 assert.throws(()=>insert.run('0001',app.users.owner.id),/UNIQUE/);
 assert.equal((await app.request('/next-number')).body.capaNo,'002');
 assert.equal(app.db.prepare('SELECT capa_no FROM capa_v2_records WHERE id=?').get(legacy).capa_no,'CAPA-V2-000001');
 let old=(await app.request(`/reports/${legacy}`)).body.data;
 const edit=await app.request(`/reports/${legacy}`,{method:'PATCH',body:{...fields,capaNumber:'001',version:old.version}});assert.equal(edit.status,200);
 assert.equal(edit.body.data.capaNo,'CAPA-V2-000001');
 const original=app.db.prepare('SELECT * FROM capa_v2_records').all();
 app.db.exec(readFileSync(new URL('../schema/capa-v2-manual-number-development.sql',import.meta.url),'utf8'));
 assert.deepEqual(app.db.prepare('SELECT * FROM capa_v2_records').all(),original);
});
test('browser: compact numeric input, duplicate feedback, leading zeros, blank draft recovery and consistent PDF download',{timeout:60000},async t=>{
 const { chromium }=await import('playwright-core');
 const app=await capaV2App(t);
 assert.equal((await create(app,'001')).status,201);
 const browser=await chromium.launch({executablePath:execFileSync('which',['chromium'],{encoding:'utf8'}).trim(),headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
 const page=await context.newPage();await page.goto(app.origin+'/?login=admin&view=capa-submit');
 const form=page.locator('[data-capa-draft="create"]'),input=form.locator('[name="capaNumber"]');await input.waitFor();
 assert.equal(await input.inputValue(),'002');assert.equal(await input.getAttribute('placeholder'),'001');assert.doesNotMatch(await form.locator('[data-capa-number]').innerText(),/CAPA-/);
 assert.ok((await input.boundingBox()).width<200);
 await input.fill('001');await input.blur();await form.locator('[data-capa-number]').getByText(/already used/).waitFor();
 await input.fill('abc');await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.getByRole('alert').filter({hasText:/CAPA Number must contain/}).waitFor();
 await input.fill('');await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').getByText(/Draft .*saved/).waitFor();
 await page.reload();await input.waitFor();assert.equal(await input.inputValue(),'');
 await input.fill('2');await input.blur();assert.equal(await input.inputValue(),'002');await form.locator('[data-capa-number]').getByText('Number available.').waitFor();
 await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').getByText(/Draft 002 saved/).waitFor();
 assert.equal(await input.count(),1,'autosave must preserve the input');
 await page.reload();await input.waitFor();assert.equal(await input.inputValue(),'002');
 await form.getByRole('button',{name:'Preview CAPA Report',exact:true}).click();const preview=page.locator('.capa-pdf-preview');await preview.locator('canvas').first().waitFor();
 const download=page.waitForEvent('download');await preview.getByRole('button',{name:'Download PDF',exact:true}).click();assert.match((await download).suggestedFilename(),/002/);
});

test('final submission rechecks numeric-series collisions even if an external writer bypassed the normalized index',async t=>{
 const app=await capaV2App(t);
 const draft=await create(app,'007',{draft:true});assert.equal(draft.status,201);const r=draft.body.data;
 app.db.exec('DROP INDEX idx_capa_v2_number_key');
 app.db.prepare("INSERT INTO capa_v2_records(capa_no,title,description,capa_type,department,date_issued,due_date,created_by) VALUES('0007','Legacy','Legacy','Corrective','Operations','2026-10-22','2026-11-22',?)").run(app.users.owner.id);
 const result=await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submit'}});
 assert.equal(result.status,409);assert.equal(result.body.code,'CAPA_NUMBER_CONFLICT');
 assert.equal(app.db.prepare('SELECT status FROM capa_v2_records WHERE id=?').get(r.id).status,'Draft');
});
