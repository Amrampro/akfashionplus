-- AK Fashion Plus | Gestion commerciale - bloc 1
-- PHPMyAdmin : sauvegarder la base, suspendre les ecritures, selectionner
-- la base existante et importer ce fichier SEUL. Ne pas rejouer database.sql.
-- Le DDL MySQL/MariaDB est auto-valide. Les creations sont rejouables ;
-- la reprise des stocks et le journal de version sont valides ensemble.
-- Les fichiers prives restent hors du repertoire public /uploads.
SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS schema_migrations (
    version VARCHAR(100) PRIMARY KEY,
    applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS commercial_role_permissions (
    role VARCHAR(32) NOT NULL,
    permission VARCHAR(64) NOT NULL,
    PRIMARY KEY (role, permission)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS suppliers (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(190) NOT NULL,
    tax_number VARCHAR(50) NULL,
    country_code CHAR(2) NOT NULL,
    address VARCHAR(255) NULL,
    postal_code VARCHAR(24) NULL,
    city VARCHAR(100) NULL,
    email VARCHAR(190) NULL,
    phone VARCHAR(50) NULL,
    archived_at DATETIME NULL,
    created_by BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (created_by) REFERENCES users(id),
    UNIQUE KEY uq_supplier_tax (country_code, tax_number),
    INDEX idx_supplier_list (archived_at, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Une facture peut contenir plusieurs variantes. Les montants HT et la TVA
-- sont conserves separement ; les prix de vente restent dans le catalogue.
CREATE TABLE IF NOT EXISTS purchase_invoices (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    supplier_id BIGINT UNSIGNED NOT NULL,
    invoice_number VARCHAR(120) NOT NULL,
    invoice_date DATE NOT NULL,
    supplier_name VARCHAR(190) NOT NULL,
    supplier_tax_number VARCHAR(50) NULL,
    status ENUM('draft','received','cancelled','reversed') NOT NULL DEFAULT 'draft',
    payment_status ENUM('unpaid','partial','paid','refunded') NOT NULL DEFAULT 'unpaid',
    payment_method VARCHAR(64) NULL,
    subtotal_eur DECIMAL(16,2) UNSIGNED NOT NULL DEFAULT 0,
    discount_eur DECIMAL(16,2) UNSIGNED NOT NULL DEFAULT 0,
    shipping_eur DECIMAL(16,2) UNSIGNED NOT NULL DEFAULT 0,
    tax_eur DECIMAL(16,2) UNSIGNED NOT NULL DEFAULT 0,
    -- MariaDB : soustraction signee independante de NO_UNSIGNED_SUBTRACTION.
    total_eur DECIMAL(16,2) AS (
        CAST(subtotal_eur + shipping_eur + tax_eur AS DECIMAL(18,2))
        - CAST(discount_eur AS DECIMAL(16,2))
    ) STORED,
    notes TEXT NULL,
    created_by BIGINT UNSIGNED NOT NULL,
    received_by BIGINT UNSIGNED NULL,
    received_at DATETIME NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (supplier_id) REFERENCES suppliers(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    FOREIGN KEY (received_by) REFERENCES users(id),
    UNIQUE KEY uq_purchase_invoice (supplier_id, invoice_number),
    INDEX idx_purchase_period (invoice_date, status),
    CHECK (discount_eur <= subtotal_eur + shipping_eur),
    CHECK (status NOT IN ('received','reversed') OR (received_by IS NOT NULL AND received_at IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_invoice_items (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    invoice_id BIGINT UNSIGNED NOT NULL,
    line_number INT UNSIGNED NOT NULL,
    product_variant_id BIGINT UNSIGNED NOT NULL,
    sku VARCHAR(100) NOT NULL,
    product_name VARCHAR(255) NOT NULL,
    quantity INT UNSIGNED NOT NULL,
    unit_price_eur DECIMAL(14,4) UNSIGNED NOT NULL,
    tax_rate DECIMAL(5,2) UNSIGNED NOT NULL DEFAULT 0,
    tax_eur DECIMAL(16,2) UNSIGNED NOT NULL DEFAULT 0,
    FOREIGN KEY (invoice_id) REFERENCES purchase_invoices(id),
    FOREIGN KEY (product_variant_id) REFERENCES product_variants(id),
    UNIQUE KEY uq_purchase_line (invoice_id, line_number),
    UNIQUE KEY uq_line_variant (id, product_variant_id),
    CHECK (line_number > 0 AND quantity > 0 AND tax_rate <= 100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Les frais deja imputes aux factures ne sont pas ressaisis comme depenses.
CREATE TABLE IF NOT EXISTS expenses (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    supplier_id BIGINT UNSIGNED NULL,
    expense_date DATE NOT NULL,
    category VARCHAR(100) NOT NULL,
    description VARCHAR(255) NOT NULL,
    reference VARCHAR(120) NULL,
    amount_excl_tax_eur DECIMAL(16,2) UNSIGNED NOT NULL,
    tax_eur DECIMAL(16,2) UNSIGNED NOT NULL DEFAULT 0,
    payment_method VARCHAR(64) NULL,
    status ENUM('draft','posted','cancelled') NOT NULL DEFAULT 'draft',
    created_by BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (supplier_id) REFERENCES suppliers(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    INDEX idx_expense_period (expense_date, category),
    CHECK (amount_excl_tax_eur > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Les variations physiques gardent le journal inventory_movements existant.
-- Un comptage ne modifie pas le stock : l'ecart doit etre justifie et valide.
CREATE TABLE IF NOT EXISTS inventory_counts (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    count_reference VARCHAR(100) NOT NULL,
    product_variant_id BIGINT UNSIGNED NOT NULL,
    expected_quantity INT UNSIGNED NOT NULL,
    counted_quantity INT UNSIGNED NOT NULL,
    counted_by BIGINT UNSIGNED NOT NULL,
    counted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (product_variant_id) REFERENCES product_variants(id),
    FOREIGN KEY (counted_by) REFERENCES users(id),
    UNIQUE KEY uq_count_variant (count_reference, product_variant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stock_adjustments (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    product_variant_id BIGINT UNSIGNED NOT NULL,
    count_id BIGINT UNSIGNED NULL UNIQUE,
    movement_id BIGINT UNSIGNED NULL UNIQUE,
    reversal_of BIGINT UNSIGNED NULL UNIQUE,
    quantity_change INT NOT NULL,
    reason VARCHAR(100) NOT NULL,
    notes TEXT NULL,
    status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
    created_by BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_by BIGINT UNSIGNED NULL,
    reviewed_at DATETIME NULL,
    FOREIGN KEY (product_variant_id) REFERENCES product_variants(id),
    FOREIGN KEY (count_id) REFERENCES inventory_counts(id),
    FOREIGN KEY (movement_id) REFERENCES inventory_movements(id),
    FOREIGN KEY (reversal_of) REFERENCES stock_adjustments(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    FOREIGN KEY (reviewed_by) REFERENCES users(id),
    INDEX idx_adjustment_status (status, created_at),
    CHECK (quantity_change <> 0 AND CHAR_LENGTH(TRIM(reason)) > 0),
    CHECK (status <> 'approved' OR (movement_id IS NOT NULL AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Une ligne recue ne peut alimenter qu'un lot. NULL signifie cout inconnu,
-- jamais un achat gratuit. Le stock reserve fait partie du stock physique.
CREATE TABLE IF NOT EXISTS stock_lots (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    product_variant_id BIGINT UNSIGNED NOT NULL,
    source ENUM('opening','purchase','adjustment') NOT NULL,
    purchase_item_id BIGINT UNSIGNED NULL UNIQUE,
    adjustment_id BIGINT UNSIGNED NULL UNIQUE,
    movement_id BIGINT UNSIGNED NULL UNIQUE,
    received_at DATETIME NOT NULL,
    initial_quantity INT UNSIGNED NOT NULL,
    remaining_quantity INT UNSIGNED NOT NULL,
    opening_reserved_quantity INT UNSIGNED NULL,
    unit_cost_eur DECIMAL(14,4) UNSIGNED NULL,
    opening_variant_id BIGINT UNSIGNED AS (IF(source = 'opening', product_variant_id, NULL)) STORED,
    FOREIGN KEY (product_variant_id) REFERENCES product_variants(id),
    FOREIGN KEY (purchase_item_id, product_variant_id) REFERENCES purchase_invoice_items(id, product_variant_id),
    FOREIGN KEY (adjustment_id) REFERENCES stock_adjustments(id),
    FOREIGN KEY (movement_id) REFERENCES inventory_movements(id),
    UNIQUE KEY uq_opening_variant (opening_variant_id),
    INDEX idx_lot_fifo (product_variant_id, received_at, id),
    CHECK (initial_quantity > 0 AND remaining_quantity <= initial_quantity),
    CHECK (
        (source = 'opening' AND purchase_item_id IS NULL AND adjustment_id IS NULL AND movement_id IS NULL)
        OR (source = 'purchase' AND purchase_item_id IS NOT NULL AND adjustment_id IS NULL AND unit_cost_eur IS NOT NULL AND movement_id IS NOT NULL)
        OR (source = 'adjustment' AND adjustment_id IS NOT NULL AND purchase_item_id IS NULL AND movement_id IS NOT NULL)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Une seule reservation par ligne de commande. Les commandes historiques
-- ne sont pas rejouees : leurs statuts ne prouvent pas les sorties physiques.
CREATE TABLE IF NOT EXISTS stock_reservations (
    order_item_id BIGINT UNSIGNED PRIMARY KEY,
    quantity INT UNSIGNED NOT NULL,
    status ENUM('reserved','released','fulfilled') NOT NULL DEFAULT 'reserved',
    expires_at DATETIME NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    closed_at DATETIME NULL,
    movement_id BIGINT UNSIGNED NULL UNIQUE,
    FOREIGN KEY (order_item_id) REFERENCES order_items(id),
    FOREIGN KEY (movement_id) REFERENCES inventory_movements(id),
    INDEX idx_reservation_expiry (status, expires_at),
    CHECK (quantity > 0),
    CHECK ((status = 'reserved' AND closed_at IS NULL) OR (status <> 'reserved' AND closed_at IS NOT NULL)),
    CHECK ((status = 'fulfilled' AND movement_id IS NOT NULL) OR (status <> 'fulfilled' AND movement_id IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Le cout au moment de la sortie est fige, meme en cas de reapprovisionnement.
CREATE TABLE IF NOT EXISTS sale_cost_allocations (
    order_item_id BIGINT UNSIGNED NOT NULL,
    lot_id BIGINT UNSIGNED NOT NULL,
    quantity INT UNSIGNED NOT NULL,
    returned_quantity INT UNSIGNED NOT NULL DEFAULT 0,
    unit_cost_eur DECIMAL(14,4) UNSIGNED NULL,
    allocated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (order_item_id, lot_id),
    FOREIGN KEY (order_item_id) REFERENCES order_items(id),
    FOREIGN KEY (lot_id) REFERENCES stock_lots(id),
    CHECK (quantity > 0 AND returned_quantity <= quantity)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS commercial_documents (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    invoice_id BIGINT UNSIGNED NULL,
    expense_id BIGINT UNSIGNED NULL,
    adjustment_id BIGINT UNSIGNED NULL,
    lot_id BIGINT UNSIGNED NULL,
    document_type ENUM('invoice','payment','evidence','credit_note') NOT NULL,
    storage_key VARCHAR(255) NOT NULL UNIQUE,
    original_name VARCHAR(255) NOT NULL,
    mime_type VARCHAR(100) NOT NULL,
    sha256 CHAR(64) NOT NULL,
    uploaded_by BIGINT UNSIGNED NOT NULL,
    uploaded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (invoice_id) REFERENCES purchase_invoices(id),
    FOREIGN KEY (expense_id) REFERENCES expenses(id),
    FOREIGN KEY (adjustment_id) REFERENCES stock_adjustments(id),
    FOREIGN KEY (lot_id) REFERENCES stock_lots(id),
    FOREIGN KEY (uploaded_by) REFERENCES users(id),
    CHECK ((invoice_id IS NOT NULL) + (expense_id IS NOT NULL) + (adjustment_id IS NOT NULL) + (lot_id IS NOT NULL) = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Reprise unique : ni mise a jour de product_variants ni entree fictive.
-- Les prochains blocs reutiliseront audit_logs pour les actions des agents.
START TRANSACTION;
SET @akf_version = 'commercial_001';
INSERT INTO commercial_role_permissions (role, permission)
SELECT 'admin', rights_list.permission
FROM (
    SELECT 'suppliers.manage' AS permission
    UNION ALL SELECT 'purchases.manage'
    UNION ALL SELECT 'stock.read'
    UNION ALL SELECT 'stock.adjust'
    UNION ALL SELECT 'expenses.manage'
    UNION ALL SELECT 'finance.read'
    UNION ALL SELECT 'finance.export'
) AS rights_list
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = @akf_version);

INSERT INTO stock_lots (
    product_variant_id, source, received_at, initial_quantity,
    remaining_quantity, opening_reserved_quantity, unit_cost_eur
)
SELECT id, 'opening', CURRENT_TIMESTAMP, stock_quantity,
       stock_quantity, reserved_quantity, NULL
FROM product_variants
WHERE stock_quantity > 0
  AND NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = @akf_version);

INSERT INTO schema_migrations (version)
SELECT @akf_version FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = @akf_version);
COMMIT;

-- Bloc 3 : fichiers prives, hors du catalogue web. Leur enregistrement,
-- la reception et le journal utilisent la meme transaction InnoDB.
CREATE TABLE IF NOT EXISTS commercial_document_files (
    document_id BIGINT UNSIGNED PRIMARY KEY,
    content MEDIUMBLOB NOT NULL,
    FOREIGN KEY (document_id) REFERENCES commercial_documents(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS purchase_returns (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    invoice_id BIGINT UNSIGNED NOT NULL,
    sequence_number INT UNSIGNED NOT NULL,
    reason VARCHAR(500) NOT NULL,
    credit_eur DECIMAL(16,2) UNSIGNED NOT NULL,
    document_id BIGINT UNSIGNED NULL,
    created_by BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_purchase_return (invoice_id, sequence_number),
    FOREIGN KEY (invoice_id) REFERENCES purchase_invoices(id),
    FOREIGN KEY (document_id) REFERENCES commercial_documents(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_return_items (
    return_id BIGINT UNSIGNED NOT NULL,
    purchase_item_id BIGINT UNSIGNED NOT NULL,
    quantity INT UNSIGNED NOT NULL,
    movement_id BIGINT UNSIGNED NOT NULL UNIQUE,
    PRIMARY KEY (return_id, purchase_item_id),
    FOREIGN KEY (return_id) REFERENCES purchase_returns(id),
    FOREIGN KEY (purchase_item_id) REFERENCES purchase_invoice_items(id),
    FOREIGN KEY (movement_id) REFERENCES inventory_movements(id),
    CHECK (quantity > 0)
) ENGINE=InnoDB;

INSERT INTO schema_migrations (version)
SELECT 'commercial_003' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_003');

-- Bloc 4 : seules les variantes avec seuil personnalise ont une ligne.
-- Ne pas modifier les quantites existantes ni recreer les lots d'ouverture.
CREATE TABLE IF NOT EXISTS inventory_thresholds (
    product_variant_id BIGINT UNSIGNED PRIMARY KEY,
    low_stock_threshold INT UNSIGNED NOT NULL,
    updated_by BIGINT UNSIGNED NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (product_variant_id) REFERENCES product_variants(id) ON DELETE CASCADE,
    FOREIGN KEY (updated_by) REFERENCES users(id)
) ENGINE=InnoDB;

INSERT INTO schema_migrations (version)
SELECT 'commercial_004' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_004');

-- Bloc 6 : conserver les lots exacts touches par chaque correction.
-- Une contre-ecriture restaure les memes lots, sans inventer un prix d'achat.
CREATE TABLE IF NOT EXISTS stock_adjustment_lots (
    adjustment_id BIGINT UNSIGNED NOT NULL,
    lot_id BIGINT UNSIGNED NOT NULL,
    quantity_change INT NOT NULL,
    unit_cost_eur DECIMAL(14,4) UNSIGNED NULL,
    PRIMARY KEY (adjustment_id, lot_id),
    FOREIGN KEY (adjustment_id) REFERENCES stock_adjustments(id),
    FOREIGN KEY (lot_id) REFERENCES stock_lots(id),
    CHECK (quantity_change <> 0)
) ENGINE=InnoDB;

INSERT INTO schema_migrations (version)
SELECT 'commercial_006' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_006');

-- Bloc 7 : depenses hors stock. Les factures d'achat gardent leurs propres frais.
-- Les cles actives sont liberees a l'annulation, sans effacer le justificatif.
CREATE TABLE IF NOT EXISTS expense_tracking (
    expense_id BIGINT UNSIGNED PRIMARY KEY,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    supplier_name VARCHAR(190) NULL,
    supplier_tax_number VARCHAR(50) NULL,
    active_reference VARCHAR(150) NULL UNIQUE,
    active_proof_hash CHAR(64) NULL UNIQUE,
    posted_by BIGINT UNSIGNED NULL,
    posted_at DATETIME NULL,
    cancelled_by BIGINT UNSIGNED NULL,
    cancelled_at DATETIME NULL,
    cancellation_reason VARCHAR(500) NULL,
    FOREIGN KEY (expense_id) REFERENCES expenses(id),
    FOREIGN KEY (posted_by) REFERENCES users(id),
    FOREIGN KEY (cancelled_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

START TRANSACTION;
INSERT INTO expense_tracking (expense_id, supplier_name, supplier_tax_number)
SELECT e.id, s.name, s.tax_number
FROM expenses e LEFT JOIN suppliers s ON s.id=e.supplier_id
LEFT JOIN expense_tracking t ON t.expense_id=e.id
WHERE t.expense_id IS NULL;

INSERT INTO schema_migrations (version)
SELECT 'commercial_007' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_007');
COMMIT;

-- Moloni ON : connexion en lecture seule. La cle reste sur le serveur.
-- Une entreprise sans ligne est en pause, y compris apres un changement d'ID.
CREATE TABLE IF NOT EXISTS moloni_connections (
    company_id INT UNSIGNED PRIMARY KEY,
    enabled TINYINT(1) NOT NULL DEFAULT 0,
    updated_by BIGINT UNSIGNED NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS moloni_connection_checks (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    company_name VARCHAR(255) NULL,
    result VARCHAR(32) NOT NULL,
    checked_by BIGINT UNSIGNED NULL,
    checked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_moloni_checks (company_id, id),
    FOREIGN KEY (company_id) REFERENCES moloni_connections(company_id),
    FOREIGN KEY (checked_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

START TRANSACTION;
INSERT INTO commercial_role_permissions (role, permission)
SELECT 'admin', 'moloni.manage' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_008')
  AND NOT EXISTS (SELECT 1 FROM commercial_role_permissions
                  WHERE role = 'admin' AND permission = 'moloni.manage');

INSERT INTO schema_migrations (version)
SELECT 'commercial_008' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_008');
COMMIT;

-- Moloni ON : referentiel lu chez Moloni et brouillon local, sans emission.
CREATE TABLE IF NOT EXISTS moloni_fiscal_settings (
    company_id INT UNSIGNED PRIMARY KEY,
    revision INT UNSIGNED NOT NULL,
    catalog JSON NOT NULL,
    draft JSON NOT NULL,
    synced_at DATETIME NOT NULL,
    saved_at DATETIME NULL,
    updated_by BIGINT UNSIGNED NULL,
    FOREIGN KEY (company_id) REFERENCES moloni_connections(company_id),
    FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_009' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_009');

-- Moloni ON : facturation du payeur, distincte du lieu de livraison.
-- Ne pas deduire les coordonnees fiscales des anciennes commandes.
CREATE TABLE IF NOT EXISTS customer_billing (
    user_id BIGINT UNSIGNED PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    country CHAR(2) NOT NULL,
    vat VARCHAR(30) NULL,
    address VARCHAR(180) NOT NULL,
    city VARCHAR(80) NOT NULL,
    zip_code VARCHAR(20) NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS order_billing (
    order_id BIGINT UNSIGNED PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    country CHAR(2) NOT NULL,
    vat VARCHAR(30) NULL,
    address VARCHAR(180) NOT NULL,
    city VARCHAR(80) NOT NULL,
    zip_code VARCHAR(20) NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Une fiche Moloni par variante vendable, ou par client et par entreprise.
CREATE TABLE IF NOT EXISTS moloni_entity_links (
    company_id INT UNSIGNED NOT NULL,
    kind ENUM('variant','customer') NOT NULL,
    local_id BIGINT UNSIGNED NOT NULL,
    remote_id INT UNSIGNED NOT NULL,
    synced_at DATETIME NOT NULL,
    synced_by BIGINT UNSIGNED NULL,
    PRIMARY KEY (company_id,kind,local_id),
    UNIQUE KEY uq_moloni_remote (company_id,kind,remote_id),
    FOREIGN KEY (company_id) REFERENCES moloni_connections(company_id),
    FOREIGN KEY (synced_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

INSERT INTO schema_migrations (version)
SELECT 'commercial_010' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_010');

-- Moloni ON : une demande par nouvelle commande payee, sans reprise historique.
-- Ne pas reinitialiser la phase apres une perte de reponse de Moloni.
CREATE TABLE IF NOT EXISTS moloni_order_invoices (
    order_id BIGINT UNSIGNED PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    reference VARCHAR(55) NOT NULL,
    mode ENUM('draft','issue') NOT NULL,
    fiscal_revision INT UNSIGNED NOT NULL,
    phase ENUM('pending','creating','finalizing','draft','issued') NOT NULL DEFAULT 'pending',
    document_id INT UNSIGNED NULL,
    document_number VARCHAR(160) NULL,
    request_hash CHAR(64) NULL,
    attempts INT UNSIGNED NOT NULL DEFAULT 0,
    next_attempt_at DATETIME NULL,
    last_error VARCHAR(64) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_moloni_invoice_reference (company_id,reference),
    UNIQUE KEY uq_moloni_invoice_document (company_id,document_id),
    INDEX idx_moloni_due (company_id,mode,next_attempt_at),
    FOREIGN KEY (order_id) REFERENCES orders(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_011' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_011');

-- Moloni ON : fournisseurs et factures d'achat. Garder les anciens indices ENUM.
ALTER TABLE moloni_entity_links
    MODIFY COLUMN kind ENUM('variant','customer','supplier') NOT NULL;

-- Reserver avant l'appel distant : une reponse perdue ne permet pas de recreer la facture.
CREATE TABLE IF NOT EXISTS moloni_purchase_links (
    company_id INT UNSIGNED NOT NULL,
    invoice_id BIGINT UNSIGNED NOT NULL,
    document_id INT UNSIGNED NULL,
    document_set_id INT UNSIGNED NOT NULL,
    expiration_date DATE NOT NULL,
    exemption_code VARCHAR(64) NULL,
    request_hash CHAR(64) NOT NULL,
    requested_by BIGINT UNSIGNED NULL,
    requested_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    synced_at DATETIME NULL,
    PRIMARY KEY (company_id,invoice_id),
    UNIQUE KEY uq_moloni_purchase_doc (company_id,document_id),
    FOREIGN KEY (company_id) REFERENCES moloni_connections(company_id),
    FOREIGN KEY (invoice_id) REFERENCES purchase_invoices(id),
    FOREIGN KEY (requested_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

INSERT INTO schema_migrations (version)
SELECT 'commercial_012' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_012');

-- Moloni ON : remboursements confirmes et avoirs clients.
-- Plusieurs evenements Stripe peuvent concerner le meme remboursement.
CREATE TABLE IF NOT EXISTS stripe_payment_refunds (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    stripe_refund_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    stripe_intent_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    payment_id BIGINT UNSIGNED NULL,
    amount_eur DECIMAL(12,2) UNSIGNED NOT NULL,
    failed_at DATETIME NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (payment_id) REFERENCES payments(id),
    INDEX idx_refund_intent (stripe_intent_id,payment_id),
    INDEX idx_refund_payment (payment_id,failed_at)
) ENGINE=InnoDB;

-- Une seule tentative de creation par remboursement, meme si la reponse se perd.
CREATE TABLE IF NOT EXISTS moloni_credit_notes (
    refund_id BIGINT UNSIGNED PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    order_id BIGINT UNSIGNED NOT NULL,
    source_document_id INT UNSIGNED NOT NULL,
    document_id INT UNSIGNED NULL,
    document_set_id INT UNSIGNED NOT NULL,
    quantities JSON NOT NULL,
    request_hash CHAR(64) NOT NULL,
    requested_by BIGINT UNSIGNED NULL,
    requested_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    synced_at DATETIME NULL,
    UNIQUE KEY uq_moloni_credit (company_id,document_id),
    INDEX idx_credit_source (company_id,order_id),
    FOREIGN KEY (order_id) REFERENCES orders(id),
    FOREIGN KEY (refund_id) REFERENCES stripe_payment_refunds(id),
    FOREIGN KEY (requested_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

INSERT INTO schema_migrations (version)
SELECT 'commercial_013' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_013');

-- Moloni ON : journal administratif. Aucune cle, URL, reponse brute ou donnee de facturation.
CREATE TABLE IF NOT EXISTS moloni_activity (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    company_id INT UNSIGNED NOT NULL,
    kind ENUM('FR','FF','NC','customer','variant','supplier') NOT NULL,
    local_id BIGINT UNSIGNED NOT NULL,
    remote_id INT UNSIGNED NULL,
    action ENUM('sync','retry','check','pdf') NOT NULL,
    document_state ENUM('draft','issued','void') NULL,
    document_number VARCHAR(160) NULL,
    error_code VARCHAR(64) NULL,
    actor_id BIGINT UNSIGNED NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_moloni_timeline (company_id,id),
    INDEX idx_moloni_resource (company_id,kind,local_id,remote_id,id),
    FOREIGN KEY (company_id) REFERENCES moloni_connections(company_id),
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version)
SELECT 'commercial_014' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'commercial_014');
