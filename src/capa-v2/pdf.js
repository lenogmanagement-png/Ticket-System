import { readFileSync } from 'node:fs';
import { PDFDocument, PDFName, decodePDFRawStream, StandardFonts, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

export const OFFICIAL_REPORT_DOCUMENT = 'LENOG-ISO-OPN-F06-012 — supplied blank control fields';
export const displayCapaReference = value => String(value ?? '').replace(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/, (_match, test, digits) => `${test || ''}CAPA-${digits.replace(/^0+(?=\d)/, '').padStart(3, '0')}`);
const recorded=value=>value===null||value===undefined||String(value).trim()===''?'Not recorded':String(value);
const reportDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) return null;
  const [year,month,day] = value.split('-');return `${day}/${month}/${year}`;
};
export function reportDecisions(report) {
  const events=report.history||[];
  const decision=[...events].reverse().find(event=>['approve','reject'].includes(event.action));
  const reset=[...events].reverse().find(event=>['reopen','submitReview'].includes(event.action));
  const current=decision&&(!reset||decision.id>reset.id)?decision:null;
  const approval=current?.action==='approve'&&['Approved','Closed'].includes(report.status)?current:null;
  const closure=report.status==='Closed'?[...events].reverse().find(event=>event.action==='close'):null;
  return{approval,closure,current,status:current?(current.action==='approve'?'Approved':'Rejected / Returned for changes'):report.status==='Pending Review'?'Pending review':'Not recorded'};
}
const MASTER=readFileSync(new URL('./template/iso-master.pdf',import.meta.url));
// Coordinates are measured from the supplied ISO master, in PDF points.
const W=595.44,H=841.68,L=66.36,R=516.34,TOP=93.12,BOTTOM=742.60,LH=10.38,SIZE=9;
const ranges={source:[93.12,120.78],problemHeading:[120.78,141.66],description:[141.66,163.56],department:[163.56,186.38],detected:[186.38,197.48],names:[197.48,218.72],occurrence:[218.72,229.82],identified:[229.82,240.92],title:[240.92,252.02],eventType:[252.02,263.12],impact:[263.12,296.18],executiveHeading:[296.18,314.78],executive:[314.78,342.68],issueHeading:[342.68,365.48],issue:[365.48,400.88],root:[400.88,434.72],actionHeading:[434.72,452.78],correctiveHeader:[452.78,463.64],corrective:[463.64,489.02],correctiveSecond:[489.02,514.34],required:[514.34,525.20],preventiveHeader:[525.20,538.66],preventive:[538.66,551.08],preventiveSecond:[551.08,563.50],preventiveThird:[563.50,575.98],closure:[575.98,607.54],approval:[607.54,742.60]};

