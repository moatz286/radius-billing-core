-- radpostauth kept the password of every login attempt in clear text (a subscriber's real password, or a near miss of it).
-- FreeRADIUS no longer writes it; remove what was already stored.
UPDATE "radpostauth" SET "pass" = NULL WHERE "pass" IS NOT NULL;
