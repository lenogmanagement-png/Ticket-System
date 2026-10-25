import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { generateCapaPdf } from '../src/capa-v2/pdf.js';
const fixture=()=>({capa_no:'CAPA-V2-000003',title:'Inspection finding',description:'Original wording retained.',department:'Operations',root_cause:'First root cause.\nSecond root cause.',date_issued:'2026-10-23',status:'Open',reportFields:{sourceOfProblem:'Internal check',occurrenceDate:'2026-10-20',identificationDate:'2026-10-21',preventiveRequired:'NO'},nativeActions:[]});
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
