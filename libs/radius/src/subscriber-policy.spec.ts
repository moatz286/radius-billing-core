import { describe, expect, it } from 'vitest';
import { DEFAULT_SUBSCRIBER_POLICY, alignToHour, readSubscriberPolicy, subtractMonths } from './subscriber-policy.js';

describe('alignToHour (Khartoum, UTC+2)', () => {
  const at = (iso: string) => new Date(iso);
  it('leaves the time alone with no hour', () => {
    expect(alignToHour(at('2026-12-07T08:30:00Z'), null).toISOString()).toBe('2026-12-07T08:30:00.000Z');
  });
  it('rounds up to the next occurrence of the hour, never down (the customer keeps what he paid for)', () => {
    // 10:30 in Khartoum -> midnight that night is 00:00 on the 8th = 22:00Z on the 7th
    expect(alignToHour(at('2026-12-07T08:30:00Z'), 0).toISOString()).toBe('2026-12-07T22:00:00.000Z');
    // 10:30 -> 12:00 the same day
    expect(alignToHour(at('2026-12-07T08:30:00Z'), 12).toISOString()).toBe('2026-12-07T10:00:00.000Z');
    // 13:00 local with hour 12 -> noon tomorrow
    expect(alignToHour(at('2026-12-07T11:00:00Z'), 12).toISOString()).toBe('2026-12-08T10:00:00.000Z');
  });
  it('keeps a time that is already on the hour', () => {
    expect(alignToHour(at('2026-12-06T22:00:00Z'), 0).toISOString()).toBe('2026-12-06T22:00:00.000Z');
  });
  it('is not fooled by the UTC date differing from the Khartoum date', () => {
    // 23:30Z on the 7th is 01:30 on the 8th in Khartoum; hour 0 means 00:00 on the 9th = 22:00Z on the 8th
    expect(alignToHour(at('2026-12-07T23:30:00Z'), 0).toISOString()).toBe('2026-12-08T22:00:00.000Z');
  });
});

describe('readSubscriberPolicy', () => {
  it('defaults everything off', () => {
    expect(readSubscriberPolicy(null)).toEqual(DEFAULT_SUBSCRIBER_POLICY);
    expect(readSubscriberPolicy({ payment: { x: 1 } })).toEqual(DEFAULT_SUBSCRIBER_POLICY);
  });
  it('reads what is set and falls back on what is malformed', () => {
    const p = readSubscriberPolicy({ subscribers: { expiryHour: 3, stopDebtors: { enabled: true, afterDays: 99 }, deleteExpired: { enabled: 'yes', afterMonths: 6 } } });
    expect(p).toEqual({ expiryHour: 3, stopDebtors: { enabled: true, afterDays: 3 }, deleteExpired: { enabled: false, afterMonths: 6 } });
    expect(readSubscriberPolicy({ subscribers: { expiryHour: 30 } }).expiryHour).toBeNull();
    expect(readSubscriberPolicy({ subscribers: { expiryHour: null } }).expiryHour).toBeNull();
  });
});

describe('subtractMonths', () => {
  it('goes back whole months', () => {
    expect(subtractMonths(new Date('2026-12-07T00:00:00Z'), 3).toISOString()).toBe('2026-09-07T00:00:00.000Z');
  });
});
