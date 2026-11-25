import type { OcrLine } from '../statement-parser.js';

/**
 * Hand-written OCR output for the mirrored Arabic "View Statement" screen:
 * amount left of the date, '#' sometimes after the Trx. ID, Arabic words
 * garbled by an English-only OCR model. Values are invented; no real data.
 */
export const statementAr: OcrLine[] = [
  { top: 300, text: 'Melee 5557 = pbi7 S51 = pgs 3051 gq By)' },
  { top: 545, text: '+ 50,000 25-Nov-2026 J' },
  { top: 605, text: 'تحويل نقدي-بنكك #' },
  { top: 641, text: 'Transfe,30000000001' },
  { top: 755, text: '+ 150,000 25-Nov-2026 J' },
  { top: 815, text: 'تحويل نقدي-بنكك #' },
  { top: 851, text: 'Transfe,30000000002' },
  { top: 965, text: '-50 25-Nov-2026 4' },
  { top: 1025, text: 'SSiy- (G08 Upgod - Ugasll ©' },
  { top: 1061, text: 'العمولة - تحويل نقدي-بنكك' },
  { top: 1062, text: 'Transf , 30000000003#' },
  { top: 1175, text: '- 5,000 25-Nov-2026 IN' },
  { top: 1235, text: '6' },
  { top: 1271, text: 'Transfe,30000000003' },
  { top: 1385, text: '-10 25-Nov-2026 4' },
  { top: 1445, text: 'Sip (gai Upgod - dao ©' },
  { top: 1467, text: 'دمغة - تحويل نقدي-بنكك' },
  { top: 1468, text: 'Transf , 30000000003#' },
];
