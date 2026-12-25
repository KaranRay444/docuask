-- DocuAsk Google sign-in ("Continue with Google").
-- Idempotent, like 001: the same statements are embedded in src/db.ts
-- (SCHEMA_SQL) so the serverless deployment ensures them on first use.
--
-- A Google-only account never sets a password, so password_hash becomes
-- nullable. google_sub is the stable Google account id (`sub` claim);
-- the unique index still allows many NULLs (password-only accounts).
-- Linking is by verified email: an existing account keeps its password,
-- workspace and documents, and simply gains google_sub/name/avatar_url.

ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub);
