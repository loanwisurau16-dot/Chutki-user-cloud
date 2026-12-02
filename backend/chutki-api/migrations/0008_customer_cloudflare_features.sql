-- Customer Cloudflare D1 additive migration.
-- Safe to apply repeatedly; does not delete or rewrite existing customer data.
CREATE TABLE IF NOT EXISTS customer_store_favorites (
  customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(customer_id, store_id)
);
CREATE INDEX IF NOT EXISTS idx_customer_store_favorites_customer
  ON customer_store_favorites(customer_id, created_at);

CREATE TABLE IF NOT EXISTS customer_memberships (
  customer_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS customer_account_deletion_requests (
  customer_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  requested_at TEXT NOT NULL,
  scheduled_for TEXT NOT NULL,
  cancelled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_customer_deletion_due
  ON customer_account_deletion_requests(scheduled_for, cancelled_at);
