-- One row per confirmed SAF-T mail attempt. No message content, XML or access token.
CREATE TABLE IF NOT EXISTS moloni_saft_deliveries (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    export_id BIGINT UNSIGNED NOT NULL,
    requested_by BIGINT UNSIGNED NULL,
    recipient VARCHAR(254) CHARACTER SET ascii NOT NULL,
    requested_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP NULL DEFAULT NULL,
    status ENUM('sending','accepted','failed','unknown') NOT NULL DEFAULT 'sending',
    failure VARCHAR(64) NULL,
    INDEX idx_saft_delivery (export_id, id),
    FOREIGN KEY (export_id) REFERENCES moloni_saft_exports(id),
    FOREIGN KEY (requested_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_018' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_018');
