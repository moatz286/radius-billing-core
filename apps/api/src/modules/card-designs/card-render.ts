import { MIN_QR_MM, qrSvg } from './card-qr.js';
import { z } from 'zod';

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'A colour like #0b5ed7');

const point = z.object({ x: z.number().min(0).max(100), y: z.number().min(0).max(100) }).optional();
export type Part = 'title' | 'code' | 'info' | 'qr';

export const designConfigSchema = z.object({
  /** Cards across a sheet (A4 only; a thermal roll prints one a row). */
  columns: z.number().int().min(1).max(12).default(3),
  cardWidthMm: z.number().min(18).max(200).default(62),
  cardHeightMm: z.number().min(10).max(120).default(38),
  gapMm: z.number().min(0).max(20).default(3),
  backgroundColor: color.default('#ffffff'),
  textColor: color.default('#111111'),
  accentColor: color.default('#0b5ed7'),
  /** A line across the top: the provider's name. */
  title: z.string().trim().max(60).default(''),
  footer: z.string().trim().max(120).default(''),
  /** https address of the provider's logo. */
  logoUrl: z.url({ protocol: /^https$/ }).max(300).optional(),
  /** A picture the provider made, drawn behind the text of every card: a PNG, JPEG or WebP as a data address (about 450 KB at most). */
  backgroundImage: z
    .string()
    .max(600_000)
    .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/, 'A PNG, JPEG or WebP picture')
    .optional(),
  /** Which details of the plan to print under the code, in this order. */
  fields: z.array(z.enum(['planName', 'price', 'validity', 'data', 'speed', 'uptime'])).max(6).default(['planName', 'price', 'validity']),
  codeLabel: z.string().trim().max(20).default('Code'),
  currency: z.string().trim().max(8).default(''),
  codeFontPt: z.number().min(8).max(40).default(16),
  border: z.boolean().default(true),
  /** Print a QR code of the card's code in the corner, when the card is big enough for it to scan. */
  showQr: z.boolean().default(false),
  /**
   * Where each part sits on an A4 card when the design places them by hand: the middle of the part, as a percentage of the card's
   * width (x) and height (y). A part with no position stays in the centred stack. A thermal roll ignores these.
   */
  positions: z.object({ title: point, code: point, info: point, qr: point }).default({}),
  /** Use this design for the cards of one plan, when no design is chosen. */
  forPlanId: z.uuid().nullable().default(null),
  radiusMm: z.number().min(0).max(10).default(2),
});
export type DesignConfig = z.infer<typeof designConfigSchema>;
export const LAYOUTS = ['A4', 'T58', 'T80'] as const;
export type Layout = (typeof LAYOUTS)[number];

