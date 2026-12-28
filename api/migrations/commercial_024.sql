-- One row per prepaid rental line, only after the FR is issued. No backfill.
CREATE TABLE IF NOT EXISTS moloni_rental_advances (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  order_item_id BIGINT UNSIGNED NOT NULL,
  fiscal_revision INT UNSIGNED NOT NULL,
  proposal_id BIGINT UNSIGNED NOT NULL,
  paid_ms BIGINT UNSIGNED NOT NULL,
  amount_cents BIGINT UNSIGNED NOT NULL,
  tax_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  advance_id BIGINT UNSIGNED NOT NULL,
  advance_number VARCHAR(120) NOT NULL,
  advance_hash CHAR(64) NOT NULL,
  line_order INT UNSIGNED NOT NULL,
  reference VARCHAR(100) NOT NULL,
  phase ENUM('pending','creating','finalizing','issued') NOT NULL DEFAULT 'pending',
  document_id BIGINT UNSIGNED NULL,
  document_number VARCHAR(120) NULL,
  request_hash CHAR(64) NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  last_error VARCHAR(100) NULL,
  UNIQUE KEY uq_rental_advance_item (company_id,order_item_id),
  UNIQUE KEY uq_rental_advance_line (company_id,advance_id,line_order),
  UNIQUE KEY uq_rental_final_ref (company_id,reference),
  UNIQUE KEY uq_rental_final_doc (company_id,document_id),
  INDEX idx_rental_final_due (company_id,phase,next_attempt_at),
  FOREIGN KEY (order_item_id) REFERENCES order_items(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_024' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='commercial_024');
