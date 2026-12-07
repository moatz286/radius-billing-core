-- A renewal or add-on paid from the customer's balance can be taken back: the balance is credited with a REFUND entry.
ALTER TYPE "SubscriberEntryKind" ADD VALUE 'REFUND';

-- One row per Idempotency-Key for hand-made usage and quota changes.
CREATE TABLE "SubscriberUsageChange" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "subscriberId" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "request" JSONB NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriberUsageChange_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SubscriberUsageChange_idempotencyKey_key" ON "SubscriberUsageChange"("idempotencyKey");
CREATE INDEX "SubscriberUsageChange_subscriberId_createdAt_idx" ON "SubscriberUsageChange"("subscriberId", "createdAt");
