import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,readFileSync,writeFileSync,readdirSync,unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { chromium } from 'playwright-core';
import { generatePaginatedCapaPdf,PROPOSED_NOTICE,PROPOSED_REPORT_DOCUMENT,wrapReportText } from '../src/capa-v2/paginatedPdf.js';
import { generateCapaReport,generateIsoFormProof } from '../src/capa-v2/pdf.js';
import { officialPdfFonts } from '../src/capa-v2/pdfFonts.js';
import { reportDecisions } from '../src/capa-v2/reviewDetails.js';
import { paginationSamples,narrative,baseReport } from './capaPaginationFixtures.js';
import { capaV2App,fields,isoFields,showCapaField,fillCapaBase,fillIsoFields,reviewCapa } from './capaV2Fixture.js';
const folder='generated-artifacts/capa-pagination';mkdirSync(folder,{recursive:true});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function extracted(bytes){const doc=await getDocument({data:new Uint8Array(bytes)}).promise;try{return await Promise.all(Array.from({length:doc.numPages},async(_,i)=>(await(await doc.getPage(i+1)).getTextContent()).items));}finally{await doc.destroy();}}

test('proposed pagination: complete narrative/action content, glyph/cell bounds, repeated source headers, exact page totals and every-page raster proofs',{timeout:120000},async()=>{
 const master=readFileSync('templates/capa/CAPA Report Template.pdf');assert.equal(hash(await generateIsoFormProof()),hash(master));
 const evidence=[];
 for(const[name,report]of paginationSamples){
  const result=await generatePaginatedCapaPdf(report);writeFileSync(`${folder}/${name}.pdf`,result.bytes);writeFileSync(`${folder}/${name}-layout.json`,JSON.stringify(result.layout,null,2));
  assert.ok(result.proposed);assert.equal(result.document,PROPOSED_REPORT_DOCUMENT);const pages=await extracted(result.bytes);assert.equal(pages.length,result.pageCount);
  if(name==='short')assert.equal(pages.length,2);if(name==='five-lines')assert.equal(pages.length,2);if(name==='long-problem')assert.ok(pages.length>=3);if(name==='extensive-four-plus'){assert.ok(pages.length>=4);const panels=result.layout.filter(c=>c.field==='Approved By and Date');assert.ok(panels.length>1,'long comments must continue with their approval identity');for(const panel of panels)assert.ok(panel.lines.includes('Development Reviewer')&&panel.lines.includes('26/10/2026'));}
  const text=pages.flat().map(i=>i.str).join(' '),review=reportDecisions(report);
  const values=[report.description,report.reportFields.impact,report.reportFields.executiveSummary,report.reportFields.issueSummary,report.root_cause,review.closureRemarks,review.approverComments,...report.nativeActions.map(a=>a.description)];
  for(const value of values)for(const marker of value.match(/\b[A-Z]+\d{4}\b/g)||[])assert.ok(text.includes(marker),`${name}: missing ${marker}`);
  for(const[field,value]of [['1. Problem Description',report.description],['2. Executive Summary',report.reportFields.executiveSummary],['3. Issue Summary',report.reportFields.issueSummary],['Root Cause:',report.root_cause],['Impact:',report.reportFields.impact],['Closure Remarks:',review.closureRemarks],['Approver Comments',review.approverComments]]){
   const drawn=result.layout.filter(c=>c.field===field).flatMap(c=>c.lines).join('');assert.equal(drawn,value.replace(/\r\n?/g,'\n').replaceAll('\n',''),`${name} - ${field} must preserve exact wording and blank paragraph advances`);
  }
  for(const cell of result.layout.filter(c=>c.lines)){
   assert.ok(cell.top>=107&&cell.top+cell.height<=766+.01,`${name}: row outside page`);
   const face=officialPdfFonts.body.face,scale=9/face.unitsPerEm;
   for(const[lineIndex,line]of cell.lines.entries()){
    const{glyphs,positions}=face.layout(line);let pen=0;
    for(let g=0;g<glyphs.length;g++){
     const glyph=glyphs[g];if(glyph.path.commands.length){const baseline=cell.top+9+lineIndex*11.4;assert.ok(baseline-(glyph.bbox.maxY+positions[g].yOffset)*scale>=cell.top-.01,`${name}: ink above row`);assert.ok(baseline-(glyph.bbox.minY+positions[g].yOffset)*scale<=cell.top+cell.height+.01,`${name}: ink below row`);assert.ok((pen+positions[g].xOffset+glyph.bbox.maxX)*scale<=cell.width+.5,`${name}: ink outside column`);}pen+=positions[g].xAdvance;
    }
   }
  }
  for(const heading of result.layout.filter(c=>c.kind==='heading'))assert.ok(result.layout.some(c=>c.lines&&c.page===heading.page&&c.top>=heading.top+heading.height),`${name}: orphan ${heading.title}`);
  for(let i=0;i<pages.length;i++){
   const ptext=pages[i].map(t=>t.str).join(' ');assert.ok(ptext.includes(PROPOSED_NOTICE));assert.ok(ptext.includes(`Page ${i+1} of ${pages.length}`));assert.ok(ptext.includes('Rev 0'));assert.ok(ptext.includes('DOC NO:'));assert.ok(ptext.includes('HSE'));assert.ok(pages[i].some(item=>841.68-item.transform[5]>110&&841.68-item.transform[5]<770&&item.str.trim()),'no empty body page');
   if(i>=2)assert.ok(result.layout.some(c=>c.page===i+1&&c.field&&c.lines?.some(line=>/[A-Za-z]/.test(line))),'extra pages must carry actual report content, not empty paper slots');
   if(result.layout.some(c=>c.page===i+1&&/Action \d+/.test(c.field)))assert.ok(ptext.includes('By Whom')&&ptext.includes('By Date')&&ptext.includes('Status'),'action column headings repeat');
  }
  for(const action of report.nativeActions){const parts=result.layout.filter(c=>c.field===`${action.action_type} Action ${action.action_number} 1`);assert.equal(parts.flatMap(p=>p.lines).join(''),action.description.replaceAll('\n',''));for(const part of parts){const row=result.layout.filter(c=>c.page===part.page&&c.top===part.top&&c.field.startsWith(`${action.action_type} Action ${action.action_number} `));assert.equal(row.length,5);}}
  for(const file of readdirSync(folder))if(file.startsWith(`${name}-page-`)&&file.endsWith('.png'))unlinkSync(`${folder}/${file}`);
  execFileSync('pdftoppm',['-r','100','-png',`${folder}/${name}.pdf`,`${folder}/${name}-page`]);
  evidence.push({sample:name,pages:pages.length,allTextPreserved:true,allGlyphsWithinRows:true,headingsWithContent:true,headersAndNumberingVerified:true,rasterizedPages:pages.length});
 }
 assert.equal(hash(readFileSync('src/capa-v2/template/controlled-master.pdf')),hash(master));writeFileSync(`${folder}/verification.json`,JSON.stringify(evidence,null,2));
});

