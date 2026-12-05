-- Meowverse: ถอดระบบ LINE ออก (Login / เชื่อมบัญชี / สมัครสมาชิกผ่าน LINE / แจ้งเตือน LINE)
-- รองรับ MySQL 8+ และ MariaDB — รันครั้งเดียว และ "ไม่ได้รันอัตโนมัติ" โดยแอป
-- ⚠ ข้อมูลในตารางด้านล่างจะหายถาวร: สำรองฐานข้อมูล/ส่งออกข้อมูลก่อนรันเสมอ
--
-- ไม่แตะ: accounts.line_id (ช่องกรอก LINE ID เพื่อติดต่อ) และ accounts.password_set_at (ใช้ในระบบรหัสผ่านปกติ)

DROP TABLE IF EXISTS line_notification_log;
DROP TABLE IF EXISTS registration_audit_log;
DROP TABLE IF EXISTS registration_requests;
DROP TABLE IF EXISTS line_registration_sessions;
DROP TABLE IF EXISTS member_code_sequence;
DROP TABLE IF EXISTS line_login_tickets;
DROP TABLE IF EXISTS line_login_states;

SET @db_name = DATABASE();

-- ลบ unique index ของ line_user_id
SET @sql = (
  SELECT IF(COUNT(*) > 0,
    'ALTER TABLE accounts DROP INDEX uq_accounts_line_user_id',
    'SELECT 1')
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND INDEX_NAME = 'uq_accounts_line_user_id'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ลบคอลัมน์ที่ใช้เก็บการเชื่อมบัญชี LINE และสถานะอนุมัติสมาชิก
SET @sql = (SELECT IF(COUNT(*) > 0, 'ALTER TABLE accounts DROP COLUMN line_linked_at', 'SELECT 1')
  FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'line_linked_at');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(COUNT(*) > 0, 'ALTER TABLE accounts DROP COLUMN line_display_name', 'SELECT 1')
  FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'line_display_name');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(COUNT(*) > 0, 'ALTER TABLE accounts DROP COLUMN line_user_id', 'SELECT 1')
  FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'line_user_id');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(COUNT(*) > 0, 'ALTER TABLE accounts DROP COLUMN member_status', 'SELECT 1')
  FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'member_status');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
