-- Store optional ready-to-ship and preorder prices per product flavor.
-- Existing products continue using products.base_price/preorder_price as fallback.
SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE products ADD COLUMN flavor_prices TEXT NULL AFTER flavor_stock',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'flavor_prices'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
