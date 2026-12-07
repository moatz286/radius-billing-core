-- Add-on packages: extra data or time bought on top of a plan.
-- AlterEnum
ALTER TYPE "SubscriberEntryKind" ADD VALUE 'ADDON';

-- CreateTable
CREATE TABLE "AddOn" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "extraMiB" INTEGER,
    "extraSeconds" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AddOn_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AddOn_tenantId_code_key" ON "AddOn"("tenantId", "code");


ALTER TABLE "AddOn" ADD CONSTRAINT "AddOn_gives_something" CHECK (
  ("extraMiB" IS NOT NULL OR "extraSeconds" IS NOT NULL) AND COALESCE("extraMiB", 1) > 0 AND COALESCE("extraSeconds", 1) > 0 AND price >= 0
);
