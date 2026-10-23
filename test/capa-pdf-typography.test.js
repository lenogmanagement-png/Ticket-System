import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { generateCapaPdf, generateIsoFormProof } from '../src/capa-v2/pdf.js';

const folder = new URL('../generated-artifacts/capa-font-standardization/', import.meta.url);
mkdirSync(folder, { recursive: true });
const fixture = () => ({
  capa_no:'CAPA-V2-000003', title:'Inspection finding', date_issued:'2026-10-23',
  description:'• • The inspection checklist was incomplete.\n- Review the finding with the team.\n\n* Preserve the wording of CAPA-V2-000123 in this description.',
  department:'Operations', root_cause:'• Ownership was unclear.\n▪ No backup inspector was assigned.', status:'Closed',
  reportFields:{sourceOfProblem:'Internal inspection',errorDetectedBy:'Test Inspector',namesInvolved:'Person One\nPerson Two',occurrenceDate:'2026-10-20',identificationDate:'2026-10-21',eventType:'Process nonconformity',impact:'Inspection delayed',executiveSummary:'The equipment was isolated for follow-up.',issueSummary:'• Inspection ownership was missing.\n- Inspection records need review.',preventiveRequired:'YES'},
  nativeActions:[{action_type:'Corrective',description:'• Revise the checklist and verify all items.\n- Verify completed inspection records.',assigned_name:'Test Inspector',due_date:'2026-11-22',status:'Completed'},{action_type:'Preventive',description:'Schedule monthly checklist reviews.',assigned_name:'Person Two',due_date:'2026-11-24',status:'Pending'}],
  history:[{id:1,action:'approve',actor_name:'Reviewer',created_at:'2026-10-23 05:30:00',note:'Verified inspection controls.'},{id:2,action:'close',note:'Corrective action verified.'}],
});

async function inspect(bytes, name) {
  writeFileSync(new URL(name, folder), bytes);
  const document = await getDocument({data:new Uint8Array(bytes),fontExtraProperties:true,useSystemFonts:false}).promise;
  const pages=[];
  for(let i=1;i<=document.numPages;i++) {
    const page=await document.getPage(i);await page.getOperatorList();
    const content=await page.getTextContent();
    const items=content.items.filter(item=>item.str?.trim()).map(item=>({...item,font:page.commonObjs.get(item.fontName)}));
    for(const item of items){
      assert.equal(item.font.missingFile,false,`${item.str}: font must be embedded`);
      const [size,,,,x,y]=item.transform;
      if(y<750&&y>90){
        assert.match(item.font.name,/TimesNewRomanPS(?:MT|-BoldMT)/,item.str);
        assert.equal(size,9,item.str);
        assert.ok(x>=66.36&&x+item.width<=516.34+.1,`${item.str}: horizontal cell/grid overflow`);
        assert.ok(y>=99&&y<=749,`${item.str}: vertical grid overflow`);
      }
      assert.doesNotMatch(item.font.name,/Helvetica|DejaVu|Times-Roman|Symbol/);
    }
    pages.push(items);
  }
  await document.destroy();return pages;
}

