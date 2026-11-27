import { MemoryStore, type IncrementResponse, type Options, type Store } from 'express-rate-limit';
import type { Redis } from 'ioredis';
import { config } from '../../config/index.js';

const INCREMENT_SCRIPT = `
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { hits, ttl }
`;

export type RateLimitRedisClient = Pick<Redis, 'status' | 'eval' | 'decr' | 'del'>;

/**
 * Shared Redis-backed express-rate-limit Store reusing the app's ioredis client.
 * Falls back cleanly to an isolated in-memory MemoryStore in tests or if Redis
 * is temporarily unavailable so rate limiting never causes a 500 outage.
 */
export class RedisRateLimitStore implements Store {
  readonly localKeys = false;
  readonly prefix: string;
  private windowMs = 60_000;
  private readonly fallback = new MemoryStore();

  constructor(
    private readonly client: RateLimitRedisClient,
    prefix: string,
    private readonly allowRedis: boolean = config.NODE_ENV !== 'test',
  ) {
    this.prefix = prefix;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    this.fallback.init(options);
  }

  private redisKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  private get canUseRedis(): boolean {
    return this.allowRedis && this.client.status === 'ready';
  }

  async increment(key: string): Promise<IncrementResponse> {
    if (!this.canUseRedis) {
      return this.fallback.increment(key);
    }
    try {
      const result = (await this.client.eval(
        INCREMENT_SCRIPT,
        1,
        this.redisKey(key),
        String(this.windowMs),
      )) as [number | string, number | string];
      const totalHits = Number(result[0]);
      const ttlMs = Math.max(1, Number(result[1]));
      return {
        totalHits,
        resetTime: new Date(Date.now() + ttlMs),
      };
    } catch {
      return this.fallback.increment(key);
    }
  }

  async decrement(key: string): Promise<void> {
    if (!this.canUseRedis) {
      await this.fallback.decrement(key);
      return;
    }
    try {
      await this.client.decr(this.redisKey(key));
    } catch {
      await this.fallback.decrement(key);
    }
  }

  async resetKey(key: string): Promise<void> {
    if (!this.canUseRedis) {
      await this.fallback.resetKey(key);
      return;
    }
    try {
      await this.client.del(this.redisKey(key));
    } catch {
      await this.fallback.resetKey(key);
    }
  }

  shutdown(): void {
    this.fallback.shutdown();
  }
}
