import type { PaginatedData } from '../../common/http/api-response.js';
import { generateId } from '../../common/utils/id.js';
import type { AuthSessionStore } from '../auth/auth-session.store.js';
import {
  emitNotification,
  type NotificationRepository,
} from '../notifications/notification.repository.js';
import type { DeviceRepository } from './device.repository.js';
import type {
  DeviceDto,
  ListDevicesQuery,
  RegisterDeviceInput,
  RevokeDeviceDto,
} from './device.schema.js';
import { toDeviceDto } from './device.types.js';

export class DeviceService {
  constructor(
    private readonly repository: DeviceRepository,
    private readonly sessionStore?: AuthSessionStore,
    private readonly notificationRepository?: NotificationRepository,
  ) {}

  async list(userId: string, query: ListDevicesQuery): Promise<PaginatedData<DeviceDto>> {
    const { items, total } = await this.repository.list(userId, query);
    const offset = (query.page - 1) * query.limit;
    return {
      items: items.map(toDeviceDto),
      pagination: {
        total,
        per_page: query.limit,
        current_page: query.page,
        last_page: Math.max(1, Math.ceil(total / query.limit)),
        from: items.length ? offset + 1 : null,
        to: items.length ? offset + items.length : null,
      },
    };
  }

  async register(userId: string, input: RegisterDeviceInput, sessionId?: string) {
    const result = await this.repository.register(userId, input.id ?? generateId(), input);
    if (sessionId && this.sessionStore) {
      await this.sessionStore.linkSessionToDevice(userId, sessionId, result.device.id);
    }
    if (result.created) {
      await emitNotification(this.notificationRepository, {
        userId,
        type: 'info',
        title: 'Perangkat baru terdaftar',
        body: `${result.device.name} (${result.device.platform}) telah terhubung ke akun Anda.`,
        metadata: {
          resource_type: 'device',
          device_id: result.device.id,
          platform: result.device.platform,
        },
      });
    }
    return { device: toDeviceDto(result.device), created: result.created };
  }

  async revoke(userId: string, deviceId: string): Promise<RevokeDeviceDto> {
    await this.repository.delete(userId, deviceId);
    const revokedSessions = (await this.sessionStore?.revokeDeviceSessions(userId, deviceId)) ?? 0;
    return { id: deviceId, revoked_sessions: revokedSessions };
  }
}
