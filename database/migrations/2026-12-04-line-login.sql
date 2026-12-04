-- Meowverse: LINE Login / LINE account linking (part 1)
-- Compatible with MySQL 8+ and MariaDB. Run once against the Meowverse database.
-- The application also verifies/creates the same schema during startup.

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN line_user_id VARCHAR(64) NULL',
    'SELECT 1'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'accounts'
    AND COLUMN_NAME = 'line_user_id'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN line_display_name VARCHAR(255) NULL',
    'SELECT 1'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'accounts'
    AND COLUMN_NAME = 'line_display_name'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE accounts ADD COLUMN line_linked_at DATETIME NULL',
    'SELECT 1'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'accounts'
    AND COLUMN_NAME = 'line_linked_at'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE accounts ADD UNIQUE INDEX uq_accounts_line_user_id (line_user_id)',
    'SELECT 1'
  )
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'accounts'
    AND INDEX_NAME = 'uq_accounts_line_user_id'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS line_login_states (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  state CHAR(64) NOT NULL,
  nonce CHAR(64) NOT NULL,
  mode ENUM('login', 'link') NOT NULL,
  user_id INT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_line_login_states_state (state),
  KEY idx_line_login_states_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS line_login_tickets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  ticket_hash CHAR(64) NOT NULL,
  user_id INT NOT NULL,
  token_version INT NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_line_login_tickets_hash (ticket_hash),
  KEY idx_line_login_tickets_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

SET @sql := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE line_login_tickets ADD COLUMN token_version INT NOT NULL DEFAULT 0 AFTER user_id',
    'SELECT 1'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'line_login_tickets'
    AND COLUMN_NAME = 'token_version'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Rollback (manual, only if required after checking linked accounts):
-- DROP TABLE line_login_tickets;
-- DROP TABLE line_login_states;
-- ALTER TABLE accounts DROP INDEX uq_accounts_line_user_id;
-- ALTER TABLE accounts DROP COLUMN line_linked_at, DROP COLUMN line_display_name, DROP COLUMN line_user_id;