test('unchanged approved renderer stays strict; Development proposal handles long words, blank paragraphs, arbitrary action counts, and genuine rendering failures',async()=>{
 await assert.rejects(generateCapaReport({...baseReport,description:narrative('LONG',20)},{allowProposedContinuation:false}),e=>e.code==='CAPA_CONTINUATION_REQUIRED');
 const proposed=await generateCapaReport({...baseReport,description:'1. First paragraph.\n\n• Second paragraph.\n'+'W'.repeat(400)},{allowProposedContinuation:true});assert.ok(proposed.proposed);const cells=proposed.layout.filter(c=>c.field==='1. Problem Description');assert.ok(cells.flatMap(c=>c.lines).includes(''));assert.equal(cells.flatMap(c=>c.lines).join(''),'1. First paragraph.• Second paragraph.'+'W'.repeat(400));
 await assert.rejects(generatePaginatedCapaPdf({...baseReport,nativeActions:[baseReport.nativeActions[0],baseReport.nativeActions[0]]}),e=>e.code==='CAPA_ACTION_NUMBER_INVALID');
 await assert.rejects(generatePaginatedCapaPdf({...baseReport,description:'Unrenderable character: 🧪'}),e=>e.code==='CAPA_FONT_UNSUPPORTED');
});

test('automatic report layout retains short controlled reports and expands every capacity failure without losing text',async()=>{
 const short=await generateCapaReport(baseReport);assert.equal(short.proposed,false);assert.equal(short.pageCount,2);
 for(const [,report] of paginationSamples){
  const result=await generateCapaReport(report);
  assert.ok(result.pageCount>=2);
  const text=(await extracted(result.bytes)).flat().map(item=>item.str).join(' ');
  for(const marker of report.description.match(/\b[A-Z]+\d{4}\b/g)||[])assert.ok(text.includes(marker));
 }
 const department='Operations and Maintenance '.repeat(30).trim();
 const extended=await generateCapaReport({...baseReport,issuingDepartment:department});
 assert.ok(extended.proposed);
 assert.equal(extended.layout.filter(cell=>cell.field==='Issuing Department:').flatMap(cell=>cell.lines).join(''),department);
 await assert.rejects(generateCapaReport({...baseReport,description:'Unrenderable character: 🧪'}),error=>error.code==='CAPA_FONT_UNSUPPORTED');
});

