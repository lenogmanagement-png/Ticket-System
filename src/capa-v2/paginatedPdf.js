// Proposed continuation format. Never modifies the supplied Rev 0 master.
import { readFileSync } from 'node:fs';
import { PDFDocument, PDFArray, PDFName, decodePDFRawStream, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { officialPdfFonts, requireFontCharacters } from './pdfFonts.js';
import { reportPdfDetails } from './reviewDetails.js';
import { CapaError } from '../capa/errors.js';

export const PROPOSED_REPORT_DOCUMENT = 'PROPOSED CAPA continuation format - pending document-control approval';
export const PROPOSED_NOTICE = 'PROPOSED CONTINUATION FORMAT - DOCUMENT-CONTROL APPROVAL PENDING';
const MASTER=readFileSync(new URL('./template/controlled-master.pdf',import.meta.url));
const W=595.44,H=841.68,LEFT=72,RIGHT=532.72,WIDTH=RIGHT-LEFT,START=107,BOTTOM=766,SIZE=9,LEADING=11.4,PAD=5.16;
const black=rgb(0,0,0),grey=rgb(.95,.95,.95);
const date=value=>/^\d{4}-\d{2}-\d{2}$/.test(value||'')?value.split('-').reverse().join('/'):String(value||'');
const reference=value=>String(value??'').replace(/^DRAFT-.*$/,'').replace(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/,(_,test,n)=>`${test||''}CAPA-${n.replace(/^0+(?=\d)/,'').padStart(3,'0')}`);

// Keep every character, explicit paragraph break and numbered/bulleted item.
// Widths come from the very font that is embedded and used for drawing.
export function wrapReportText(value,font,width,size=SIZE){
 const text=String(value??'').replace(/\r\n?/g,'\n');
 try{requireFontCharacters(text);}catch(error){throw new CapaError(400,'CAPA_FONT_UNSUPPORTED',error.message);}
 if(!text)return [];
 const lines=[];
 for(const paragraph of text.split('\n')){
  if(!paragraph){lines.push('');continue;}
  let rest=paragraph;
  while(rest){
   const chars=Array.from(rest);let low=1,high=chars.length,fit=0;
   while(low<=high){const mid=Math.floor((low+high)/2);if(font.widthOfTextAtSize(chars.slice(0,mid).join(''),size)<=width){fit=mid;low=mid+1;}else high=mid-1;}
   if(!fit)throw new CapaError(400,'CAPA_RENDER_WIDTH','A character cannot fit the report column at the official font size.');
   if(fit===chars.length){lines.push(rest);break;}
   // Prefer a word boundary but retain its whitespace in the rendered text.
   let split=fit;for(let i=fit-1;i>0;i--){if(/\s/u.test(chars[i])){split=i+1;break;}}
   lines.push(chars.slice(0,split).join(''));rest=chars.slice(split).join('');
  }
 }
 return lines;
}

async function exactHeader(pdf){
 const source=await PDFDocument.load(MASTER),page=source.getPage(0),refs=page.node.Contents();
 const stream=(refs instanceof PDFArray?refs.asArray():[refs]).map(ref=>Buffer.from(decodePDFRawStream(source.context.lookup(ref)).decode()).toString('latin1')).join('\n');
 // The original header is a balanced marked-content block ending immediately
 // before the first body MCID. Retain its original fonts, lines and logo image.
 const body=stream.indexOf('/Span <</MCID 0/');
 if(body<0||!stream.slice(0,body).includes('/Image11 Do'))throw new CapaError(503,'CAPA_HEADER_SOURCE','The controlled header could not be extracted safely.');
 page.node.set(PDFName.of('Contents'),source.context.register(source.context.flateStream(Buffer.from(stream.slice(0,body),'latin1'))));
 const header=await pdf.embedPage(page,{left:0,right:W,bottom:H-100,top:H});await header.embed();
 const titleEnd=stream.indexOf('/Span <</MCID 1/');
 if(titleEnd<body)throw new CapaError(503,'CAPA_HEADER_SOURCE','The controlled report title could not be extracted safely.');
 page.node.set(PDFName.of('Contents'),source.context.register(source.context.flateStream(Buffer.from(stream.slice(body,titleEnd),'latin1'))));
 const title=await pdf.embedPage(page,{left:0,right:W,bottom:H-120,top:H-100});
 return {header,title};
}

export async function generatePaginatedCapaPdf(report){
 const pdf=await PDFDocument.create();pdf.registerFontkit(fontkit);
 const body=await pdf.embedFont(officialPdfFonts.body.bytes,{subset:true}),bold=await pdf.embedFont(officialPdfFonts.bold.bytes,{subset:true});
 const {header,title}=await exactHeader(pdf),pages=[],layout=[];
 let page,y;
 const f=report.reportFields||{},review=reportPdfDetails(report);
 const department=report.issuingDepartment??report.issuing_department??'';
 const departmentOverflow=wrapReportText(department,body,180.26).length*10.4>21.24;
 const draw=(text,x,top,font=body,size=SIZE)=>{if(text)page.drawText(text,{x,y:H-top-size,size,font,color:black});};
 const rect=(x,top,width,height,fill)=>page.drawRectangle({x,y:H-top-height,width,height,borderWidth:.48,borderColor:black,...(fill?{color:fill}:{})});
 function newPage(){
  page=pdf.addPage([W,H]);pages.push(page);page.drawPage(header,{x:0,y:H-100,width:W,height:100});y=START;
  const lines=wrapReportText(departmentOverflow?'See Issuing Department below':department,body,180.26);
  lines.forEach((line,i)=>draw(line,274.64,71.46+(21.24-lines.length*10.4)/2+i*10.4));
 }
 function heading(title,height=20){
  rect(LEFT,y,WIDTH,height,grey);draw(title,LEFT+PAD,y+4,bold,10.02);layout.push({kind:'heading',page:pages.length,title,top:y,height});y+=height;
 }
 function ensure(height){if(y+height>BOTTOM+.001)newPage();}
 // Each cell is an independent line queue. Small rows stay together; rows
 // taller than half a page can flow into the remaining space to avoid blank
 // continuation pages. Its identity/PIC/date/status repeat on each part.
 function row(cells,{minimum=18,repeat,keepHeading=0,padding=4,keepTogetherLimit=BOTTOM-START-keepHeading,grid=true}={}){
  const prepared=cells.map(cell=>({...cell,font:cell.bold?bold:body,lines:wrapReportText(cell.value,cell.bold?bold:body,cell.width-PAD*2)}));
  const total=Math.max(1,...prepared.map(c=>c.lines.length)),height=Math.max(minimum,total*LEADING+padding*2);
  if(height<=keepTogetherLimit && y+height>BOTTOM+.001){newPage();repeat?.();}
  let offset=0;
  do{
   let count=Math.floor((BOTTOM-y-padding*2)/LEADING);
   if(count<1){newPage();repeat?.();count=Math.floor((BOTTOM-y-padding*2)/LEADING);}
   const take=Math.min(total-offset,count),last=offset+take>=total;
   const h=last?Math.max(minimum,take*LEADING+padding*2):take*LEADING+padding*2;
   // A minimum row can be taller than its text, so respect it at the page end.
   if(y+h>BOTTOM+.001){newPage();repeat?.();continue;}
   let x=LEFT;if(!grid)rect(LEFT,y,WIDTH,h);
   prepared.forEach(cell=>{
    if(grid)rect(x,y,cell.width,h);
    const lines=offset&&cell.repeat&&cell.lines.length*LEADING<=h-padding*2?cell.lines:cell.lines.slice(offset,offset+take);
    lines.forEach((line,i)=>draw(line,x+PAD,y+padding+i*LEADING,cell.font));
    layout.push({page:pages.length,field:cell.field||'',x:x+PAD,top:y+padding,width:cell.width-PAD*2,height:h-padding*2,lines:[...lines]});
    x+=cell.width;
   });
   y+=h;offset+=take;
   if(offset<total){newPage();repeat?.();}
  }while(offset<total);
 }
 function narrative(title,value,minimum,{headingHeight=20,size=10.02}={}){
  const repeat=()=>heading(`${title} (continued)`,headingHeight);
  const required=Math.max(minimum,wrapReportText(value,body,WIDTH-PAD*2).length*LEADING+8);
  ensure(headingHeight+(required<=300?required:Math.max(30,minimum)));
  if(size===SIZE){rect(LEFT,y,WIDTH,headingHeight);draw(title,LEFT+PAD,y+4,bold);y+=headingHeight;}else heading(title,headingHeight);
  row([{value,width:WIDTH,field:title}],{minimum,repeat,keepHeading:headingHeight,keepTogetherLimit:300});
 }
 function inline(label,value,minimum=11.1){
  // A flexible label/value row preserves the official field names and sequence.
  const labelWidth=Math.min(185,bold.widthOfTextAtSize(label,SIZE)+PAD*2+1);
  row([{value:label,width:labelWidth,bold:true,repeat:true},{value,width:WIDTH-labelWidth,field:label}],{minimum,repeat:()=>{},padding:1,grid:false});
 }
 function actionTable(type){
  const widths=[28.38,226.58,70.88,70.86,WIDTH-396.7];
  const tableHeading=()=>{
   ensure(20+22+42);
   if(type==='Corrective')heading('4. Action Summary');
   else inline('Whether Preventive Action Is Required',f.preventiveRequired||'',20);
   const columns=['No.',`${type} Action`,'By Whom','By Date','Status'];
   let x=LEFT;columns.forEach((label,i)=>{rect(x,y,widths[i],22);draw(label,x+PAD,y+5);x+=widths[i];});y+=22;
  };
  const continuation=()=>{
   heading(`4. Action Summary - ${type} Actions (continued)`);
   let x=LEFT;['No.',`${type} Action`,'By Whom','By Date','Status'].forEach((label,i)=>{rect(x,y,widths[i],22);draw(label,x+PAD,y+5);x+=widths[i];});y+=22;
  };
  const entries=(report.nativeActions||[]).filter(a=>(a.action_type||report.capa_type)===type).filter(a=>a.proposal_state!=='Withdrawn');
  const numbered=new Map(entries.map((action,i)=>[action.action_number||i+1,action]));
  if(numbered.size!==entries.length)throw new CapaError(400,'CAPA_ACTION_NUMBER_INVALID',`${type} actions contain duplicate action numbers. Correct the action mapping before generating the report.`);
  // Actual records determine the table length. Do not paginate unused paper
  // form slots into empty continuation pages. An empty group retains one row.
  const numbers=(numbered.size?[...numbered.keys()]:[1]).sort((a,b)=>a-b);
  const valuesFor=(number,action)=>{const proposed=action.proposal_state==='Proposed';return [`${number}.`,action.description||'',proposed?(action.proposed_personnel||action.assigned_name||''):action.assigned_name||'',date(proposed?(action.proposed_due_date||action.due_date):action.due_date),proposed?'Proposed':action.status||''];};
  const first=numbered.get(numbers[0]);
  if(first){const needed=Math.max(42,...valuesFor(numbers[0],first).map((value,i)=>wrapReportText(value,body,widths[i]-PAD*2).length*LEADING+8));if(needed<=300)ensure(42+needed);}
  tableHeading();
  for(const number of numbers){
   const values=valuesFor(number,numbered.get(number)||{});
   row(values.map((value,i)=>({value,width:widths[i],field:`${type} Action ${number} ${i}`,repeat:i!==1})),{minimum:42,repeat:continuation,keepHeading:42,keepTogetherLimit:300});
  }
 }
 newPage();
 page.drawPage(title,{x:0,y:H-120,width:W,height:20});y=132;
 row([{value:'Source of Problem:',width:96.68},{value:f.sourceOfProblem,width:128.34,field:'Source of Problem'},{value:'CAPA No.',width:58.52},{value:reference(report.capa_no),width:28.68,field:'CAPA Number'},{value:'Date',width:42.54},{value:date(report.date_issued||report.dateIssued),width:WIDTH-354.76,field:'Date Issued'}],{minimum:27.6});
 if(departmentOverflow)inline('Issuing Department:',department);
 narrative('1. Problem Description',report.description,35.64);
 inline('Impacted Department:',report.department);
 inline('Error Detected By:',f.errorDetectedBy);
 inline('Name Involved:',f.namesInvolved,31.8);
 inline('Date of Occurrence:',date(f.occurrenceDate));
 inline('Date of Problem Identified By:',date(f.identificationDate));
 inline('Event Title:',report.title);
 inline('Event Type:',f.eventType);
 inline('Impact:',f.impact,30);
 narrative('2. Executive Summary',f.executiveSummary,57.6);
 narrative('3. Issue Summary',f.issueSummary,74.76);
 narrative('Root Cause:',report.root_cause||report.rootCause,25,{headingHeight:16,size:SIZE});
 actionTable('Corrective');
 // The original form puts prevention/closure on its second page. Preserve
 // that baseline for short reports without imposing a maximum page count.
 if(pages.length===1)newPage();
 actionTable('Preventive');
 // Empty digital review panels may use their remaining space instead of
 // creating a continuation page solely for blank signature/remark boxes.
 const emptyReview=!review.closureRemarks&&!review.approval&&!review.approverComments;
 const remaining=BOTTOM-y;
 const closureMinimum=emptyReview&&remaining>=84?Math.min(115,remaining-16-20-28):115;
 narrative('Closure Remarks:',review.closureRemarks,closureMinimum,{headingHeight:16,size:SIZE});
 // Keep the short signature panel and comments together when possible. If
 // comments span pages the authenticated identity/date repeats on every part.
 const approvedText=review.approval?`${review.approvedBy}\n${review.approvalDate||''}`:'';
 const approvalMinimum=!review.approval&&!review.approverComments?Math.min(100,Math.max(28,BOTTOM-y-20)):100;
 const approvalHeight=Math.max(approvalMinimum,wrapReportText(approvedText,body,225.02-PAD*2).length*LEADING+8,wrapReportText(review.approverComments,body,WIDTH-225.02-PAD*2).length*LEADING+8);
 ensure(20+(approvalHeight<=BOTTOM-START-20?approvalHeight:100));
 const approvalHeading=()=>{let x=LEFT;for(const[label,width]of [['Approved By and Date:',225.02],['Comments:',WIDTH-225.02]]){rect(x,y,width,20);draw(label,x+PAD,y+4,bold);x+=width;}y+=20;};
 approvalHeading();
 row([{value:approvedText,width:225.02,repeat:true,field:'Approved By and Date'},{value:review.approverComments,width:WIDTH-225.02,field:'Approver Comments'}],{minimum:approvalMinimum,repeat:approvalHeading,keepHeading:20});
 for(let i=0;i<pages.length;i++){
  page=pages[i];draw(PROPOSED_NOTICE,LEFT,785,bold,7);
  draw(`CAPA ${reference(report.capa_no)} - Continuation report`,LEFT,800,body,8);
  const label=`Page ${i+1} of ${pages.length}`;draw(label,RIGHT-body.widthOfTextAtSize(label,8),800,body,8);
 }
 pdf.setTitle(`${reference(report.capa_no)} - CAPA Report - PROPOSED`);pdf.setSubject(PROPOSED_REPORT_DOCUMENT);pdf.setCreator('LENOG CAPA - proposed continuation');
 return {bytes:Buffer.from(await pdf.save()),document:PROPOSED_REPORT_DOCUMENT,proposed:true,pageCount:pages.length,layout};
}
