import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';

const asset = path => fileURLToPath(new URL(path, import.meta.url));
const fonts = {
  regular: asset('../capa-v2/fonts/DejaVuSans.ttf'),
  bold: asset('../capa-v2/fonts/DejaVuSans-Bold.ttf'),
};
const logo = asset('../../public/images/lenog-shell-logo.png');
export const reportTimes = date => ({
  utc: `${date.toLocaleString('en-GB', { timeZone: 'UTC', hourCycle: 'h23' })} UTC`,
  kuching: `${date.toLocaleString('en-GB', { timeZone: 'Asia/Kuching', hourCycle: 'h23' })} Asia/Kuching (UTC+8)`,
});
const text = value => value === null || value === undefined || String(value).trim() === '' ? 'Not recorded' : String(value);
const green = '#0b3d2e', teal = '#0f766e', muted = '#526b61', border = '#d6e9e1';

// A separate report renderer: never imports or alters the controlled ISO CAPA PDF.
export function summaryPdf(report) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 42, bufferPages: true,
      info: { Title: report.title, Author: 'LENOG Management System', Subject: report.period } });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk)); doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    try {
      doc.registerFont('Body', fonts.regular).registerFont('Bold', fonts.bold);
      const times = reportTimes(report.generatedAt);
      let y = 42, landscape = false;
      const width = () => doc.page.width - 84;
      const bottom = () => doc.page.height - 66;
      function label(value, x, top, w, size = 9, face = 'Body', color = green) {
        doc.font(face).fontSize(size).fillColor(color);
        doc.text(text(value), x, top, { width: w, lineGap: 2, paragraphGap: 0 });
      }
      function page(wide = landscape) {
        landscape = wide;
        doc.addPage({ size: 'A4', layout: wide ? 'landscape' : 'portrait', margin: 42 });
        y = 42;
        label('LENOG Management System', 42, y, width(), 10, 'Bold');
        label(report.title, 42, y + 18, width(), 9, 'Body', muted);
        doc.moveTo(42, y + 38).lineTo(doc.page.width - 42, y + 38).strokeColor(border).stroke();
        y += 52;
      }
      function ensure(height) { if (y + height > bottom()) page(); }
      function paragraph(value, size = 9) {
        doc.font('Body').fontSize(size);
        const height = doc.heightOfString(text(value), { width: width(), lineGap: 2 });
        ensure(height + 10); label(value, 42, y, width(), size, 'Body', muted); y += height + 10;
      }
      function heading(value) {
        ensure(44); label(value.toUpperCase(), 42, y, width(), 11, 'Bold'); y += 28;
      }
      doc.image(logo, 42, 42, { fit: [40, 45] });
      label('LENOG Management System', 94, 44, width() - 52, 13, 'Bold');
      label(report.title, 94, 68, width() - 52, 18, 'Bold'); y = 112;
      paragraph(`Reporting period: ${report.period}`);
      paragraph(`Generated: ${times.utc}\nLocal reference: ${times.kuching}`);
      paragraph(`Access scope: ${report.scope}`);
      for (const note of report.notes || []) paragraph(note);
      heading('Executive summary');
      for (let i = 0; i < report.kpis.length; i += 2) {
        ensure(68);
        for (const [offset, [name, value]] of report.kpis.slice(i, i + 2).entries()) {
          const w = (width() - 12) / 2, x = 42 + offset * (w + 12);
          doc.roundedRect(x, y, w, 56, 6).fillAndStroke('#f0faf6', border);
          doc.moveTo(x + 6, y).lineTo(x + w - 6, y).strokeColor(teal).lineWidth(2).stroke().lineWidth(1);
          label(name, x + 12, y + 8, w - 24, 8, 'Body', muted);
          label(value, x + 12, y + 26, w - 24, 15, 'Bold', teal);
        }
        y += 68;
      }
      for (const chart of report.charts || []) {
        heading(chart.title);
        if (!chart.rows.length) { paragraph('No data in this authorized scope.'); continue; }
        const max = Math.max(1, ...chart.rows.map(([, value]) => value));
        for (const [name, value] of chart.rows) {
          doc.font('Body').fontSize(8);
          const h = Math.max(25, doc.heightOfString(text(name), { width: 155, lineGap: 2 }) + 8);
          if (y + h > bottom()) { page(); heading(`${chart.title} (continued)`); }
          label(name, 42, y + 2, 155, 8);
          const track = width() - 215;
          doc.roundedRect(207, y + 3, track, 9, 3).fill('#eef6f2');
          if (value > 0) doc.roundedRect(207, y + 3, Math.max(1, track * value / max), 9, 2).fill(teal);
          label(Number(value).toLocaleString('en-GB'), 42 + width() - 42, y, 42, 8, 'Bold');
          y += h;
        }
        y += 12;
      }
      for (const table of report.tables || []) {
        page(true); heading(table.title);
        if (table.note) paragraph(table.note);
        const columns = table.columns, sum = columns.reduce((n, c) => n + c.width, 0);
        const widths = columns.map(c => width() * c.width / sum);
        function tableHead() {
          let x = 42;
          doc.roundedRect(42, y, width(), 30, 3).fill(green);
          columns.forEach((c, i) => { label(c.label, x + 6, y + 6, widths[i] - 12, 8, 'Bold', '#ffffff'); x += widths[i]; });
          y += 36;
        }
        tableHead();
        if (!table.rows.length) { paragraph('No records match this scope and these filters.'); continue; }
        for (const row of table.rows) {
          // Split cells into measured lines, then split oversized rows across pages.
          const lines = row.map((cell, i) => {
            doc.font('Body').fontSize(8);
            const output = []; let line = '';
            for (const word of text(cell).split(/\s+/u)) {
              for (const char of (line ? ' ' : '') + word) {
                if (doc.widthOfString(line + char) > widths[i] - 12 && line) { output.push(line); line = ''; }
                line += char;
              }
            }
            output.push(line); return output;
          });
          let offset = 0;
          const count = Math.max(...lines.map(cell => cell.length));
          const rowHeight = count * 12 + 12;
          if (rowHeight <= bottom() - 130 && y + rowHeight > bottom()) { page(true); heading(`${table.title} (continued)`); tableHead(); }
          while (offset < count) {
            if (bottom() - y < 30) { page(true); heading(`${table.title} (continued)`); tableHead(); }
            const take = Math.max(1, Math.min(count - offset, Math.floor((bottom() - y - 12) / 12)));
            const h = take * 12 + 12; let x = 42;
            doc.rect(42, y, width(), h).fill('#f7faf9');
            lines.forEach((cell, i) => { const segment = cell.slice(offset, offset + take); if (segment.length) label(segment.join('\n'), x + 6, y + 5, widths[i] - 12, 8); x += widths[i]; });
            y += h; doc.moveTo(42, y).lineTo(42 + width(), y).strokeColor(border).stroke();
            offset += take;
            if (offset < count) { page(true); heading(`${table.title} (row continued)`); tableHead(); }
          }
        }
      }
      const pages = doc.bufferedPageRange();
      for (let i = pages.start; i < pages.start + pages.count; i++) {
        doc.switchToPage(i);
        doc.page.margins.bottom = 0;
        const footerY = doc.page.height - 40;
        doc.moveTo(42, footerY - 8).lineTo(doc.page.width - 42, footerY - 8).strokeColor(border).stroke();
        label(`LENOG | ${report.title}`, 42, footerY, width() - 100, 7, 'Body', muted);
        label(`Page ${i + 1} of ${pages.count}`, doc.page.width - 130, footerY, 88, 7, 'Body', muted);
        label(times.utc, 42, footerY + 12, width(), 7, 'Body', muted);
        doc.page.margins.bottom = 42;
      }
      doc.end();
    } catch (error) { doc.destroy(); reject(error); }
  });
}
