-- Notices from the platform owner to every provider's staff.
CREATE TABLE "PlatformNotice" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PlatformNotice_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PlatformNotice_isActive_endsAt_idx" ON "PlatformNotice"("isActive", "endsAt");
