-- Rollback for 2026-12-05-line-registration.sql.
-- Review/export registration data before running; this removes phase-2 data.

DROP TABLE IF EXISTS line_notification_log;
DROP TABLE IF EXISTS registration_audit_log;
DROP TABLE IF EXISTS registration_requests;
DROP TABLE IF EXISTS line_registration_sessions;
DROP TABLE IF EXISTS member_code_sequence;

SET @db_name = DATABASE();
SET @sql = (
  SELECT IF(COUNT(*) > 0,
    'ALTER TABLE accounts DROP COLUMN password_set_at',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'password_set_at'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (
  SELECT IF(COUNT(*) > 0,
    'ALTER TABLE accounts DROP COLUMN member_status',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'member_status'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

