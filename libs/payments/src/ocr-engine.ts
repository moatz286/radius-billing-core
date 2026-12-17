import { spawn } from 'node:child_process';
import sharp from 'sharp';
import type { OcrLine } from './ocr-common.js';
import { ocrLinesFromTsv } from './statement-parser.js';

/** block (psm 4): reads in order, best for a list of cards. sparse (psm 11): finds scattered text, best for boxed fields. */
export type OcrMode = 'block' | 'sparse';

/** How an engine wants to be used. Engines differ: what helps one hurts another. */
export interface OcrProfile {
  /** The reading passes made over a receipt; with more than one, their results are merged. */
  receiptPasses: OcrMode[];
  /** How much a statement screenshot is enlarged first (1: not at all). */
  statementScale: number;
}

export interface OcrEngine {
  /** Reads an image (PNG or JPEG or WebP). */
  recognize(image: Buffer, mode: OcrMode): Promise<OcrLine[]>;
  /** Omitted: the Tesseract way (two passes, statements enlarged 3 times). */
  profile?: OcrProfile;
}

export const TESSERACT_PROFILE: OcrProfile = { receiptPasses: ['sparse', 'block'], statementScale: 3 };

export class OcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcrError';
  }
}

/** The most pixels an uploaded image may have: a small file can decode into gigabytes. A phone screenshot is about 3 million. */
const MAX_INPUT_PIXELS = 40_000_000;
const MAX_WIDTH = 3600;

/**
 * Prepares a screenshot for reading and returns a PNG: converted as it is, or (scale above 1) enlarged in
 * grayscale with the contrast stretched.
 *
 * The right size depends on the screen. A statement has small coloured digits that are misread at the
 * original size ("+ 50,000" came back as "+ 0"), so it is enlarged three times. A receipt has large text
 * that enlarging makes worse (fields vanish), so it is left at its own size.
 */
export async function prepareForOcr(image: Buffer, o: { scale?: number } = {}): Promise<Buffer> {
  const scale = o.scale ?? 1;
  try {
    const img = sharp(image, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });
    const { width } = await img.metadata();
    if (!width) throw new OcrError('The image has no width');
    // At its own size an image is only converted: stretching the contrast there turned a 3 into a 5.
    if (scale === 1) return await img.png().toBuffer();
    return await img.grayscale().toColourspace('b-w').normalize().resize({ width: Math.min(Math.round(width * scale), MAX_WIDTH) }).png().toBuffer();
  } catch (e) {
    if (e instanceof OcrError) throw e;
    throw new OcrError(`The image could not be read: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Runs a program with the given input and returns what it printed. Injected so tests need no Tesseract. */
export type Runner = (command: string, args: string[], stdin: Buffer, timeoutMs: number) => Promise<string>;

export const spawnRunner: Runner = (command, args, stdin, timeoutMs) =>
  new Promise((resolve, reject) => {
    // One thread each: two passes run side by side, and a busy API instance should stay responsive.
    const child = spawn(command, args, { env: { ...process.env, OMP_THREAD_LIMIT: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new OcrError(`${command} took longer than ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new OcrError(`${command} could not start: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
      else reject(new OcrError(`${command} exited with ${code}: ${Buffer.concat(err).toString('utf8').slice(0, 200)}`));
    });
    child.stdin.on('error', () => undefined); // the process may exit before reading everything
    child.stdin.end(stdin);
  });

export class TesseractEngine implements OcrEngine {
  readonly profile = TESSERACT_PROFILE;

  constructor(
    private readonly o: { binary?: string; languages?: string; timeoutMs?: number; run?: Runner } = {},
  ) {}

  async recognize(image: Buffer, mode: OcrMode): Promise<OcrLine[]> {
    const args = ['stdin', 'stdout', '-l', this.o.languages ?? 'eng+ara', '--psm', mode === 'block' ? '4' : '11', 'tsv'];
    const tsv = await (this.o.run ?? spawnRunner)(this.o.binary ?? 'tesseract', args, image, this.o.timeoutMs ?? 25_000);
    return ocrLinesFromTsv(tsv);
  }
}