export interface CardPlan {
  name: string;
  price: string;
  validitySeconds: number;
  dataMiB: bigint | null;
  uptimeSeconds: number | null;
  downKbps: number;
  upKbps: number;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const span = (seconds: number) => {
  if (seconds % 86_400 === 0) return `${seconds / 86_400} day${seconds === 86_400 ? '' : 's'}`;
  if (seconds % 3600 === 0) return `${seconds / 3600} hour${seconds === 3600 ? '' : 's'}`;
  return `${Math.round(seconds / 60)} min`;
};
const size = (mib: bigint) => (mib % 1024n === 0n ? `${mib / 1024n} GB` : `${mib} MB`);
const mbps = (kbps: number) => `${+(kbps / 1000).toFixed(2)} Mbps`;

export function details(plan: CardPlan, c: DesignConfig): string[] {
  const out: string[] = [];
  for (const f of c.fields) {
    if (f === 'planName') out.push(plan.name);
    if (f === 'price') out.push(`${plan.price}${c.currency ? ` ${c.currency}` : ''}`);
    if (f === 'validity') out.push(`Valid ${span(plan.validitySeconds)}`);
    if (f === 'data') out.push(plan.dataMiB === null ? 'Unlimited data' : size(plan.dataMiB));
    if (f === 'uptime' && plan.uptimeSeconds !== null) out.push(`${span(plan.uptimeSeconds)} online`);
    if (f === 'speed') out.push(`${mbps(plan.downKbps)} / ${mbps(plan.upKbps)}`);
  }
  return out;
}

/**
 * A printable page of cards: plain HTML and CSS, sized in millimetres, that a browser prints or saves as PDF. Everything that came from
 * a person or the database is escaped; colours and sizes are validated numbers and hex values.
 */
/** Size of the QR code on a card, in mm; 0 when the card is too small for one that scans. */
export function qrSizeMm(c: DesignConfig, thermal: boolean, cardW: number, minMm: number = MIN_QR_MM): number {
  if (!c.showQr) return 0;
  const mm = thermal ? Math.min(16, cardW * 0.4) : Math.min(c.cardHeightMm * 0.45, cardW * 0.35, 20);
  return mm >= minMm ? Math.floor(mm * 10) / 10 : 0;
}

export interface CardFit {
  padMm: number;
  reserveMm: number;
  codePt: number;
  /** Which optional parts of the centred stack fit. The code itself always prints. */
  show: { logo: boolean; title: boolean; label: boolean; info: boolean; footer: boolean };
}

/**
 * What fits on one A4 card. The code is never cut: its size follows the card's width and height. The other parts of the centred stack
 * are dropped, least useful first (footer, the "Code" label, the plan details, the title, the logo), until the stack fits the card's
 * height. A part the designer placed by hand floats on its own and does not take room in the stack. A roll's card grows, so all show.
 */
export function fitCard(c: DesignConfig, thermal: boolean, cardW: number, lines: string[], longestCode: number, hasLogo: boolean, minQrMm: number = MIN_QR_MM): CardFit {
  const padMm = cardW < 30 ? 1 : 2.5;
  const qrMm = qrSizeMm(c, thermal, cardW, minQrMm);
  const reserveMm = qrMm && !thermal && !c.positions.qr ? qrMm + 2.5 : 0;
  const widthMm = cardW - 2 * padMm - reserveMm;
  const byWidth = Math.floor((((widthMm - 0.8) * 72) / 25.4 / (0.66 * longestCode)) * 10) / 10;
  const want = { logo: hasLogo, title: !!c.title, label: !!c.codeLabel, info: lines.length > 0, footer: !!c.footer };
  const free = (k: 'title' | 'info') => !thermal && !!c.positions[k];
  const show = { ...want };
  if (thermal) return { padMm, reserveMm, codePt: Math.min(c.codeFontPt, byWidth), show };
  const pt = (mm: number) => (mm * 72) / 25.4;
  const availPt = pt(c.cardHeightMm - 2 * padMm);
  const codePt = Math.min(c.codeFontPt, byWidth, Math.floor((availPt / 1.25) * 10) / 10);
  const textW = pt(widthMm);
  const infoLines = Math.max(1, Math.ceil((lines.reduce((n, l) => n + l.length * 8 * 0.52, 0) + (lines.length - 1) * pt(2.5)) / textW));
  const height = () =>
    codePt * 1.25 +
    (show.logo ? pt(9) : 0) +
    (show.title && !free('title') ? 12.5 : 0) +
    (show.label ? 7 * 1.25 + pt(1) : 0) +
    (show.info && !free('info') ? infoLines * 10 + pt(1.5) : 0) +
    (show.footer ? 7 * 1.25 + pt(1.5) : 0);
  for (const k of ['footer', 'label', 'info', 'title', 'logo'] as const) {
    if (height() <= availPt) break;
    show[k] = false;
  }
  if (free('title')) show.title = want.title;
  if (free('info')) show.info = want.info;
  return { padMm, reserveMm, codePt, show };
}

/** A web address in a QR code is longer than a card number, so its squares need more room to scan. */
export const MIN_URL_QR_MM = 14;

export function renderCards(o: { layout: Layout; config: DesignConfig; plan: CardPlan; codes: string[]; title: string; qrUrl?: string }): string {
  const c = o.config;
  const thermal = o.layout !== 'A4';
  const pageW = o.layout === 'T58' ? 58 : 80;
  const cardW = thermal ? pageW - 4 : c.cardWidthMm;
  const lines = details(o.plan, c);
  const bg = c.backgroundImage ? `background-image: url("${c.backgroundImage}"); background-size: 100% 100%; background-repeat: no-repeat;` : '';
  // A small card shrinks its code to fit and drops the optional text that does not fit, so the code is never cut off.
  const longest = Math.max(1, ...o.codes.map((x) => x.length));
  const minQr = o.qrUrl ? MIN_URL_QR_MM : MIN_QR_MM;
  const { padMm, reserveMm, codePt, show } = fitCard(c, thermal, cardW, lines, longest, !!c.logoUrl, minQr);
  const qrMm = qrSizeMm(c, thermal, cardW, minQr);
  const at = (k: Part) => {
    const pt = thermal ? undefined : c.positions[k];
    return pt ? ` style="position: absolute; right: auto; bottom: auto; left: ${pt.x}%; top: ${pt.y}%; transform: translate(-50%, -50%); width: max-content; max-width: 96%; margin: 0"` : '';
  };
  const qr = (code: string) => (qrMm ? qrSvg(o.qrUrl ?? code, qrMm).replace('<svg class="qr"', `<svg class="qr"${at('qr')}`) : '');
  const card = (code: string) => `<div class="card">${c.logoUrl && show.logo ? `<img class="logo" src="${esc(c.logoUrl)}" alt="">` : ''}${c.title && show.title ? `<div class="title"${at('title')}>${esc(c.title)}</div>` : ''}${show.label ? `<div class="label">${esc(c.codeLabel)}</div>` : ''}<div class="code"${at('code')}>${esc(code)}</div>${lines.length && show.info ? `<div class="info"${at('info')}>${lines.map((l) => `<span>${esc(l)}</span>`).join('')}</div>` : ''}${c.footer && show.footer ? `<div class="footer">${esc(c.footer)}</div>` : ''}${qr(code)}</div>`;
  const css = `
@page { ${thermal ? `size: ${pageW}mm auto; margin: 0` : 'size: A4; margin: 8mm'} }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact } /* print the colours and picture too, not just the text */
body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', Tahoma, sans-serif; color: ${c.textColor} }
.sheet { display: ${thermal ? 'block' : 'grid'}; ${thermal ? `padding: 2mm; width: ${pageW}mm` : `grid-template-columns: repeat(${c.columns}, ${cardW}mm); gap: ${c.gapMm}mm; justify-content: start`} }
.card { width: ${cardW}mm; ${thermal ? '' : `height: ${c.cardHeightMm}mm;`} ${thermal ? 'margin-bottom: 2mm;' : ''} padding: ${padMm}mm ${padMm + reserveMm}mm ${padMm}mm ${padMm}mm; background-color: ${c.backgroundColor}; ${bg} ${c.border ? `border: 0.3mm solid ${c.accentColor};` : ''} border-radius: ${c.radiusMm}mm; overflow: hidden; position: relative; break-inside: avoid; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center }
.logo { max-height: 8mm; max-width: 80%; margin-bottom: 1mm }
.title { font-weight: 700; font-size: 10pt; color: ${c.accentColor} }
.label { font-size: 7pt; opacity: .7; margin-top: 1mm }
.code { font-family: ui-monospace, Menlo, Consolas, monospace; font-weight: 700; font-size: ${codePt}pt; letter-spacing: .06em; direction: ltr; word-break: break-all }
.info { display: flex; flex-wrap: wrap; gap: 0 2.5mm; justify-content: center; font-size: 8pt; margin-top: 1.5mm }
.qr { ${thermal ? 'margin-top: 1.5mm' : 'position: absolute; right: 1.5mm; bottom: 1.5mm'}; background: #fff; padding: 0.4mm }
.footer { font-size: 7pt; opacity: .75; margin-top: 1.5mm }
@media screen { body { background: #eee; padding: 6mm } .card { box-shadow: 0 0 2px #0004 } }`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(o.title)}</title><style>${css}</style></head><body><div class="sheet">${o.codes.map(card).join('')}</div></body></html>`;
}
