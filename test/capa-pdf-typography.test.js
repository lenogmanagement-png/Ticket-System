import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { generateCapaPdf, generateIsoFormProof } from '../src/capa-v2/pdf.js';
import { readFileSync } from 'node:fs';
import { PDFDocument, PDFArray } from 'pdf-lib';
const fixture=()=>({capa_no:'CAPA-V2-000003',title:'Inspection finding',description:'Original wording retained.',department:'Operations',root_cause:'First root cause.\nSecond root cause.',date_issued:'2026-10-23',status:'Open',reportFields:{sourceOfProblem:'Internal check',occurrenceDate:'2026-10-20',identificationDate:'2026-10-21',preventiveRequired:'NO'},nativeActions:[]});
test('root causes sit below the original heading with the same dashes as issues; master bytes remain unchanged',async()=>{
 const master=readFileSync(new URL('../src/capa-v2/template/controlled-master.pdf',import.meta.url));
 assert.deepEqual(await generateIsoFormProof(),master);
 const report=fixture();report.reportFields.issueSummary='• First issue.\n- Second issue.';
 const bytes=await generateCapaPdf(report),original=await PDFDocument.load(master),populated=await PDFDocument.load(bytes);
 for(let i=0;i<2;i++){
  assert.deepEqual(populated.getPage(i).getSize(),original.getPage(i).getSize());
  const streams=page=>{const contents=page.node.Contents();return (contents instanceof PDFArray?contents.asArray():[contents]).map(ref=>Buffer.from(page.doc.context.lookup(ref).getContents()).toString('hex'));};
  const retained=streams(populated.getPage(i));for(const stream of streams(original.getPage(i)))assert.ok(retained.includes(stream),'every original label, border and all five rows per action type retain their original drawing streams');
 }
 const pdf=await getDocument({data:new Uint8Array(bytes)}).promise;
 const page=await pdf.getPage(1),items=(await page.getTextContent()).items;
 const heading=items.find(item=>item.str==='Root Cause');assert.ok(heading);
 const causes=items.filter(item=>/^- (First|Second) root cause\.$/.test(item.str));assert.equal(causes.length,2);
 for(const item of causes){assert.equal(item.transform[4],77.4);assert.ok(item.transform[5]+item.height<heading.transform[5]);assert.ok(page.view[3]-item.transform[5]<553);}
 assert.ok(items.some(item=>item.str==='- First issue.'));assert.ok(items.some(item=>item.str==='- Second issue.'));
 await pdf.destroy();
 report.root_cause='A root cause whose words must wrap across the full width of the original root cause cell. '.repeat(2);
 const wrapped=await getDocument({data:new Uint8Array(await generateCapaPdf(report))}).promise;
 const wrappedItems=(await (await wrapped.getPage(1)).getTextContent()).items.filter(item=>item.transform?.[5]<310&&item.transform?.[5]>288&&item.str.trim());
 assert.ok(wrappedItems.length>=2);for(const item of wrappedItems)assert.ok(item.transform[4]+item.width<=527);
 await wrapped.destroy();
 report.root_cause='Cause\n'.repeat(3);await assert.rejects(generateCapaPdf(report),/Root Cause exceeds.*no content has been truncated/);
 assert.deepEqual(readFileSync(new URL('../src/capa-v2/template/controlled-master.pdf',import.meta.url)),master);
});
test('controlled original typography stays embedded; entered text uses Times New Roman 9 pt on two pages',async()=>{
 const pdf=await getDocument({data:new Uint8Array(await generateCapaPdf(fixture())),fontExtraProperties:true,useSystemFonts:false}).promise;
 assert.equal(pdf.numPages,2);
 let found=false;
 for(let i=1;i<=2;i++){const page=await pdf.getPage(i);await page.getOperatorList();for(const item of (await page.getTextContent()).items.filter(item=>item.str?.trim())){const font=page.commonObjs.get(item.fontName);assert.equal(font.missingFile,false);assert.doesNotMatch(font.name,/Helvetica|DejaVu|Times-Roman|Symbol/);if(item.str==='Original wording retained.'){assert.match(font.name,/TimesNewRomanPSMT/);assert.equal(item.transform[0],9);found=true;}}}
 assert.ok(found);await pdf.destroy();
});
test('controlled form never shrinks text or adds continuation pages; original source is unchanged on rejection',async()=>{
 const report=fixture();report.description='LONG '.repeat(2000);const before=JSON.stringify(report);await assert.rejects(generateCapaPdf(report),/approved continuation method/);assert.equal(JSON.stringify(report),before);
});
test('missing dates stay blank and unsupported characters fail explicitly without font substitutions',async()=>{
 const report=fixture();report.date_issued='';report.reportFields.occurrenceDate='';report.reportFields.identificationDate='';
 const pdf=await getDocument({data:new Uint8Array(await generateCapaPdf(report))}).promise;const text=(await (await pdf.getPage(1)).getTextContent()).items.map(item=>item.str).join(' ');assert.doesNotMatch(text,/Not recorded|20\/10\/2026|21\/10\/2026|23\/10\/2026/);await pdf.destroy();
 report.description='Unsupported character: 🧪';await assert.rejects(generateCapaPdf(report),/U\+1F9EA.*font substitution is disabled/);
});
