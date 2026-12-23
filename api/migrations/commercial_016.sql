-- One pending catalogue change per company and variant. No historical replay.
CREATE TABLE IF NOT EXISTS moloni_product_queue (
    company_id INT UNSIGNED NOT NULL,
    variant_id BIGINT UNSIGNED NOT NULL,
    change_id CHAR(36) NOT NULL,
    requested_by BIGINT UNSIGNED NULL,
    attempts INT UNSIGNED NOT NULL DEFAULT 0,
    next_attempt_at DATETIME NULL,
    last_error VARCHAR(64) NULL,
    PRIMARY KEY (company_id, variant_id),
    INDEX idx_moloni_products_due (company_id, next_attempt_at, variant_id),
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE,
    FOREIGN KEY (requested_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_016' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_016');
