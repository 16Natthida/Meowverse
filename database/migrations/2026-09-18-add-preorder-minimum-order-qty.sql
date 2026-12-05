SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE preorder_round_products ADD COLUMN minimum_order_qty INT NOT NULL DEFAULT 0 AFTER quantity_sold',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'preorder_round_products' AND COLUMN_NAME = 'minimum_order_qty'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
