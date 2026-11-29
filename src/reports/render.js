'use strict';
const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const fs = require('fs');

const BLUE = '#0b5cab';
const CHARCOAL = '#23272b';

function cellText(v) {
  if (v === null || v === undefined) return '';
  return String(v);
}

function toCsv(result) {
  const q = (v) => {
    let s = cellText(v);
    // Neutralize spreadsheet formula injection
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [result.columns.map((c) => q(c.label)).join(',')];
  for (const r of result.rows) lines.push(result.columns.map((c) => q(r[c.key])).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

async function toXlsx(result, meta) {
  const wb = new ExcelJS.Workbook();
  wb.creator = meta.generatedBy;
  wb.created = new Date();
  const ws = wb.addWorksheet('Report', { views: [{ state: 'frozen', ySplit: 0 }] });
  const headerRows = [
    [meta.companyName],
    [meta.title],
    [`Report ID: ${meta.number}`],
    [`Reporting period: ${meta.period}`],
    [`Filters: ${meta.filtersText}`],
    [`Generated: ${meta.generatedAt} by ${meta.generatedBy}`],
    [`Records: ${result.rows.length}`],
    [meta.confidentiality],
    [],
  ];
  headerRows.forEach((r) => ws.addRow(r));
  ws.getRow(1).font = { bold: true, size: 14, color: { argb: 'FF0B5CAB' } };
  ws.getRow(2).font = { bold: true, size: 12 };
  ws.getRow(8).font = { italic: true, size: 9 };
  const head = ws.addRow(result.columns.map((c) => c.label));
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF23272B' } }; });
  const headIdx = head.number;
  for (const r of result.rows) ws.addRow(result.columns.map((c) => cellText(r[c.key])));
  ws.views = [{ state: 'frozen', ySplit: headIdx }];
  ws.autoFilter = { from: { row: headIdx, column: 1 }, to: { row: headIdx, column: result.columns.length } };
  result.columns.forEach((c, i) => {
    const max = Math.max(c.label.length, ...result.rows.slice(0, 500).map((r) => cellText(r[c.key]).length));
    ws.getColumn(i + 1).width = Math.min(60, Math.max(10, max + 2));
  });
  if (result.summary && result.summary.length) {
    const s = wb.addWorksheet('Summary');
    s.addRow([meta.title]).font = { bold: true };
    s.addRow([]);
    result.summary.forEach(([k, v]) => s.addRow([k, v]));
    s.getColumn(1).width = 40; s.getColumn(2).width = 20;
  }
  return wb.xlsx.writeBuffer();
}

function toPdf(result, meta) {
  return new Promise((resolve, reject) => {
    const landscape = result.columns.length > 5;
    const doc = new PDFDocument({ size: 'LETTER', layout: landscape ? 'landscape' : 'portrait', margin: 40, bufferPages: true,
      info: { Title: `${meta.title} (${meta.number})`, Author: meta.companyName, Creator: 'BackBreakersNW Crew Central' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const bottom = doc.page.height - doc.page.margins.bottom - 20;

    // Header block
    let y = doc.y;
    if (meta.logoPath && fs.existsSync(meta.logoPath) && /\.(png|jpe?g)$/i.test(meta.logoPath)) {
      try { doc.image(meta.logoPath, left, y, { fit: [140, 50] }); y += 56; } catch { /* unsupported image: skip */ }
    }
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(14).text(meta.companyName, left, y);
    doc.fillColor(CHARCOAL).fontSize(17).text(meta.title);
    doc.moveDown(0.3).font('Helvetica').fontSize(9).fillColor('#333');
    const metaLines = [
      ['Report ID', meta.number],
      ['Reporting period', meta.period],
      ['Filters', meta.filtersText],
      ['Generated', `${meta.generatedAt} by ${meta.generatedBy}`],
      ['Records', String(result.rows.length)],
    ];
    for (const [k, v] of metaLines) doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(v);
    doc.moveDown(0.3).font('Helvetica-Oblique').fontSize(8).fillColor('#7a1f1f').text(meta.confidentiality, { width });
    doc.moveDown(0.6);

    if (result.summary && result.summary.length) {
      doc.font('Helvetica-Bold').fontSize(10).fillColor(CHARCOAL).text('Summary');
      doc.font('Helvetica').fontSize(9);
      result.summary.forEach(([k, v]) => doc.text(`${k}: ${v}`));
      doc.moveDown(0.6);
    }

    // Table
    const cols = result.columns;
    const weights = cols.map((c) => c.w || 1);
    const total = weights.reduce((a, b) => a + b, 0);
    const widths = weights.map((w) => (w / total) * width);
    const pad = 3;
    const fs8 = 7.5;

    function drawHeader() {
      doc.font('Helvetica-Bold').fontSize(fs8);
      const h = Math.max(...cols.map((c, i) => doc.heightOfString(c.label, { width: widths[i] - pad * 2 }))) + pad * 2;
      let x = left; const y0 = doc.y;
      doc.rect(left, y0, width, h).fill(CHARCOAL);
      doc.fillColor('#fff');
      cols.forEach((c, i) => { doc.text(c.label, x + pad, y0 + pad, { width: widths[i] - pad * 2 }); x += widths[i]; });
      doc.y = y0 + h; doc.fillColor('#000');
    }

    if (!result.rows.length) {
      doc.font('Helvetica-Oblique').fontSize(10).fillColor('#444').text('No records match the selected filters. This is a true empty result; no records have been omitted or created.');
    } else {
      drawHeader();
      result.rows.forEach((r, idx) => {
        doc.font('Helvetica').fontSize(fs8);
        const texts = cols.map((c) => cellText(r[c.key]));
        const h = Math.max(...texts.map((t, i) => doc.heightOfString(t || ' ', { width: widths[i] - pad * 2 }))) + pad * 2;
        if (doc.y + h > bottom) { doc.addPage(); drawHeader(); doc.font('Helvetica').fontSize(fs8); }
        const y0 = doc.y;
        if (idx % 2 === 1) doc.rect(left, y0, width, h).fill('#f1f4f8');
        doc.fillColor('#111');
        let x = left;
        texts.forEach((t, i) => { doc.text(t, x + pad, y0 + pad, { width: widths[i] - pad * 2 }); x += widths[i]; });
        doc.y = y0 + h;
      });
      doc.moveDown(0.5).font('Helvetica-Bold').fontSize(9).text(`Total records: ${result.rows.length}`, left);
    }

    // Footer on every page
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const fy = doc.page.height - doc.page.margins.bottom - 8;
      doc.font('Helvetica').fontSize(7).fillColor('#555');
      const saved = doc.page.margins.bottom; doc.page.margins.bottom = 0;
      doc.text(`${meta.footer} · ${meta.number} · ${meta.confidentialityShort}`, left, fy, { width: width * 0.75, lineBreak: false });
      doc.text(`Page ${i - range.start + 1} of ${range.count}`, left + width * 0.75, fy, { width: width * 0.25, align: 'right', lineBreak: false });
      doc.page.margins.bottom = saved;
    }
    doc.end();
  });
}

module.exports = { toCsv, toXlsx, toPdf };
