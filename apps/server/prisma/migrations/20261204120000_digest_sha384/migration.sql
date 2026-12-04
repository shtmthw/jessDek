-- File hashes no longer name their algorithm. New files carry a 96-character SHA-384 digest; rows
-- stored before this keep their 64-character SHA-256 digest (the server never had the bytes, so
-- it can't re-hash them). The data is kept as is.
ALTER TABLE "Attachment" RENAME COLUMN "sha256" TO "digest";
ALTER TABLE "Attachment" RENAME COLUMN "posterSha256" TO "posterDigest";
