import { readFileSync } from 'node:fs';
import { PDFDocument, PDFName, decodePDFRawStream, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { officialPdfFonts, requireFontCharacters } from './pdfFonts.js';
import { reportDecisions } from './reviewDetails.js';
export { reportDecisions } from './reviewDetails.js';

export const OFFICIAL_REPORT_DOCUMENT = 'LENOG-ISO-OPN-F06-012 — supplied blank control fields';
export const displayCapaReference = value => String(value ?? '').replace(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/, (_match, test, digits) => `${test || ''}CAPA-${digits.replace(/^0+(?=\d)/, '').padStart(3, '0')}`);
const recorded=value=>value===null||value===undefined||String(value).trim()===''?'Not recorded':String(value);
const reportDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) return null;
  const [year,month,day] = value.split('-');return `${day}/${month}/${year}`;
};
const MASTER=readFileSync(new URL('./template/iso-master.pdf',import.meta.url));
// Coordinates are measured from the supplied ISO master, in PDF points.
const W=595.44,H=841.68,L=66.36,R=516.34,TOP=93.12,BOTTOM=742.60,LH=10.38,SIZE=9;
const ranges={source:[93.12,120.78],problemHeading:[120.78,141.66],description:[141.66,163.56],department:[163.56,186.38],detected:[186.38,197.48],names:[197.48,218.72],occurrence:[218.72,229.82],identified:[229.82,240.92],title:[240.92,252.02],eventType:[252.02,263.12],impact:[263.12,296.18],executiveHeading:[296.18,314.78],executive:[314.78,342.68],issueHeading:[342.68,365.48],issue:[365.48,400.88],root:[400.88,434.72],actionHeading:[434.72,452.78],correctiveHeader:[452.78,463.64],corrective:[463.64,489.02],correctiveSecond:[489.02,514.34],required:[514.34,525.20],preventiveHeader:[525.20,538.66],preventive:[538.66,551.08],preventiveSecond:[551.08,563.50],preventiveThird:[563.50,575.98],closure:[575.98,607.54],approval:[607.54,742.60]};

