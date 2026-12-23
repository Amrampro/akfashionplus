-- Store an unsigned provider reference and integrity check, never the XML or JWT.
CREATE TABLE IF NOT EXISTS moloni_saft_exports (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    period_month CHAR(7) NOT NULL,
    requested_by BIGINT UNSIGNED NULL,
    requested_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    status ENUM('pending','ready','failed') NOT NULL DEFAULT 'pending',
    failure VARCHAR(64) NULL,
    provider_reference TEXT CHARACTER SET ascii NULL,
    digest CHAR(64) CHARACTER SET ascii NULL,
    invoice_count INT UNSIGNED NULL,
    file_bytes INT UNSIGNED NULL,
    completed_at TIMESTAMP NULL DEFAULT NULL,
    last_download_at TIMESTAMP NULL DEFAULT NULL,
    INDEX idx_saft_history (company_id, id),
    INDEX idx_saft_pending (company_id, status),
    FOREIGN KEY (requested_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_017' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_017');
