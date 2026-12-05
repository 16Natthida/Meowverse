-- Extend the existing admin_qrcodes table for QR and bank payment channels.
-- This migration is additive and preserves all existing QR records.

ALTER TABLE admin_qrcodes
  MODIFY COLUMN qr_image VARCHAR(255) NULL DEFAULT NULL;

SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE admin_qrcodes ADD COLUMN type VARCHAR(20) NOT NULL DEFAULT ''qr''',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'admin_qrcodes' AND COLUMN_NAME = 'type'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE admin_qrcodes ADD COLUMN bank_name VARCHAR(255) DEFAULT NULL',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'admin_qrcodes' AND COLUMN_NAME = 'bank_name'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE admin_qrcodes ADD COLUMN account_name VARCHAR(255) DEFAULT NULL',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'admin_qrcodes' AND COLUMN_NAME = 'account_name'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE admin_qrcodes ADD COLUMN account_number VARCHAR(64) DEFAULT NULL',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'admin_qrcodes' AND COLUMN_NAME = 'account_number'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE admin_qrcodes
SET type = 'qr'
WHERE type IS NULL OR TRIM(type) = '';
