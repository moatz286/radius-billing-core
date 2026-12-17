-- Commands to network devices: an outbox the net-worker delivers (disconnect a session, change its limits).
-- CreateEnum
CREATE TYPE "SessionCommandKind" AS ENUM ('DISCONNECT', 'SET_LIMITS');

-- CreateEnum
CREATE TYPE "SessionCommandStatus" AS ENUM ('PENDING', 'CLAIMED', 'ACKED', 'GONE', 'REJECTED', 'FAILED');

-- CreateTable
CREATE TABLE "SessionCommand" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "kind" "SessionCommandKind" NOT NULL,
    "status" "SessionCommandStatus" NOT NULL DEFAULT 'PENDING',
    "username" TEXT NOT NULL,
    "acctSessionId" TEXT NOT NULL,
    "nasIp" TEXT NOT NULL,
    "payload" JSONB,
    "reason" TEXT NOT NULL,
    "requestedBy" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMPTZ(6),
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMPTZ(6),

    CONSTRAINT "SessionCommand_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SessionCommand_status_nextAttemptAt_idx" ON "SessionCommand"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "SessionCommand_tenantId_createdAt_idx" ON "SessionCommand"("tenantId", "createdAt");


-- Raw SQL Prisma cannot express: one open disconnect per session and device, so that asking twice
-- (an admin and the lifecycle job, say) sends one packet. Finished commands do not count.
CREATE UNIQUE INDEX "SessionCommand_open_disconnect_key"
  ON "SessionCommand" (kind, "acctSessionId", "nasIp")
  WHERE kind = 'DISCONNECT' AND status IN ('PENDING', 'CLAIMED');
