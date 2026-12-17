-- Subscriber accounts: customers with a standing PPPoE or hotspot login who renew a plan.
-- CreateEnum
CREATE TYPE "SubscriberStatus" AS ENUM ('PENDING', 'ACTIVE', 'EXPIRED', 'DISABLED');

-- CreateEnum
CREATE TYPE "SubscriberService" AS ENUM ('PPPOE', 'HOTSPOT');

-- AlterEnum
ALTER TYPE "TxType" ADD VALUE 'SUBSCRIPTION';

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN     "subscriberId" UUID;

-- CreateTable
CREATE TABLE "Subscriber" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "resellerId" UUID,
    "planId" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "phone" TEXT,
    "address" TEXT,
    "notes" TEXT,
    "service" "SubscriberService" NOT NULL DEFAULT 'PPPOE',
    "status" "SubscriberStatus" NOT NULL DEFAULT 'PENDING',
    "staticIp" TEXT,
    "boundMac" TEXT,
    "activatedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscriber_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Subscriber_username_key" ON "Subscriber"("username");

-- CreateIndex
CREATE INDEX "Subscriber_tenantId_status_idx" ON "Subscriber"("tenantId", "status");

-- CreateIndex
CREATE INDEX "Subscriber_tenantId_expiresAt_idx" ON "Subscriber"("tenantId", "expiresAt");

-- CreateIndex
CREATE INDEX "Subscriber_resellerId_createdAt_idx" ON "Subscriber"("resellerId", "createdAt");

-- CreateIndex
CREATE INDEX "Subscriber_planId_idx" ON "Subscriber"("planId");

-- CreateIndex
CREATE INDEX "Transaction_subscriberId_idx" ON "Transaction"("subscriberId");

