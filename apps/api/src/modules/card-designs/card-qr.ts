import QRCode from 'qrcode';

/** The dark squares of a QR code for this text, row by row. Medium error correction: a card can be scuffed and still scan. */
export function qrMatrix(text: string): boolean[][] {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = modules.size;
  return Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => modules.get(x, y) === 1));
}

/** The same code as an inline SVG (black squares, no border: the page leaves the quiet zone). */
export function qrSvg(text: string, sizeMm: number): string {
  const m = qrMatrix(text);
  const n = m.length;
  const path = m.flatMap((row, y) => row.flatMap((on, x) => (on ? [`M${x} ${y}h1v1h-1z`] : []))).join('');
  return `<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${sizeMm}mm" height="${sizeMm}mm" shape-rendering="crispEdges"><path d="${path}" fill="#000"/></svg>`;
}

/** Smallest a printed QR code can be and still scan from a phone. */
export const MIN_QR_MM = 8;
