import PDFDocument from 'pdfkit';
import type { DocumentData } from '../../shared/api';
import { humanise } from '../../shared/domain';

// A4 estimate/invoice PDF (replaces the PHP app's hand-written includes/simple-pdf.php, which was limited to one
// page and the first 15 lines). Uses the built-in Helvetica fonts: no font files to deploy.

const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 42;
const CONTENT_WIDTH = PAGE.width - MARGIN * 2;
const FOOTER_Y = PAGE.height - 40;
const BOTTOM = FOOTER_Y - 20;

const NAVY = '#071d39';
const ORANGE = '#ff4d0a';
const INK = '#101c32';
const MUTED = '#647087';
const LINE = '#dfe5ed';
const BAND = '#f1f4f8';

// Table columns (x offset from MARGIN, width).
const COLS = {
  description: { x: 0, w: 245 },
  type: { x: 250, w: 55 },
  qty: { x: 305, w: 40 },
  unit: { x: 350, w: 65 },
  vat: { x: 420, w: 35 },
  net: { x: 455, w: CONTENT_WIDTH - 455 },
};

const gbp = (value: number) => `£${new Intl.NumberFormat('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}`;
const qty = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(2));

export function renderDocumentPdf(document: DocumentData): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margin: MARGIN,
    bufferPages: true, // so "Page x of y" can be written once the page count is known
    info: {
      Title: `${document.title} ${document.reference}`,
      Author: document.company.name,
      Subject: `${document.title} for ${document.vehicle.registration}`,
      Creator: 'Bayline',
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  header(doc, document);
  let y = parties(doc, document);
  y = table(doc, document, y + 18);
  y = totals(doc, document, y + 16);
  if (document.notes) notes(doc, document.notes, y + 18);

  const pages = doc.bufferedPageRange();
  for (let index = 0; index < pages.count; index++) {
    doc.switchToPage(pages.start + index);
    footer(doc, document, index + 1, pages.count);
    if (document.draft) stamp(doc, 'DRAFT', '#c7cfda');
    else if (document.type === 'invoice' && document.balance === 0) stamp(doc, 'PAID', '#9fd6b0');
  }
  doc.end();
  return done;
}

function header(doc: PDFKit.PDFDocument, document: DocumentData) {
  doc.rect(0, 0, PAGE.width, 96).fill(NAVY);
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(20).text(document.company.name, MARGIN, 30, { width: 300, lineBreak: false, ellipsis: true });
  doc.font('Helvetica').fontSize(9).fillColor('#bdd0e2').text(document.jobType, MARGIN, 58, { width: 300, lineBreak: false, ellipsis: true });
  doc.font('Helvetica-Bold').fontSize(20).fillColor('#ffffff').text(document.title.toUpperCase(), MARGIN, 28, { width: CONTENT_WIDTH, align: 'right' });
  doc.font('Helvetica').fontSize(10).text(document.reference, MARGIN, 54, { width: CONTENT_WIDTH, align: 'right' });
  doc.fontSize(8).fillColor('#bdd0e2').text(document.statusLabel, MARGIN, 69, { width: CONTENT_WIDTH, align: 'right' });
}

function label(doc: PDFKit.PDFDocument, text: string, x: number, y: number, width: number) {
  doc.font('Helvetica-Bold').fontSize(7.5).fillColor(MUTED).text(text.toUpperCase(), x, y, { width, characterSpacing: 0.6 });
}

/** Customer, vehicle and date columns; returns the y of the divider below them. */
function parties(doc: PDFKit.PDFDocument, document: DocumentData): number {
  const top = 124;
  const col = CONTENT_WIDTH / 3;
  label(doc, document.type === 'invoice' ? 'Billed to' : 'Prepared for', MARGIN, top, col - 12);
  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(document.customer.name, MARGIN, top + 14, { width: col - 12 });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  for (const line of [document.customer.email, document.customer.phone].filter(Boolean)) doc.text(line!, { width: col - 12 });

  const vx = MARGIN + col;
  let bottom = doc.y;

  label(doc, 'Vehicle', vx, top, col - 12);
  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(document.vehicle.registration, vx, top + 14, { width: col - 12 });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(document.vehicle.make_model, { width: col - 12 });
  if (document.vehicle.mileage != null) doc.text(`${new Intl.NumberFormat('en-GB').format(document.vehicle.mileage)} miles`, { width: col - 12 });
  bottom = Math.max(bottom, doc.y);

  const dx = MARGIN + col * 2;
  label(doc, 'Date', dx, top, col);
  doc.font('Helvetica').fontSize(10).fillColor(INK).text(document.dateLabel, dx, top + 14, { width: col });
  if (document.termsLabel) doc.fontSize(9).fillColor(MUTED).text(document.termsLabel, { width: col });
  bottom = Math.max(bottom, doc.y) + 16;

  doc
    .moveTo(MARGIN, bottom)
    .lineTo(PAGE.width - MARGIN, bottom)
    .strokeColor(LINE)
    .lineWidth(1)
    .stroke();
  return bottom;
}

function tableHeader(doc: PDFKit.PDFDocument, y: number): number {
  doc.rect(MARGIN, y, CONTENT_WIDTH, 24).fill(BAND);
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(INK);
  const cell = (text: string, column: { x: number; w: number }, align: 'left' | 'right' = 'left') =>
    doc.text(text, MARGIN + column.x + 6, y + 8, { width: column.w - 12, align, lineBreak: false });
  cell('Description', COLS.description);
  cell('Type', COLS.type);
  cell('Qty', COLS.qty, 'right');
  cell('Unit', COLS.unit, 'right');
  cell('VAT', COLS.vat, 'right');
  cell('Net', COLS.net, 'right');
  return y + 24;
}

