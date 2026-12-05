-- Store the user's default address for reuse in their profile and future orders.
SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN address TEXT NULL AFTER line_id',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'address'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
