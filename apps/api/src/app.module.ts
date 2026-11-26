import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthenticationModule } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import { createObserveModule } from '@nestjs/observe';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { DatabaseModule } from '@app/database';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AccessPolicy } from './common/access.policy.js';
import { loadEnv } from './config/env.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { PlansModule } from './modules/plans/plans.module.js';
import { VouchersModule } from './modules/vouchers/vouchers.module.js';
import { HealthController } from './modules/health/health.controller.js';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

@Module({
  imports: [
    // Distributed tracing, auto-correlated logs, request/job metrics, error
    // telemetry, alarms, and more — out of the box. Sign up at https://observe.nestjs.com,
    // then run `npx @nestjs/observe link` to write your key pair into .env.
    ObserveModule.forRoot({
      enabled: process.env.NODE_ENV === 'production',
      appKey: process.env.OBSERVE_APP_KEY ?? '',
      appSecret: process.env.OBSERVE_APP_SECRET ?? '',
      serviceId: 'radius-billing-core',
      http: { ignore: ['/health', '/ready'] },
    }),
    DatabaseModule,
    // Order matters: authentication's guard sets the user that authorization
    // and the throttler read, so it comes first.
    AuthenticationModule.forRootAsync({
      useFactory: () => {
        const env = loadEnv();
        return { accessToken: { key: env.JWT_SECRET, ttl: env.TOKEN_TTL }, refreshToken: false };
      },
    }),
    AuthorizationModule.forRoot(),
    // After authentication, so the limit can be per user instead of per address.
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 120 }],
      getTracker: (req: { user?: { id?: string }; ip?: string }) => (req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`),
    }),
    AuditModule,
    AuthModule,
    PlansModule,
    VouchersModule,
  ],
  controllers: [AppController, HealthController],
  providers: [AppService, AccessPolicy, { provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