const dbSnapshot=app=>JSON.stringify(['capa_v2_records','capa_v2_actions','capa_v2_events','capa_v2_issued_reports'].map(table=>[table,app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
test('default workflow without pagination flags: five-line finding submits; large reports save/preview, permissions stay enforced, explicit approvals archive marked proposals immutably',{timeout:60000},async t=>{
 const app=await capaV2App(t);assert.equal((await app.request('/config')).body.pdfFormat,'automatic-continuation');
 let response=await app.request('/reports',{method:'POST',body:{...fields,description:narrative('FINDING',5),draft:true}});assert.equal(response.status,201);let r=response.body.data;
 const before=dbSnapshot(app),preview=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf?preview=1`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(preview.status,200);assert.equal(preview.headers.get('X-CAPA-Document-Status'),'proposed-pending-document-control');assert.equal(dbSnapshot(app),before);
 const submit=await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{version:r.version,action:'submit'}});assert.equal(submit.status,200,JSON.stringify(submit));r=submit.body.data;assert.equal(r.status,'Open');assert.equal(r.reviewDetails.approvedBy,'');assert.equal(r.issuedReports.length,0);
 for(const actor of [null,'outsider']){const blocked=await fetch(`${app.origin}/api/capa/reports/${r.id}/pdf`,{headers:actor?{Cookie:app.users[actor].cookie}:{}});assert.equal(blocked.status,actor?404:401);}
 const change=async(path,body,actor='owner',method='PATCH')=>{const result=await app.request(`/reports/${r.id}${path}`,{method,actor,body:{...body,version:r.version}});assert.equal(result.status,method==='POST'?201:200,JSON.stringify(result));r=result.body.data;};
 await change('/actions',{description:narrative('ACTION',25),actionType:'Corrective',assignedTo:app.users.assignee.id,dueDate:fields.dueDate},'admin','POST');const action=r.nativeActions[0];
 await change(`/actions/${action.id}`,{status:'Completed',progress:100,note:'Development verification',evidence:'https://evidence.example/development'},'assignee');await change('/workflow',{action:'submitReview'});
 const denied=await app.request(`/reports/${r.id}/workflow`,{method:'PATCH',body:{action:'approve',version:r.version}});assert.equal(denied.status,403);
 await change('/workflow',{action:'approve',approverComments:narrative('APPROVE',20)},'reviewer');assert.equal(r.status,'Approved');assert.ok(r.issuedReports[0].template_document.startsWith('PROPOSED'));
 const issued=await fetch(`${app.origin}/api/capa/reports/${r.id}/issued/${r.version}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(issued.status,200);assert.equal(issued.headers.get('X-CAPA-Document-Status'),'proposed-pending-document-control');const bytes=Buffer.from(await issued.arrayBuffer()),version=r.version;
 await change('/workflow',{action:'close',closureRemarks:narrative('CLOSED',45),approverComments:narrative('FINAL',25)},'reviewer');assert.equal(r.status,'Closed');assert.equal(r.issuedReports.length,2);assert.ok(r.issuedReports.every(p=>p.template_document.startsWith('PROPOSED')));
 const retained=await fetch(`${app.origin}/api/capa/reports/${r.id}/issued/${version}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(hash(Buffer.from(await retained.arrayBuffer())),hash(bytes));
 const incomplete=await app.request('/reports',{method:'POST',body:{draft:true,capaNumber:'002',description:'🧪 '+narrative('DRAFT',100),reportFields:{}}});assert.equal(incomplete.status,201);assert.ok(incomplete.body.data.description.includes('DRAFT0100'));const bad=await fetch(`${app.origin}/api/capa/reports/${incomplete.body.data.id}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(bad.status,400);assert.equal((await bad.json()).code,'CAPA_FONT_UNSUPPORTED');
});

test('continuous preview scrolls all pages, preserves zoom position and shares complete PDF bytes with download/print; autosave restores long input',{timeout:90000},async t=>{
 const app=await capaV2App(t);const browser=await chromium.launch({executablePath:execFileSync('which',['chromium'],{encoding:'utf8'}).trim(),headless:true,args:['--no-sandbox']});t.after(()=>browser.close());const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);await context.addInitScript(()=>{window.print=()=>window.__printCalled=true;const create=URL.createObjectURL;URL.createObjectURL=function(blob){if(blob.type==='application/pdf')window.__capaBlob=blob;return create.call(URL,blob);};});const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(app.origin+'/?login=admin&view=capa-submit');const form=page.locator('[data-capa-draft="create"]');await fillCapaBase(form);await fillIsoFields(form);await showCapaField(form,'description');const description=narrative('BROWSER',100);await form.locator('[name="description"]').fill(description);await reviewCapa(form);await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/Draft 001 saved/}).waitFor();
 await page.reload();await form.waitFor();assert.equal(await form.locator('[name="description"]').inputValue(),description);await reviewCapa(form);
 const responseWait=page.waitForResponse(r=>r.url().endsWith('/pdf?preview=1'));await form.getByRole('button',{name:'Preview CAPA Report',exact:true}).click();const response=await responseWait;const preview=page.locator('.capa-pdf-preview');await preview.locator('canvas').first().waitFor();await preview.getByText(/document-control approval pending/).waitFor();const bytes=Buffer.from(await page.evaluate(async()=>Array.from(new Uint8Array(await window.__capaBlob.arrayBuffer()))));const total=Number(response.headers()['x-capa-page-count']);assert.ok(total>=3);const lastText=(await extracted(bytes)).at(-1).map(item=>item.str).join(' ');assert.match(lastText,/BROWSER\d+|Proposed inspection control|Test Inspector|Backup ownership/,'the final page must contain report content, not only empty approval panels');assert.equal(await preview.locator('.capa-pdf-page').count(),total);
 // Wheel scrolling works without Next Page. Each shell has fixed dimensions.
 const pages=preview.locator('.capa-pdf-pages');await pages.hover();await page.mouse.wheel(0,500);await page.waitForFunction(()=>document.querySelector('.capa-pdf-pages')?.scrollTop>100);for(let i=1;i<=total;i++){await pages.evaluate((el,n)=>el.scrollTop=el.children[n-1].offsetTop-el.offsetTop,i);await preview.getByRole('img',{name:`Report page ${i} of ${total}`,exact:true}).waitFor();}
 await preview.getByText(`Page ${total} of ${total}`,{exact:true}).waitFor();await preview.getByRole('button',{name:'Zoom in',exact:true}).click();await preview.getByText(/Zoom 125%/).waitFor();await preview.getByRole('img',{name:`Report page ${total} of ${total}`,exact:true}).waitFor();await preview.getByText(`Page ${total} of ${total}`,{exact:true}).waitFor();
 await page.screenshot({path:`${folder}/preview.png`});
 const downloaded=page.waitForEvent('download');await preview.getByRole('button',{name:'Download PDF',exact:true}).click();const download=await downloaded;await download.saveAs(`${folder}/browser-download.pdf`);assert.equal(hash(readFileSync(`${folder}/browser-download.pdf`)),hash(bytes));
 await preview.getByRole('button',{name:'Print PDF',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.capa-print-frame')?.contentWindow.__printCalled);const frame=page.locator('.capa-print-frame').contentFrame();assert.equal(await frame.locator('img').count(),total);assert.ok(await frame.locator('img').evaluateAll(images=>images.every(i=>i.complete&&i.naturalWidth>1000)));
 await preview.getByRole('button',{name:'Close Preview',exact:true}).click();await page.locator('.capa-pdf-preview').waitFor({state:'detached'});await page.locator('.capa-print-frame').waitFor({state:'detached'});
 await form.getByRole('button',{name:'Submit CAPA',exact:true}).click();await page.getByRole('button',{name:'Download PDF',exact:true}).waitFor();assert.equal(app.db.prepare('SELECT status FROM capa_v2_records').get().status,'Open');assert.deepEqual(errors,[]);
});
