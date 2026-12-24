-- Rename the existing gift records in place. No inventory or payment is created.
-- Each DDL step can resume after an interruption (MariaDB / MySQL).
SET @gift_ddl = IF(EXISTS (SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name = 'company_resales'),
    'RENAME TABLE company_resales TO order_gifts', 'DO 0');
PREPARE gift_step FROM @gift_ddl;
EXECUTE gift_step;
DEALLOCATE PREPARE gift_step;

SET @gift_ddl = IF(EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'orders' AND column_name = 'resell_to_company'),
    'ALTER TABLE orders CHANGE COLUMN resell_to_company is_gift BOOLEAN NOT NULL DEFAULT FALSE', 'DO 0');
PREPARE gift_step FROM @gift_ddl;
EXECUTE gift_step;
DEALLOCATE PREPARE gift_step;

SET @gift_ddl = IF(EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'order_items' AND column_name = 'resell_to_company'),
    'ALTER TABLE order_items CHANGE COLUMN resell_to_company is_gift BOOLEAN NOT NULL DEFAULT FALSE', 'DO 0');
PREPARE gift_step FROM @gift_ddl;
EXECUTE gift_step;
DEALLOCATE PREPARE gift_step;

SET @gift_ddl = IF(EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'order_gifts' AND column_name = 'payout_amount_aoa'),
    'ALTER TABLE order_gifts CHANGE COLUMN payout_amount_aoa value_aoa DECIMAL(18,2) NOT NULL', 'DO 0');
PREPARE gift_step FROM @gift_ddl;
EXECUTE gift_step;
DEALLOCATE PREPARE gift_step;

SET @gift_ddl = IF(EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'order_gifts' AND column_name = 'paid_at'),
    'ALTER TABLE order_gifts CHANGE COLUMN paid_at processed_at DATETIME NULL', 'DO 0');
PREPARE gift_step FROM @gift_ddl;
EXECUTE gift_step;
DEALLOCATE PREPARE gift_step;

-- Keep closed gifts closed, without treating an old status as proof of payment.
ALTER TABLE order_gifts MODIFY COLUMN status
    ENUM('pending','approved','ready_for_payout','paid','rejected','cancelled','ready_for_pickup','processed')
    NOT NULL DEFAULT 'pending';
UPDATE order_gifts SET status = CASE status
    WHEN 'ready_for_payout' THEN 'ready_for_pickup' WHEN 'paid' THEN 'processed' END,
    updated_at = updated_at
WHERE status IN ('ready_for_payout','paid');
ALTER TABLE order_gifts MODIFY COLUMN status
    ENUM('pending','approved','ready_for_pickup','processed','rejected','cancelled')
    NOT NULL DEFAULT 'pending';

-- Preserve all other movement types, including any added by the installation.
SET @old_types = (SELECT column_type FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'inventory_movements'
    AND column_name = 'movement_type' AND data_type = 'enum');
SET @gift_ddl = IF(LOCATE('''company_resale''', @old_types) AND NOT LOCATE('''order_gift''', @old_types),
    CONCAT('ALTER TABLE inventory_movements MODIFY movement_type ', LEFT(@old_types, CHAR_LENGTH(@old_types)-1), ',''order_gift'') NOT NULL'), 'DO 0');
PREPARE gift_step FROM @gift_ddl;
EXECUTE gift_step;
DEALLOCATE PREPARE gift_step;
UPDATE inventory_movements SET movement_type = 'order_gift' WHERE movement_type = 'company_resale';
SET @gift_ddl = IF(LOCATE('''company_resale''', @old_types),
    CONCAT('ALTER TABLE inventory_movements MODIFY movement_type ',
        REPLACE(REPLACE(@old_types, ',''order_gift''', ''), '''company_resale''', '''order_gift'''), ' NOT NULL'), 'DO 0');
PREPARE gift_step FROM @gift_ddl;
EXECUTE gift_step;
DEALLOCATE PREPARE gift_step;

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_pending_order_gifts AS
SELECT g.branch_id, b.name AS branch_name, COUNT(*) AS total_operations,
       COALESCE(SUM(g.amount_eur),0) AS total_eur, COALESCE(SUM(g.value_aoa),0) AS total_aoa
FROM order_gifts g JOIN branches b ON b.id = g.branch_id
WHERE g.status IN ('approved','ready_for_pickup')
GROUP BY g.branch_id, b.name;
DROP VIEW IF EXISTS v_company_resale_liability;

INSERT INTO schema_migrations (version)
SELECT 'commercial_021' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='commercial_021');
