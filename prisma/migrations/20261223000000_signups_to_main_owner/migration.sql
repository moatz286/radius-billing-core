-- When a user was added. The main owner is the first super admin: the one that bootstrapped the platform when it
-- is on record (so it sorts first), otherwise the oldest by this date.
ALTER TABLE "User" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "User" u
SET "createdAt" = '1970-01-01'
WHERE u."role" = 'SUPER_ADMIN'
  AND EXISTS (SELECT 1 FROM "AuditLog" a WHERE a."action" = 'bootstrap.super-admin' AND a."entityId" = u."id"::text);

-- Providers that signed themselves up (no owner) belong to that main owner.
UPDATE "Tenant"
SET "createdById" = (SELECT "id" FROM "User" WHERE "role" = 'SUPER_ADMIN' AND "isActive" ORDER BY "createdAt" ASC, "id" ASC LIMIT 1)
WHERE "createdById" IS NULL;
