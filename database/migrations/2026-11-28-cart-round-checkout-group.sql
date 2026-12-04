-- Additive linkage for one payment covering round-specific child orders.
-- Existing orders and payment rows remain unchanged.
SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE orders ADD COLUMN checkout_group_id VARCHAR(64) NULL',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'checkout_group_id'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE payment ADD COLUMN checkout_group_id VARCHAR(64) NULL',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment' AND COLUMN_NAME = 'checkout_group_id'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

