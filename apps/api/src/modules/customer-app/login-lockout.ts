import { Logger } from '@nestjs/common';
import { Redis } from 'ioredis';

export const MAX_FAILURES = 5;
export const LOCK_MS = 15 * 60_000;

/** Wrong passwords per username: five in a row lock the account for 15 minutes. */
export interface LoginLockout {
  /** True while the account is locked. */
  isLocked(username: string): Promise<boolean>;
  /** Counts a wrong password; the fifth starts the lock. */
  fail(username: string): Promise<void>;
  /** A right password clears the count. */
  clear(username: string): Promise<void>;
  close(): Promise<void>;
}

/** Kept in this process: fine for one instance and for development, but every instance (and every restart) starts its own count. */
export class MemoryLockout implements LoginLockout {
  private readonly failures = new Map<string, { count: number; until: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async isLocked(username: string) {
    const lock = this.failures.get(username);
    return !!lock && lock.until > this.now();
  }

  async fail(username: string) {
    const now = this.now();
    const lock = this.failures.get(username);
    // A lock that has run out starts the count again.
    const count = (lock && (lock.until === 0 || lock.until > now) ? lock.count : 0) + 1;
    this.failures.set(username, { count, until: count >= MAX_FAILURES ? now + LOCK_MS : 0 });
  }

  async clear(username: string) {
    this.failures.delete(username);
  }

  async close() {
    this.failures.clear();
  }
}

/**
 * Kept in Redis, so every API instance sees the same count. One key per username holds the count and expires by itself:
 * the lock is the key reaching the limit, and it runs out 15 minutes after the last wrong password.
 * If Redis cannot be reached the login still goes ahead and this process counts alone until it can, so an outage
 * never locks every customer out.
 */
export class RedisLockout implements LoginLockout {
  private readonly log = new Logger(RedisLockout.name);
  private readonly fallback = new MemoryLockout();

  constructor(
    private readonly redis: Pick<Redis, 'get' | 'eval' | 'del' | 'quit'>,
    private readonly prefix = 'customer-app:lock:',
  ) {}

  private key(username: string) {
    return this.prefix + username;
  }

  private async guarded<T>(redisCall: () => Promise<T>, local: () => Promise<T>): Promise<T> {
    try {
      return await redisCall();
    } catch (err) {
      this.log.warn(`Redis is unavailable for the login lockout; counting in this process: ${(err as Error).message}`);
      return local();
    }
  }

  isLocked(username: string) {
    return this.guarded(
      async () => Number((await this.redis.get(this.key(username))) ?? 0) >= MAX_FAILURES,
      () => this.fallback.isLocked(username),
    );
  }

  fail(username: string) {
    // One round trip, so two instances failing at once cannot both read the same count: add one, then restart the 15-minute expiry.
    return this.guarded(
      async () => {
        await this.redis.eval("local n = redis.call('INCR', KEYS[1]); redis.call('PEXPIRE', KEYS[1], ARGV[1]); return n", 1, this.key(username), String(LOCK_MS));
      },
      () => this.fallback.fail(username),
    );
  }

  clear(username: string) {
    return this.guarded(
      async () => {
        await this.redis.del(this.key(username));
      },
      () => this.fallback.clear(username),
    );
  }

  async close() {
    await this.redis.quit().catch(() => undefined);
  }
}

/** Redis when REDIS_URL is set, this process's memory otherwise. */
export function createLockout(redisUrl: string | undefined): LoginLockout {
  if (!redisUrl) return new MemoryLockout();
  const redis = new Redis(redisUrl, {
    // A slow or down Redis must not hold up a sign-in: fail fast and use the process's own count instead.
    connectTimeout: 2_000,
    commandTimeout: 1_000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  // Without a listener a connection error would be thrown as an unhandled event.
  redis.on('error', () => undefined);
  return new RedisLockout(redis);
}
