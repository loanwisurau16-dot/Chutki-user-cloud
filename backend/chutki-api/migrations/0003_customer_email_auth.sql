-- Customer email verification and password-reset tokens.
-- Additive only: preserves all existing users and operational tables.
ALTER TABLE users ADD COLUMN email_verified_at TEXT;
ALTER TABLE users ADD COLUMN email_verification_required INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS customer_auth_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK(purpose IN ('VERIFY_EMAIL','RESET_PASSWORD')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_customer_auth_tokens_user_purpose
  ON customer_auth_tokens(user_id,purpose,created_at);
CREATE INDEX IF NOT EXISTS idx_customer_auth_tokens_expiry
  ON customer_auth_tokens(expires_at);
