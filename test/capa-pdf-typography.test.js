import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { generateCapaPdf, generateIsoFormProof } from '../src/capa-v2/pdf.js';
import { readFileSync } from 'node:fs';
import { PDFDocument, PDFArray } from 'pdf-lib';
import { officialPdfFonts } from '../src/capa-v2/pdfFonts.js';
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
 for(const item of causes){assert.equal(item.transform[4],77.4);assert.ok(item.transform[5]<heading.transform[5]);assert.ok(page.view[3]-item.transform[5]<553);}
 assert.ok(items.some(item=>item.str==='- First issue.'));assert.ok(items.some(item=>item.str==='- Second issue.'));
 await pdf.destroy();
 report.root_cause='A root cause whose words must wrap across the full width of the original root cause cell. '.repeat(2);
 const wrapped=await getDocument({data:new Uint8Array(await generateCapaPdf(report))}).promise;
 const wrappedItems=(await (await wrapped.getPage(1)).getTextContent()).items.filter(item=>item.transform?.[5]<310&&item.transform?.[5]>288&&item.str.trim());
 assert.ok(wrappedItems.length>=2);for(const item of wrappedItems)assert.ok(item.transform[4]+item.width<=527);
 await wrapped.destroy();
 report.root_cause='Cause\n'.repeat(4);await assert.rejects(generateCapaPdf(report),/Root Cause exceeds.*no content has been truncated/);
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

async function rootInk(bytes){
 const pdf=await getDocument({data:new Uint8Array(bytes),fontExtraProperties:true}).promise;
 const page=await pdf.getPage(1);await page.getOperatorList();
 const items=(await page.getTextContent()).items.filter(item=>item.str?.trim()&&item.transform[5]<313&&item.transform[5]>288.32);
 const bounds=items.map(item=>{
  assert.equal(item.transform[0],9);assert.match(page.commonObjs.get(item.fontName).name,/TimesNewRomanPSMT/);
  const {glyphs,positions}=officialPdfFonts.body.face.layout(item.str),scale=9/officialPdfFonts.body.face.unitsPerEm;
  let above=0,below=0;
  glyphs.forEach((glyph,i)=>{if(glyph.path.commands.length){above=Math.max(above,(glyph.bbox.maxY+positions[i].yOffset)*scale);below=Math.max(below,-(glyph.bbox.minY+positions[i].yOffset)*scale);}});
  return {text:item.str,top:page.view[3]-item.transform[5]-above,bottom:page.view[3]-item.transform[5]+below,right:item.transform[4]+item.width};
 });
 await pdf.destroy();
 for(let i=0;i<bounds.length;i++){
  assert.ok(bounds[i].top>=528.32+.136+.59,'clear of the original heading');
  assert.ok(bounds[i].bottom<=553.36-.59,'clear of the unchanged bottom border');
  assert.ok(bounds[i].right<=526.41,'wrapped within the original cell width');
  if(i)assert.ok(bounds[i].top-bounds[i-1].bottom>=.59,'visible gap between each line');
 }
 return bounds;
}
test('three short causes fit at 9 pt; capacity follows wrapped glyph bounds rather than bullet or character count',async()=>{
 const report=fixture();report.root_cause='First cause.\nSecond cause.\nThird cause.';
 const before=JSON.stringify(report),bounds=await rootInk(await generateCapaPdf(report));
 assert.deepEqual(bounds.map(b=>b.text),['- First cause.','- Second cause.','- Third cause.']);assert.equal(JSON.stringify(report),before);
 report.root_cause='- Missing checklist.\n• No owner.\nNo review.';
 assert.deepEqual((await rootInk(await generateCapaPdf(report))).map(b=>b.text),['- Missing checklist.','- No owner.','- No review.']);
 for(const text of ['Short cause.','A root cause whose words must wrap across the full width of the original root cause cell. '.repeat(2),'W'.repeat(150)]){
  report.root_cause=text;const lines=await rootInk(await generateCapaPdf(report));assert.ok(lines.length>=1);assert.equal(lines.map(l=>l.text).join('').replace(/\s/g,''),('- '+text).replace(/\s/g,''));
 }
 for(const text of ['Cause\n'.repeat(4),'This is a long root cause description that wraps. '.repeat(30),'W'.repeat(500)]){
  report.root_cause=text;const saved=JSON.stringify(report);await assert.rejects(generateCapaPdf(report),/Root Cause exceeds.*no content has been truncated/);assert.equal(JSON.stringify(report),saved);
 }
});
