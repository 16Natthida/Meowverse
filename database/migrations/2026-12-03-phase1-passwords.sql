-- Meowverse Phase 1 authentication compatibility columns.
-- Compatible with MySQL 8+ and MariaDB; safe to run repeatedly.
--
-- must_change_password is retained as a data-compatibility flag only in the
-- current build. The web application does not block login or offer self-service
-- password changes based on this column.

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN phone_number VARCHAR(50) NULL',
    'SELECT 1'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'accounts'
    AND COLUMN_NAME = 'phone_number'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN phone_number_normalized VARCHAR(32) NULL',
    'SELECT 1'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'accounts'
    AND COLUMN_NAME = 'phone_number_normalized'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 1',
    'SELECT 1'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'accounts'
    AND COLUMN_NAME = 'must_change_password'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE accounts ADD INDEX idx_accounts_phone_number_normalized (phone_number_normalized)',
    'SELECT 1'
  )
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'accounts'
    AND INDEX_NAME = 'idx_accounts_phone_number_normalized'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Existing customer accounts are marked for compatibility with the legacy flag.
-- This is not a login gate in the current web build.
UPDATE accounts
SET must_change_password = 1
WHERE LOWER(COALESCE(role, 'user')) = 'user'
  AND (must_change_password IS NULL OR must_change_password <> 1);

-- Backfill normalized values without changing the phone number shown to users.
UPDATE accounts
SET phone_number_normalized = CASE
  WHEN TRIM(COALESCE(phone_number, '')) = '' THEN NULL
  WHEN CHAR_LENGTH(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(phone_number), ' ', ''), '-', ''), '(', ''), ')', ''), '+', ''), '.', '')) = 11
    AND LEFT(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(phone_number), ' ', ''), '-', ''), '(', ''), ')', ''), '+', ''), '.', ''), 2) = '66'
    THEN CONCAT('0', SUBSTRING(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(phone_number), ' ', ''), '-', ''), '(', ''), ')', ''), '+', ''), '.', ''), 3))
  ELSE REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(phone_number), ' ', ''), '-', ''), '(', ''), ')', ''), '+', ''), '.', '')
END
WHERE phone_number IS NOT NULL;

-- Rollback (manual; take a backup first and verify dependent application code):
-- ALTER TABLE accounts DROP INDEX idx_accounts_phone_number_normalized;
-- ALTER TABLE accounts DROP COLUMN must_change_password;
-- ALTER TABLE accounts DROP COLUMN phone_number_normalized;
-- Do not drop phone_number if it existed before this migration.
