-- One decision per source. A voucher cannot be both VFM and VFU.
-- No historical backfill and no changes to existing orders or approvals.
CREATE TABLE IF NOT EXISTS moloni_operation_documents (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  source_kind ENUM('guarantee','voucher','supplement','expiry') NOT NULL,
  source_id BIGINT UNSIGNED NOT NULL,
  treatment ENUM('guarantee','VFM','VFU','supplement','expiry') NOT NULL,
  document_type ENUM('record','FR','FT') NOT NULL,
  reference VARCHAR(100) NOT NULL,
  fiscal_revision INT UNSIGNED NOT NULL,
  proposal_id BIGINT UNSIGNED NOT NULL,
  review_id BIGINT UNSIGNED NULL,
  amount_cents BIGINT UNSIGNED NOT NULL,
  event_ms BIGINT UNSIGNED NOT NULL,
  request_hash CHAR(64) NOT NULL,
  evidence VARCHAR(160) NOT NULL,
  recorded_by BIGINT UNSIGNED NOT NULL,
  recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  phase ENUM('recorded','pending','creating','finalizing','issued') NOT NULL,
  document_id BIGINT UNSIGNED NULL,
  document_number VARCHAR(120) NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NULL,
  last_error VARCHAR(100) NULL,
  UNIQUE KEY uq_operation_source (company_id,source_kind,source_id),
  UNIQUE KEY uq_operation_reference (company_id,reference),
  UNIQUE KEY uq_operation_document (company_id,document_id),
  INDEX idx_operation_due (company_id,next_attempt_at),
  FOREIGN KEY (recorded_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_023' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='commercial_023');
