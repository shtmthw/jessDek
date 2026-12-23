-- "Continue as guest" (Dec 21 to 23, 2026) made an ordinary account with random interests, which
-- nobody can sign in to again once they've left it. Roulette replaces it. Those that never sent a
-- message leave Discover, where they matched people on interests nobody chose. They stay ordinary
-- accounts otherwise, and saving the card puts one back.
UPDATE "User" u
SET "interestKeys" = '{}'
WHERE u."email" LIKE '%@guest.invalid'
  AND NOT EXISTS (SELECT 1 FROM "Message" m WHERE m."senderId" = u."id");
