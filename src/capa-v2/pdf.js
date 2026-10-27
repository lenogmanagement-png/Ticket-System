import { generatePaginatedCapaPdf } from './paginatedPdf.js';
import { readFileSync } from 'node:fs';
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { officialPdfFonts, requireFontCharacters } from './pdfFonts.js';
import { reportPdfDetails } from './reviewDetails.js';
import { CapaError } from '../capa/errors.js';
export { reportDecisions } from './reviewDetails.js';

export const OFFICIAL_REPORT_DOCUMENT = 'CAPA Report Template — Rev 0 — supplied two-page controlled form';
export const displayCapaReference = value => String(value ?? '').replace(/^DRAFT-.*$/, '').replace(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/, (_match, test, digits) => `${test || ''}CAPA-${digits.replace(/^0+(?=\d)/, '').padStart(3, '0')}`);
const MASTER = readFileSync(new URL('./template/controlled-master.pdf', import.meta.url));
const SIZE = 9, LEADING = 10.4;
// Original PDF stream: 269.48 748.38 190.58 22.44 re; page height 841.68.
// Keep its horizontal 5.16 pt padding and 0.6 pt vertical ink clearance.
export const HEADER_DEPARTMENT_AREA = Object.freeze({ x:274.64, top:71.46, width:180.26, height:21.24 });
const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value.split('-').reverse().join('/') : '';
const bullets = value => String(value ?? '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean).map(line => `- ${line.replace(/^(?:[-–—*]\s+|•\s*)/, '')}`).join('\n');
function inkMetrics(text, size, face = officialPdfFonts.body.face) {
  const {glyphs,positions}=face.layout(text),scale=size/face.unitsPerEm;
  let above=0,below=0;
  glyphs.forEach((glyph,i)=>{
    if(!glyph.path.commands.length)return;
    above=Math.max(above,(glyph.bbox.maxY+positions[i].yOffset)*scale);
    below=Math.max(below,-(glyph.bbox.minY+positions[i].yOffset)*scale);
  });
  return {above,below};
}
const overflow = (label, detail = '') => { throw new CapaError(400, 'CAPA_CONTINUATION_REQUIRED', `${label} exceeds the capacity of the official two-page CAPA form. An approved continuation method is required; no content has been truncated. Save as Draft to retain your information.${detail ? ` ${detail}` : ''}`); };

// Measured blank cell interiors of the uploaded PDF, in points from its top.
// Original page streams, embedded logo, typography, labels, borders, signatures
// and all ten approved action rows are retained. No rows/pages are rebuilt.
async function render(report, { blankProof = false } = {}) {
  if (blankProof) return Buffer.from(MASTER);
  const pdf = await PDFDocument.load(MASTER); pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(officialPdfFonts.body.bytes, { subset: true });
  const pages = pdf.getPages();
  function put(page, label, value, x, top, width, height, size = SIZE, fitInk = false, centerInk = false) {
    const text = String(value ?? '').trim(); if (!text) return;
    try { requireFontCharacters(text); } catch (error) { throw new CapaError(400, 'CAPA_FONT_UNSUPPORTED', error.message); }
    const lines = [];
    for (const paragraph of text.replace(/\r\n?/g, '\n').split('\n')) {
      let line = '';
      for (const word of paragraph.split(/\s+/).filter(Boolean)) {
        if (font.widthOfTextAtSize(word, size) > width) {
          // Wrap long references/words without changing or dropping characters.
          if (line) { lines.push(line); line = ''; }
          for (const char of word) {
            if (font.widthOfTextAtSize(line + char, size) > width) { lines.push(line); line = ''; }
            line += char;
          }
        } else if (line && font.widthOfTextAtSize(`${line} ${word}`, size) > width) { lines.push(line); line = word; }
        else line += `${line ? ' ' : ''}${word}`;
      }
      lines.push(line);
    }
    if(fitInk){
      // Use the actual wrapped glyph outlines, including descenders and accents.
      // Keep the 9 pt font; tighter leading is allowed only with a visible gap
      // between ink bounds, never overlapping the label, borders or other lines.
      const metrics=lines.map(line=>line ? inkMetrics(line,size) : {above:size,below:0}),gap=.6;
      const minimum=metrics.reduce((total,m)=>total+m.above+m.below,0)+gap*(lines.length-1);
      if(minimum>height+.001)overflow(label, `${lines.length} wrapped lines at ${size} pt require at least ${minimum.toFixed(1)} pt height; this field has ${height.toFixed(1)} pt height and ${width.toFixed(1)} pt width. Review this field’s wording and intentional paragraph breaks, or obtain an approved continuation method.`);
      let baselines=[top+metrics[0].above];
      for(let i=1;i<lines.length;i++)baselines.push(baselines[i-1]+Math.max(LEADING,metrics[i-1].below+metrics[i].above+gap));
      if(baselines.at(-1)+metrics.at(-1).below>top+height){
        const spacing=gap+(height-minimum)/Math.max(1,lines.length-1);
        baselines=[top+metrics[0].above];
        for(let i=1;i<lines.length;i++)baselines.push(baselines[i-1]+metrics[i-1].below+metrics[i].above+spacing);
      }
      const offset=centerInk?Math.max(0,top+height-baselines.at(-1)-metrics.at(-1).below)/2:0;
      lines.forEach((line,i)=>pages[page].drawText(line,{x,y:pages[page].getHeight()-baselines[i]-offset,size,font,color:rgb(0,0,0)}));
      return;
    }
    const descent=-officialPdfFonts.body.face.descent/officialPdfFonts.body.face.unitsPerEm*size;
    if (size+descent+(lines.length-1)*LEADING > height + .01) overflow(label);
    lines.forEach((line, i) => pages[page].drawText(line, { x, y: pages[page].getHeight() - top - size - i * LEADING, size, font, color: rgb(0,0,0) }));
  }
  const f = report.reportFields || {}, review = reportPdfDetails(report);
  for (let page = 0; page < 2; page++) {
    // No approved document-control number is provided by the source or current
    // database. Its blank cells remain blank, distinct from the CAPA reference.
    // Issuing department comes only from the issuer's authorized account.
    // Missing account information stays blank; never substitute impacted departments.
    const area=HEADER_DEPARTMENT_AREA;
    put(page, 'Header department (issuing department)', report.issuingDepartment ?? report.issuing_department, area.x, area.top, area.width, area.height, SIZE, true, true);
  }
  put(0, 'Source of Problem', f.sourceOfProblem, 174, 135, 118, 22);
  put(0, 'CAPA reference', displayCapaReference(report.capa_no), 356, 135, 27, 22);
  put(0, 'Date Issued', date(report.date_issued), 432, 140, 95, 13);
  // Original cell: top 180.38, bottom 216.02 (35.64 pt). Keep 0.6 pt
  // ink clearance and original horizontal padding; measure only description.
  put(0, 'Problem Description', report.description, 77.4, 180.98, 449, 34.44, SIZE, true);
  put(0, 'Impacted Department', report.department, 170, 215.9, 356, 11.1);
  put(0, 'Error Detected By', f.errorDetectedBy, 156, 227, 370, 11.1);
  put(0, 'Names Involved', f.namesInvolved, 144, 238.1, 382, 31.8);
  put(0, 'Date of Occurrence', date(f.occurrenceDate), 161, 269.9, 365, 11.1);
  put(0, 'Date of Problem Identified By', date(f.identificationDate), 201, 281, 325, 11.1);
  put(0, 'Event Title', report.title, 129, 292.1, 397, 11.1);
  put(0, 'Event Type', f.eventType, 130, 303.2, 396, 11.1);
  put(0, 'Impact', f.impact, 114, 314.3, 412, 29);
  put(0, 'Executive Summary', f.executiveSummary, 77.4, 366, 449, 53);
  put(0, 'Issue Summary', bullets(f.issueSummary), 77.4, 447, 449, 70);
  // Original root-cause cell: top 519.92, bottom 553.36. The original
  // heading baseline is 528.32; leave 0.6 pt clear of its ink and the bottom.
  const rootTop=528.32+inkMetrics('Root Cause:',SIZE,officialPdfFonts.bold.face).below+.6;
  put(0, 'Root Cause', bullets(report.root_cause), 77.4, rootTop, 449, 553.36-.6-rootTop, SIZE, true);
  const all = report.nativeActions || [];
  for (const type of ['Corrective', 'Preventive']) {
    const entries = all.filter(a => (a.action_type || report.capa_type) === type).filter(a=>!(type==='Preventive'&&f.preventiveRequired==='NO'&&a.proposal_state==='Proposed'&&!a.description?.trim()&&!a.assigned_name&&!a.due_date));
    if (entries.length > 5 || entries.some(a => (a.action_number || 0) > 5)) overflow(`${type} actions (maximum five approved rows)`);
    // Retained saved actions remain represented even if the saved choice is NO.
    // The explicit choice is never inferred from their presence.
    const bounds = type === 'Corrective'
      ? [[0,588,626],[0,631,672],[0,677,718],[0,723,764],[1,107,148]]
      : [[1,179,215],[1,220,258],[1,263,300],[1,305,343],[1,348,400]];
    for (const [index, action] of entries.entries()) {
      const n = (action.action_number || index + 1) - 1, [page, top, bottom] = bounds[n];
      put(page, `${type} Action ${n+1}`, action.description, 106, top, 215, bottom-top);
      put(page, `${type} Action ${n+1} personnel`, action.assigned_name, 333, top, 59, bottom-top);
      put(page, `${type} Action ${n+1} target date`, date(action.due_date), 403, top, 60, bottom-top);
      put(page, `${type} Action ${n+1} status`, action.status, 474, top, 53, bottom-top);
    }
  }
  // Select the paper form's existing YES/NO choice by striking the unselected
  // option. This retains the original text and grid, with no replacement label.
  if (['YES','NO'].includes(f.preventiveRequired)) {
    const [x,end] = f.preventiveRequired === 'YES' ? [405.7,419.2] : [381.22,398.725];
    pages[1].drawLine({start:{x,y:685.25},end:{x:end,y:685.25},thickness:.7,color:rgb(0,0,0)});
  }
  put(1, 'Closure Remarks', review.closureRemarks, 77.4, 418, 449, 115);
  if (review.approval) put(1, 'Approved By and Date', `${review.approvedBy}\n${review.approvalDate || ''}`, 77.4, 551, 214, 90);
  put(1, 'Approver Comments', review.approverComments, 303, 551, 223, 90);
  pdf.setTitle(`${displayCapaReference(report.capa_no)} — CAPA Report`);
  pdf.setSubject(OFFICIAL_REPORT_DOCUMENT);
  return Buffer.from(await pdf.save());
}
export const generateCapaPdf = report => render(report);
export const generateIsoFormProof = () => render({}, {blankProof:true});

// Normal reports retain the controlled form. Capacity overflow automatically uses
// the measured continuation layout; other rendering failures remain visible.
// Explicit false is reserved for callers verifying the original controlled form.
export async function generateCapaReport(report,{allowProposedContinuation='auto'}={}){
  if(allowProposedContinuation===true)return generatePaginatedCapaPdf(report);
  try {
    return {bytes:await generateCapaPdf(report),document:OFFICIAL_REPORT_DOCUMENT,proposed:false,pageCount:2};
  } catch(error) {
    if(!allowProposedContinuation || error.code!=='CAPA_CONTINUATION_REQUIRED')throw error;
    return generatePaginatedCapaPdf(report);
  }
}
