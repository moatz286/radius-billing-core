-- Tables for radacct retention (blueprint 2.4): daily rollup, rollup state, archive ledger.
-- CreateEnum
CREATE TYPE "ArchiveState" AS ENUM ('DETACHED', 'ARCHIVED', 'DROPPED');

-- CreateTable
CREATE TABLE "usage_daily" (
    "day" DATE NOT NULL,
    "username" TEXT NOT NULL,
    "nasipaddress" INET NOT NULL,
    "sessions" INTEGER NOT NULL,
    "session_seconds" BIGINT NOT NULL,
    "input_octets" BIGINT NOT NULL,
    "output_octets" BIGINT NOT NULL,

    CONSTRAINT "usage_daily_pkey" PRIMARY KEY ("day","username","nasipaddress")
);

-- CreateTable
CREATE TABLE "usage_rollup_state" (
    "day" DATE NOT NULL,
    "source_rows" BIGINT NOT NULL,
    "rolled_up_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_rollup_state_pkey" PRIMARY KEY ("day")
);

-- CreateTable
CREATE TABLE "radacct_archive" (
    "partition_name" TEXT NOT NULL,
    "range_from" TIMESTAMPTZ(6) NOT NULL,
    "range_to" TIMESTAMPTZ(6) NOT NULL,
    "row_count" BIGINT NOT NULL,
    "state" "ArchiveState" NOT NULL DEFAULT 'DETACHED',
    "archive_uri" TEXT,
    "archive_bytes" BIGINT,
    "archive_md5" TEXT,
    "detached_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_at" TIMESTAMPTZ(6),
    "dropped_at" TIMESTAMPTZ(6),

    CONSTRAINT "radacct_archive_pkey" PRIMARY KEY ("partition_name")
);

-- CreateIndex
CREATE INDEX "usage_daily_username_day_idx" ON "usage_daily"("username", "day");

