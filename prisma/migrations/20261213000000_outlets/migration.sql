-- CreateTable
CREATE TABLE "Outlet" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "resellerId" UUID,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "address" TEXT,
    "notes" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Outlet_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "VoucherBatch" ADD COLUMN     "outletId" UUID;

-- CreateIndex
CREATE INDEX "Outlet_resellerId_idx" ON "Outlet"("resellerId");

-- CreateIndex
CREATE UNIQUE INDEX "Outlet_tenantId_name_key" ON "Outlet"("tenantId", "name");

-- CreateIndex
CREATE INDEX "VoucherBatch_outletId_idx" ON "VoucherBatch"("outletId");
