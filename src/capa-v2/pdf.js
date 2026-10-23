import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';

export const displayCapaReference = value => String(value ?? '').replace(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/, (_match, test, digits) => `${test || ''}CAPA-${digits.replace(/^0+(?=\d)/, '').padStart(3, '0')}`);
const recorded = value => value === null || value === undefined || String(value).trim() === '' ? 'Not recorded' : String(value);
const snapshot = value => {
  try { return JSON.parse(value); } catch { return null; }
};
const afterAction = event => snapshot(event.after_json)?.action;
const completionEvent = (report, action) => [...report.history].reverse().find(event => {
  if (event.action !== 'update_action') return false;
  const after = afterAction(event), before = snapshot(event.before_json)?.action;
  return after?.id === action.id && after.status === 'Completed' && before?.status !== 'Completed';
});

// Text and tables are drawn from saved fields, never a browser screenshot.
// Explicit line pagination keeps even a single very long table cell intact.
export async function generateCapaPdf(report) {
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true,
    info: { Title: `${displayCapaReference(report.capa_no)} — CAPA Report`, Author: 'LENOG', Subject: 'Corrective & Preventive Action Report' } });
  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  doc.registerFont('Body', fileURLToPath(new URL('./fonts/DejaVuSans.ttf', import.meta.url)));
  doc.registerFont('Bold', fileURLToPath(new URL('./fonts/DejaVuSans-Bold.ttf', import.meta.url)));
  const green = '#176747', ink = '#20372D', pale = '#EDF5F0', border = '#CDDCD3';
  const left = 40, width = doc.page.width - 80, bottom = doc.page.height - 55, lineHeight = 14;
  const ref = displayCapaReference(report.capa_no);
  const visible = value => recorded(value).replace(/(?:TEST-)?CAPA-V2-\d+/g, displayCapaReference);
  let y;
  function header() {
    doc.image(fileURLToPath(new URL('../../public/images/lenog-logo.png', import.meta.url)), left, 30, { fit: [98, 44], align: 'left', valign: 'center' });
    doc.font('Bold').fontSize(17).fillColor(green).text('LENOG', 153, 31, { width: width - 113, lineBreak: false });
    doc.fontSize(10).text('CORRECTIVE & PREVENTIVE ACTION REPORT', 153, 55, { width: width - 113, lineBreak: false });
    doc.moveTo(left, 84).lineTo(left + width, 84).strokeColor(green).lineWidth(1.4).stroke();
    doc.font('Bold').fontSize(10).fillColor(ink).text(`${ref}  |  ${report.status}`, left, 94, { width, lineBreak: false });
    y = 117;
    if (report.isTestData) {
      doc.rect(left, y, width, 24).fill(pale);
      doc.fillColor(green).font('Bold').fontSize(10).text('TEST DATA — TEST REPORT', left + 9, y + 6, { lineBreak: false });
      y += 33;
    }
  }
  function page() { doc.addPage(); header(); }
  function space(height) { if (y + height > bottom) page(); }
  function section(title) {
    space(60);
    doc.rect(left, y, width, 27).fill(green);
    doc.font('Bold').fontSize(10).fillColor('white').text(title, left + 9, y + 7, { lineBreak: false });
    y += 35;
  }
  function wrap(value, cellWidth, font) {
    doc.font(font).fontSize(9);
    const result = [];
    for (const paragraph of visible(value).replace(/\r\n?/g, '\n').split('\n')) {
      let line = '';
      // Prefer whole words; split long evidence URLs by actual font widths.
      for (const token of paragraph.match(/\S+\s*|\s+/g) || []) {
        if (line && doc.widthOfString(line + token.trimEnd()) > cellWidth) { result.push(line.trimEnd()); line = ''; }
        for (const char of token) {
          if (line && doc.widthOfString(line + char) > cellWidth) { result.push(line.trimEnd()); line = ''; }
          line += char;
        }
      }
      result.push(line);
    }
    return result;
  }
  function row(label, value) {
    const labelWidth = 146;
    const a = wrap(label, labelWidth - 16, 'Bold'), b = wrap(value, width - labelWidth - 16, 'Body');
    const count = Math.max(a.length, b.length);
    const fullHeight = count * lineHeight + 12;
    if (fullHeight <= bottom - (report.isTestData ? 150 : 117)) space(fullHeight);
    let start = 0;
    while (start < count) {
      space(lineHeight + 12);
      const take = Math.min(count - start, Math.floor((bottom - y - 12) / lineHeight));
      const height = take * lineHeight + 12;
      doc.rect(left, y, labelWidth, height).fill(pale);
      doc.rect(left, y, width, height).lineWidth(0.5).strokeColor(border).stroke();
      doc.moveTo(left + labelWidth, y).lineTo(left + labelWidth, y + height).stroke();
      for (let i = 0; i < take; i++) {
        doc.font('Bold').fontSize(9).fillColor(ink).text(a[start + i] || '', left + 8, y + 6 + i * lineHeight, { lineBreak: false });
        doc.font('Body').fontSize(9).text(b[start + i] || '', left + labelWidth + 8, y + 6 + i * lineHeight, { lineBreak: false });
      }
      y += height; start += take;
      if (start < count) page();
    }
  }
  header();
  section('SECTION 1 — CAPA INFORMATION');
  for (const [label, value] of [
    ['CAPA number', ref], ['CAPA title', report.title], ['CAPA type', report.capa_type], ['Status', report.status],
    ['Date issued', report.date_issued], ['Due date', report.due_date], ['Issued by', report.creator_name],
    ['Issued to / Department', report.department], ['Saved version', report.version], ['Last saved', report.updated_at],
  ]) row(label, value);
  y += 12;
  section('SECTION 2 — FINDING DETAILS');
  row('Nonconformity description', report.description);
  row('Root cause', report.root_cause);
  y += 12;
  section('SECTION 3 — CORRECTIVE / PREVENTIVE ACTIONS');
  if (!report.nativeActions.length) row('Assigned actions', 'Not recorded');
  for (const [index, action] of report.nativeActions.entries()) {
    space(65);
    row(`Action ${index + 1} (ID ${action.id})`, action.description);
    row('Responsible personnel', action.assigned_name);
    row('Target completion date', action.due_date);
    row('Action status / Progress', `${action.status} / ${action.progress}%`);
    row('Completion remarks', action.completion_note);
    row('Completion date', action.status === 'Completed' ? completionEvent(report, action)?.created_at : 'Not applicable');
    row('Supporting evidence', action.evidence_url);
    row('Evidence exception', action.evidence_exception || 'Not applicable');
    y += 10;
  }
  section('SECTION 4 — REVIEW AND APPROVAL');
  const events = report.history;
  const decision = [...events].reverse().find(event => ['approve', 'reject'].includes(event.action));
  const reset = [...events].reverse().find(event => ['reopen', 'submitReview'].includes(event.action));
  const currentDecision = decision && (!reset || decision.id > reset.id) ? decision : null;
  const reviewStatus = currentDecision ? (currentDecision.action === 'approve' ? 'Approved' : 'Rejected / Returned for changes')
    : report.status === 'Pending Review' ? 'Pending review' : 'Not recorded';
  row('Review status', reviewStatus);
  row('Reviewing System Administrator', currentDecision?.actor_name);
  row('Review date', currentDecision?.created_at);
  row('Approval / rejection remarks', currentDecision?.note);
  const closure = [...events].reverse().find(event => event.action === 'close');
  row('CAPA closure date', report.status === 'Closed' ? closure?.created_at : 'Not applicable');
  y += 12;
  section('SECTION 5 — COMMENTS AND HISTORY');
  if (!report.comments.length) row('Saved comments', 'Not recorded');
  for (const comment of report.comments) row(`Comment ${comment.id}\n${comment.created_at}\n${comment.author_name}`, comment.body);
  y += 10;
  if (!events.length) row('Audit history', 'Not recorded');
  for (const event of events) {
    space(120);
    row(`Event ${event.id}\n${event.created_at}\n${event.actor_name}`, `${event.action.replace(/_/g, ' ')}\nRemarks: ${recorded(event.note)}`);
    // Show recorded changes rather than repeating an unchanged finding in every
    // workflow snapshot. Action snapshots retain completion/evidence changes.
    const before = snapshot(event.before_json), after = snapshot(event.after_json);
    if (event.action === 'create' && after) {
      row('Record created', `${visible(after.capa_no)}\n${recorded(after.title)}\nStatus: ${recorded(after.status)}`);
    } else if (before && after) {
      const changes = Object.keys({ ...before, ...after }).filter(key => !['version', 'updated_at'].includes(key) && JSON.stringify(before[key]) !== JSON.stringify(after[key]));
      for (const key of changes) {
        row(`${key.replace(/_/g, ' ')} — before`, typeof before[key] === 'object' ? JSON.stringify(before[key], null, 2) : before[key]);
        row(`${key.replace(/_/g, ' ')} — after`, typeof after[key] === 'object' ? JSON.stringify(after[key], null, 2) : after[key]);
      }
      if (!changes.length) row('Recorded changes', 'No field changes recorded');
    } else {
      row('Before', event.before_json || 'Not applicable');
      row('After', after ? JSON.stringify(after, null, 2) : event.after_json);
    }
    y += 10;
  }
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(i);
    // Footers live below the body margin; prevent PDFKit's aligned text wrapper
    // from creating another page when writing into that reserved footer area.
    doc.page.margins.bottom = 20;
    const footerY = doc.page.height - 37;
    doc.moveTo(left, footerY - 9).lineTo(left + width, footerY - 9).strokeColor(border).stroke();
    doc.font('Body').fontSize(8).fillColor(green).text(`LENOG | ${ref}${report.isTestData ? ' | TEST DATA' : ''}`, left, footerY, { lineBreak: false });
    doc.text(`Page ${i + 1} of ${range.count}`, left, footerY, { width, align: 'right', lineBreak: false });
  }
  doc.end();
  return finished;
}
