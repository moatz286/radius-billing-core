-- CreateEnum
CREATE TYPE "ProviderPaymentStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "PlatformAccount" (
    "ownerId" UUID NOT NULL,
    "bankName" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "accountNumber" TEXT NOT NULL,
    "note" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformAccount_pkey" PRIMARY KEY ("ownerId")
);

-- CreateTable
CREATE TABLE "ProviderPayment" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reference" TEXT NOT NULL,
    "note" TEXT,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "status" "ProviderPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "rejectReason" TEXT,
    "submittedBy" TEXT NOT NULL,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderPayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProviderPayment_tenantId_createdAt_idx" ON "ProviderPayment"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "ProviderPayment_status_createdAt_idx" ON "ProviderPayment"("status", "createdAt");

-- One waiting receipt per invoice, and a bank reference counts once unless its payment was refused.
CREATE UNIQUE INDEX "ProviderPayment_invoice_pending_key" ON "ProviderPayment"("invoiceId") WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "ProviderPayment_reference_live_key" ON "ProviderPayment"(lower("reference")) WHERE "status" <> 'REJECTED';
