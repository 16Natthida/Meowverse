-- Long product option lists exceed the legacy VARCHAR(255) column and become
-- truncated invalid JSON. Widen the existing column; this migration intentionally
-- changes the existing type rather than adding a new column.
ALTER TABLE products
  MODIFY COLUMN flavors TEXT NULL;
