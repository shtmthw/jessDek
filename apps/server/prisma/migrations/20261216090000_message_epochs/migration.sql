-- Message encryption, step 3 (CRYPTO.md §3): epoch keys. One key per member per chat, shared by
-- that member's trusted devices, sealed to each recipient device in an envelope. The server can open
-- neither the envelopes nor check the signed announcement: browsers do.
-- CreateTable
CREATE TABLE "KeyEpoch" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "creatorDeviceId" TEXT NOT NULL,
    "announcement" BYTEA NOT NULL,
    "signature" BYTEA NOT NULL,
    "recipientDeviceIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMP(3),

    CONSTRAINT "KeyEpoch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KeyEnvelope" (
    "epochId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "envelope" BYTEA NOT NULL,

    CONSTRAINT "KeyEnvelope_pkey" PRIMARY KEY ("epochId","deviceId")
);

-- CreateIndex
CREATE INDEX "KeyEpoch_creatorDeviceId_idx" ON "KeyEpoch"("creatorDeviceId");

-- CreateIndex
CREATE UNIQUE INDEX "KeyEpoch_conversationId_userId_number_key" ON "KeyEpoch"("conversationId", "userId", "number");

-- CreateIndex
CREATE INDEX "KeyEnvelope_deviceId_idx" ON "KeyEnvelope"("deviceId");

-- AddForeignKey
ALTER TABLE "KeyEpoch" ADD CONSTRAINT "KeyEpoch_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KeyEpoch" ADD CONSTRAINT "KeyEpoch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KeyEpoch" ADD CONSTRAINT "KeyEpoch_creatorDeviceId_fkey" FOREIGN KEY ("creatorDeviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KeyEnvelope" ADD CONSTRAINT "KeyEnvelope_epochId_fkey" FOREIGN KEY ("epochId") REFERENCES "KeyEpoch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KeyEnvelope" ADD CONSTRAINT "KeyEnvelope_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;
