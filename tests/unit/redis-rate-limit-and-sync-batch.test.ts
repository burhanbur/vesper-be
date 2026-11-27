import type { Options } from 'express-rate-limit';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import {
  RedisRateLimitStore,
  type RateLimitRedisClient,
} from '../../src/infrastructure/cache/redis-rate-limit.store.js';
import { SyncRepository } from '../../src/modules/sync/sync.repository.js';

describe('RedisRateLimitStore', () => {
  it('increments atomically via Redis Lua script when ready', async () => {
    const evalFn = vi.fn().mockResolvedValueOnce([1, 60_000]).mockResolvedValueOnce([2, 58_000]);
    const decr = vi.fn().mockResolvedValue(1);
    const del = vi.fn().mockResolvedValue(1);
    const client: RateLimitRedisClient = {
      status: 'ready',
      eval: evalFn,
      decr,
      del,
    };

    const store = new RedisRateLimitStore(client, 'rl:test:', true);
    store.init({ windowMs: 60_000 } as Options);

    const first = await store.increment('127.0.0.1');
    const second = await store.increment('127.0.0.1');

    expect(first.totalHits).toBe(1);
    expect(second.totalHits).toBe(2);
    expect(second.resetTime).toBeInstanceOf(Date);
    expect(evalFn).toHaveBeenCalledTimes(2);
    expect(evalFn.mock.calls[0]?.[2]).toBe('rl:test:127.0.0.1');

    await store.decrement('127.0.0.1');
    expect(decr).toHaveBeenCalledWith('rl:test:127.0.0.1');

    await store.resetKey('127.0.0.1');
    expect(del).toHaveBeenCalledWith('rl:test:127.0.0.1');
    store.shutdown();
  });

  it('falls back cleanly to MemoryStore when Redis is not ready or fails', async () => {
    const evalFn = vi.fn().mockRejectedValue(new Error('Redis disconnected'));
    const client: RateLimitRedisClient = {
      status: 'ready',
      eval: evalFn,
      decr: vi.fn(),
      del: vi.fn(),
    };
    const store = new RedisRateLimitStore(client, 'rl:fallback:', true);
    store.init({ windowMs: 60_000 } as Options);

    const hit1 = await store.increment('ip-1');
    expect(hit1.totalHits).toBe(1);
    const hit2 = await store.increment('ip-1');
    expect(hit2.totalHits).toBe(2);
    store.shutdown();
  });
});

describe('SyncRepository.pageData batching', () => {
  it('batches categories, account_types, and goals without N+1 per-row queries', async () => {
    const userId = '019a0000-0000-7000-8000-000000000001';
    const otherUserId = '019a0000-0000-7000-8000-000000000002';
    const now = new Date('2026-11-27T10:00:00.000Z');

    const categoryFindMany = vi.fn().mockResolvedValue([
      {
        id: 'cat-1',
        userId,
        name: 'Makan',
        type: 'EXPENSE',
        icon: 'restaurant',
        color: '#EF4444',
        version: 1n,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
      {
        id: 'cat-2',
        userId: otherUserId,
        name: 'Shared Food',
        type: 'EXPENSE',
        icon: null,
        color: null,
        version: 1n,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
      {
        id: 'cat-3',
        userId: '019a0000-0000-7000-8000-000000000099',
        name: 'Unshared Private',
        type: 'EXPENSE',
        icon: null,
        color: null,
        version: 1n,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ]);
    const accountFindMany = vi.fn().mockResolvedValue([{ userId: otherUserId }]);
    const categoryFindUnique = vi.fn();

    const tx = {
      category: { findMany: categoryFindMany, findUnique: categoryFindUnique },
      account: { findMany: accountFindMany },
    };

    const repo = new SyncRepository({} as PrismaClient);
    const pageData = (
      repo as unknown as {
        pageData(
          t: typeof tx,
          uid: string,
          page: { entityType: string; entityId: string }[],
        ): Promise<Map<string, Record<string, unknown> | null>>;
      }
    ).pageData.bind(repo);

    const result = await pageData(tx, userId, [
      { entityType: 'categories', entityId: 'cat-1' },
      { entityType: 'categories', entityId: 'cat-2' },
      { entityType: 'categories', entityId: 'cat-3' },
    ]);

    expect(categoryFindMany).toHaveBeenCalledOnce();
    expect(accountFindMany).toHaveBeenCalledOnce();
    expect(categoryFindUnique).not.toHaveBeenCalled();

    expect(result.get('categories:cat-1')).toMatchObject({ id: 'cat-1', name: 'Makan' });
    expect(result.get('categories:cat-2')).toMatchObject({ id: 'cat-2', name: 'Shared Food' });
    // Unshared foreign owner category must NOT be leaked
    expect(result.has('categories:cat-3')).toBe(false);
  });
});
