-- Store customer withdrawal destination UPI ID for Admin review.
-- Additive migration; existing wallet requests remain unchanged.
ALTER TABLE wallet_requests ADD COLUMN payout_upi_id TEXT NOT NULL DEFAULT '';
