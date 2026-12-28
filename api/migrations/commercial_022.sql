-- Only an explicit allocation links a recorded refund to a rental deposit.
-- No inference from amounts or old free-text references.
CREATE TABLE IF NOT EXISTS moloni_deposit_refunds (
    entry_id BIGINT UNSIGNED PRIMARY KEY,
    refund_id BIGINT UNSIGNED NOT NULL,
    INDEX idx_deposit_refund (refund_id),
    FOREIGN KEY (entry_id) REFERENCES moloni_rental_entries(id),
    FOREIGN KEY (refund_id) REFERENCES stripe_payment_refunds(id)
) ENGINE=InnoDB;

INSERT INTO schema_migrations (version)
SELECT 'commercial_022' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='commercial_022');
