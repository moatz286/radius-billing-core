// Pure helpers for speed windows and the fair-use group; no database here.

/** A stretch of the Khartoum day (UTC+2, no daylight saving) with its own speed. `to` earlier than `from` runs past midnight. */
export interface SpeedWindow {
  from: string;
  to: string;
  downKbps: number;
  upKbps: number;
}

export const FUP_SUFFIX = '_fup';
/** The group a plan's slowed-down subscribers belong to. It carries the plan's limits with the fair-use speed. */
export const fupGroupName = (radiusGroup: string) => `${radiusGroup}${FUP_SUFFIX}`;

const KHARTOUM_OFFSET_MIN = 120;
const minuteOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
export const khartoumMinute = (at: Date) => (((at.getUTCHours() * 60 + at.getUTCMinutes() + KHARTOUM_OFFSET_MIN) % 1440) + 1440) % 1440;

/** The stored windows, tolerating anything unexpected as "none". */
export function readWindows(json: unknown): SpeedWindow[] {
  if (!Array.isArray(json)) return [];
  return json.filter(
    (w): w is SpeedWindow => !!w && typeof w.from === 'string' && typeof w.to === 'string' && Number.isInteger(w.downKbps) && Number.isInteger(w.upKbps) && /^\d\d:\d\d$/.test(w.from) && /^\d\d:\d\d$/.test(w.to),
  );
}

/** The minutes of the day (0-1439) a window covers. */
export function windowMinutes(w: Pick<SpeedWindow, 'from' | 'to'>): number[] {
  const [a, b] = [minuteOf(w.from), minuteOf(w.to)];
  const out: number[] = [];
  for (let m = a; m !== b; m = (m + 1) % 1440) out.push(m);
  return out;
}

/** The window in force at this moment, if any. */
export function activeWindow(windows: SpeedWindow[], at: Date): SpeedWindow | null {
  const m = khartoumMinute(at);
  return windows.find((w) => (minuteOf(w.from) < minuteOf(w.to) ? m >= minuteOf(w.from) && m < minuteOf(w.to) : m >= minuteOf(w.from) || m < minuteOf(w.to))) ?? null;
}
