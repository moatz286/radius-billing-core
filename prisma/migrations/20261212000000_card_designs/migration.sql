-- CreateTable
CREATE TABLE "CardDesign" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "layout" TEXT NOT NULL DEFAULT 'A4',
    "config" JSONB NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CardDesign_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CardDesign_tenantId_name_key" ON "CardDesign"("tenantId", "name");

-- One default design per provider.
CREATE UNIQUE INDEX "CardDesign_one_default" ON "CardDesign"("tenantId") WHERE "isDefault";
