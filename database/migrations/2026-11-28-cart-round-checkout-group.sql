-- Additive linkage for one payment covering round-specific child orders.
-- Existing orders and payment rows remain unchanged.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS checkout_group_id VARCHAR(64) NULL;

ALTER TABLE payment
  ADD COLUMN IF NOT EXISTS checkout_group_id VARCHAR(64) NULL;

