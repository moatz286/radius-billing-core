-- A deleted subscriber goes to the trash first, and can be restored until it is emptied or ages out.
-- AlterEnum
ALTER TYPE "SubscriberStatus" ADD VALUE 'TRASHED';

-- AlterTable
ALTER TABLE "Subscriber" ADD COLUMN     "trashedAt" TIMESTAMP(3),
ADD COLUMN     "trashedBy" UUID;
