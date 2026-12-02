-- Store the wallet cashback amount calculated by the trusted checkout service.
ALTER TABLE customer_checkout_requests ADD COLUMN cashback_paise INTEGER NOT NULL DEFAULT 0;
