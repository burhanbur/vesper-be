import argon2 from 'argon2';
import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { FakeAuthRepository } from '../helpers/fake-auth-repository.js';
import { FakeAuthSessionStore } from '../helpers/fake-auth-session-store.js';
import { FakeAuthorizationRepository } from '../helpers/fake-authorization-repository.js';
import { FakeUserRepository } from '../helpers/fake-user-repository.js';

const USER_ID = '01995f6c-607b-7000-8000-000000000001';
let passwordHash = '';

beforeAll(async () => {
  passwordHash = await argon2.hash('password-kuat', { type: argon2.argon2id });
});

function testApp(repository = new FakeAuthRepository()) {
  repository.addUser({
    id: USER_ID,
    name: 'Budi Santoso',
    username: 'budi',
    email: 'budi@example.com',
    passwordHash,
    status: 'ACTIVE',
    deletedAt: null,
    roles: ['Super Admin'],
  });
  const sessionStore = new FakeAuthSessionStore();
  return {
    app: createApp({
      userRepository: new FakeUserRepository(),
      authRepository: repository,
      authSessionStore: sessionStore,
      authorizationRepository: new FakeAuthorizationRepository(),
      health: {
        checkDatabase: async () => undefined,
        checkRedis: async () => undefined,
        isShuttingDown: () => false,
      },
    }),
    repository,
    sessionStore,
  };
}

type LoginTokens = {
  access_token: string;
  refresh_token: string;
};

type LoginResponseBody = {
  data: LoginTokens;
};

async function login(app: Express, identifier = 'budi@example.com'): Promise<LoginTokens> {
  const credential = identifier.includes('@') ? { email: identifier } : { username: identifier };
  const response = await request(app)
    .post('/api/v1/auth/login')
    .send({ ...credential, password: 'password-kuat' })
    .expect(200);
  return response.body.data as LoginTokens;
}

