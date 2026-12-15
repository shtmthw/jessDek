-- Message encryption, step 5 (CRYPTO.md §3): the server stores ciphertext.
--
-- A message keeps only what the server needs to route it: id, chat, sender, the sending device and
-- the epoch it's sealed under (both stamped/checked by the server), the time, the reply link, and
-- two byte columns it can't read, the sealed body and the sending device's signature. An
-- attachment keeps its kind and sizes (the relay's budget and the limits) and one sealed column
-- for everything else about the file. The plaintext columns are dropped.
--
-- THIS MIGRATION DELETES EVERY EXISTING MESSAGE. A plaintext message can't be turned into a sealed,
-- signed one by the server (it holds no keys), and the new columns are NOT NULL, so no old row can
-- stay. Deleting a message also deletes its attachments' details and its reactions (cascade).
-- Chats, members, invites and the chat list stay. A message request whose one message was deleted
-- is opened again, so the person who made it can send it again (sealed). The user's decision
-- (2026-12-16), after plan decision 2: delete in the migration, announced in advance.

-- Everything old goes first (the cascade takes attachments and reactions with it).
DELETE FROM "Message";

-- A request that had its one message sent is waiting on a message that no longer exists.
UPDATE "Conversation" SET "requestSentAt" = NULL
WHERE "requestState" = 'PENDING' AND "requestSentAt" IS NOT NULL;

-- AlterTable
ALTER TABLE "Attachment" DROP COLUMN "digest",
DROP COLUMN "durationMs",
DROP COLUMN "height",
DROP COLUMN "mimeType",
DROP COLUMN "name",
DROP COLUMN "posterDigest",
DROP COLUMN "posterMime",
DROP COLUMN "thumbhash",
DROP COLUMN "width",
ADD COLUMN     "sealed" BYTEA NOT NULL;

-- AlterTable
ALTER TABLE "Message" DROP COLUMN "body",
ADD COLUMN     "epochId" TEXT NOT NULL,
ADD COLUMN     "sealedBody" BYTEA NOT NULL,
ADD COLUMN     "senderDeviceId" TEXT NOT NULL,
ADD COLUMN     "signature" BYTEA NOT NULL;

-- CreateIndex
CREATE INDEX "Message_senderDeviceId_idx" ON "Message"("senderDeviceId");

-- CreateIndex
CREATE INDEX "Message_epochId_idx" ON "Message"("epochId");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_senderDeviceId_fkey" FOREIGN KEY ("senderDeviceId") REFERENCES "Device"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_epochId_fkey" FOREIGN KEY ("epochId") REFERENCES "KeyEpoch"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
