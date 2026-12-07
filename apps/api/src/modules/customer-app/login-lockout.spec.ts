import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { LOCK_MS, MAX_FAILURES, MemoryLockout, RedisLockout, createLockout } from './login-lockout.js';

const fail = async (l: { fail(u: string): Promise<void> }, u: string, n: number) => {
  for (let i = 0; i < n; i++) await l.fail(u);
};

describe('MemoryLockout', () => {
  it('locks on the fifth wrong password, for 15 minutes, then starts the count again', async () => {
    let now = 1_000_000;
    const l = new MemoryLockout(() => now);
    await fail(l, 'a', MAX_FAILURES - 1);
    expect(await l.isLocked('a')).toBe(false);
    await l.fail('a');
    expect(await l.isLocked('a')).toBe(true);
    expect(await l.isLocked('b')).toBe(false);
    now += LOCK_MS + 1;
    expect(await l.isLocked('a')).toBe(false);
    await fail(l, 'a', MAX_FAILURES - 1); // a fresh count, not the old four on top of it
    expect(await l.isLocked('a')).toBe(false);
  });

  it('forgets the count after a right password', async () => {
    const l = new MemoryLockout();
    await fail(l, 'a', MAX_FAILURES - 1);
    await l.clear('a');
    await fail(l, 'a', MAX_FAILURES - 1);
    expect(await l.isLocked('a')).toBe(false);
  });
});

describe('RedisLockout when Redis cannot be reached', () => {
  const down = { get: () => Promise.reject(new Error('down')), eval: () => Promise.reject(new Error('down')), del: () => Promise.reject(new Error('down')), quit: () => Promise.resolve('OK') };

  it('keeps counting in this process rather than refusing every sign-in', async () => {
    const l = new RedisLockout(down as never);
    expect(await l.isLocked('a')).toBe(false);
    await fail(l, 'a', MAX_FAILURES);
    expect(await l.isLocked('a')).toBe(true);
    await l.clear('a');
    expect(await l.isLocked('a')).toBe(false);
  });
});

const REDIS = process.env.TEST_REDIS_URL;

describe.skipIf(!REDIS)('RedisLockout against a real Redis', () => {
  const prefix = `test-lock:${randomUUID()}:`;
  const raw = new Redis(REDIS!);
  const open: RedisLockout[] = [];
  // Two of these are two API instances that share nothing but Redis.
  const instance = () => {
    const l = new RedisLockout(new Redis(REDIS!), prefix);
    open.push(l);
    return l;
  };
  afterAll(async () => {
    const keys = await raw.keys(`${prefix}*`);
    if (keys.length) await raw.del(...keys);
    await Promise.all(open.map((l) => l.close()));
    await raw.quit();
  });

  it('counts across instances: wrong passwords sent to different ones add up', async () => {
    const one = instance();
    const two = instance();
    await fail(one, 'shared', 3);
    await fail(two, 'shared', MAX_FAILURES - 3 - 1);
    expect(await one.isLocked('shared')).toBe(false);
    await two.fail('shared');
    expect(await one.isLocked('shared')).toBe(true);
    expect(await two.isLocked('shared')).toBe(true);
    expect(await one.isLocked('someone-else')).toBe(false);
  });

  it('does not lose a count when instances fail at the same moment', async () => {
    const [a, b] = [instance(), instance()];
    await Promise.all([...Array.from({ length: 3 }, () => a.fail('race')), ...Array.from({ length: 2 }, () => b.fail('race'))]);
    expect(await a.isLocked('race')).toBe(true); // 3 + 2 = 5
  });

  it('forgets the count after a right password, and lets a lock run out by itself', async () => {
    const l = instance();
    await fail(l, 'cleared', MAX_FAILURES);
    expect(await l.isLocked('cleared')).toBe(true);
    await l.clear('cleared');
    expect(await l.isLocked('cleared')).toBe(false);
    await l.fail('expiring');
    const ttl = await raw.pttl(`${prefix}expiring`);
    expect(ttl).toBeGreaterThan(LOCK_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(LOCK_MS);
  });
});

describe('createLockout', () => {
  it('uses memory without a Redis URL', async () => {
    const l = createLockout(undefined);
    expect(l).toBeInstanceOf(MemoryLockout);
    await l.close();
  });
});
