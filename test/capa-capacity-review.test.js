import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, PDFArray } from 'pdf-lib';
import { officialPdfFonts } from '../src/capa-v2/pdfFonts.js';
import { generateCapaPdf, generateIsoFormProof } from '../src/capa-v2/pdf.js';
import { capaV2App, fields, isoFields, reviewCapa } from './capaV2Fixture.js';
const artifact='generated-artifacts/capa-capacity-review';
mkdirSync(artifact,{recursive:true});
const description='1. Check valve.\n2. Record result.\n\n3. Close item.';
const report={capa_no:'CAPA-001',description,reportFields:{...isoFields,executiveSummary:'SUMMARY-ONLY',issueSummary:'ISSUE-ONLY',impact:'IMPACT-ONLY'},root_cause:'CAUSE-ONLY',nativeActions:[]};
async function items(bytes){const pdf=await getDocument({data:new Uint8Array(bytes)}).promise;try{return await Promise.all([1,2].map(async n=>(await(await pdf.getPage(n)).getTextContent()).items));}finally{await pdf.destroy();}}
test('actual glyph bounds fit original description cell, preserve paragraphs and isolate all field mappings',async()=>{
 const master=readFileSync('templates/capa/CAPA Report Template.pdf');assert.deepEqual(await generateIsoFormProof(),master);
 await generateCapaPdf({...report,description:'1. Inspect valve.\n2. Record result.\n3. Assign owner.\n4. Close item.'});
 const bytes=await generateCapaPdf(report);writeFileSync(`${artifact}/capacity-proof.pdf`,bytes);
 const pages=await items(bytes),body=pages[0].filter(i=>i.str.trim()&&i.transform[4]>=77.4&&841.68-i.transform[5]>180.38&&841.68-i.transform[5]<216.02);
 assert.deepEqual(body.map(i=>i.str),description.split('\n').filter(Boolean));
 for(const item of body){const face=officialPdfFonts.body.face,{glyphs,positions}=face.layout(item.str),scale=9/face.unitsPerEm;const above=Math.max(...glyphs.map((g,i)=>(g.bbox.maxY+positions[i].yOffset)*scale));const below=Math.max(...glyphs.map((g,i)=>-(g.bbox.minY+positions[i].yOffset)*scale));const baseline=841.68-item.transform[5];assert.ok(baseline-above>=180.98-.001);assert.ok(baseline+below<=215.42+.001);assert.ok(item.transform[4]+item.width<=526.4+.01);assert.equal(item.height,9);}
 assert.ok(body[2].transform[5]<body[1].transform[5]-15,'blank paragraph retained');
 for(const marker of ['SUMMARY-ONLY','ISSUE-ONLY','CAUSE-ONLY','IMPACT-ONLY'])assert.equal(pages.flat().filter(i=>i.str.includes(marker)).length,1);
 const original=await PDFDocument.load(master),saved=await PDFDocument.load(bytes);
 for(let n=0;n<2;n++){const streams=p=>{const c=p.node.Contents();return(c instanceof PDFArray?c.asArray():[c]).map(r=>Buffer.from(p.doc.context.lookup(r).getContents()).toString('hex'));};for(const stream of streams(original.getPage(n)))assert.ok(streams(saved.getPage(n)).includes(stream));}
 await assert.rejects(generateCapaPdf({...report,description:'1. An actual observation with descenders.\n'.repeat(12)}),e=>e.code==='CAPA_CONTINUATION_REQUIRED'&&/Problem Description exceeds/.test(e.message)&&/wrapped lines.*34.4 pt height/.test(e.message));
 const wrapped='Wide observation repeated with details and identifiers. '.repeat(20);await assert.rejects(generateCapaPdf({...report,description:wrapped}),/Problem Description exceeds/);
});
test('isolated Development review shows separate numbered actions and full-width narratives; saved rows map to PDF tables',{timeout:60000},async t=>{
 const app=await capaV2App(t);
 const proposals=[['Corrective','Inspect control','Inspector A','2026-11-01'],['Corrective','Record results','Inspector B','2026-11-02'],['Preventive','Revise checklist','Inspector C','2026-11-03']].map(([actionType,description,proposedPersonnel,dueDate],i)=>({clientKey:`isolated-action-key-${i}`,actionType,description,proposedPersonnel,dueDate}));
 const created=await app.request('/reports',{method:'POST',body:{...fields,description,reportFields:{...isoFields,preventiveRequired:'YES'},draft:true,proposedActions:proposals}});assert.equal(created.status,201,JSON.stringify(created));const r=created.body.data;
 const browser=await chromium.launch({executablePath:execFileSync('which',['chromium'],{encoding:'utf8'}).trim(),headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
 const page=await context.newPage();await page.goto(app.origin+'/?login=admin&view=capa-register');await page.locator(`[data-capa-id="${r.id}"]`).getByRole('button',{name:'View report',exact:true}).click();await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();const form=page.locator('[data-capa-draft="edit"]');await reviewCapa(form);
 assert.equal(await form.locator('.capa-step-navigation button').count(),6);assert.equal(await form.locator('.capa-review-section').count(),5);assert.equal(await form.locator('.capa-review-action').count(),3);
 assert.equal(await form.locator('.capa-review-wide dd').filter({hasText:'1. Check valve.'}).innerText(),description);
 for(const [i,action]of proposals.entries()){const card=form.locator('.capa-review-action').nth(i);assert.match(await card.innerText(),new RegExp(`${action.actionType} Action ${i===2?1:i+1}`));assert.ok((await card.innerText()).includes(action.proposedPersonnel));assert.ok((await card.innerText()).includes('Proposed'));}
 for(const width of [1440,390]){await page.setViewportSize({width,height:1000});await form.locator('.capa-review-section').first().scrollIntoViewIfNeeded();await page.screenshot({path:`${artifact}/review-${width}.png`});await form.locator('.capa-review-action').first().scrollIntoViewIfNeeded();await page.screenshot({path:`${artifact}/actions-${width}.png`});assert.ok(await form.evaluate(el=>el.scrollWidth<=el.clientWidth+1));const narrative=form.locator('.capa-review-section').nth(1).locator('.capa-review-wide').first();assert.ok(await narrative.evaluate(el=>el.clientWidth>=el.parentElement.clientWidth-2));}
 await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/saved/}).waitFor();
 const saved=(await app.request(`/reports/${r.id}`)).body.data;assert.equal(saved.description,description);assert.equal(saved.nativeActions.length,3);
 const response=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf?preview=1`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(response.status,200);const bytes=Buffer.from(await response.arrayBuffer());writeFileSync(`${artifact}/actions-proof.pdf`,bytes);const pages=await items(bytes);
 for(const [i,a]of proposals.entries()){const pageItems=pages[i===2?1:0],top=i===0?588:i===1?631:179,bottom=i===0?626:i===1?672:215;const row=pageItems.filter(item=>841.68-item.transform[5]>=top&&841.68-item.transform[5]<bottom).map(i=>i.str).join(' ');assert.ok(row.includes(a.description),row);assert.ok(row.includes(a.proposedPersonnel),row);assert.ok(row.includes(a.dueDate.split('-').reverse().join('/')),row);}
 await page.reload();await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();await reviewCapa(form);assert.equal(await form.locator('.capa-review-action').count(),3);
 // Withdrawal preserves official row numbers; the next action is row 3.
 const latest=(await app.request(`/reports/${r.id}`)).body.data;
 const withdrawn=latest.nativeActions.find(a=>a.action_type==='Corrective'&&a.action_number===2);
 const retained=proposals.filter((_,i)=>i!==1).map(a=>({...a,id:latest.nativeActions.find(item=>item.proposal_key===a.clientKey).id}));
 const patch=await app.request(`/reports/${r.id}`,{method:'PATCH',body:{...fields,description,version:latest.version,reportFields:{...isoFields,preventiveRequired:'YES'},removedActionIds:[withdrawn.id],proposedActions:[...retained,{...proposals[1],clientKey:'replacement-action-key-3'}]}});assert.equal(patch.status,200,JSON.stringify(patch));
 await page.reload();await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();await reviewCapa(form);
 const third=form.locator('.capa-review-action[data-action-type="Corrective"][data-action-number="3"]');await third.waitFor();assert.ok((await third.innerText()).includes('Inspector B'));assert.equal(await form.locator('.capa-review-action[data-action-type="Corrective"][data-action-number="2"]').count(),0);
});
