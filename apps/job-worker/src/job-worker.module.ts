import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { redisConnection } from '@app/queue';
import { JobWorkerController } from './job-worker.controller.js';
import { JobWorkerService } from './job-worker.service.js';
import { PartitionUpkeepModule } from './processors/partition-upkeep/partition-upkeep.module.js';
import { ReapSessionsModule } from './processors/reap-sessions/reap-sessions.module.js';
import { VoucherLifecycleModule } from './processors/expire-vouchers/voucher-lifecycle.module.js';
import { UsageRollupModule } from './processors/rollup-usage/usage-rollup.module.js';
import { RadacctRetentionModule } from './processors/radacct-retention/radacct-retention.module.js';

@Module({
  imports: [
    // REDIS_URL and DATABASE_URL come from the environment (Secret Manager on Cloud Run).
    BullModule.forRootAsync({
      useFactory: () => ({ connection: redisConnection(process.env.REDIS_URL) }),
    }),
    PartitionUpkeepModule,
    RadacctRetentionModule,
    UsageRollupModule,
    ReapSessionsModule,
    VoucherLifecycleModule,
  ],
  controllers: [JobWorkerController],
  providers: [JobWorkerService],
})
export class JobWorkerModule {}
