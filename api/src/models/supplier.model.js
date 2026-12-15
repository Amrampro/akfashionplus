import { query, transaction } from "../config/database.js";
import { writeAudit } from "../services/audit.service.js";

export function listSuppliers() {
  return query(
    `SELECT s.*, COALESCE(p.receipts, 0) AS receipts,
            COALESCE(p.total_eur, 0) AS total_eur, p.last_purchase
     FROM suppliers s
     LEFT JOIN (
       SELECT supplier_id, COUNT(*) AS receipts, SUM(total_eur - COALESCE(r.credit, 0)) AS total_eur,
              DATE_FORMAT(MAX(invoice_date), '%Y-%m-%d') AS last_purchase
       FROM purchase_invoices i
       LEFT JOIN (SELECT invoice_id, SUM(credit_eur) AS credit FROM purchase_returns GROUP BY invoice_id) r
         ON r.invoice_id = i.id
       WHERE status = 'received'
       GROUP BY supplier_id
     ) p ON p.supplier_id = s.id
     ORDER BY s.name, s.id`,
  );
}

// Read the invoice headers and their lines in one consistent snapshot.
export function supplierInvoices(id, page) {
  return transaction(async (connection) => {
    const [[supplier]] = await connection.execute(
      `SELECT s.id, COUNT(i.id) AS total
       FROM suppliers s LEFT JOIN purchase_invoices i ON i.supplier_id = s.id
       WHERE s.id = ? GROUP BY s.id`,
      [id],
    );
    if (!supplier) return null;
    const limit = 10;
    const pages = Math.max(1, Math.ceil(supplier.total / limit));
    const offset = (Math.min(page, pages) - 1) * limit;
    const [invoices] = await connection.query(
      `SELECT id, invoice_number, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date,
              supplier_name, supplier_tax_number, status, payment_status, subtotal_eur,
              discount_eur, shipping_eur, tax_eur, total_eur,
              (SELECT COALESCE(SUM(credit_eur),0) FROM purchase_returns r
               WHERE r.invoice_id = purchase_invoices.id) AS credit_eur
       FROM purchase_invoices WHERE supplier_id = ?
       ORDER BY invoice_date DESC, id DESC LIMIT ? OFFSET ?`,
      [id, limit, offset],
    );
    if (invoices.length) {
      const [items] = await connection.query(
        `SELECT invoice_id, product_name, sku, quantity, unit_price_eur, tax_eur
         FROM purchase_invoice_items WHERE invoice_id IN (?)
         ORDER BY invoice_id, line_number`,
        [invoices.map((row) => row.id)],
      );
      for (const invoice of invoices) {
        invoice.items = items.filter((item) => item.invoice_id === invoice.id);
      }
    }
    return { invoices, pages };
  });
}

export function saveSupplier({ id, fields, archived, userId, ip }) {
  return transaction(async (connection) => {
    let before = null;
    let action;
    if (id) {
      [[before]] = await connection.execute(
        "SELECT * FROM suppliers WHERE id = ? FOR UPDATE",
        [id],
      );
      if (!before) return null;
      if (archived !== undefined) {
        if (Boolean(before.archived_at) === archived) return before;
        await connection.execute(
          "UPDATE suppliers SET archived_at = IF(?, CURRENT_TIMESTAMP, NULL) WHERE id = ?",
          [archived, id],
        );
        action = archived ? "archive" : "restore";
      } else {
        if (before.archived_at) return { conflict: "supplierArchived" };
        await connection.query("UPDATE suppliers SET ? WHERE id = ?", [
          fields,
          id,
        ]);
        action = "update";
      }
    } else {
      const [result] = await connection.query("INSERT INTO suppliers SET ?", [
        { ...fields, created_by: userId },
      ]);
      id = result.insertId;
      action = "create";
    }

    const [[after]] = await connection.execute(
      "SELECT * FROM suppliers WHERE id = ?",
      [id],
    );
    await writeAudit(
      {
        userId,
        action: "supplier." + action,
        entityType: "supplier",
        entityId: id,
        oldData: before,
        newData: after,
        ip,
      },
      connection,
    );
    return after;
  });
}
