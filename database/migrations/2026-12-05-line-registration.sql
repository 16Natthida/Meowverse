-- Meowverse LINE registration / admin approval phase 2.
-- Safe to rerun on MySQL and MariaDB. Do not execute automatically in production.

SET @db_name = DATABASE();

SET @sql = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN member_status ENUM(''pending'',''approved'',''rejected'') NOT NULL DEFAULT ''approved''',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'member_status'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN password_set_at DATETIME NULL',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'password_set_at'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE accounts
SET member_status = 'approved'
WHERE member_status IS NULL OR member_status NOT IN ('pending', 'approved', 'rejected');

UPDATE accounts
SET password_set_at = NOW()
WHERE password_set_at IS NULL AND password IS NOT NULL AND TRIM(password) <> '';

SET @has_unique_username = (
  SELECT COUNT(*)
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts'
    AND COLUMN_NAME = 'username' AND NON_UNIQUE = 0
);
SET @sql = IF(@has_unique_username = 0,
  'ALTER TABLE accounts ADD UNIQUE INDEX uq_accounts_username (username)',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS line_registration_sessions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  ticket_hash CHAR(64) NOT NULL,
  line_user_id VARCHAR(64) NOT NULL,
  line_display_name VARCHAR(255) NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_line_registration_sessions_hash (ticket_hash),
  KEY idx_line_registration_sessions_expires_at (expires_at),
  KEY idx_line_registration_sessions_line_user (line_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS registration_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  line_user_id VARCHAR(64) NOT NULL,
  line_display_name VARCHAR(255) NULL,
  full_name VARCHAR(255) NOT NULL,
  phone VARCHAR(50) NOT NULL,
  phone_normalized VARCHAR(32) NOT NULL,
  address TEXT NOT NULL,
  status ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
  pending_line_user_id VARCHAR(64) NULL,
  reject_reason VARCHAR(500) NULL,
  reviewed_by INT NULL,
  reviewed_at DATETIME NULL,
  created_account_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_registration_pending_line (pending_line_user_id),
  KEY idx_registration_requests_status_created (status, created_at),
  KEY idx_registration_requests_phone (phone_normalized),
  KEY idx_registration_requests_line_user (line_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS member_code_sequence (
  sequence_name VARCHAR(50) NOT NULL,
  next_value INT NOT NULL,
  PRIMARY KEY (sequence_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

INSERT INTO member_code_sequence (sequence_name, next_value)
SELECT 'member_code', COALESCE(MAX(CAST(SUBSTRING(username, 3) AS UNSIGNED)), 0) + 1
FROM accounts
WHERE username REGEXP '^MN[0-9]{4}$'
ON DUPLICATE KEY UPDATE sequence_name = VALUES(sequence_name);

CREATE TABLE IF NOT EXISTS registration_audit_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  registration_request_id BIGINT UNSIGNED NOT NULL,
  actor_user_id INT NOT NULL,
  action ENUM('approved','rejected') NOT NULL,
  reason VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_registration_audit_request (registration_request_id),
  KEY idx_registration_audit_actor (actor_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS line_notification_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  registration_request_id BIGINT UNSIGNED NOT NULL,
  line_user_id VARCHAR(64) NOT NULL,
  notification_type VARCHAR(40) NOT NULL,
  status ENUM('sent','failed') NOT NULL,
  error_message VARCHAR(500) NULL,
  sent_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_line_notification_request (registration_request_id),
  KEY idx_line_notification_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

SET @sql = (
  SELECT IF(COUNT(*) > 0,
    'ALTER TABLE line_login_states MODIFY COLUMN mode ENUM(''login'',''link'',''register'') NOT NULL',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'line_login_states'
    AND COLUMN_NAME = 'mode' AND COLUMN_TYPE NOT LIKE '%register%'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

