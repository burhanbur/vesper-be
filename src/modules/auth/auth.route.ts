import { Router } from 'express';
import { validateRequest } from '../../common/middleware/validate.js';
import type { AppConfig } from '../../config/env.js';
import { createAuthController } from './auth.controller.js';
import { createRequireAuthentication } from './auth.middleware.js';
import {
  createLoginRateLimit,
  createRefreshRateLimit,
  createRegisterRateLimit,
} from './auth-rate-limit.js';
import {
  ChangePasswordSchema,
  LoginSchema,
  RefreshTokenSchema,
  RegisterSchema,
} from './auth.schema.js';
import type { AuthSessionStore } from './auth-session.store.js';
import { AuthService } from './auth.service.js';
import { AuthTokenService } from './auth-token.service.js';
import type { AuthUserRepository } from './auth-user.repository.js';
import type { NotificationRepository } from '../notifications/notification.repository.js';

export function createAuthService(
  repository: AuthUserRepository,
  sessionStore: AuthSessionStore,
  config: AppConfig,
  notificationRepository?: NotificationRepository,
): AuthService {
  const tokenService = new AuthTokenService({
    accessSecret: config.JWT_ACCESS_SECRET,
    refreshSecret: config.JWT_REFRESH_SECRET,
    issuer: config.AUTH_JWT_ISSUER,
    audience: config.AUTH_JWT_AUDIENCE,
  });
  return new AuthService({
    repository,
    sessionStore,
    tokenService,
    options: config,
    ...(notificationRepository ? { notificationRepository } : {}),
  });
}

export function createAuthRouter(service: AuthService, config: AppConfig): Router {
  const router = Router();
  const controller = createAuthController(service);
  const requireAuthentication = createRequireAuthentication(service);

  router.post(
    '/register',
    createRegisterRateLimit(config),
    validateRequest({ body: RegisterSchema }),
    controller.register,
  );
  router.post(
    '/login',
    createLoginRateLimit(config),
    validateRequest({ body: LoginSchema }),
    controller.login,
  );
  router.post(
    '/refresh',
    createRefreshRateLimit(config),
    validateRequest({ body: RefreshTokenSchema }),
    controller.refresh,
  );
  router.post('/logout', requireAuthentication, controller.logout);
  router.get('/me', requireAuthentication, controller.me);
  router.post(
    '/change-password',
    requireAuthentication,
    createLoginRateLimit(config),
    validateRequest({ body: ChangePasswordSchema }),
    controller.changePassword,
  );

  return router;
}
