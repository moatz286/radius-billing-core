-- A subscriber who opted in is renewed from their balance when the period ends.
-- AlterTable
ALTER TABLE "Subscriber" ADD COLUMN     "autoRenew" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "autoRenewError" TEXT,
ADD COLUMN     "autoRenewFailedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Subscriber_autoRenew_expiresAt_idx" ON "Subscriber"("autoRenew", "expiresAt");
