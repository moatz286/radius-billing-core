import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage } from 'pdf-lib';
import { qrMatrix } from './card-qr.js';
import { details, qrSizeMm, type CardPlan, type DesignConfig, type Layout } from './card-render.js';

const MM = 72 / 25.4;
const hex = (h: string) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);

/** The text a PDF's built-in fonts can draw (Latin). Arabic and other scripts are left out: pdf-lib has no text shaping. */
const drawable = (font: PDFFont, s: string): string => {
  try {
    font.encodeText(s);
    return s;
  } catch {
    return [...s].filter((ch) => {
      try {
        font.encodeText(ch);
        return true;
      } catch {
        return false;
      }
    }).join('').trim();
  }
};

/**
 * The cards of a batch as a real PDF: the same sizes, columns, colours and background picture as the printed page. A4 sheets fill
 * page after page; a thermal roll is one tall page. Codes are numbers, so they always print; text in Arabic (a title, the plan name) does
 * not, so use the browser's Save as PDF for a design that needs it.
 */
export async function renderCardsPdf(o: { layout: Layout; config: DesignConfig; plan: CardPlan; codes: string[]; title: string }): Promise<Uint8Array> {
  const c = o.config;
  const doc = await PDFDocument.create();
  doc.setTitle(o.title.replace(/[^\x20-\x7e]/g, '') || 'Cards');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.CourierBold);
  let bg: PDFImage | null = null;
  if (c.backgroundImage) {
    const m = /^data:image\/(png|jpeg|webp);base64,(.+)$/.exec(c.backgroundImage);
    if (m && m[1] === 'png') bg = await doc.embedPng(Buffer.from(m[2]!, 'base64'));
    else if (m && m[1] === 'jpeg') bg = await doc.embedJpg(Buffer.from(m[2]!, 'base64'));
  }
  const lines = details(o.plan, c).map((l) => drawable(font, l)).filter(Boolean);
  const title = drawable(bold, c.title);
  const footer = drawable(font, c.footer);
  const label = drawable(font, c.codeLabel);
  const thermal = o.layout !== 'A4';
  const pageW = (thermal ? (o.layout === 'T58' ? 58 : 80) : 210) * MM;
  const cardW = (thermal ? (o.layout === 'T58' ? 54 : 76) : c.cardWidthMm) * MM;
  const cardH = c.cardHeightMm * MM;
  const gap = (thermal ? 2 : c.gapMm) * MM;
  const margin = (thermal ? 2 : 8) * MM;
  const pageH = thermal ? Math.min(margin * 2 + o.codes.length * (cardH + gap), 14_400) : 297 * MM;
  const across = thermal ? 1 : Math.max(1, Math.min(c.columns, Math.floor((pageW - margin * 2 + gap) / (cardW + gap))));
  const rowsPerPage = Math.max(1, Math.floor((pageH - margin * 2 + gap) / (cardH + gap)));
  const perPage = thermal ? o.codes.length : across * rowsPerPage;

  const qrMm = qrSizeMm(c, thermal, cardW / MM);
  const card = (page: ReturnType<PDFDocument['addPage']>, x: number, yTop: number, code: string) => {
    const y = yTop - cardH;
    page.drawRectangle({ x, y, width: cardW, height: cardH, color: hex(c.backgroundColor), ...(c.border ? { borderColor: hex(c.accentColor), borderWidth: 0.3 * MM } : {}) });
    if (bg) page.drawImage(bg, { x, y, width: cardW, height: cardH });
    if (c.border) page.drawRectangle({ x, y, width: cardW, height: cardH, borderColor: hex(c.accentColor), borderWidth: 0.3 * MM });
    if (qrMm) {
      const m = qrMatrix(code);
      const side = qrMm * MM;
      const cell = side / m.length;
      const qx = thermal ? x + (cardW - side) / 2 : x + cardW - side - 1.5 * MM;
      const qy = thermal ? y + 1 * MM : y + 1.5 * MM;
      page.drawRectangle({ x: qx - 0.4 * MM, y: qy - 0.4 * MM, width: side + 0.8 * MM, height: side + 0.8 * MM, color: rgb(1, 1, 1) });
      m.forEach((row, r) => row.forEach((on, k) => on && page.drawRectangle({ x: qx + k * cell, y: qy + (m.length - 1 - r) * cell, width: cell + 0.05, height: cell + 0.05, color: rgb(0, 0, 0) })));
    }
    const text = hex(c.textColor);
    const centred = (s: string, f: PDFFont, size: number, atY: number, color = text) => {
      const w = f.widthOfTextAtSize(s, size);
      page.drawText(s, { x: x + (cardW - w) / 2, y: atY, size, font: f, color });
    };
    // Shrink the code until it fits the card's width, so a small card never cuts it off.
    let size = c.codeFontPt;
    while (size > 4 && mono.widthOfTextAtSize(code, size) > cardW - 2 * MM) size -= 0.5;
    const stack: { s: string; f: PDFFont; size: number; color: ReturnType<typeof hex> }[] = [];
    if (title) stack.push({ s: title, f: bold, size: Math.min(10, size), color: hex(c.accentColor) });
    if (label) stack.push({ s: label, f: font, size: Math.min(7, size * 0.6), color: text });
    stack.push({ s: code, f: mono, size, color: text });
    if (lines.length) stack.push({ s: lines.join('  ·  '), f: font, size: Math.min(8, size * 0.6), color: text });
    if (footer) stack.push({ s: footer, f: font, size: Math.min(7, size * 0.5), color: text });
    const total = stack.reduce((n, l) => n + l.size * 1.25, 0);
    let at = y + (cardH + total) / 2;
    for (const l of stack) {
      at -= l.size * 1.1;
      if (at < y || at > yTop) continue;
      let s = l.s;
      while (s.length > 1 && l.f.widthOfTextAtSize(s, l.size) > cardW - 1.5 * MM) s = s.slice(0, -1);
      centred(s, l.f, l.size, at, l.color);
      at -= l.size * 0.15;
    }
  };

  for (let i = 0; i < o.codes.length; i += perPage) {
    const page = doc.addPage([pageW, pageH]);
    o.codes.slice(i, i + perPage).forEach((code, k) => {
      const col = thermal ? 0 : k % across;
      const row = thermal ? k : Math.floor(k / across);
      card(page, margin + col * (cardW + gap), pageH - margin - row * (cardH + gap), code);
    });
  }
  if (o.codes.length === 0) doc.addPage([pageW, pageH]);
  return doc.save();
}
