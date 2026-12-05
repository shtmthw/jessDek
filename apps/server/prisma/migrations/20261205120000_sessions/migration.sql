-- Server-side sessions (HARDENING.md §1): the session cookie names a row here, so signing out,
-- removing a device or 30 days without use really ends it.
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Session_userId_idx" ON "Session"("userId");
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A device lives exactly as long as the session that registered it.
ALTER TABLE "Device" ADD COLUMN "sessionId" TEXT;

CREATE INDEX "Device_sessionId_idx" ON "Device"("sessionId");

ALTER TABLE "Device" ADD CONSTRAINT "Device_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Cookies from before this carry no session, so they stop working (everyone signs in once more),
-- and the devices registered under them go with them.
UPDATE "Device" SET "removedAt" = CURRENT_TIMESTAMP WHERE "removedAt" IS NULL;