/** Item rows, breaking onto new pages (with the header repeated) as needed. Returns the y below the table. */
function table(doc: PDFKit.PDFDocument, document: DocumentData, startY: number): number {
  let y = tableHeader(doc, startY);
  if (!document.items.length) {
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text('No lines.', MARGIN + 6, y + 10);
    return y + 30;
  }
  for (const item of document.items) {
    doc.font('Helvetica').fontSize(9);
    const textHeight = doc.heightOfString(item.description, { width: COLS.description.w - 12 });
    const rowHeight = Math.max(26, textHeight + 14);
    if (y + rowHeight > BOTTOM) {
      doc.addPage();
      y = tableHeader(doc, MARGIN);
    }
    doc.font('Helvetica').fontSize(9).fillColor(INK).text(item.description, MARGIN + COLS.description.x + 6, y + 8, { width: COLS.description.w - 12 });
    const cell = (text: string, column: { x: number; w: number }) =>
      doc.text(text, MARGIN + column.x + 6, y + 8, { width: column.w - 12, align: 'right', lineBreak: false });
    doc.fillColor(MUTED).text(humanise(item.item_type), MARGIN + COLS.type.x + 6, y + 8, { width: COLS.type.w - 12, lineBreak: false });
    doc.font('Helvetica').fillColor(INK);
    cell(qty(item.quantity), COLS.qty);
    cell(gbp(item.unit_price), COLS.unit);
    cell(`${qty(item.vat_rate)}%`, COLS.vat);
    doc.font('Helvetica-Bold');
    cell(gbp(item.quantity * item.unit_price), COLS.net);
    y += rowHeight;
    doc
      .moveTo(MARGIN, y)
      .lineTo(PAGE.width - MARGIN, y)
      .strokeColor(LINE)
      .lineWidth(0.7)
      .stroke();
  }
  return y;
}

function totals(doc: PDFKit.PDFDocument, document: DocumentData, startY: number): number {
  const rows: [string, string][] = [
    ['Subtotal', gbp(document.totals.subtotal)],
    ['VAT', gbp(document.totals.vat)],
  ];
  const extra: [string, string][] =
    document.type === 'invoice' && document.paid ? [['Paid', gbp(document.paid)], ['Balance due', gbp(document.balance ?? 0)]] : [];
  const needed = rows.length * 18 + 34 + extra.length * 18;
  let y = startY;
  if (y + needed > BOTTOM) {
    doc.addPage();
    y = MARGIN;
  }
  const width = 230;
  const left = PAGE.width - MARGIN - width;
  const pad = 10;
  const row = (name: string, value: string) => {
    doc.font('Helvetica').fontSize(10).fillColor(MUTED).text(name, left + pad, y, { width: 100 });
    doc.font('Helvetica-Bold').fillColor(INK).text(value, left + 100, y, { width: width - 100 - pad, align: 'right' });
    y += 18;
  };
  for (const [name, value] of rows) row(name, value);
  doc.rect(left, y + 2, width, 28).fill(ORANGE);
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#ffffff').text('TOTAL', left + pad, y + 11, { width: 100 });
  doc.text(gbp(document.totals.total), left + 100, y + 11, { width: width - 100 - pad, align: 'right' });
  y += 38;
  for (const [name, value] of extra) row(name, value);
  return y;
}

function notes(doc: PDFKit.PDFDocument, text: string, startY: number) {
  doc.font('Helvetica').fontSize(9);
  const height = doc.heightOfString(text, { width: CONTENT_WIDTH }) + 16;
  let y = startY;
  if (y + height > BOTTOM) {
    doc.addPage();
    y = MARGIN;
  }
  label(doc, 'Notes', MARGIN, y, CONTENT_WIDTH);
  doc.font('Helvetica').fontSize(9).fillColor(INK).text(text, MARGIN, y + 13, { width: CONTENT_WIDTH });
}

function footer(doc: PDFKit.PDFDocument, document: DocumentData, page: number, pages: number) {
  // Writing below the bottom margin must not trigger an automatic page break.
  const bottomMargin = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc
    .moveTo(MARGIN, FOOTER_Y - 8)
    .lineTo(PAGE.width - MARGIN, FOOTER_Y - 8)
    .strokeColor(LINE)
    .lineWidth(0.7)
    .stroke();
  doc.font('Helvetica').fontSize(8).fillColor(MUTED);
  doc.text(`Thank you for choosing ${document.company.name}.`, MARGIN, FOOTER_Y, { width: 300, lineBreak: false });
  doc.text(`${document.reference} · Page ${page} of ${pages}`, MARGIN, FOOTER_Y, { width: CONTENT_WIDTH, align: 'right', lineBreak: false });
  doc.page.margins.bottom = bottomMargin;
}

function stamp(doc: PDFKit.PDFDocument, text: string, colour: string) {
  doc.save();
  doc.rotate(-30, { origin: [PAGE.width / 2, PAGE.height / 2] });
  doc
    .font('Helvetica-Bold')
    .fontSize(110)
    .fillColor(colour)
    .opacity(0.35)
    .text(text, 0, PAGE.height / 2 - 60, { width: PAGE.width, align: 'center', lineBreak: false });
  doc.restore();
}
