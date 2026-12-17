-- Why a subscriber is disabled, so the debt policy can lift only its own suspensions.
-- CreateEnum
CREATE TYPE "SubscriberDisabledReason" AS ENUM ('ADMIN', 'DEBT');

-- AlterTable
ALTER TABLE "Subscriber" ADD COLUMN     "disabledReason" "SubscriberDisabledReason";


-- Already-disabled subscribers were disabled by an admin.
UPDATE "Subscriber" SET "disabledReason" = 'ADMIN' WHERE status = 'DISABLED';
