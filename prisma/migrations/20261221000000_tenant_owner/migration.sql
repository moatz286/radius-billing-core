-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN "createdById" UUID;

-- CreateIndex
CREATE INDEX "Tenant_createdById_idx" ON "Tenant"("createdById");

-- The providers that exist today belong to the platform owner: the only super admin, when there is exactly one.
-- With more than one there is no way to tell, so they stay unowned and every super admin sees them.
UPDATE "Tenant"
SET "createdById" = (SELECT "id" FROM "User" WHERE "role" = 'SUPER_ADMIN')
WHERE "createdById" IS NULL
  AND (SELECT count(*) FROM "User" WHERE "role" = 'SUPER_ADMIN') = 1;
