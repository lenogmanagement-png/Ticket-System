import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync}from'node:fs';
import{spawnSync,execFileSync}from'node:child_process';
import{createHash}from'node:crypto';
import{chromium}from'playwright-core';
import{generateCapaPdf,generateIsoFormProof}from'../src/capa-v2/pdf.js';
import{capaV2App,fields,isoFields,fillIsoFields}from'./capaV2Fixture.js';
const folder=new URL('../generated-artifacts/capa-iso-correction/',import.meta.url);mkdirSync(folder,{recursive:true});
const extract=(bytes,name)=>{const p=new URL(name,folder);writeFileSync(p,bytes);return execFileSync('pdftotext',['-layout',p.pathname,'-'],{encoding:'utf8'});};
const dataSnapshot=app=>JSON.stringify(['capa_v2_records','capa_v2_counter','capa_v2_events','capa_v2_report_details','tickets','ticket_attachments','ticket_comments','users'].map(t=>[t,app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
test('measured ISO blank proof preserves the supplied master at print scale and its blank document controls',{timeout:30000},async()=>{
 const proof=await generateIsoFormProof();const text=extract(proof,'blank-proof.pdf');
 assert.match(text,/LENOG SDN BHD/);assert.match(text,/202201045674/);assert.doesNotMatch(text,/NC closed|Rev 0|LENOG-OPN-DOC-10/);
 const reference='capa-report-templates/LENOG-ISO-OPN-F06-012 CAPA Report ref.pdf';
 execFileSync('pdftoppm',['-r','120','-png',reference,new URL('reference',folder).pathname]);
 execFileSync('pdftoppm',['-r','120','-png',new URL('blank-proof.pdf',folder).pathname,new URL('proof',folder).pathname]);
 const compared=spawnSync('compare',['-metric','AE',new URL('reference-1.png',folder).pathname,new URL('proof-1.png',folder).pathname,new URL('difference.png',folder).pathname],{encoding:'utf8'});
 assert.ok([0,1].includes(compared.status),compared.stderr);
 const fraction=Number(compared.stderr.match(/\(([\d.e-]+)\)/)?.[1]);assert.ok(fraction<.001,`Raster difference ${fraction}`);
 execFileSync('montage',['-font','/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',new URL('reference-1.png',folder).pathname,new URL('proof-1.png',folder).pathname,'-tile','2x1','-geometry','+12+0',new URL('side-by-side.png',folder).pathname]);
 const provenance=JSON.parse(readFileSync(new URL('../src/capa-v2/template/provenance.json',import.meta.url)));
 assert.equal(createHash('sha256').update(readFileSync(reference)).digest('hex'),provenance.sha256);
 writeFileSync(new URL('visual-comparison.json',folder),JSON.stringify({referencePages:1,pageSize:[595.44,841.68],dpi:120,differingPixelFraction:fraction,matchingPixelPercentage:(1-fraction)*100,intentionalDifferences:['Removed sample NC closed assertion','Dynamic page counter, original position','Border endpoints at exact measured cell boundaries'],documentControlValues:'Blank in supplied master; preserved blank'},null,2));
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
test('ISO cells expand in section order with readable original-size text and repeat action headers',{timeout:30000},async()=>{
 const report={capa_no:'CAPA-V2-000003',title:'ISO mapping verification',description:'LONG_PROBLEM '+('Inspection control requires follow-up. '.repeat(130))+' END_PROBLEM',department:'Operations',date_issued:fields.dateIssued,due_date:fields.dueDate,capa_type:'Corrective',root_cause:'Root one\nRoot two',status:'Open',creator_name:'Test Employee',reportFields:{...isoFields,namesInvolved:'Test Employee',executiveSummary:'UNIQUE_EXECUTIVE',issueSummary:'UNIQUE_ISSUE'},nativeActions:Array.from({length:6},(_,i)=>({id:i+1,action_type:i<3?'Corrective':'Preventive',description:i===3?'LONG_ACTION '+('Preventive control check. '.repeat(150))+' END_ACTION':`Mapped action ${i+1}`,assigned_name:'Assigned person',due_date:fields.dueDate,status:'Pending',progress:0})),history:[],comments:[]};
 const text=extract(await generateCapaPdf(report),'expanded-iso.pdf');
 for(const marker of ['END_PROBLEM','END_ACTION','Root one','Root two','Mapped action 6','UNIQUE_EXECUTIVE','UNIQUE_ISSUE'])assert.ok(text.includes(marker),marker);
 assert.ok(text.indexOf('END_PROBLEM')<text.indexOf('2. Executive Summary'));assert.ok(text.indexOf('UNIQUE_ISSUE')<text.indexOf('4. Action Summary'));
 const pages=text.split('\f').filter(x=>x.trim());assert.ok(pages.length>=3);assert.doesNotMatch(text,/Supporting Information/);for(const[i,p]of pages.entries()){assert.ok(p.includes(`Page ${i+1} of ${pages.length}`));assert.ok(p.includes('LENOG SDN BHD'));}
 assert.ok(text.split('Corrective Action').length>1);assert.ok(text.split('Preventive Action').length>2);
 const bbox=execFileSync('pdftotext',['-bbox',new URL('expanded-iso.pdf',folder).pathname,'-'],{encoding:'utf8'});
 for(const match of bbox.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)"/g))assert.ok(+match[1]>=65&&+match[3]<=560&&+match[2]>=8&&+match[4]<=767,match[0]);
 execFileSync('pdftoppm',['-f','1','-l','2','-r','120','-png',new URL('expanded-iso.pdf',folder).pathname,new URL('expanded',folder).pathname]);
});
const executablePath=process.env.CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('A–E sections are visible, repeated personnel and incomplete draft save work on desktop and phone',{timeout:60000,skip:!executablePath},async t=>{
 const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 for(const width of [1440,390]){
  const context=await browser.newContext({viewport:{width,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?login=admin&view=capa-submit');const form=page.locator('[data-capa-draft="create"]');await form.waitFor();
  for(const letter of ['A','B','C','D','E'])assert.ok(await form.getByText(new RegExp(`SECTION ${letter} —`)).isVisible());
  assert.equal(await form.locator('details').count(),0);assert.equal(await form.locator('[name="reportFields.errorDetectedBy"]').inputValue(),'owner');
  await form.getByRole('button',{name:'Save CAPA',exact:true}).click();assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,width===1440?0:1);
  await form.getByRole('checkbox').check();await form.getByRole('button',{name:'Save CAPA',exact:true}).click();await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();
  const edit=page.locator('[data-capa-draft="edit"]');assert.equal(await edit.locator('[name="title"]').inputValue(),'');
  for(const[name,value]of Object.entries(fields))if(name==='capaType')await edit.locator(`[name="${name}"]`).selectOption(value);else await edit.locator(`[name="${name}"]`).fill(value);
  await fillIsoFields(edit,{...isoFields,namesInvolved:'Person One\nPerson Two'});assert.equal(await edit.locator('.native-capa-personnel-entry').count(),2);
  await edit.getByRole('button',{name:'Save',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('[data-capa-draft="edit"]'));
  await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();assert.deepEqual(await page.locator('[data-capa-draft="edit"] .native-capa-personnel-entry input').evaluateAll(inputs=>inputs.map(i=>i.value)),['Person One','Person Two']);
  await page.screenshot({path:new URL(`form-${width}.png`,folder).pathname,fullPage:true});assert.deepEqual(errors,[]);await context.close();
 }
});
