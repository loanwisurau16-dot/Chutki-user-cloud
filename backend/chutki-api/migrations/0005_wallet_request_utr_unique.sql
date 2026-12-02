-- Prevent replay of the same active/approved customer deposit UTR.
-- Existing production rows were checked for duplicates before introducing this index.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_requests_active_deposit_utr
  ON wallet_requests(lower(utr))
  WHERE type='DEPOSIT' AND status IN ('PENDING','APPROVED') AND utr <> '';
