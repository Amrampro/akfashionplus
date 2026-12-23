-- Append-only history. Absence of a decision means off, including on upgrade.
CREATE TABLE IF NOT EXISTS moloni_issuance_policies (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    fiscal_revision INT UNSIGNED NOT NULL,
    selection ENUM('off','scheduled','issue') NOT NULL,
    starts_at_ms BIGINT UNSIGNED NULL,
    updated_by BIGINT UNSIGNED NULL,
    recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_issuance_policy (company_id, id),
    FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_019' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_019');
