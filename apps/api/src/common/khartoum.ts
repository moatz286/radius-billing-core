import { z } from 'zod';

/** Khartoum is UTC+2 all year (Sudan has no daylight saving). */
const OFFSET_MS = 2 * 3_600_000;

/** A calendar day, as the clients send it: 2026-11-27. */
export const dayParam = z.iso.date();

/** The instant a Khartoum day begins (00:00 there is 22:00 UTC the evening before). */
export const khartoumDayStart = (day: string): Date => new Date(Date.parse(`${day}T00:00:00Z`) - OFFSET_MS);

/** The instant after a Khartoum day ends: use as an exclusive upper bound. */
export const khartoumDayEnd = (day: string): Date => new Date(khartoumDayStart(day).getTime() + 86_400_000);

/** "2026-11-27 14:05:09", Khartoum time, for spreadsheets and printouts. */
export function formatKhartoum(d: Date | null | undefined): string {
  if (!d) return '';
  return new Date(d.getTime() + OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

/** Today's date in Khartoum, 2026-11-27. */
export const khartoumToday = (now: Date = new Date()): string => formatKhartoum(now).slice(0, 10);