test('official embedded faces/sizes, date positions, bold labels, clean bullets and unchanged source wording',async()=>{
  const report=fixture(),before=JSON.stringify(report),pages=await inspect(await generateCapaPdf(report),'short.pdf');
  assert.equal(JSON.stringify(report),before);assert.equal(pages.length,1);
  const items=pages.flat(),find=text=>items.find(item=>item.str===text);
  const header=items.filter(item=>item.transform[5]>750);
  for(const item of header){
    const text=item.str,size=item.transform[0];
    if(/LENOG|^HD$/.test(text)){assert.match(item.font.name,/Arial-Black/);assert.equal(size,14);}
    else if(/Company|202201045674|^\)$/.test(text)){assert.match(item.font.name,/Arial-Black/);assert.equal(size,8);}
    else if(/CORRECTIVE|^IVE$|^REPORT$|^\(CAPA\)$/.test(text)){assert.match(item.font.name,/Arial-BoldMT/);assert.equal(size,11);}
    else {assert.match(item.font.name,/ArialMT/);assert.equal(size,8);}
  }
  const effective=find('23/10/2026');assert.equal(effective.transform[4],516.22);assert.equal(effective.transform[5],814.08);
  const occurrence=items.filter(item=>item.str==='20/10/2026');assert.equal(occurrence.length,2);assert.equal(occurrence[0].transform[4],417.64);
  assert.ok(find('21/10/2026'));assert.ok(find('22/11/2026'));assert.ok(find('Completed'));assert.ok(find('Date'));
  for(const label of ['Source of Problem','Date','Corrective Action','Preventive Action','By Whom','By Date','Status','Closure Remarks','Approved By and Date:','Comments:'])assert.match(find(label).font.name,/TimesNewRomanPS-BoldMT/);
  const bullets=items.filter(item=>item.str==='•');assert.equal(bullets.length,9);
  assert.ok(find('Preserve the wording of CAPA-V2-000123 in this description.'));
  assert.equal(items.filter(item=>item.str==='1').length,2,'only actual action row numbers, no template placeholders');
  const names=execFileSync('pdffonts',[new URL('short.pdf',folder).pathname],{encoding:'utf8'});writeFileSync(new URL('embedded-fonts.txt',folder),names);
});

test('long bullet continuations retain hanging indents, multiple roots/actions and metadata across pages without lost words',async()=>{
  const report=fixture();
  report.description='• '+Array.from({length:1800},(_,i)=>`FINDING_${i}`).join(' ')+' END_FINDING';
  report.root_cause='• First independent root cause.\n\n- Second independent root cause.\n* Third independent root cause.';
  report.nativeActions=Array.from({length:8},(_,i)=>({action_type:i<4?'Corrective':'Preventive',description:i===4?'• '+Array.from({length:1200},(_,n)=>`ACTION_${n}`).join(' ')+' END_ACTION':`Action ${i+1}`,assigned_name:'Person With A Long Name',due_date:'2026-11-22',status:'Completed'}));
  const before=JSON.stringify(report),pages=await inspect(await generateCapaPdf(report),'long.pdf');assert.equal(JSON.stringify(report),before);assert.ok(pages.length>3);
  const text=pages.flat().map(item=>item.str).join(' ');
  for(const marker of ['END_FINDING','END_ACTION','First independent root cause.','Second independent root cause.','Third independent root cause.','Action 8'])assert.ok(text.includes(marker),marker);
  assert.equal((text.match(/FINDING_\d+/g)||[]).length,1800);assert.equal((text.match(/ACTION_\d+/g)||[]).length,1200);
  for(const[i,items]of pages.entries()){
    assert.ok(items.some(item=>item.str===`Page ${i+1} of ${pages.length}`));
    for(const item of items.filter(item=>/FINDING_/.test(item.str)))assert.equal(item.transform[4],82.8,'wrapped bullet content retains hanging indentation, including page continuations');
    const end=items.filter(item=>item.transform[5]>99&&item.transform[5]<749).at(-1);
    assert.ok(!/^(?:Problem|Description|Summary|Corrective Action|Preventive Action)$/.test(end.str),'no orphan section/table heading');
  }
});

test('missing dates stay missing and unsupported characters fail explicitly without substitutions',async()=>{
  const report=fixture();report.date_issued='';report.reportFields.occurrenceDate='';report.reportFields.identificationDate='';
  const pages=await inspect(await generateCapaPdf(report),'missing-dates.pdf');
  assert.ok(pages[0].some(item=>item.str==='Not recorded'&&item.transform[4]===516.22));
  report.description='Unsupported character: 🧪';await assert.rejects(generateCapaPdf(report),/U\+1F9EA.*font substitution is disabled/);
  writeFileSync(new URL('blank-proof.pdf',folder),await generateIsoFormProof());
});
