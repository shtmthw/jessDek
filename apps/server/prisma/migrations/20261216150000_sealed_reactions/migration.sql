-- Message encryption, step 8 (CRYPTO.md §3): reactions are sealed like messages.
--
-- A reaction keeps who reacted to which message and when (the server needs that to route it, keep
-- one per person, and pick the chat list's newest), the reacting device (stamped from the session)
-- and the epoch it's sealed under, a reaction id made by the browser, and two byte columns the
-- server can't read: the sealed emoji (284 bytes) and the reacting device's signature (4627 bytes).
-- The plain emoji is dropped.
--
-- THIS MIGRATION DELETES EVERY EXISTING REACTION. A plain emoji can't be sealed and signed by a
-- server that holds no keys, and the new columns are NOT NULL. Messages, chats and members stay.
-- The user's decision (2026-12-16), the same as for messages in step 5.
DELETE FROM "Reaction";

-- AlterTable
ALTER TABLE "Reaction" DROP COLUMN "emoji",
ADD COLUMN     "deviceId" TEXT NOT NULL,
ADD COLUMN     "epochId" TEXT NOT NULL,
ADD COLUMN     "reactionId" TEXT NOT NULL,
ADD COLUMN     "sealedEmoji" BYTEA NOT NULL,
ADD COLUMN     "signature" BYTEA NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "Reaction_reactionId_key" ON "Reaction"("reactionId");

-- CreateIndex
CREATE INDEX "Reaction_deviceId_idx" ON "Reaction"("deviceId");

-- CreateIndex
CREATE INDEX "Reaction_epochId_idx" ON "Reaction"("epochId");

-- AddForeignKey
ALTER TABLE "Reaction" ADD CONSTRAINT "Reaction_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Reaction" ADD CONSTRAINT "Reaction_epochId_fkey" FOREIGN KEY ("epochId") REFERENCES "KeyEpoch"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
