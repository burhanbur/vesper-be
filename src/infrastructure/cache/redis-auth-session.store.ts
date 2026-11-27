import type { Redis } from 'ioredis';
import { constantTimeEqual } from '../../modules/auth/auth.crypto.js';
import type {
  AuthSessionStore,
  CreateAuthSessionInput,
  RefreshRotationResult,
  RotateAuthSessionInput,
} from '../../modules/auth/auth-session.store.js';

const ROTATE_SESSION_SCRIPT = `
local current = redis.call('HGET', KEYS[1], 'refresh_token_digest')
if not current then
  return 0
end
if current ~= ARGV[1] then
  redis.call('DEL', KEYS[1])
  return -1
end
redis.call('HSET', KEYS[1],
  'access_token_digest', ARGV[2],
  'refresh_token_digest', ARGV[3])
redis.call('EXPIREAT', KEYS[1], ARGV[4])
return 1
`;

const REVOKE_BY_ACCESS_SCRIPT = `
local current = redis.call('HGET', KEYS[1], 'access_token_digest')
if not current or current ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[1])
return 1
`;

function sessionKey(userId: string, sessionId: string): string {
  return `auth:session:${userId}:${sessionId}`;
}

function userSessionsKey(userId: string): string {
  return `auth:user-sessions:${userId}`;
}

function deviceSessionsKey(userId: string, deviceId: string): string {
  return `auth:device-sessions:${userId}:${deviceId}`;
}

function expirationSeconds(expiresAt: Date): number {
  return Math.floor(expiresAt.getTime() / 1_000);
}

export class RedisAuthSessionStore implements AuthSessionStore {
  constructor(private readonly client: Redis) {}

  async createSession(input: CreateAuthSessionInput): Promise<void> {
    await this.client
      .multi()
      .hset(
        sessionKey(input.userId, input.sessionId),
        'access_token_digest',
        input.accessTokenDigest,
        'refresh_token_digest',
        input.refreshTokenDigest,
      )
      .expireat(sessionKey(input.userId, input.sessionId), expirationSeconds(input.expiresAt))
      .sadd(userSessionsKey(input.userId), input.sessionId)
      .exec();
  }

  async isAccessTokenActive(input: {
    userId: string;
    sessionId: string;
    accessTokenDigest: string;
  }): Promise<boolean> {
    const storedDigest = await this.client.hget(
      sessionKey(input.userId, input.sessionId),
      'access_token_digest',
    );
    return storedDigest !== null && constantTimeEqual(storedDigest, input.accessTokenDigest);
  }

  async rotateSession(input: RotateAuthSessionInput): Promise<RefreshRotationResult> {
    const result = Number(
      await this.client.eval(
        ROTATE_SESSION_SCRIPT,
        1,
        sessionKey(input.userId, input.sessionId),
        input.expectedRefreshTokenDigest,
        input.accessTokenDigest,
        input.refreshTokenDigest,
        expirationSeconds(input.expiresAt),
      ),
    );
    if (result === 1) return 'rotated';
    if (result === -1) {
      await this.client.srem(userSessionsKey(input.userId), input.sessionId);
      return 'reused';
    }
    return 'invalid';
  }

  async revokeSessionByAccessToken(input: {
    userId: string;
    sessionId: string;
    accessTokenDigest: string;
  }): Promise<boolean> {
    const key = sessionKey(input.userId, input.sessionId);
    const deviceId = await this.client.hget(key, 'device_id');
    const result = await this.client.eval(
      REVOKE_BY_ACCESS_SCRIPT,
      1,
      key,
      input.accessTokenDigest,
    );
    const revoked = Number(result) === 1;
    if (revoked) {
      const cleanup = this.client.multi().srem(userSessionsKey(input.userId), input.sessionId);
      if (deviceId) {
        cleanup.srem(deviceSessionsKey(input.userId, deviceId), input.sessionId);
      }
      await cleanup.exec();
    }
    return revoked;
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const key = sessionKey(userId, sessionId);
    const deviceId = await this.client.hget(key, 'device_id');
    const tx = this.client.multi().del(key).srem(userSessionsKey(userId), sessionId);
    if (deviceId) {
      tx.srem(deviceSessionsKey(userId, deviceId), sessionId);
    }
    await tx.exec();
  }

  async linkSessionToDevice(userId: string, sessionId: string, deviceId: string): Promise<void> {
    const key = sessionKey(userId, sessionId);
    const exists = await this.client.exists(key);
    if (!exists) return;
    const previousDeviceId = await this.client.hget(key, 'device_id');
    const tx = this.client
      .multi()
      .hset(key, 'device_id', deviceId)
      .sadd(deviceSessionsKey(userId, deviceId), sessionId);
    if (previousDeviceId && previousDeviceId !== deviceId) {
      tx.srem(deviceSessionsKey(userId, previousDeviceId), sessionId);
    }
    await tx.exec();
  }

  async revokeDeviceSessions(userId: string, deviceId: string): Promise<number> {
    const dKey = deviceSessionsKey(userId, deviceId);
    const sessionIds = await this.client.smembers(dKey);
    if (sessionIds.length === 0) return 0;
    const keys = sessionIds.map((sid) => sessionKey(userId, sid));
    const deleted = await this.client.del(...keys);
    await this.client
      .multi()
      .srem(userSessionsKey(userId), ...sessionIds)
      .del(dKey)
      .exec();
    return deleted;
  }

  async revokeOtherSessions(userId: string, exceptSessionId: string): Promise<number> {
    const uKey = userSessionsKey(userId);
    const sessionIds = (await this.client.smembers(uKey)).filter((sid) => sid !== exceptSessionId);
    if (sessionIds.length === 0) return 0;

    let revoked = 0;
    for (const sid of sessionIds) {
      const key = sessionKey(userId, sid);
      const deviceId = await this.client.hget(key, 'device_id');
      const deleted = await this.client.del(key);
      revoked += deleted;
      const cleanup = this.client.multi().srem(uKey, sid);
      if (deviceId) {
        cleanup.srem(deviceSessionsKey(userId, deviceId), sid);
      }
      await cleanup.exec();
    }
    return revoked;
  }
}