// Original vector row fragments retain the approved labels, fonts, columns,
// borders and minimum heights. Only occupied cells grow; fonts never shrink.
async function render(report,{blankProof=false}={}) {
  const pdf=await PDFDocument.create();pdf.registerFontkit(fontkit);
  const master=await PDFDocument.load(MASTER),source=master.getPage(0);
  const body=await pdf.embedFont(StandardFonts.TimesRoman),bold=await pdf.embedFont(StandardFonts.TimesRomanBold),counter=await pdf.embedFont(StandardFonts.Helvetica);
  let unicode;
  const fontFor=async value=>{try{body.encodeText(value);return body;}catch{unicode ||= await pdf.embedFont(readFileSync(new URL('./fonts/DejaVuSerif.ttf',import.meta.url)),{subset:true});return unicode;}};
  const content=Buffer.from(decodePDFRawStream(source.node.lookup(PDFName.of('Contents'))).decode()).toString('latin1');
  const definitions=[['header',0,87,0,W],...Object.entries(ranges).map(([key,[a,b]])=>[key,a,b,L,R])];
  const fragmentPages=definitions.map(([key,a,b])=>{
    const part=master.addPage([W,H]);part.node.set(PDFName.of('Resources'),source.node.get(PDFName.of('Resources'))||source.node.Resources());
    // Remove invisible out-of-cell text as well as clipping visually. This
    // preserves a clean searchable PDF and avoids duplicated hidden labels.
    const filtered=content.replace(/BT[^]*?ET/g,block=>{
      const match=block.match(/1 0 0 1 ([\d.]+) ([\d.]+) Tm/);
      if(!match)return block;
      if(+match[2]<H-b||+match[2]>H-a)return '';
      if(!blankProof&&key==='required'&&+match[1]>370)return '';
      if(!blankProof&&['corrective','correctiveSecond','preventive','preventiveSecond','preventiveThird'].includes(key)&&+match[1]<(key.startsWith('corrective')?98.58:94.56))return '';
      return block;
    });
    part.node.set(PDFName.of('Contents'),master.context.register(master.context.flateStream(Buffer.from(filtered,'latin1'))));return part;
  });
  // One batch shares the original embedded fonts/logo instead of copying them
  // once per row, keeping completed reports compact.
  const embedded=await pdf.embedPages(fragmentPages,definitions.map(([,a,b,left,right])=>({left,right,bottom:H-b,top:H-a})));
  const header=embedded[0],fragments=Object.fromEntries(definitions.slice(1).map(([key],i)=>[key,embedded[i+1]]));
  let page,y,repeat=null;
  const visible=value=>blankProof?'':recorded(value).replace(/(?:TEST-)?CAPA-V2-\d+/g,displayCapaReference);
  function newPage(){page=pdf.addPage([W,H]);page.drawPage(header,{x:0,y:H-87,width:W,height:87});y=TOP;}
  function line(x1,x2,top){page.drawRectangle({x:x1,y:H-top-.24,width:x2-x1,height:.48,color:rgb(0,0,0)});}
  function vertical(x,top,height){page.drawRectangle({x,y:H-top-height,width:.48,height,color:rgb(0,0,0)});}
  function fragment(key,height=ranges[key][1]-ranges[key][0],columns=[]) {
    const base=ranges[key][1]-ranges[key][0],start=y;
    page.drawPage(fragments[key],{x:L,y:H-start-base,width:R-L,height:base});
    if(height>base+.01){
      page.drawRectangle({x:L+.48,y:H-start-base-.26,width:R-L-.96,height:.52,color:rgb(1,1,1)});
      for(const x of [L,...columns,R-.48])vertical(x,start+base-.24,height-base+.24);
      line(L,R,start+height);
    }
    y+=height;return start;
  }
  async function wrapped(value,width){
    const text=visible(value),font=await fontFor(text),out=[];
    if(!text)return{font,lines:[]};
    for(const paragraph of text.replace(/\r\n?/g,'\n').split('\n')){
      let current='';for(const word of paragraph.match(/\S+\s*|\s+/g)||[]){
        if(current&&font.widthOfTextAtSize(current+word.trimEnd(),SIZE)>width){out.push(current.trimEnd());current='';}
        for(const char of word){if(current&&font.widthOfTextAtSize(current+char,SIZE)>width){out.push(current.trimEnd());current='';}current+=char;}
      }out.push(current.trimEnd());
    }return{font,lines:out};
  }
  async function heading(key){const h=ranges[key][1]-ranges[key][0];if(y+h+12>BOTTOM)newPage();fragment(key);}
  async function row(key,cells=[],{columns=[],clear=[],onSplit=repeat}={}){
    const base=ranges[key][1]-ranges[key][0];
    const parts=await Promise.all(cells.map(async cell=>({...cell,...await wrapped(cell.value,cell.width)})));
    const maxOffset=Math.max(8.7,...parts.map(p=>p.offset??8.7));
    const count=Math.max(1,...parts.map(p=>p.lines.length));
    const needed=Math.max(base,maxOffset+(count-1)*LH+2.1);
    if(needed<=BOTTOM-TOP-45&&y+needed>BOTTOM){newPage();if(onSplit)await onSplit();}
    let index=0;
    while(index<count){
      if(y+Math.max(base,maxOffset+2.1)>BOTTOM){newPage();if(onSplit)await onSplit();}
      const take=Math.min(count-index,Math.max(1,Math.floor((BOTTOM-y-maxOffset-2.1)/LH)+1));
      const height=Math.max(base,maxOffset+(take-1)*LH+2.1),top=fragment(key,height,columns);
      for(const region of clear)page.drawRectangle({x:region.x,y:H-top-region.bottom,width:region.width,height:region.bottom-region.top,color:rgb(1,1,1)});
      for(const cell of parts){
        for(let j=0;j<take;j++){
          const value=cell.lines[index+j]??(index&&j===0&&cell.repeat?cell.lines[0]:'');
          if(value)page.drawText(value,{x:cell.x,y:H-top-(cell.offset??8.7)-j*LH,size:SIZE,font:cell.font,color:rgb(0,0,0)});
        }
      }
      index+=take;if(index<count){newPage();if(onSplit)await onSplit();}
    }
  }
  const cell=(value,x=72,width=438,offset=8.64)=>({value,x,width,offset});
  newPage();line(L,R,TOP);
  const f=report.reportFields||{},actions=report.nativeActions||[],review=reportDecisions(report);
  await row('source',[cell(f.sourceOfProblem,168.44,117,17.10),cell(displayCapaReference(report.capa_no),337.64,43,17.1),cell(report.date_issued,417.64,93,17.1)],{columns:[162.8,291.14,332,386.08,412]});
  await heading('problemHeading');repeat=()=>heading('problemHeading');
  await row('description',[cell(report.description)]);
  await row('department',[cell(report.department,156,354)]);
  await row('detected',[cell(f.errorDetectedBy,150,360)]);
  await row('names',[cell(f.namesInvolved,108.02,402,19.02)]);
  await row('occurrence',[cell(reportDate(f.occurrenceDate),154,356)]);
  await row('identified',[cell(reportDate(f.identificationDate),165,345)]);
  await row('title',[cell(report.title,122,388)]);
  await row('eventType',[cell(f.eventType,123,387)]);
  await row('impact',[cell(f.impact,72,438,19.02)]);
  await heading('executiveHeading');repeat=()=>heading('executiveHeading');await row('executive',[cell(f.executiveSummary)]);
  await heading('issueHeading');repeat=()=>heading('issueHeading');await row('issue',[cell(f.issueSummary,108.02,402,19.74)]);
  await row('root',[cell(report.root_cause,108.02,402,30.12)]);
  await heading('actionHeading');
  async function table(kind,items){
    const headerKey=kind==='Corrective'?'correctiveHeader':'preventiveHeader';
    const continued=async()=>{await heading('actionHeading');await heading(headerKey);};
    repeat=continued;await heading(headerKey);
    const count=Math.max(kind==='Corrective'?2:3,items.length);
    for(let i=0;i<count;i++){
      const key=kind==='Corrective'?(i===1?'correctiveSecond':'corrective'):(i===1?'preventiveSecond':i===2?'preventiveThird':'preventive');
      const action=items[i];
      if(!action){await row(key,blankProof?[]:[cell(`${i+1}${kind==='Preventive'?'.':''}`,kind==='Corrective'?80.46:77.34,16),...(i===0?[cell('Not recorded',kind==='Corrective'?104.22:100.2,239)]:[])],{onSplit:continued});continue;}
      const x=kind==='Corrective'?104.22:100.2,numberX=kind==='Corrective'?80.46:77.34;
      await row(key,[{...cell(`${i+1}${kind==='Preventive'?'.':''}`,numberX,16),repeat:true},cell(action.description,x,348.28-x-5),{...cell(action.assigned_name,353.86,53),repeat:true},{...cell(action.due_date,417,46),repeat:true},{...cell(action.status,474.34,41.2),repeat:true}],
        {columns:[kind==='Corrective'?98.58:94.56,348.28,412,468.7],clear:[{x:70,y:0,top:.6,bottom:ranges[key][1]-ranges[key][0]-.6,width:24}],onSplit:continued});
    }
  }
  await table('Corrective',actions.filter(a=>(a.action_type||report.capa_type)!=='Preventive'));
  const preventive=actions.filter(a=>(a.action_type||report.capa_type)==='Preventive');
  repeat=null;
  // Clear the printed YES/NO choice only when a saved answer exists.
  if(blankProof)await row('required');
  else await row('required',[cell(preventive.length?'YES':f.preventiveRequired,375.58,130)],{clear:[{x:374,top:.6,bottom:10.2,width:40}]});
  await table('Preventive',preventive);
  repeat=null;
  await row('closure',[cell(review.closure?.note,72,438,24.18)]);
  await row('approval',[cell(review.approval?`${review.approval.actor_name}\n${review.approval.created_at} UTC`:null,72,213,18.96),cell(review.approval?.note,296.78,213,18.96)],{columns:[291.14]});
  line(L,R,y);
  const pages=pdf.getPages();for(let i=0;i<pages.length;i++){
    pages[i].drawText(`Page ${i+1} of ${pages.length}`,{x:461.98,y:768.06,size:7.98,font:counter});
    if(report.isTestData)pages[i].drawText('TEST DATA — TEST REPORT',{x:72,y:80,size:9,font:bold});
  }
  pdf.setTitle(`${displayCapaReference(report.capa_no)} — LENOG ISO CAPA Report`);pdf.setAuthor('LENOG SDN BHD');pdf.setSubject(OFFICIAL_REPORT_DOCUMENT);
  return Buffer.from(await pdf.save());
}
export const generateCapaPdf=report=>render(report);
// Development-only proof uses the same renderer to compare unfilled form geometry.
export const generateIsoFormProof=()=>render({}, {blankProof:true});
