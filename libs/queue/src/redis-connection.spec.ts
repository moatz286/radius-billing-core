import { describe, expect, it } from 'vitest';
import { redisConnection } from './redis-connection.js';

describe('redisConnection', () => {
  it('parses host, port and database', () => {
    expect(redisConnection('redis://10.0.0.5:6380/2')).toEqual({ host: '10.0.0.5', port: 6380, db: 2 });
  });

  it('defaults the port and omits unset parts', () => {
    expect(redisConnection('redis://cache')).toEqual({ host: 'cache', port: 6379 });
  });

  it('reads credentials, decoding escapes, and turns on TLS for rediss://', () => {
    expect(redisConnection('rediss://app:p%40ss@redis.example.com:6379')).toEqual({
      host: 'redis.example.com',
      port: 6379,
      username: 'app',
      password: 'p@ss',
      tls: {},
    });
  });

  it.each([
    [undefined, 'REDIS_URL is not set'],
    ['', 'REDIS_URL is not set'],
    ['not a url', 'not a valid URL'],
    ['http://localhost:6379', 'must start with redis'],
    ['redis://localhost/abc', 'invalid database'],
  ])('rejects %j', (value, message) => {
    expect(() => redisConnection(value)).toThrow(message);
  });
});
