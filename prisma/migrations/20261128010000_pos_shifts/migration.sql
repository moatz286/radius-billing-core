-- Cashier shifts, and who made each ledger row.
CREATE TABLE "Shift" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "resellerId" UUID,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "openingFloat" DECIMAL(14,2) NOT NULL,
    "countedCash" DECIMAL(14,2),
    "expectedCash" DECIMAL(14,2),
    "notes" TEXT,

    CONSTRAINT "Shift_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Shift_float_not_negative" CHECK ("openingFloat" >= 0 AND ("countedCash" IS NULL OR "countedCash" >= 0))
);

CREATE INDEX "Shift_tenantId_openedAt_idx" ON "Shift"("tenantId", "openedAt");
CREATE INDEX "Shift_userId_openedAt_idx" ON "Shift"("userId", "openedAt");
-- One open shift per user, whatever races.
CREATE UNIQUE INDEX "Shift_one_open_per_user" ON "Shift"("userId") WHERE "closedAt" IS NULL;

ALTER TABLE "Transaction" ADD COLUMN "createdBy" UUID, ADD COLUMN "shiftId" UUID;
CREATE INDEX "Transaction_shiftId_idx" ON "Transaction"("shiftId");
CREATE INDEX "Transaction_tenantId_createdBy_createdAt_idx" ON "Transaction"("tenantId", "createdBy", "createdAt");
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "Shift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
