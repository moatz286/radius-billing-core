import { describe, expect, it } from 'vitest';
import { formatExpiration, planGroupRows, rateLimitOf } from './plan-rows.js';
import { normalizeMac } from './provision.js';
import { CODE_ALPHABET, generateCode, generateCodes } from './voucher-code.js';

const plan = { simultaneousUse: 1, uptimeSeconds: null, dataMiB: null, downKbps: 2048, upKbps: 512, idleTimeout: null, interimInterval: 300 };

describe('planGroupRows', () => {
  it('limits simultaneous use and tells the NAS the speed and interim interval', () => {
    expect(planGroupRows(plan)).toEqual({
      check: [{ attribute: 'Simultaneous-Use', op: ':=', value: '1' }],
      reply: [
        { attribute: 'Mikrotik-Rate-Limit', op: ':=', value: '512k/2048k' }, // up/down
        { attribute: 'Acct-Interim-Interval', op: ':=', value: '300' },
      ],
    });
  });
  it('adds the time and data caps, with data in octets', () => {
    const { check } = planGroupRows({ ...plan, uptimeSeconds: 7200, dataMiB: 1024n });
    expect(check).toContainEqual({ attribute: 'Max-All-Session', op: ':=', value: '7200' });
    expect(check).toContainEqual({ attribute: 'Max-Total-Octets', op: ':=', value: '1073741824' });
  });
  it('handles a data cap too large for a 32-bit counter', () => {
    const { check } = planGroupRows({ ...plan, dataMiB: 10_000_000n }); // ~9.5 TiB
    expect(check.find((r) => r.attribute === 'Max-Total-Octets')?.value).toBe('10485760000000');
  });
  it('adds an idle timeout only when the plan has one', () => {
    expect(planGroupRows(plan).reply.some((r) => r.attribute === 'Idle-Timeout')).toBe(false);
    expect(planGroupRows({ ...plan, idleTimeout: 600 }).reply).toContainEqual({ attribute: 'Idle-Timeout', op: ':=', value: '600' });
  });
});

describe('formatExpiration', () => {
  it('writes the date the way rlm_expiration reads it, in UTC', () => {
    expect(formatExpiration(new Date('2027-01-02T15:04:05Z'))).toBe('Jan 02 2027 15:04:05');
    expect(formatExpiration(new Date('2026-12-31T23:59:59Z'))).toBe('Dec 31 2026 23:59:59');
  });
});

describe('generateCode(s)', () => {
  it('uses only the unambiguous alphabet and the requested length', () => {
    const c = generateCode({ length: 10, prefix: 'WF' });
    expect(c).toHaveLength(12);
    expect(c.startsWith('WF')).toBe(true);
    expect(c.slice(2).split('').every((ch) => CODE_ALPHABET.includes(ch))).toBe(true);
  });
  it('makes digits-only codes on request', () => {
    expect(generateCodes(200, { length: 10, charset: 'numeric' }).every((c) => /^\d{10}$/.test(c))).toBe(true);
  });
  it('never uses look-alike characters', () => {
    for (const bad of '01OILSZ5') expect(CODE_ALPHABET).not.toContain(bad);
  });
  it('returns distinct codes', () => {
    expect(new Set(generateCodes(5000)).size).toBe(5000);
  });
  it('rejects unusable options', () => {
    expect(() => generateCode({ length: 3 })).toThrow(RangeError);
    expect(() => generateCode({ prefix: 'lower' })).toThrow(RangeError);
    expect(() => generateCodes(0)).toThrow(RangeError);
    expect(() => generateCodes(20_000)).toThrow(RangeError);
  });
});

describe('normalizeMac', () => {
  it('accepts the common spellings', () => {
    for (const m of ['aa:bb:cc:dd:ee:ff', 'AA-BB-CC-DD-EE-FF', 'aabb.ccdd.eeff', 'aabbccddeeff']) {
      expect(normalizeMac(m)).toBe('AA:BB:CC:DD:EE:FF');
    }
  });
  it('rejects anything else', () => {
    expect(() => normalizeMac('aa:bb:cc')).toThrow(RangeError);
  });
});

describe('rateLimitOf', () => {
  const base = { simultaneousUse: 1, uptimeSeconds: null, dataMiB: null, downKbps: 2048, upKbps: 512, idleTimeout: null, interimInterval: 300 };
  it('is up/down alone without a burst', () => {
    expect(rateLimitOf(base)).toBe('512k/2048k');
    expect(rateLimitOf({ ...base, burstDownKbps: null, burstUpKbps: null, burstThresholdDownKbps: null, burstThresholdUpKbps: null, burstTimeSeconds: null })).toBe('512k/2048k');
  });
  it('adds burst, threshold and time, each as up/down', () => {
    expect(rateLimitOf({ ...base, burstDownKbps: 4096, burstUpKbps: 1024, burstThresholdDownKbps: 1500, burstThresholdUpKbps: 400, burstTimeSeconds: 10 })).toBe('512k/2048k 1024k/4096k 400k/1500k 10/10');
  });
  it('ignores a half-set burst rather than building a malformed limit', () => {
    expect(rateLimitOf({ ...base, burstDownKbps: 4096 })).toBe('512k/2048k');
  });
});