// Original vector row fragments retain the approved labels, fonts, columns,
// borders and minimum heights. Only occupied cells grow; fonts never shrink.
async function render(report,{blankProof=false}={}) {
  const pdf=await PDFDocument.create();pdf.registerFontkit(fontkit);
  const master=await PDFDocument.load(MASTER),source=master.getPage(0);
  const body=await pdf.embedFont(officialPdfFonts.body.bytes,{subset:true}),bold=await pdf.embedFont(officialPdfFonts.bold.bytes,{subset:true}),counter=await pdf.embedFont(officialPdfFonts.control.bytes,{subset:true});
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
      if(!blankProof){
        if(key==='header')return block.replace(/13\.98 Tf/g,'14 Tf').replace(/7\.98 Tf/g,'8 Tf').replace(/10\.98 Tf/g,'11 Tf');
        // These labels are redrawn in the approved bold face. All grid vectors
        // and already-bold ISO section labels remain in their measured positions.
        if(['source','correctiveHeader','preventiveHeader','required','closure','approval'].includes(key))return '';
        if(/\/F6\s/.test(block)||['names','issue','root'].includes(key)&&+match[1]>=89&&+match[1]<108.02)return '';
        if(/\[\( \)\] TJ/.test(block))return '';
      }
      if(!blankProof&&['corrective','correctiveSecond','preventive','preventiveSecond','preventiveThird'].includes(key)&&+match[1]<(key.startsWith('corrective')?98.58:94.56))return '';
      return block;
    });
    part.node.set(PDFName.of('Contents'),master.context.register(master.context.flateStream(Buffer.from(filtered,'latin1'))));return part;
  });
  // One batch shares the original embedded fonts/logo instead of copying them
  // once per row, keeping completed reports compact.
  const embedded=await pdf.embedPages(fragmentPages,definitions.map(([,a,b,left,right])=>({left,right,bottom:H-b,top:H-a})));
  const header=embedded[0],fragments=Object.fromEntries(definitions.slice(1).map(([key],i)=>[key,embedded[i+1]]));
  let page,y,repeat=null,lastHeadingEnd=null;
  const visible=value=>blankProof?'':recorded(value);
  function newPage(){page=pdf.addPage([W,H]);page.drawPage(header,{x:0,y:H-87,width:W,height:87});y=TOP;
    if(!blankProof)page.drawText(recorded(reportDate(report.date_issued)),{x:516.22,y:814.08,size:8,font:counter});
  }
  function line(x1,x2,top){page.drawRectangle({x:x1,y:H-top-.24,width:x2-x1,height:.48,color:rgb(0,0,0)});}
  function vertical(x,top,height){page.drawRectangle({x,y:H-top-height,width:.48,height,color:rgb(0,0,0)});}
  function fragment(key,height=ranges[key][1]-ranges[key][0],columns=[]) {
    const base=ranges[key][1]-ranges[key][0],start=y;
    page.drawPage(fragments[key],{x:L,y:H-start-base,width:R-L,height:base});
    // The final signature area's unused whitespace can absorb extra padding
    // above it, keeping ordinary reports on the original single-page grid.
    if(height<base-.01){
      page.drawRectangle({x:L-.5,y:H-start-base-.5,width:R-L+1,height:base-height+.5,color:rgb(1,1,1)});
      line(L,R,start+height);
    }
    if(!blankProof){
      const labels={source:[['Source of Problem',72,17.1],['CAPA',296.78,12.42],['No.',296.78,22.8],['Date',389.2,17.1]],correctiveHeader:[['No.',72,9.7],['Corrective Action',104.22,9.7],['By Whom',353.86,9.7],['By Date',417,9.7],['Status',474.34,9.7]],preventiveHeader:[['No.',72,9.7],['Preventive Action',100.2,9.7],['By Whom',353.86,9.7],['By Date',417,9.7],['Status',474.34,9.7]],required:[['Whether Preventive Action is required',72,8.7]],closure:[['Closure Remarks',72,14.28]],approval:[['Approved By and Date:',72,8.58],['Comments:',296.78,8.58]]};
      for(const[text,x,offset]of labels[key]||[])page.drawText(text,{x,y:H-start-offset,size:SIZE,font:bold});
    }
    if(height>base+.01){
      page.drawRectangle({x:L+.48,y:H-start-base-.26,width:R-L-.96,height:.52,color:rgb(1,1,1)});
      for(const x of [L,...columns,R-.48])vertical(x,start+base-.24,height-base+.24);
      line(L,R,start+height);
    }
    y+=height;return start;
  }
  async function wrapped(value,width){
    const text=visible(value),font=body,out=[];
    if(!text)return{font,lines:[]};
    for(let paragraph of text.replace(/\r\n?/g,'\n').split('\n').map(p=>p.trim()).filter(Boolean)){
      const bullet=paragraph.match(/^(?:[•●▪◦‣∙*\-–][ \t]*)+[ \t]+/u),number=paragraph.match(/^(\d+[.)])\s+/);
      const marker=bullet?'•':number?.[1]||'',indent=marker?Math.max(10.8,font.widthOfTextAtSize(marker,SIZE)+4.5):0;
      if(bullet)paragraph=paragraph.slice(bullet[0].length);else if(number)paragraph=paragraph.slice(number[0].length);
      paragraph=paragraph.replace(/\s+/g,' ');requireFontCharacters(paragraph+marker);
      let current='',first=true;
      const flush=()=>{out.push({text:current.trimEnd(),indent,marker:first?marker:''});first=false;current='';};
      for(const word of paragraph.split(' ')){
        if(current&&font.widthOfTextAtSize(current+' '+word,SIZE)>width-indent)flush();
        if(current)current+=' ';
        for(const char of word){if(current&&font.widthOfTextAtSize(current+char,SIZE)>width-indent)flush();current+=char;}
      }flush();
    }return{font,lines:out};
  }
  async function heading(key){
    const h=Math.max(ranges[key][1]-ranges[key][0],!blankProof&&key.endsWith('Header')?12.5:0);
    const reserve={problemHeading:21.9,executiveHeading:27.9,issueHeading:35.4,actionHeading:38.84,correctiveHeader:25.38,preventiveHeader:12.5}[key]||12.5;
    if(y+h+reserve>BOTTOM)newPage();
    fragment(key,h,key.endsWith('Header')?[key==='correctiveHeader'?98.58:94.56,348.28,412,468.7]:[]);lastHeadingEnd=y;
  }
  async function row(key,cells=[],{columns=[],onSplit=repeat}={}){
    let base=ranges[key][1]-ranges[key][0];
    const parts=await Promise.all(cells.map(async cell=>({...cell,...await wrapped(cell.value,cell.width)})));
    const maxOffset=Math.max(8.7,...parts.map(p=>p.offset??8.7));
    const count=Math.max(1,...parts.map(p=>p.lines.length));
    const padding=blankProof?2.1:2.8;
    const textHeight=maxOffset+(count-1)*LH+padding;
    if(!blankProof&&key==='approval'&&BOTTOM-y>=textHeight)base=Math.min(base,BOTTOM-y);
    const needed=Math.max(base,textHeight);
    if(needed<=BOTTOM-TOP-45&&y+needed>BOTTOM&&lastHeadingEnd!==y){newPage();if(onSplit)await onSplit();}
    lastHeadingEnd=null;
    let index=0;
    while(index<count){
      if(y+Math.max(base,maxOffset+padding)>BOTTOM){newPage();if(onSplit)await onSplit();}
      const take=Math.min(count-index,Math.max(1,Math.floor((BOTTOM-y-maxOffset-padding)/LH)+1));
      const height=Math.max(base,maxOffset+(take-1)*LH+padding),top=fragment(key,height,columns);
      for(const cell of parts){
        for(let j=0;j<take;j++){
          const value=cell.lines[cell.repeat&&index>=cell.lines.length?j:index+j];
          const baseline=H-top-(cell.offset??8.7)-j*LH;
          if(value?.marker)page.drawText(value.marker,{x:cell.x,y:baseline,size:SIZE,font:cell.font});
          if(value?.text){
            const alignment=cell.align==='center'?Math.max(0,(cell.width-cell.font.widthOfTextAtSize(value.text,SIZE))/2):0;
            page.drawText(value.text,{x:cell.x+value.indent+alignment,y:baseline,size:SIZE,font:cell.font,color:rgb(0,0,0)});
          }
        }
      }
      index+=take;if(index<count){newPage();if(onSplit)await onSplit();}
    }
  }
  const cell=(value,x=72,width=438,offset=9.7)=>({value,x,width,offset});
  newPage();line(L,R,TOP);
  const f=report.reportFields||{},actions=report.nativeActions||[],review=reportDecisions(report);
  await row('source',[cell(f.sourceOfProblem,168.44,117,17.10),cell(displayCapaReference(report.capa_no),337.64,43,17.1),cell(reportDate(f.occurrenceDate),417.64,93,17.1)],{columns:[162.8,291.14,332,386.08,412]});
  await heading('problemHeading');repeat=()=>heading('problemHeading');
  await row('description',[cell(report.description)]);
  await row('department',[cell(report.department,156,354,8.64)]);
  await row('detected',[cell(f.errorDetectedBy,150,360,8.64)]);
  await row('names',[cell(f.namesInvolved,72,438,19.02)]);
  await row('occurrence',[cell(reportDate(f.occurrenceDate),154,356,8.64)]);
  await row('identified',[cell(reportDate(f.identificationDate),165,345,8.64)]);
  await row('title',[cell(report.title,122,388,8.64)]);
  await row('eventType',[cell(f.eventType,123,387,8.64)]);
  await row('impact',[cell(f.impact,72,438,19.02)]);
  await heading('executiveHeading');repeat=()=>heading('executiveHeading');await row('executive',[cell(f.executiveSummary)]);
  await heading('issueHeading');repeat=()=>heading('issueHeading');await row('issue',[cell(f.issueSummary)]);
  await row('root',[cell(report.root_cause,72,438,19.02)]);
  await heading('actionHeading');
  async function table(kind,items){
    const headerKey=kind==='Corrective'?'correctiveHeader':'preventiveHeader';
    const continued=async()=>{await heading('actionHeading');await heading(headerKey);};
    repeat=continued;await heading(headerKey);
    const count=Math.max(kind==='Corrective'?2:3,items.length);
    for(let i=0;i<count;i++){
      const key=kind==='Corrective'?(i===1?'correctiveSecond':'corrective'):(i===1?'preventiveSecond':i===2?'preventiveThird':'preventive');
      const action=items[i];
      if(!action){const number=Math.max(0,...items.map((item,index)=>item.action_number||index+1))+i-items.length+1;await row(key,blankProof?[]:[cell(`${number}`,kind==='Corrective'?80.46:77.34,16),...(i===0?[cell('Not recorded',kind==='Corrective'?104.22:100.2,239)]:[])],{columns:[kind==='Corrective'?98.58:94.56,348.28,412,468.7],onSplit:continued});continue;}
      const x=kind==='Corrective'?104.22:100.2,numberX=kind==='Corrective'?80.46:77.34;
      await row(key,[{...cell(`${action.action_number||i+1}`,numberX,16),repeat:true},cell(action.description,x,348.28-x-5),{...cell(action.assigned_name,353.86,53),repeat:true},{...cell(reportDate(action.due_date),417,46),repeat:true,align:'center'},{...cell(action.status,472.2,40.5),repeat:true,align:'center'}],
        {columns:[kind==='Corrective'?98.58:94.56,348.28,412,468.7],onSplit:continued});
    }
  }
  await table('Corrective',actions.filter(a=>(a.action_type||report.capa_type)!=='Preventive'));
  const preventive=actions.filter(a=>(a.action_type||report.capa_type)==='Preventive');
  repeat=null;
  // The template's example choice never substitutes for the saved answer.
  if(blankProof)await row('required');
  else await row('required',[cell(f.preventiveRequired|| (preventive.length?'YES':''),375.58,130,8.7)]);
  await table('Preventive',preventive);
  repeat=null;
  await row('closure',[cell(review.closureRemarks,72,438,24.18)]);
  const approvalCells=review.approval?[cell(`${review.approvedBy}\n${recorded(review.approvalDate)}`,72,213,18.96)]
    :report.status==='Pending Review'?[cell('Approval pending',72,213,18.96)]
    :['Draft','Open'].includes(report.status)?[]:[cell(null,72,213,18.96)];
  await row('approval',[...approvalCells,cell(review.approverComments,296.78,213,18.96)],{columns:[291.14]});
  line(L,R,y);
  const pages=pdf.getPages();for(let i=0;i<pages.length;i++){
    pages[i].drawText(`Page ${i+1} of ${pages.length}`,{x:461.98,y:768.06,size:8,font:counter});
    if(report.isTestData)pages[i].drawText('TEST DATA — TEST REPORT',{x:72,y:80,size:9,font:bold});
  }
  pdf.setTitle(`${displayCapaReference(report.capa_no)} — LENOG ISO CAPA Report`);pdf.setAuthor('LENOG SDN BHD');pdf.setSubject(OFFICIAL_REPORT_DOCUMENT);
  return Buffer.from(await pdf.save());
}
export const generateCapaPdf=report=>render(report);
// Development-only proof uses the same renderer to compare unfilled form geometry.
export const generateIsoFormProof=()=>render({}, {blankProof:true});
