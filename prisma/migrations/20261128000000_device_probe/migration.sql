-- What the net-worker's last look at a router (over its API) found.
ALTER TABLE "nas" ADD COLUMN "lastProbeAt" TIMESTAMP(3),
ADD COLUMN "probeOk" BOOLEAN,
ADD COLUMN "probeError" TEXT,
ADD COLUMN "rosVersion" TEXT,
ADD COLUMN "boardName" TEXT,
ADD COLUMN "uptimeSeconds" INTEGER,
ADD COLUMN "cpuLoad" INTEGER;
