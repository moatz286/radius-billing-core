-- Staff roles: an administrator with a role may do only what it lists.
ALTER TABLE "User" ADD COLUMN "staffRoleId" UUID;

CREATE TABLE "StaffRole" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "permissions" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StaffRole_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StaffRole_tenantId_name_key" ON "StaffRole"("tenantId", "name");
