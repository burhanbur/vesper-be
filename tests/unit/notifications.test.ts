import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../src/common/middleware/error-handler.js';
import type { AuthService } from '../../src/modules/auth/auth.service.js';
import { DeviceService } from '../../src/modules/devices/device.service.js';
import { GroupService } from '../../src/modules/groups/group.service.js';
import {
  emitNotification,
  type CreateNotificationInput,
  type NotificationRepository,
} from '../../src/modules/notifications/notification.repository.js';
import { createNotificationRouter } from '../../src/modules/notifications/notification.route.js';
import type { NotificationRecord } from '../../src/modules/notifications/notification.types.js';

vi.mock('../../src/modules/auth/auth.middleware.js', () => ({
  createRequireAuthentication:
    () => (_req: express.Request, res: express.Response, next: express.NextFunction) => {
      res.locals.auth = { id: '019a0000-0000-7000-8000-000000000001', sessionId: 'sid-1' };
      next();
    },
}));

function makeFakeNotificationRepo() {
  const items: NotificationRecord[] = [];
  const repo: NotificationRepository = {
    async list(userId) {
      const own = items.filter((n) => n.userId === userId);
      return { items: own, total: own.length };
    },
    async markRead(userId, id) {
      const found = items.find((n) => n.userId === userId && n.id === id);
      if (!found) return null;
      found.isRead = true;
      found.readAt = new Date();
      return found;
    },
    async markAllRead(userId) {
      let count = 0;
      for (const item of items) {
        if (item.userId === userId && !item.isRead) {
          item.isRead = true;
          item.readAt = new Date();
          count++;
        }
      }
      return count;
    },
    async create(input: CreateNotificationInput) {
      const now = new Date();
      const record: NotificationRecord = {
        id: `019a0000-0000-7000-8000-00000000000${items.length + 1}`,
        userId: input.userId,
        type: input.type,
        title: input.title,
        body: input.body,
        metadata: (input.metadata ?? null) as NotificationRecord['metadata'],
        isRead: false,
        readAt: null,
        createdAt: now,
        updatedAt: now,
      };
      items.push(record);
      return record;
    },
  };
  return { items, repo };
}

describe('living notifications & POST /api/v1/notifications/read-all', () => {
  it('marks all unread notifications as read via POST /api/v1/notifications/read-all', async () => {
    const { items, repo } = makeFakeNotificationRepo();
    const userId = '019a0000-0000-7000-8000-000000000001';
    await repo.create({ userId, type: 'info', title: 'A', body: 'Body A' });
    await repo.create({ userId, type: 'warning', title: 'B', body: 'Body B' });

    const app = express();
    app.use(express.json());
    app.use('/api/v1/notifications', createNotificationRouter(repo, {} as AuthService));
    app.use(errorHandler);

    const res = await request(app).post('/api/v1/notifications/read-all').send({}).expect(200);
    expect(res.body.data).toEqual({ marked_count: 2 });
    expect(items.every((n) => n.isRead)).toBe(true);

    // Calling again is idempotent with marked_count: 0
    const again = await request(app).post('/api/v1/notifications/read-all').send({}).expect(200);
    expect(again.body.data).toEqual({ marked_count: 0 });
  });

  it('emits notification on newly registered device only (not repeat registrations)', async () => {
    const { items, repo } = makeFakeNotificationRepo();
    const userId = '019a0000-0000-7000-8000-000000000001';
    const deviceId = '019a0000-0000-7000-8000-000000000099';
    let created = true;
    const deviceService = new DeviceService(
      {
        list: vi.fn(),
        delete: vi.fn(),
        async register(uid, id, input) {
          const now = new Date();
          const wasCreated = created;
          created = false;
          return {
            created: wasCreated,
            device: {
              id,
              userId: uid,
              name: input.name,
              platform: input.platform,
              appVersion: input.app_version,
              lastSyncVersion: 0n,
              lastSyncAt: null,
              lastSeenAt: now,
              createdAt: now,
              updatedAt: now,
            },
          };
        },
      },
      undefined,
      repo,
    );

    await deviceService.register(userId, {
      id: deviceId,
      name: 'Pixel 9',
      platform: 'Android',
      app_version: '1.0.0',
    });
    await deviceService.register(userId, {
      id: deviceId,
      name: 'Pixel 9',
      platform: 'Android',
      app_version: '1.0.0',
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('Perangkat baru terdaftar');
    expect(items[0]?.body).toContain('Pixel 9');
  });

  it('emits notification when joining a group and never fails if notification store throws', async () => {
    const { items, repo } = makeFakeNotificationRepo();
    const userId = '019a0000-0000-7000-8000-000000000001';
    const groupService = new GroupService(
      {
        create: vi.fn(),
        join: vi.fn(),
        joinByCode: vi.fn().mockResolvedValue({
          id: '019a0000-0000-7000-8000-000000000055',
          name: 'Keluarga Inti',
          is_active: true,
          role: 'MEMBER',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }),
        list: vi.fn(),
        members: vi.fn(),
        accounts: vi.fn(),
        categoryMappings: vi.fn(),
        share: vi.fn(),
        categories: vi.fn(),
        createCategory: vi.fn(),
        changeCategory: vi.fn(),
        mapping: vi.fn(),
        report: vi.fn(),
      },
      repo,
    );

    await groupService.joinByCode(userId, 'ABC123');
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('Bergabung ke grup');
    expect(items[0]?.body).toContain('Keluarga Inti');

    const failingRepo: NotificationRepository = {
      ...repo,
      create: vi.fn().mockRejectedValue(new Error('DB busy')),
    };
    await expect(
      emitNotification(failingRepo, { userId, type: 'info', title: 'X', body: 'Y' }),
    ).resolves.toBeUndefined();
  });
});
