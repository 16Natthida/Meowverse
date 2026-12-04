-- Allow admins to curate the products shown in the homepage recommendation section.
SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE products ADD COLUMN is_recommended TINYINT(1) NOT NULL DEFAULT 0',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'is_recommended'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
