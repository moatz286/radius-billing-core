import type { OcrLine } from './ocr-common.js';
import { OcrError, type OcrEngine, type OcrProfile } from './ocr-engine.js';

/** The part of a Cloud Vision documentTextDetection response that is used. */
export interface VisionResponse {
  error?: { message?: string | null } | null;
  fullTextAnnotation?: {
    pages?: {
      blocks?: {
        paragraphs?: {
          words?: {
            boundingBox?: { vertices?: { x?: number | null; y?: number | null }[] | null } | null;
            symbols?: { text?: string | null }[] | null;
          }[];
        }[];
      }[];
    }[];
  } | null;
}

export type Annotate = (image: Buffer) => Promise<VisionResponse>;

interface Word {
  text: string;
  left: number;
  centreX: number;
  centreY: number;
  top: number;
  height: number;
}

/**
 * Turns Cloud Vision's words into lines of text, the shape the parsers read.
 *
 * Words are grouped into a line when they sit at about the same height, and each line is written in
 * visual order, left to right. That is deliberate: it is how the screen shows it, and it keeps an
 * account number's groups in the order they are displayed, also on an Arabic (right-to-left) screen,
 * where other readers reverse them. The parsers find fields by their shape, not by their position.
 */
export function linesFromVision(res: VisionResponse): OcrLine[] {
  const words: Word[] = [];
  for (const page of res.fullTextAnnotation?.pages ?? []) {
    for (const block of page.blocks ?? []) {
      for (const para of block.paragraphs ?? []) {
        for (const w of para.words ?? []) {
          const text = (w.symbols ?? []).map((s) => s.text ?? '').join('').trim();
          const v = w.boundingBox?.vertices ?? [];
          if (!text || v.length === 0) continue;
          const xs = v.map((p) => p.x ?? 0);
          const ys = v.map((p) => p.y ?? 0);
          const top = Math.min(...ys);
          const height = Math.max(...ys) - top;
          words.push({ text, left: Math.min(...xs), centreX: (Math.min(...xs) + Math.max(...xs)) / 2, centreY: top + height / 2, top, height });
        }
      }
    }
  }
  if (words.length === 0) return [];

  const heights = words.map((w) => w.height).sort((a, b) => a - b);
  const typical = heights[Math.floor(heights.length / 2)] || 12;
  words.sort((a, b) => a.centreY - b.centreY);

  const lines: Word[][] = [];
  for (const w of words) {
    const last = lines.at(-1);
    const lineY = last ? last.reduce((s, x) => s + x.centreY, 0) / last.length : 0;
    // The same line: centres within about half a character height of each other.
    if (last && Math.abs(w.centreY - lineY) <= typical * 0.6) last.push(w);
    else lines.push([w]);
  }
  return lines.map((line) => ({
    top: Math.min(...line.map((w) => w.top)),
    text: tidy([...line].sort((a, b) => a.centreX - b.centreX).map((w) => w.text).join(' ')),
  }));
}

/**
 * Vision splits text at punctuation and writes an account number as one run, so the line is put back in
 * the form the screens show and the parsers read: `25-Nov-2026`, `18:33:59`, `1113 0223 3932 0001`.
 */
export function tidy(line: string): string {
  return line
    .replace(/(\d{1,2}) ?- ?([A-Za-z]{3}) ?- ?(\d{4})/g, '$1-$2-$3')
    .replace(/(\d{1,2}) ?: ?(\d{2}) ?: ?(\d{2})/g, '$1:$2:$3')
    // An account is 16 digits (a Trx. ID has 11), shown in groups of four. Vision may split them anywhere
    // (as "1113 022339320001"), so any run of digit groups that adds up to 16 is regrouped.
    .replace(/(?<!\d)\d+(?: \d+)*(?!\d)/g, (run) => {
      const digits = run.replace(/ /g, '');
      return digits.length === 16 ? digits.replace(/(\d{4})(?=\d)/g, '$1 ') : run;
    });
}

/** Reads receipts and statements with Google Cloud Vision, as the Sudarad project reads IDs. */
export class CloudVisionEngine implements OcrEngine {
  // Vision copes with small text and Arabic on its own: one pass, no enlarging.
  readonly profile: OcrProfile = { receiptPasses: ['sparse'], statementScale: 1 };
  private annotateFn: Annotate | null;

  constructor(private readonly o: { annotate?: Annotate; languageHints?: string[]; timeoutMs?: number } = {}) {
    this.annotateFn = o.annotate ?? null;
  }

  async recognize(image: Buffer): Promise<OcrLine[]> {
    const annotate = (this.annotateFn ??= await this.defaultAnnotate());
    let res: VisionResponse;
    try {
      res = await annotate(image);
    } catch (e) {
      throw new OcrError(`Cloud Vision failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.error?.message) throw new OcrError(`Cloud Vision error: ${res.error.message}`);
    return linesFromVision(res);
  }

  /** The real client, loaded only when first used: the library is large and most processes never read an image. */
  private async defaultAnnotate(): Promise<Annotate> {
    const { ImageAnnotatorClient } = await import('@google-cloud/vision');
    const client = new ImageAnnotatorClient();
    const hints = this.o.languageHints ?? ['ar', 'en'];
    const timeout = this.o.timeoutMs ?? 20_000;
    // documentTextDetection (not textDetection) is the one tuned for dense documents that mix Arabic labels
    // with Latin and numeric values: exactly what these screens are.
    return async (image) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const [result] = await Promise.race([
          client.documentTextDetection({ image: { content: image }, imageContext: { languageHints: hints } }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${timeout} ms`)), timeout);
          }),
        ]);
        return result as VisionResponse;
      } finally {
        clearTimeout(timer);
      }
    };
  }
}
