-- =====================================================================
-- Migration: Add an optional image to categories
--
-- Adds `cat_image` (VARCHAR(255), nullable) to `categories` so admins
-- can upload a picture for a category from the "เพิ่มหมวดหมู่" (Add
-- category) form, the same way product images are uploaded.
--
-- Safe to run more than once (idempotent). The backend also applies this
-- automatically on startup via ensureAdminSchema(), so running this file
-- by hand is optional.
-- =====================================================================

SET @sql := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE categories ADD COLUMN cat_image VARCHAR(255) DEFAULT NULL',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories' AND COLUMN_NAME = 'cat_image'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
