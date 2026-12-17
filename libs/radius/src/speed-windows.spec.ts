import { describe, expect, it } from 'vitest';
import { effectiveRate, fupRate, planGroupRows } from './plan-rows.js';
import { activeWindow, fupGroupName, khartoumMinute, readWindows, windowMinutes } from './speed-windows.js';

// Khartoum is UTC+2: 22:00 UTC is midnight there.
const at = (utc: string) => new Date(`2026-12-07T${utc}:00Z`);
const night = { from: '00:00', to: '06:00', downKbps: 8192, upKbps: 2048 };
const evening = { from: '22:00', to: '02:00', downKbps: 4096, upKbps: 1024 }; // runs past midnight
const plan = { simultaneousUse: 1, uptimeSeconds: null, dataMiB: null, downKbps: 2048, upKbps: 512, idleTimeout: null, interimInterval: 300 };

describe('speed windows', () => {
  it('reads the time of day in Khartoum', () => {
    expect(khartoumMinute(at('22:00'))).toBe(0);
    expect(khartoumMinute(at('21:59'))).toBe(23 * 60 + 59);
    expect(khartoumMinute(at('10:30'))).toBe(12 * 60 + 30);
  });

  it('finds the window in force, half-open at its end', () => {
    expect(activeWindow([night], at('22:00'))).toBe(night); // midnight there
    expect(activeWindow([night], at('03:59'))).toBe(night); // 05:59
    expect(activeWindow([night], at('04:00'))).toBeNull(); // 06:00 exactly: over
    expect(activeWindow([night], at('12:00'))).toBeNull();
    expect(activeWindow([], at('12:00'))).toBeNull();
  });

  it('handles a window that runs past midnight', () => {
    expect(activeWindow([evening], at('20:00'))).toBe(evening); // 22:00
    expect(activeWindow([evening], at('21:59'))).toBe(evening); // 23:59
    expect(activeWindow([evening], at('22:00'))).toBe(evening); // 00:00
    expect(activeWindow([evening], at('23:59'))).toBe(evening); // 01:59
    expect(activeWindow([evening], at('00:00'))).toBeNull(); // 02:00
    expect(activeWindow([evening], at('19:59'))).toBeNull(); // 21:59
  });

  it('lists the minutes a window covers, across midnight too', () => {
    expect(windowMinutes({ from: '00:00', to: '00:30' })).toHaveLength(30);
    expect(windowMinutes(evening)).toHaveLength(4 * 60);
    expect(windowMinutes(evening)).toContain(0);
    expect(windowMinutes(evening)).toContain(22 * 60);
    expect(windowMinutes(evening)).not.toContain(2 * 60);
  });

  it('reads stored windows, ignoring anything malformed', () => {
    expect(readWindows([night, { from: 'x' }, null, 5])).toEqual([night]);
    expect(readWindows(null)).toEqual([]);
    expect(readWindows('nope')).toEqual([]);
  });

  it('gives a window\'s speed, else the plan\'s (burst included)', () => {
    const burst = { burstDownKbps: 4096, burstUpKbps: 1024, burstThresholdDownKbps: 1024, burstThresholdUpKbps: 256, burstTimeSeconds: 10 };
    const p = { ...plan, ...burst, speedWindows: [night] };
    expect(effectiveRate(p, at('23:00'))).toBe('2048k/8192k'); // up/down, the router's side
    expect(effectiveRate(p, at('12:00'))).toBe('512k/2048k 1024k/4096k 256k/1024k 10/10');
    expect(effectiveRate(plan, at('23:00'))).toBe('512k/2048k');
  });

  it('writes the group rows with the speed for now, and the fair-use group with its own', () => {
    const p = { ...plan, speedWindows: [night], fupAfterMiB: 1000, fupDownKbps: 512, fupUpKbps: 128 };
    expect(planGroupRows(p, at('23:00')).reply.find((r) => r.attribute === 'Mikrotik-Rate-Limit')?.value).toBe('2048k/8192k');
    expect(planGroupRows(p, at('12:00')).reply.find((r) => r.attribute === 'Mikrotik-Rate-Limit')?.value).toBe('512k/2048k');
    expect(fupRate(p)).toBe('128k/512k');
    expect(fupRate(plan)).toBeNull();
    expect(planGroupRows(p, at('12:00'), fupRate(p)!).reply.find((r) => r.attribute === 'Mikrotik-Rate-Limit')?.value).toBe('128k/512k');
    expect(fupGroupName('plan_ab')).toBe('plan_ab_fup');
  });
});
