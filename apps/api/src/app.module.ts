import { Module } from '@nestjs/common';
import { AuthenticationModule, type AuthenticationModuleOptions } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import { createObserveModule } from '@nestjs/observe';
import { DatabaseModule } from '@app/database';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AccessPolicy } from './common/access.policy.js';
import { ThrottleModule } from './common/throttle.module.js';
import { loadEnv } from './config/env.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { TenantsModule } from './modules/tenants/tenants.module.js';
import { PlatformModule } from './modules/platform/platform.js';
import { ProviderPaymentsModule } from './modules/provider-payments/provider-payments.js';
import { UsersModule } from './modules/users/users.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { SessionsModule } from './modules/sessions/sessions.module.js';
import { NasModule } from './modules/nas/nas.module.js';
import { PaymentsModule } from './modules/payments/payments.module.js';
import { SubscribersModule } from './modules/subscribers/subscribers.module.js';
import { CardDesignsModule } from './modules/card-designs/card-designs.module.js';
import { MessagingModule } from './modules/messaging/messaging.module.js';
import { StaffRolesModule } from './modules/staff-roles/staff-roles.module.js';
import { OutletsModule } from './modules/outlets/outlets.module.js';
import { TenantLimitsModule } from './modules/tenant-limits/tenant-limits.js';
import { ProviderBillingModule } from './modules/provider-billing/provider-billing.js';
import { SignupRequestsModule } from './modules/signup-requests/signup-requests.module.js';
import { CustomerAppModule } from './modules/customer-app/customer-app.module.js';
import { LogsModule } from './modules/logs/logs.module.js';
import { ShiftsModule } from './modules/shifts/shifts.module.js';
import { WebhooksModule } from './modules/webhooks/webhooks.module.js';
import { PlansModule } from './modules/plans/plans.module.js';
import { ResellersModule } from './modules/resellers/resellers.module.js';
import { VouchersModule } from './modules/vouchers/vouchers.module.js';
import { ExpensesModule } from './modules/expenses/expenses.js';
import { HotspotModule } from './modules/hotspot/hotspot.js';

import { NoticesModule } from './modules/notices/notices.js';
import { SearchModule } from './modules/search/search.js';
import { StorefrontModule } from './modules/storefront/storefront.js';
import { SupportModule } from './modules/support/support.js';
import { WalletModule } from './modules/wallet/wallet.module.js';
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
      // Production reports as radius-api-production; other environments keep the old name.
      serviceId: process.env.DEPLOY_ENV === 'production' ? 'radius-api-production' : 'radius-billing-core',
      http: { ignore: ['/health', '/ready'] },
    }),
    DatabaseModule,
    // Order matters: authentication's guard sets the user that authorization
    // and the throttler read, so it comes first.
    AuthenticationModule.forRootAsync({
      useFactory: (): AuthenticationModuleOptions => {
        const env = loadEnv();
        return { accessToken: { key: env.JWT_SECRET, ttl: env.TOKEN_TTL }, refreshToken: false };
      },
    }),
    AuthorizationModule.forRoot(),
    // After authentication, so the limit can be per user instead of per address.
    ThrottleModule,
    AuditModule,
    AuthModule,
    PlansModule,
    VouchersModule,
    ResellersModule,
    WalletModule,
    PaymentsModule,
    WebhooksModule,
    ShiftsModule,
    LogsModule,
    CustomerAppModule,
    OutletsModule,
    SignupRequestsModule,
    ProviderBillingModule,
    TenantLimitsModule,
    CardDesignsModule,
    StaffRolesModule,
    MessagingModule,
    SubscribersModule,
    NasModule,
    TenantsModule,
    PlatformModule,
    ProviderPaymentsModule,
    UsersModule,
    SessionsModule,
    ReportsModule,
    ExpensesModule,
    HotspotModule,
    StorefrontModule,
    SupportModule,
    SearchModule,
    NoticesModule,
  ],
  controllers: [AppController, HealthController],
  providers: [AppService, AccessPolicy],
})
export class AppModule {}
