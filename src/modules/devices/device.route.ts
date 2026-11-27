import { Router } from 'express';
import { validateRequest } from '../../common/middleware/validate.js';
import type { AuthSessionStore } from '../auth/auth-session.store.js';
import { createRequireAuthentication } from '../auth/auth.middleware.js';
import type { AuthService } from '../auth/auth.service.js';
import type { NotificationRepository } from '../notifications/notification.repository.js';
import { createDeviceController } from './device.controller.js';
import type { DeviceRepository } from './device.repository.js';
import {
  DeviceIdParamsSchema,
  ListDevicesQuerySchema,
  RegisterDeviceSchema,
} from './device.schema.js';
import { DeviceService } from './device.service.js';

export function createDeviceRouter(
  repository: DeviceRepository,
  authService: AuthService,
  sessionStore?: AuthSessionStore,
  notificationRepository?: NotificationRepository,
): Router {
  const router = Router();
  const controller = createDeviceController(
    new DeviceService(repository, sessionStore, notificationRepository),
  );
  router.use(createRequireAuthentication(authService));
  router.get('/', validateRequest({ query: ListDevicesQuerySchema }), controller.list);
  router.post('/', validateRequest({ body: RegisterDeviceSchema }), controller.register);
  router.delete('/:id', validateRequest({ params: DeviceIdParamsSchema }), controller.revoke);
  return router;
}
