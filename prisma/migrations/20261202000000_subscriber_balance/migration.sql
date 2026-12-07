-- Subscriber balance and debt, with their own append-only ledger.
-- CreateEnum
CREATE TYPE "SubscriberEntryKind" AS ENUM ('TOPUP', 'DEBT', 'RENEWAL');

-- AlterTable
ALTER TABLE "Subscriber" ADD COLUMN     "balance" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "debtSince" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "SubscriberEntry" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "subscriberId" UUID NOT NULL,
    "kind" "SubscriberEntryKind" NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "balanceAfter" DECIMAL(14,2) NOT NULL,
    "note" TEXT,
    "transactionId" UUID,
    "idempotencyKey" TEXT NOT NULL,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriberEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SubscriberEntry_idempotencyKey_key" ON "SubscriberEntry"("idempotencyKey");

-- CreateIndex
CREATE INDEX "SubscriberEntry_subscriberId_createdAt_idx" ON "SubscriberEntry"("subscriberId", "createdAt");

-- CreateIndex
CREATE INDEX "SubscriberEntry_tenantId_createdAt_idx" ON "SubscriberEntry"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "Subscriber_tenantId_debtSince_idx" ON "Subscriber"("tenantId", "debtSince");


-- Credit and debt are exact: a balance never drifts from its entries, and an entry never changes.
CREATE FUNCTION fn_subscriber_entry_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'SubscriberEntry % is append-only', OLD.id;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER subscriber_entry_append_only BEFORE UPDATE OR DELETE ON "SubscriberEntry"
  FOR EACH ROW EXECUTE FUNCTION fn_subscriber_entry_append_only();
