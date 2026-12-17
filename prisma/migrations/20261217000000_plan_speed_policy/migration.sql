-- Fair use (slow down after N MiB) and speed windows (a night boost) on a plan.
ALTER TABLE "Plan" ADD COLUMN "fupAfterMiB" INTEGER,
ADD COLUMN "fupDownKbps" INTEGER,
ADD COLUMN "fupUpKbps" INTEGER,
ADD COLUMN "speedWindows" JSONB NOT NULL DEFAULT '[]';

ALTER TABLE "Plan" ADD CONSTRAINT "Plan_fup_all_or_none" CHECK (
  ("fupAfterMiB" IS NULL AND "fupDownKbps" IS NULL AND "fupUpKbps" IS NULL)
  OR ("fupAfterMiB" IS NOT NULL AND "fupDownKbps" IS NOT NULL AND "fupUpKbps" IS NOT NULL)
);
