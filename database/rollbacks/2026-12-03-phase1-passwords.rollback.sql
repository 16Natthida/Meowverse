-- MANUAL ROLLBACK ONLY — take a database backup and verify dependencies first.
ALTER TABLE accounts DROP INDEX idx_accounts_phone_number_normalized;
ALTER TABLE accounts DROP COLUMN must_change_password;
ALTER TABLE accounts DROP COLUMN phone_number_normalized;
-- phone_number is intentionally not dropped: it may pre-date this migration.
