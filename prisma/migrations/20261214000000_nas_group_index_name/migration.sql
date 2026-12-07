-- Prisma names an index after the table (`nas`), not the model; the earlier
-- migration used the model name, which made `migrate diff` report drift.
ALTER INDEX "NasDevice_tenantId_groupId_idx" RENAME TO "nas_tenantId_groupId_idx";
