-- CreateTable
CREATE TABLE "NasGroup" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NasGroup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "NasGroup_tenantId_name_key" ON "NasGroup"("tenantId", "name");

-- AlterTable
ALTER TABLE "nas" ADD COLUMN     "address" TEXT,
ADD COLUMN     "groupId" UUID,
ADD COLUMN     "latitude" DOUBLE PRECISION,
ADD COLUMN     "longitude" DOUBLE PRECISION;

-- A point has both coordinates, within the earth.
ALTER TABLE "nas" ADD CONSTRAINT "NasDevice_location_both_or_none" CHECK (
  ("latitude" IS NULL AND "longitude" IS NULL)
  OR ("latitude" IS NOT NULL AND "longitude" IS NOT NULL AND "latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180)
);

-- CreateIndex
CREATE INDEX "NasDevice_tenantId_groupId_idx" ON "nas"("tenantId", "groupId");
