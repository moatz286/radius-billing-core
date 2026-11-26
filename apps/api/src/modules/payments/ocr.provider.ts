import { Logger } from '@nestjs/common';
import { TesseractEngine, type OcrEngine } from '@app/payments';
import { loadEnv } from '../../config/env.js';

export const OCR_ENGINE = Symbol('OCR_ENGINE');

/** The reader of receipt screenshots, or null when none is configured (a person then reads every receipt). */
export const ocrEngineProvider = {
  provide: OCR_ENGINE,
  useFactory: (): OcrEngine | null => {
    const env = loadEnv();
    if (env.OCR_ENGINE === 'none') {
      new Logger('Ocr').log('No OCR engine configured: receipts are reviewed by a person.');
      return null;
    }
    return new TesseractEngine({ languages: env.TESSERACT_LANGUAGES });
  },
};
