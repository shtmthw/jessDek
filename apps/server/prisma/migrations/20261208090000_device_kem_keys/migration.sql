-- Device KEM keys (CRYPTO.md, "Device keys"): each device's MLKEM1024-P384 public key, signed by its
-- ML-DSA-87 key. Null for devices from before this until they publish one; set once, never changed.
ALTER TABLE "Device" ADD COLUMN     "kemPublicKey" BYTEA,
ADD COLUMN     "kemSignature" BYTEA;

CREATE UNIQUE INDEX "Device_kemPublicKey_key" ON "Device"("kemPublicKey");