describe('authentication API with Redis sessions', () => {
  it('logs in by username or email and returns both JWTs without cookies', async () => {
    const { app, sessionStore } = testApp();
    const byUsername = await request(app)
      .post('/api/v1/auth/login')
      .send({ username: 'budi', password: 'password-kuat' })
      .expect(200);
    const byEmail = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'budi@example.com', password: 'password-kuat' })
      .expect(200);

    for (const response of [byUsername, byEmail]) {
      expect(response.body).toMatchObject({
        success: true,
        message: 'Berhasil masuk.',
        data: {
          user: { id: USER_ID, email: 'budi@example.com', roles: ['Super Admin'] },
          token_type: 'Bearer',
        },
      });
      const body = response.body as LoginResponseBody;
      expect(body.data.access_token.split('.')).toHaveLength(3);
      expect(body.data.refresh_token.split('.')).toHaveLength(3);
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(response.headers['cache-control']).toContain('no-store');
    }
    expect(sessionStore.sessions.size).toBe(2);
  });

  it('returns the same credential error for unknown, inactive, and deleted users', async () => {
    const repository = new FakeAuthRepository();
    repository.addUser({
      id: USER_ID,
      name: 'Budi Santoso',
      email: 'inactive@example.com',
      passwordHash,
      status: 'INACTIVE',
      deletedAt: null,
      roles: [],
    });
    repository.addUser({
      id: '01995f6c-607b-7000-8000-000000000002',
      name: 'Siti Aminah',
      email: 'deleted@example.com',
      passwordHash,
      status: 'ACTIVE',
      deletedAt: new Date(),
      roles: [],
    });
    const { app } = testApp(repository);

    for (const email of ['unknown@example.com', 'inactive@example.com', 'deleted@example.com']) {
      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ email, password: 'password-kuat' })
        .expect(401);
      expect(response.body.message).toBe('Username/email atau kata sandi tidak valid.');
    }
  });

  it('requires a Redis-registered Bearer token and returns current roles', async () => {
    const { app, repository, sessionStore } = testApp();
    const tokens = await login(app);
    repository.setUserRoles(USER_ID, ['Administrator', 'Auditor']);

    const me = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${tokens.access_token}`)
      .expect(200);
    expect(me.body.data.roles).toEqual(['Administrator', 'Auditor']);

    sessionStore.sessions.clear();
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${tokens.access_token}`)
      .expect(401);
    await request(app).get('/api/v1/auth/me').expect(401);
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', 'Bearer invalid-token')
      .expect(401);
  });

  it('rotates both JWTs from the JSON refresh token and rejects the old access token', async () => {
    const { app } = testApp();
    const oldTokens = await login(app);
    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: oldTokens.refresh_token })
      .expect(200);

    expect(refreshed.body.data.access_token).not.toBe(oldTokens.access_token);
    expect(refreshed.body.data.refresh_token).not.toBe(oldTokens.refresh_token);
    expect(refreshed.headers['set-cookie']).toBeUndefined();
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${oldTokens.access_token}`)
      .expect(401);
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${refreshed.body.data.access_token as string}`)
      .expect(200);
  });

  it('revokes only the replayed session while preserving another login session', async () => {
    const { app, sessionStore } = testApp();
    const first = await login(app);
    const second = await login(app, 'budi');
    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: first.refresh_token })
      .expect(200);

    const replay = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: first.refresh_token })
      .expect(401);
    expect(replay.body.message).toContain('refresh token digunakan kembali');
    expect(sessionStore.sessions.size).toBe(1);
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${refreshed.body.data.access_token as string}`)
      .expect(401);
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${second.access_token}`)
      .expect(200);
  });

  it('logs out only the current access-token session', async () => {
    const { app, sessionStore } = testApp();
    const first = await login(app);
    const second = await login(app, 'budi');

    await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${first.access_token}`)
      .expect(200);

    expect(sessionStore.sessions.size).toBe(1);
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${first.access_token}`)
      .expect(401);
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${second.access_token}`)
      .expect(200);
  });

  describe('registration', () => {
    it('registers a new user successfully and returns tokens with session', async () => {
      const { app, sessionStore } = testApp();
      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'Dewi Lestari',
          username: 'dewi',
          email: 'dewi@example.com',
          password: 'password-aman-123',
        })
        .expect(201);

      expect(response.body).toMatchObject({
        success: true,
        message: 'Registrasi berhasil.',
        data: {
          user: {
            name: 'Dewi Lestari',
            email: 'dewi@example.com',
            roles: ['User'],
          },
          token_type: 'Bearer',
        },
      });

      const tokens = response.body.data as LoginTokens;
      expect(tokens.access_token.split('.')).toHaveLength(3);
      expect(tokens.refresh_token.split('.')).toHaveLength(3);
      expect(sessionStore.sessions.size).toBe(1);

      // Verify token immediately works on /auth/me
      const me = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${tokens.access_token}`)
        .expect(200);
      expect(me.body.data.email).toBe('dewi@example.com');
    });

    it('rejects duplicate email with 409', async () => {
      const { app } = testApp();
      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'Budi Duplikat',
          email: 'budi@example.com', // already registered in testApp
          password: 'password-aman-123',
        })
        .expect(409);

      expect(response.body.message).toContain('Email sudah terdaftar');
    });

    it('rejects duplicate username with 409', async () => {
      const { app } = testApp();
      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'Budi Lain',
          username: 'budi', // already registered in testApp
          email: 'budi.baru@example.com',
          password: 'password-aman-123',
        })
        .expect(409);

      expect(response.body.message).toContain('Username sudah digunakan');
    });

    it('validates minimum password length and invalid emails with 422', async () => {
      const { app } = testApp();
      await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'A', // too short
          email: 'not-an-email',
          password: 'short',
        })
        .expect(422);
    });
  });

  describe('POST /api/v1/auth/change-password', () => {
    it('rejects wrong current password with 400 and keeps session alive', async () => {
      const { app } = testApp();
      const tokens = await login(app);

      const response = await request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', `Bearer ${tokens.access_token}`)
        .send({
          current_password: 'wrong-password',
          new_password: 'password-baru-kuat',
        })
        .expect(400);

      expect(response.body.message).toBe('Kata sandi saat ini tidak sesuai.');

      // Current session must remain active
      await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${tokens.access_token}`)
        .expect(200);
    });

    it('rejects unchanged password with 422', async () => {
      const { app } = testApp();
      const tokens = await login(app);

      const response = await request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', `Bearer ${tokens.access_token}`)
        .send({
          current_password: 'password-kuat',
          new_password: 'password-kuat',
        })
        .expect(422);

      expect(response.body.message).toBe(
        'Kata sandi baru harus berbeda dari kata sandi saat ini.',
      );
    });

    it('updates password and revokes all other active sessions while preserving current session', async () => {
      const { app } = testApp();
      const currentSession = await login(app);
      const otherSession = await login(app);

      const response = await request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', `Bearer ${currentSession.access_token}`)
        .send({
          current_password: 'password-kuat',
          new_password: 'password-baru-aman',
        })
        .expect(200);

      expect(response.body.data).toEqual({ revoked_other_sessions: 1 });

      // Current session stays valid; other session is immediately revoked
      await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${currentSession.access_token}`)
        .expect(200);
      await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${otherSession.access_token}`)
        .expect(401);

      // Old password fails; new password succeeds
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'budi@example.com', password: 'password-kuat' })
        .expect(401);
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'budi@example.com', password: 'password-baru-aman' })
        .expect(200);
    });
  });

  describe('DELETE /api/v1/devices/:id session linking and revocation', () => {
    it('links registered device to session and revokes that device session on DELETE', async () => {
      const storedDevices = new Map<
        string,
        {
          id: string;
          userId: string;
          name: string;
          platform: string;
          appVersion: string;
          lastSyncVersion: bigint;
          lastSyncAt: Date | null;
          lastSeenAt: Date | null;
          createdAt: Date;
          updatedAt: Date;
        }
      >();
      const repository = new FakeAuthRepository();
      repository.addUser({
        id: USER_ID,
        name: 'Budi Santoso',
        username: 'budi',
        email: 'budi@example.com',
        passwordHash,
        status: 'ACTIVE',
        deletedAt: null,
        roles: ['User'],
      });
      const sessionStore = new FakeAuthSessionStore();
      const app = createApp({
        userRepository: new FakeUserRepository(),
        authRepository: repository,
        authSessionStore: sessionStore,
        authorizationRepository: new FakeAuthorizationRepository(),
        deviceRepository: {
          async list(userId) {
            const items = [...storedDevices.values()].filter((d) => d.userId === userId);
            return { items, total: items.length };
          },
          async register(userId, id, input) {
            const now = new Date();
            const existed = storedDevices.has(id);
            const record = {
              id,
              userId,
              name: input.name,
              platform: input.platform,
              appVersion: input.app_version,
              lastSyncVersion: 0n,
              lastSyncAt: null,
              lastSeenAt: now,
              createdAt: storedDevices.get(id)?.createdAt ?? now,
              updatedAt: now,
            };
            storedDevices.set(id, record);
            return { device: record, created: !existed };
          },
          async delete(userId, id) {
            const existing = storedDevices.get(id);
            if (existing?.userId !== userId) {
              throw new Error('not found');
            }
            storedDevices.delete(id);
          },
        },
        health: {
          checkDatabase: async () => undefined,
          checkRedis: async () => undefined,
          isShuttingDown: () => false,
        },
      });

      const phoneSession = await login(app);
      const laptopSession = await login(app);
      const phoneId = '019a0000-0000-7000-8000-000000000011';
      const laptopId = '019a0000-0000-7000-8000-000000000012';

      await request(app)
        .post('/api/v1/devices')
        .set('Authorization', `Bearer ${phoneSession.access_token}`)
        .send({ id: phoneId, name: 'Pixel 9', platform: 'Android', app_version: '1.0.0' })
        .expect(201);
      await request(app)
        .post('/api/v1/devices')
        .set('Authorization', `Bearer ${laptopSession.access_token}`)
        .send({ id: laptopId, name: 'Chrome • macOS', platform: 'Web', app_version: '1.0.0' })
        .expect(201);

      // Laptop revokes Phone
      const revokeRes = await request(app)
        .delete(`/api/v1/devices/${phoneId}`)
        .set('Authorization', `Bearer ${laptopSession.access_token}`)
        .expect(200);

      expect(revokeRes.body.data).toEqual({ id: phoneId, revoked_sessions: 1 });
      expect(storedDevices.has(phoneId)).toBe(false);

      // Phone session is immediately dead, laptop session remains active
      await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${phoneSession.access_token}`)
        .expect(401);
      await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${laptopSession.access_token}`)
        .expect(200);
    });
  });
});
