-- Server-authoritative, idempotent multi-store customer checkout.
-- Additive only: existing orders and order items remain intact.
ALTER TABLE orders ADD COLUMN checkout_request_id TEXT;
ALTER TABLE orders ADD COLUMN batch_group_id TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN customer_address TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN customer_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN delivery_slot TEXT NOT NULL DEFAULT 'EXPRESS_15';
ALTER TABLE orders ADD COLUMN discount_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN handling_fee_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN rider_tip_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN coupon_code TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS customer_checkout_requests (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  payment_method TEXT NOT NULL CHECK(payment_method IN ('COD','UPI','WALLET')),
  transaction_id TEXT NOT NULL DEFAULT '',
  total_paise INTEGER NOT NULL CHECK(total_paise > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(customer_id,idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_checkout_store
  ON orders(checkout_request_id,store_id)
  WHERE checkout_request_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_unique_upi_transaction
  ON orders(transaction_id)
  WHERE payment_method='UPI' AND transaction_id <> '';

CREATE INDEX IF NOT EXISTS idx_orders_customer_batch
  ON orders(customer_id,batch_group_id,created_at);
