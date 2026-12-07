-- Plan burst limits (MikroTik rate-limit burst).
-- AlterTable
ALTER TABLE "Plan" ADD COLUMN     "burstDownKbps" INTEGER,
ADD COLUMN     "burstThresholdDownKbps" INTEGER,
ADD COLUMN     "burstThresholdUpKbps" INTEGER,
ADD COLUMN     "burstTimeSeconds" INTEGER,
ADD COLUMN     "burstUpKbps" INTEGER;


-- All five burst values or none: a half-set burst would build a malformed rate limit.
ALTER TABLE "Plan" ADD CONSTRAINT "Plan_burst_all_or_none" CHECK (
  ("burstDownKbps" IS NULL AND "burstUpKbps" IS NULL AND "burstThresholdDownKbps" IS NULL AND "burstThresholdUpKbps" IS NULL AND "burstTimeSeconds" IS NULL)
  OR ("burstDownKbps" IS NOT NULL AND "burstUpKbps" IS NOT NULL AND "burstThresholdDownKbps" IS NOT NULL AND "burstThresholdUpKbps" IS NOT NULL AND "burstTimeSeconds" IS NOT NULL)
);
