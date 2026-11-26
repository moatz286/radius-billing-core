import { describe, expect, it } from 'vitest';
import {
  monthsBetween,
  partitionAlerts,
  type PartitionUpkeepResult,
} from './radacct-partitions.js';

const ok: PartitionUpkeepResult = {
  skipped: false,
  created: 0,
  latestMonth: '2027-02',
  monthsAhead: 3,
  defaultRows: 0,
};

describe('monthsBetween', () => {
  it('counts whole UTC months ahead', () => {
    const now = new Date('2026-11-25T12:00:00Z');
    expect(monthsBetween(now, '2026-11')).toBe(0);
    expect(monthsBetween(now, '2027-02')).toBe(3);
    expect(monthsBetween(now, '2026-10')).toBe(-1);
  });

  it('uses UTC, not local time, at a month boundary', () => {
    expect(monthsBetween(new Date('2026-11-30T23:59:59Z'), '2026-12')).toBe(1);
    expect(monthsBetween(new Date('2026-12-01T00:00:00Z'), '2026-12')).toBe(0);
  });
});

describe('partitionAlerts', () => {
  it('is quiet when healthy or when another instance did the work', () => {
    expect(partitionAlerts(ok)).toEqual([]);
    expect(partitionAlerts({ ...ok, skipped: true, defaultRows: 5 })).toEqual([]);
  });

  it('alerts when rows landed in the default partition', () => {
    expect(partitionAlerts({ ...ok, defaultRows: 3 })[0]).toContain('holds 3 row(s)');
    expect(partitionAlerts({ ...ok, defaultRows: 1000 })[0]).toContain('1000+');
  });

  it('alerts when too few future partitions exist', () => {
    expect(partitionAlerts({ ...ok, monthsAhead: 1 })[0]).toContain('Only 1 month(s)');
    expect(partitionAlerts({ ...ok, monthsAhead: 2 })).toEqual([]);
  });

  it('alerts when there are no monthly partitions at all', () => {
    expect(partitionAlerts({ ...ok, latestMonth: null, monthsAhead: 0 })).toEqual([
      'radacct has no monthly partitions.',
    ]);
  });

  it('reports every problem at once', () => {
    expect(partitionAlerts({ ...ok, defaultRows: 2, monthsAhead: 0 })).toHaveLength(2);
  });
});
