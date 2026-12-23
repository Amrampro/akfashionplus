-- Evidence for existing opening lots. No receipt, movement or backfill.
CREATE TABLE IF NOT EXISTS opening_lot_reviews (
    lot_id BIGINT UNSIGNED PRIMARY KEY,
    document_id BIGINT UNSIGNED NOT NULL UNIQUE,
    seller_name VARCHAR(190) NOT NULL,
    seller_status ENUM('private','margin_dealer','other') NOT NULL,
    acquisition_country CHAR(2) NOT NULL,
    acquired_on DATE NOT NULL,
    unit_price_eur DECIMAL(14,4) UNSIGNED NOT NULL,
    review_status ENUM('pending','m13','excluded') NOT NULL DEFAULT 'pending',
    submitted_by BIGINT UNSIGNED NOT NULL,
    submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_by BIGINT UNSIGNED NULL,
    reviewed_at DATETIME NULL,
    FOREIGN KEY (lot_id) REFERENCES stock_lots(id),
    FOREIGN KEY (document_id) REFERENCES commercial_documents(id),
    FOREIGN KEY (submitted_by) REFERENCES users(id),
    FOREIGN KEY (reviewed_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_015' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_015');
