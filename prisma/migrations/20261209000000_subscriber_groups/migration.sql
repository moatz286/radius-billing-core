-- CreateTable
CREATE TABLE "SubscriberGroup" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriberGroup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SubscriberGroup_tenantId_name_key" ON "SubscriberGroup"("tenantId", "name");

-- AlterTable
ALTER TABLE "Subscriber" ADD COLUMN     "groupId" UUID;

-- CreateIndex
CREATE INDEX "Subscriber_tenantId_groupId_idx" ON "Subscriber"("tenantId", "groupId");
