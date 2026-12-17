-- A subscriber top-up belongs to the cashier's shift and says how it was paid.
-- AlterTable
ALTER TABLE "SubscriberEntry" ADD COLUMN     "method" TEXT,
ADD COLUMN     "shiftId" UUID;

-- CreateIndex
CREATE INDEX "SubscriberEntry_shiftId_idx" ON "SubscriberEntry"("shiftId");

