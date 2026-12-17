import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

/**
 * Rate limiting, per user once signed in and per address before. This module
 * must be imported AFTER AuthenticationModule: global guards run in import
 * order, and a guard registered earlier sees no user, so every caller would
 * share their address's counter.
 */
@Module({
  imports: [
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 300 }],
      getTracker: (req: { user?: { id?: string }; ip?: string }) => (req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`),
    }),
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class ThrottleModule {}
