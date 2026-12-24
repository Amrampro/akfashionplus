-- Accounting evidence only: no table grants permission to issue documents.
CREATE TABLE IF NOT EXISTS moloni_rental_entries (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    order_item_id BIGINT UNSIGNED NOT NULL,
    kind ENUM('advance','refund','compensation','supplement') NOT NULL,
    amount_cents BIGINT UNSIGNED NOT NULL,
    reference VARCHAR(100) NOT NULL,
    reason VARCHAR(500) NOT NULL,
    recorded_by BIGINT UNSIGNED NOT NULL,
    recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_rental_evidence (company_id, order_item_id, reference),
    FOREIGN KEY (order_item_id) REFERENCES order_items(id),
    FOREIGN KEY (recorded_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Separate revisions keep drafts from changing an existing issuance schedule.
CREATE TABLE IF NOT EXISTS moloni_operation_drafts (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    fiscal_revision INT UNSIGNED NOT NULL,
    rules JSON NOT NULL,
    category_rates JSON NOT NULL,
    recorded_by BIGINT UNSIGNED NOT NULL,
    recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_operation_drafts (company_id, id),
    FOREIGN KEY (recorded_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Proposals for one item or one paid voucher, never global country defaults.
CREATE TABLE IF NOT EXISTS moloni_tax_reviews (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    subject ENUM('item','voucher') NOT NULL,
    subject_id BIGINT UNSIGNED NOT NULL,
    fiscal_revision INT UNSIGNED NOT NULL,
    treatment VARCHAR(20) NOT NULL,
    destination CHAR(2) NULL,
    evidence VARCHAR(160) NOT NULL,
    reason VARCHAR(500) NOT NULL,
    recorded_by BIGINT UNSIGNED NOT NULL,
    recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_review_subject (company_id,subject,subject_id,id),
    FOREIGN KEY (recorded_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_020' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_020');
