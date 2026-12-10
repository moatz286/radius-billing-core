-- Card deletion record, remote Winbox and tunnel state on devices, expenses, temporary extensions,
-- hotspot announcements and the router monitoring history.
ALTER TABLE "Voucher" ADD COLUMN "deletedAt" TIMESTAMP(3), ADD COLUMN "deletedBy" UUID;
CREATE INDEX "Voucher_tenantId_deletedAt_idx" ON "Voucher"("tenantId", "deletedAt");

ALTER TABLE "nas"
  ADD COLUMN "winboxPort" INTEGER,
  ADD COLUMN "winboxUntil" TIMESTAMP(3),
  ADD COLUMN "wgHandshakeAt" TIMESTAMP(3),
  ADD COLUMN "wgRxBytes" BIGINT,
  ADD COLUMN "wgTxBytes" BIGINT,
  ADD COLUMN "wgCheckedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "nas_winboxPort_key" ON "nas"("winboxPort");

CREATE TABLE "Expense" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "category" TEXT NOT NULL,
  "amount" DECIMAL(14,2) NOT NULL,
  "note" TEXT,
  "spentOn" DATE NOT NULL,
  "createdBy" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Expense_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Expense_amount_positive" CHECK ("amount" > 0)
);
CREATE INDEX "Expense_tenantId_spentOn_idx" ON "Expense"("tenantId", "spentOn");

CREATE TYPE "ExtensionStatus" AS ENUM ('ACTIVE', 'SETTLED', 'ENDED', 'CANCELLED');
CREATE TABLE "SubscriberExtension" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "subscriberId" UUID NOT NULL,
  "previousExpiresAt" TIMESTAMP(3),
  "extendedUntil" TIMESTAMP(3) NOT NULL,
  "reason" TEXT,
  "status" "ExtensionStatus" NOT NULL DEFAULT 'ACTIVE',
  "grantedBy" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "closedAt" TIMESTAMP(3),
  CONSTRAINT "SubscriberExtension_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SubscriberExtension_subscriberId_createdAt_idx" ON "SubscriberExtension"("subscriberId", "createdAt");
CREATE INDEX "SubscriberExtension_tenantId_createdAt_idx" ON "SubscriberExtension"("tenantId", "createdAt");
CREATE INDEX "SubscriberExtension_status_extendedUntil_idx" ON "SubscriberExtension"("status", "extendedUntil");
-- At most one open extension per subscriber.
CREATE UNIQUE INDEX "SubscriberExtension_one_active" ON "SubscriberExtension"("subscriberId") WHERE "status" = 'ACTIVE';

CREATE TABLE "HotspotAnnouncement" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "startsAt" TIMESTAMP(3),
  "endsAt" TIMESTAMP(3),
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdBy" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "HotspotAnnouncement_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "HotspotAnnouncement_tenantId_isActive_idx" ON "HotspotAnnouncement"("tenantId", "isActive");

CREATE TABLE "NasProbeSample" (
  "id" BIGSERIAL NOT NULL,
  "nasId" INTEGER NOT NULL,
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ok" BOOLEAN NOT NULL,
  "cpuLoad" INTEGER,
  "uptimeSeconds" INTEGER,
  "error" TEXT,
  CONSTRAINT "NasProbeSample_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "NasProbeSample_nasId_at_idx" ON "NasProbeSample"("nasId", "at");
