-- CreateEnum
CREATE TYPE "ProviderInvoiceStatus" AS ENUM ('OPEN', 'PAID', 'VOID');

-- CreateTable
CREATE TABLE "ProviderBilling" (
    "tenantId" UUID NOT NULL,
    "tier" TEXT NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "graceDays" INTEGER NOT NULL DEFAULT 3,
    "autoInvoice" BOOLEAN NOT NULL DEFAULT true,
    "suspendedForDebt" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderBilling_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "ProviderInvoice" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "tier" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "status" "ProviderInvoiceStatus" NOT NULL DEFAULT 'OPEN',
    "paidAt" TIMESTAMP(3),
    "method" TEXT,
    "reference" TEXT,
    "note" TEXT,
    "recordedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderInvoice_tenantId_periodStart_key" ON "ProviderInvoice"("tenantId", "periodStart");

-- CreateIndex
CREATE INDEX "ProviderInvoice_status_dueAt_idx" ON "ProviderInvoice"("status", "dueAt");

-- CreateIndex
CREATE INDEX "ProviderInvoice_tenantId_periodStart_idx" ON "ProviderInvoice"("tenantId", "periodStart");
