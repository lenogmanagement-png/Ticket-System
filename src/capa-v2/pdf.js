import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';

export const OFFICIAL_REPORT_DOCUMENT = 'LENOG-OPN-DOC-10';
export const displayCapaReference = value => String(value ?? '').replace(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/, (_match, test, digits) => `${test || ''}CAPA-${digits.replace(/^0+(?=\d)/, '').padStart(3, '0')}`);
const recorded = value => value === null || value === undefined || String(value).trim() === '' ? 'Not recorded' : String(value);
const parse = value => { try { return JSON.parse(value); } catch { return null; } };
export function reportDecisions(report) {
  const events = report.history || [];
  const decision = [...events].reverse().find(event => ['approve','reject'].includes(event.action));
  const reset = [...events].reverse().find(event => ['reopen','submitReview'].includes(event.action));
  const current = decision && (!reset || decision.id > reset.id) ? decision : null;
  const approval = current?.action === 'approve' && ['Approved','Closed'].includes(report.status) ? current : null;
  const closure = report.status === 'Closed' ? [...events].reverse().find(event => event.action === 'close') : null;
  return { approval, closure, current,
    status: current ? (current.action === 'approve' ? 'Approved' : 'Rejected / Returned for changes') : report.status === 'Pending Review' ? 'Pending review' : 'Not recorded' };
}

