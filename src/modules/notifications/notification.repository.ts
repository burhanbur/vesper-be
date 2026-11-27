import { generateId } from '../../common/utils/id.js';
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { ListNotificationsQuery } from './notification.schema.js';
import type { NotificationRecord } from './notification.types.js';

export type CreateNotificationInput = {
  userId: string;
  type: 'info' | 'warning' | 'error';
  title: string;
  body: string;
  metadata?: Prisma.InputJsonValue;
};

export interface NotificationRepository {
  list(
    userId: string,
    query: ListNotificationsQuery,
  ): Promise<{ items: NotificationRecord[]; total: number }>;
  markRead(userId: string, id: string): Promise<NotificationRecord | null>;
  markAllRead(userId: string): Promise<number>;
  create(input: CreateNotificationInput): Promise<NotificationRecord>;
}

/** Best-effort server notification producer; never breaks a primary domain action. */
export async function emitNotification(
  repository: NotificationRepository | undefined,
  input: CreateNotificationInput,
): Promise<void> {
  if (!repository) return;
  try {
    await repository.create(input);
  } catch {
    // Non-critical notification failures must not fail financial or auth mutations.
  }
}

export class PrismaNotificationRepository implements NotificationRepository {
  constructor(private readonly client: PrismaClient) {}

  async list(userId: string, query: ListNotificationsQuery) {
    const where: Prisma.NotificationWhereInput = {
      userId,
      ...(query.is_read === undefined ? {} : { isRead: query.is_read === 'true' }),
      ...(query.type === undefined ? {} : { type: query.type }),
    };
    const direction = query.sort === 'created_at' ? 'asc' : 'desc';
    const [items, total] = await this.client.$transaction(
      [
        this.client.notification.findMany({
          where,
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          orderBy: [{ createdAt: direction }, { id: direction }],
        }),
        this.client.notification.count({ where }),
      ],
      { isolationLevel: 'RepeatableRead' },
    );
    return { items, total };
  }

  async markRead(userId: string, id: string): Promise<NotificationRecord | null> {
    return this.client.$transaction(async (transaction) => {
      // The conditional write serializes competing readers without overwriting the first timestamp.
      await transaction.notification.updateMany({
        where: { id, userId, isRead: false },
        data: { isRead: true, readAt: new Date() },
      });
      return transaction.notification.findFirst({ where: { id, userId } });
    });
  }

  async markAllRead(userId: string): Promise<number> {
    const result = await this.client.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    return result.count;
  }

  async create(input: CreateNotificationInput): Promise<NotificationRecord> {
    return this.client.notification.create({
      data: {
        id: generateId(),
        userId: input.userId,
        type: input.type,
        title: input.title,
        body: input.body,
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      },
    });
  }
}
