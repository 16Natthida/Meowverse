-- MANUAL ROLLBACK ONLY — verify that no accounts still use LINE Login first.
DROP TABLE line_login_tickets;
DROP TABLE line_login_states;
ALTER TABLE accounts DROP INDEX uq_accounts_line_user_id;
ALTER TABLE accounts DROP COLUMN line_linked_at;
ALTER TABLE accounts DROP COLUMN line_display_name;
ALTER TABLE accounts DROP COLUMN line_user_id;
