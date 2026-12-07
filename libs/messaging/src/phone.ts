/**
 * A number ready for a gateway: "+<country><digits>", or null when it cannot be one.
 * Accepts +249…, 00249…, a local 0912345678 (the country code is added) and spaces, dashes and brackets.
 */
export function normalisePhone(raw: string | null | undefined, countryCode: string): string | null {
  if (!raw) return null;
  let s = raw.trim().replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  else if (/^0\d/.test(s)) s = `+${countryCode}${s.slice(1)}`;
  else if (/^\d/.test(s)) s = `+${s}`;
  return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}
