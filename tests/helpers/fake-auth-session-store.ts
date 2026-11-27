import type {
  AuthSessionStore,
  CreateAuthSessionInput,
  RefreshRotationResult,
  RotateAuthSessionInput,
} from '../../src/modules/auth/auth-session.store.js';
import { constantTimeEqual } from '../../src/modules/auth/auth.crypto.js';

type SessionState = CreateAuthSessionInput & {
  deviceId?: string;
};

function key(userId: string, sessionId: string): string {
  return `${userId}:${sessionId}`;
}

export class FakeAuthSessionStore implements AuthSessionStore {
  readonly sessions = new Map<string, SessionState>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async createSession(input: CreateAuthSessionInput): Promise<void> {
    this.sessions.set(key(input.userId, input.sessionId), { ...input });
  }

  async isAccessTokenActive(input: {
    userId: string;
    sessionId: string;
    accessTokenDigest: string;
  }): Promise<boolean> {
    const session = this.sessions.get(key(input.userId, input.sessionId));
    return Boolean(
      session &&
      session.expiresAt > this.now() &&
      constantTimeEqual(session.accessTokenDigest, input.accessTokenDigest),
    );
  }

  async rotateSession(input: RotateAuthSessionInput): Promise<RefreshRotationResult> {
    const sessionKey = key(input.userId, input.sessionId);
    const session = this.sessions.get(sessionKey);
    if (!session || session.expiresAt <= this.now()) return 'invalid';
    if (!constantTimeEqual(session.refreshTokenDigest, input.expectedRefreshTokenDigest)) {
      this.sessions.delete(sessionKey);
      return 'reused';
    }
    this.sessions.set(sessionKey, {
      ...input,
      ...(session.deviceId ? { deviceId: session.deviceId } : {}),
    });
    return 'rotated';
  }

  async revokeSessionByAccessToken(input: {
    userId: string;
    sessionId: string;
    accessTokenDigest: string;
  }): Promise<boolean> {
    const sessionKey = key(input.userId, input.sessionId);
    const session = this.sessions.get(sessionKey);
    if (!session || !constantTimeEqual(session.accessTokenDigest, input.accessTokenDigest)) {
      return false;
    }
    this.sessions.delete(sessionKey);
    return true;
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    this.sessions.delete(key(userId, sessionId));
  }

  async linkSessionToDevice(userId: string, sessionId: string, deviceId: string): Promise<void> {
    const session = this.sessions.get(key(userId, sessionId));
    if (!session) return;
    session.deviceId = deviceId;
  }

  async revokeDeviceSessions(userId: string, deviceId: string): Promise<number> {
    let revoked = 0;
    for (const [entryKey, session] of this.sessions.entries()) {
      if (session.userId === userId && session.deviceId === deviceId) {
        this.sessions.delete(entryKey);
        revoked += 1;
      }
    }
    return revoked;
  }

  async revokeOtherSessions(userId: string, exceptSessionId: string): Promise<number> {
    let revoked = 0;
    for (const [entryKey, session] of this.sessions.entries()) {
      if (session.userId === userId && session.sessionId !== exceptSessionId) {
        this.sessions.delete(entryKey);
        revoked += 1;
      }
    }
    return revoked;
  }
}