// Maintained drawing template transcribed from the uploaded two-page
// LENOG-OPN-DOC-10, Rev 0 report. No completed-example data or stamp is used.
// Document-control values absent from that source are deliberately not invented.
export async function generateCapaPdf(report) {
  const ref = displayCapaReference(report.capa_no), f = report.reportFields || {};
  const doc = new PDFDocument({size:'A4',margin:0,bufferPages:true,
    info:{Title:`${ref} — Official CAPA Report`,Author:'LENOG',Subject:`${OFFICIAL_REPORT_DOCUMENT} Rev 0`} });
  const chunks=[];
  const finished=new Promise((resolve,reject)=>{
    doc.on('data',chunk=>chunks.push(chunk));doc.on('end',()=>resolve(Buffer.concat(chunks)));doc.on('error',reject);
  });
  doc.registerFont('Body',fileURLToPath(new URL('./fonts/DejaVuSerif.ttf',import.meta.url)));
  doc.registerFont('Bold',fileURLToPath(new URL('./fonts/DejaVuSerif-Bold.ttf',import.meta.url)));
  const left=72,width=462,bottom=800,bodyTop=107,lineHeight=10.7,fontSize=8.3;
  let y=bodyTop;
  const visible=value=>recorded(value).replace(/(?:TEST-)?CAPA-V2-\d+/g,displayCapaReference);
  function text(value,x,top,w,{font='Body',size=fontSize,align='left'}={}) {
    doc.font(font).fontSize(size).fillColor('black').text(value,x,top,{width:w,lineBreak:false,align});
  }
  function box(x,top,w,h,fill='white') {
    doc.rect(x,top,w,h).fillAndStroke(fill,'black');
  }
  function lines(value,w,font='Body') {
    if(value===' ')return [''];
    doc.font(font).fontSize(fontSize);
    const result=[];
    for(const paragraph of visible(value).replace(/\r\n?/g,'\n').split('\n')) {
      let line='';
      for(const token of paragraph.match(/\S+\s*|\s+/g)||[]) {
        if(line&&doc.widthOfString(line+token.trimEnd())>w) {result.push(line.trimEnd());line='';}
        for(const char of token) {
          if(line&&doc.widthOfString(line+char)>w) {result.push(line.trimEnd());line='';}
          line+=char;
        }
      }
      result.push(line.trimEnd());
    }
    return result;
  }
  function header() {
    doc.lineWidth(.45);
    box(left,7,93,87);box(left+93,7,297,43);box(left+390,7,72,43);
    box(left+93,50,297,21);box(left+93,71,297,23);box(left+390,50,72,44);
    doc.image(fileURLToPath(new URL('./template/lenog-logo.jpg',import.meta.url)),left+11,21,{width:72,height:58.68});
    text('CORRECTIVE AND PREVENTIVE (CAPA) REPORT',left+97,24,289,{font:'Bold',size:9,align:'center'});
    text('Rev 0',left+390,24,72,{size:9,align:'center'});
    text('DOC NO:',left+124,56,72,{size:9});
    text(ref,left+204,56,180,{size:8.5});
    text('DEPARTMENT:',left+104,77,91,{size:9});
    // The header value is bounded; the full department is always in Section 1.
    const dept=lines(report.department,187).slice(0,1)[0];
    text(dept,left+204,77,182);
    text('Doc No:',left+390,58,72,{size:8,align:'center'});
    text('LENOG-OPN-',left+390,68,72,{size:8,align:'center'});
    text('DOC-10',left+390,78,72,{size:8,align:'center'});
    y=bodyTop;
    if(report.isTestData) {
      box(left,y,width,16,'#eeeeee');text('TEST DATA — TEST REPORT',left+5,y+3,width-10,{font:'Bold'});y+=21;
    }
  }
  function page() {doc.addPage();header();}
  function ensure(height,repeat) {if(y+height>bottom){page();if(repeat)repeat();}}
  function row(values,widths,{fonts=[],minHeight=17,fill='white',repeat,aligns=[]}={}) {
    const wrapped=values.map((value,i)=>lines(value,widths[i]-10,fonts[i]||'Body'));
    const count=Math.max(...wrapped.map(value=>value.length));
    const full=Math.max(minHeight,count*lineHeight+7);
    // Keep normal rows together; exceptionally long cells split without loss.
    const availablePage=bottom-bodyTop-(report.isTestData?21:0)-(repeat?35:0);
    if(full<=availablePage)ensure(full,repeat);
    let start=0;
    while(start<count) {
      ensure(lineHeight+7,repeat);
      const take=Math.min(count-start,Math.floor((bottom-y-7)/lineHeight));
      let height=take*lineHeight+7;
      if(start===0&&take===count)height=Math.max(height,minHeight);
      let x=left;
      for(let i=0;i<widths.length;i++) {
        box(x,y,widths[i],height,fill);
        for(let line=0;line<take;line++)text(wrapped[i][start+line]||'',x+5,y+3+line*lineHeight,widths[i]-10,{font:fonts[i]||'Body',align:aligns[i]||'left'});
        x+=widths[i];
      }
      y+=height;start+=take;
      if(start<count){page();if(repeat)repeat();}
    }
  }
  function heading(label) {row([label],[width],{fonts:['Bold'],minHeight:19,fill:'#f2f2f2'});}
  function narrative(label,value,minHeight=25) {
    ensure(40);heading(label);
    row([value],[width],{minHeight,repeat:()=>heading(`${label} (continued)`)});
  }
  function detail(label,value,minHeight=16) {
    row([label,value],[145,width-145],{fonts:['Bold','Body'],minHeight,repeat:()=>heading(`${label} (continued)`)});
  }
  function actionTable(title,items) {
    const widths=[28,227,71,71,65];
    const head=()=>row(['No.',title,'By Whom','By Date','Status'],widths,{fonts:['Body','Body','Body','Body','Body'],aligns:['center','left','center','center','center'],minHeight:16});
    const continued=()=>{heading('4. Action Summary (continued)');head();};
    ensure(55);head();
    for(let i=0;i<Math.max(5,items.length);i++) {
      const action=items[i];
      // Empty template rows must never force a nearly blank continuation page.
      if(!action&&i>0&&y+43>bottom)break;
      row(action?[`${i+1}.`,action.description,action.assigned_name,action.due_date,action.status]:[' ',i===0?'Not recorded':' ',' ',' ',' '],widths,
        {minHeight:43,repeat:continued,aligns:['center','left','center','center','center']});
    }
  }
  header();
  text('CORRECTIVE AND PREVENTIVE (CAPA) REPORT',left,y,width,{font:'Bold',size:10});
  doc.moveTo(left,y+12).lineTo(left+318,y+12).stroke();y+=25;
  row(['Source of Problem:',f.sourceOfProblem,'CAPA No.',ref,'Date',report.date_issued],[97,128,59,60,35,83],{minHeight:28});
  narrative('1. Problem Description',report.description,37);
  detail('Impacted Department:',report.department,12);
  detail('Error Detected By:',f.errorDetectedBy,12);
  detail('Name Involved:',f.namesInvolved,38);
  detail('Date of Occurrence:',f.occurrenceDate,12);
  detail('Problem Identified By / Identification Date:',[recorded(f.identifiedBy),recorded(f.identificationDate)].join(' / '),23);
  detail('Event Title:',report.title,12);
  detail('Event Type:',f.eventType,12);
  narrative('Impact:',f.impact,27);
  narrative('2. Executive Summary',f.executiveSummary,47);
  narrative('3. Issue Summary',f.issueSummary,38);
  narrative('Root Cause:',report.root_cause,29);
  ensure(70);heading('4. Action Summary');
  const assigned=report.nativeActions||[];
  const corrective=assigned.filter(action=>(action.action_type||report.capa_type)!=='Preventive');
  const preventive=assigned.filter(action=>(action.action_type||report.capa_type)==='Preventive');
  actionTable('Corrective Action',corrective);
  page();
  row(['Whether Preventive Action Is Required',preventive.length?'YES':f.preventiveRequired],[310,152],{fonts:['Bold','Bold']});
  actionTable('Preventive Action',preventive);
  const review=reportDecisions(report);
  narrative('Closure Remarks:',review.closure?.note,95);
  const approval=review.approval?`${review.approval.actor_name}\n${review.approval.created_at} UTC`:'Not recorded';
  ensure(115);
  row(['Approved By and Date:','Comments:'],[225,237],{minHeight:18});
  row([approval,review.approval?.note],[225,237],{minHeight:92,repeat:()=>row(['Approved By and Date: (continued)','Comments: (continued)'],[225,237])});
  // Supplementary records retain evidence, action completion and audit context
  // without changing the official form's section sequence or approval fields.
  page();heading('Supporting Information — Saved CAPA Record');
  detail('CAPA number',ref);detail('CAPA title',report.title);detail('CAPA type',report.capa_type);
  detail('Status',report.status);detail('Issued by',report.creator_name);detail('Due date',report.due_date);
  detail('Saved version / Last saved',`${recorded(report.version)} / ${recorded(report.updated_at)}`);
  detail('Review status',review.status);
  detail('CAPA closure date',review.closure?.created_at||(report.status==='Closed'?'Not recorded':'Not applicable'));
  for(const [index,action] of assigned.entries()) {
    ensure(80);heading(`Action ${index+1} — ${action.action_type||report.capa_type||'Corrective'}`);
    detail('Action description',action.description);detail('Progress',`${action.status} / ${action.progress}%`);
    detail('Completion remarks',action.completion_note);
    const completed=action.status==='Completed'?[...(report.history||[])].reverse().find(event=>{
      const after=parse(event.after_json)?.action,before=parse(event.before_json)?.action;
      return event.action==='update_action'&&after?.id===action.id&&after.status==='Completed'&&before?.status!=='Completed';
    }):null;
    detail('Completion date',completed?.created_at||(action.status==='Completed'?'Not recorded':'Not applicable'));
    detail('Supporting evidence',action.evidence_url);detail('Evidence exception',action.evidence_exception||'Not applicable');
  }
  ensure(45);heading('Saved CAPA Comments');
  if(!report.comments?.length)detail('Comments','Not recorded');
  for(const comment of report.comments||[])detail(`${comment.author_name}\n${comment.created_at} UTC`,comment.body);
  ensure(45);heading('Relevant Status and Action History');
  if(!report.history?.length)detail('Audit history','Not recorded');
  for(const event of report.history||[]) {
    const before=parse(event.before_json),after=parse(event.after_json);
    let change='';
    if(['approve','reject','close','reopen','submit','submitReview'].includes(event.action))change=`${recorded(before?.status)} → ${recorded(after?.status)}`;
    else if(event.action==='update_action')change=`Action ${recorded(after?.action?.id)}: ${recorded(before?.action?.status)} → ${recorded(after?.action?.status)}`;
    else if(['edit','edit_assignment'].includes(event.action)&&before&&after)change=Object.keys({...before,...after}).filter(key=>!['version','updated_at'].includes(key)&&JSON.stringify(before[key])!==JSON.stringify(after[key])).map(key=>`${key}: ${typeof after[key]==='object'?JSON.stringify(after[key]):recorded(after[key])}`).join('\n');
    else if(event.action==='assign_action')change=`Action ${recorded(after?.id)}: ${recorded(after?.description)}`;
    detail(`Event ${event.id}\n${event.actor_name}\n${event.created_at} UTC`,`${event.action}\n${change}\nRemarks: ${recorded(event.note)}`);
  }
  const range=doc.bufferedPageRange();
  for(let i=0;i<range.count;i++) {
    doc.switchToPage(i);
    text(`${ref} | ${recorded(report.status)}${report.isTestData?' | TEST DATA':''}`,left,815,325,{size:7});
    text(`Page ${i+1} of ${range.count}`,left+325,815,width-325,{size:7,align:'right'});
  }
  doc.end();return finished;
}
