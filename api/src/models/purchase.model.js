import { attachDocument } from "../services/commercialDocuments.service.js";
import { query, transaction } from "../config/database.js";
import { writeAudit } from "../services/audit.service.js";
import {
  calculate,
  check,
  decimal,
  integer,
  payment,
  text,
} from "../services/purchase.service.js";

export function listInvoices() {
  return query(`SELECT i.id, i.invoice_number, DATE_FORMAT(i.invoice_date,'%Y-%m-%d') invoice_date,
      i.supplier_name, i.status, i.payment_status, i.total_eur,
      COALESCE(r.credit,0) credit_eur
    FROM purchase_invoices i
    LEFT JOIN (SELECT invoice_id,SUM(credit_eur) credit FROM purchase_returns GROUP BY invoice_id) r ON i.id=r.invoice_id
    ORDER BY i.invoice_date DESC,i.id DESC`);
}

const variantSelect = `SELECT v.id,v.sku,v.size,v.color_name,v.stock_quantity,v.reserved_quantity,
    p.name_fr,p.name_en,p.name_pt
    FROM product_variants v JOIN products p ON p.id=v.product_id
    WHERE v.status='active' AND p.status<>'archived'`;

export async function options() {
  const suppliers = await query(
    "SELECT id,name,tax_number FROM suppliers WHERE archived_at IS NULL ORDER BY name,id",
  );
  const variants = await query(variantSelect + " ORDER BY p.name_pt,v.sku");
  return { suppliers, variants };
}

async function header(connection, id, lock = false) {
  const [[row]] = await connection.execute(
    `SELECT i.*,DATE_FORMAT(i.invoice_date,'%Y-%m-%d') AS invoice_day
    FROM purchase_invoices i WHERE id=?` + (lock ? " FOR UPDATE" : ""),
    [id],
  );
  check(row, "missing", 404);
  row.invoice_date = row.invoice_day;
  return row;
}

export function detail(id) {
  return transaction(async (c) => {
    const row = await header(c, id);
    const [items] = await c.execute(
      `SELECT i.*,l.unit_cost_eur,
      COALESCE((SELECT SUM(quantity) FROM purchase_return_items WHERE purchase_item_id=i.id),0) returned
      FROM purchase_invoice_items i LEFT JOIN stock_lots l ON l.purchase_item_id=i.id
      WHERE i.invoice_id=? ORDER BY line_number`,
      [id],
    );
    const [documents] = await c.execute(
      "SELECT id,original_name,document_type FROM commercial_documents WHERE invoice_id=? ORDER BY id",
      [id],
    );
    const [returns] = await c.execute(
      "SELECT id,reason,credit_eur,created_at FROM purchase_returns WHERE invoice_id=? ORDER BY id",
      [id],
    );
    const [lines] = await c.execute(
      `SELECT ri.return_id,ri.quantity,i.sku
      FROM purchase_return_items ri JOIN purchase_invoice_items i ON i.id=ri.purchase_item_id WHERE i.invoice_id=?`,
      [id],
    );
    for (const ret of returns)
      ret.lines = lines.filter((line) => line.return_id === ret.id);
    return { ...row, items, documents, returns };
  });
}

async function movement(c, variant, delta, ref, id, actor, notes) {
  const before = variant.stock_quantity;
  const after = before + delta;
  check(
    after <= 4294967295 && after >= variant.reserved_quantity,
    "stock",
    409,
  );
  await c.execute("UPDATE product_variants SET stock_quantity=? WHERE id=?", [
    after,
    variant.id,
  ]);
  const [result] = await c.execute(
    `INSERT INTO inventory_movements
    (product_variant_id,movement_type,quantity_change,quantity_before,quantity_after,reference_type,reference_id,created_by,notes)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      variant.id,
      delta > 0 ? "stock_in" : "adjustment",
      delta,
      before,
      after,
      ref,
      id,
      actor.userId,
      notes,
    ],
  );
  variant.stock_quantity = after;
  return result.insertId;
}

async function audit(c, actor, id, action, oldData, newData) {
  await writeAudit(
    {
      ...actor,
      entityType: "purchase_invoice",
      entityId: id,
      action: "purchase." + action,
      oldData,
      newData,
    },
    c,
  );
}

export async function save(id, data, files, actor) {
  const { items, header: values } = calculate(data);
  const receive = data.action === "receive";
  check(receive || data.action === "draft");
  return transaction(async (c) => {
    const before = id ? await header(c, id, true) : null;
    if (before) {
      check(before.status === "draft", "locked", 409);
      const [[first]] = await c.execute(
        "SELECT id FROM purchase_invoice_items WHERE invoice_id=? ORDER BY line_number LIMIT 1",
        [id],
      );
      check(first?.id === data.revision, "stale", 409);
    }
    const [[supplier]] = await c.execute(
      "SELECT name,tax_number FROM suppliers WHERE id=? AND archived_at IS NULL FOR UPDATE",
      [values.supplier_id],
    );
    check(supplier, "inactive");
    const [[expense]] = await c.execute(
      "SELECT id FROM expenses WHERE supplier_id=? AND reference=? AND status<>'cancelled' LIMIT 1",
      [values.supplier_id, values.invoice_number],
    );
    check(!expense, "expenseConflict", 409);
    values.supplier_name = supplier.name;
    values.supplier_tax_number = supplier.tax_number;

    if (id) {
      await c.query("UPDATE purchase_invoices SET ? WHERE id=?", [values, id]);
      await c.execute("DELETE FROM purchase_invoice_items WHERE invoice_id=?", [
        id,
      ]);
    } else {
      const [created] = await c.query("INSERT INTO purchase_invoices SET ?", [
        { ...values, created_by: actor.userId },
      ]);
      id = created.insertId;
    }
    for (const type of ["invoice", "payment"]) {
      if (!files[type]) continue;
      await c.execute(
        "DELETE FROM commercial_documents WHERE invoice_id=? AND document_type=?",
        [id, type],
      );
      await attachDocument(c, "invoice", id, type, files[type], actor.userId);
    }
    if (receive) {
      const [[proof]] = await c.execute(
        `SELECT d.id FROM commercial_documents d
        JOIN commercial_document_files f ON f.document_id=d.id
        WHERE invoice_id=? AND document_type='invoice'`,
        [id],
      );
      check(proof, "proof");
    }

    // Lock in stable order. Several invoice lines may refer to the same SKU.
    const [variants] = await c.query(
      variantSelect + " AND v.id IN (?) ORDER BY v.id FOR UPDATE",
      [items.map((i) => i.variantId)],
    );
    for (const [index, line] of items.entries()) {
      const variant = variants.find((v) => v.id === line.variantId);
      check(variant, "inactive");
      const [item] = await c.execute(
        `INSERT INTO purchase_invoice_items
        (invoice_id,line_number,product_variant_id,sku,product_name,quantity,unit_price_eur,tax_rate,tax_eur)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        [
          id,
          index + 1,
          variant.id,
          variant.sku,
          variant.name_pt || variant.name_fr,
          line.quantity,
          line.price / 10000,
          line.rate / 100,
          line.tax / 100,
        ],
      );
      if (receive) {
        const movementId = await movement(
          c,
          variant,
          line.quantity,
          "purchase_invoice",
          id,
          actor,
          values.invoice_number,
        );
        await c.execute(
          `INSERT INTO stock_lots (product_variant_id,source,purchase_item_id,movement_id,
          received_at,initial_quantity,remaining_quantity,unit_cost_eur)
          VALUES (?,'purchase',?,?,CURRENT_TIMESTAMP,?,?,?)`,
          [
            variant.id,
            item.insertId,
            movementId,
            line.quantity,
            line.quantity,
            line.cost,
          ],
        );
      }
    }
    if (receive)
      await c.execute(
        "UPDATE purchase_invoices SET status='received',received_by=?,received_at=CURRENT_TIMESTAMP WHERE id=?",
        [actor.userId, id],
      );
    await audit(c, actor, id, data.action, before, { ...values, items });
    return { id };
  });
}

export function change(id, action, data, files, actor) {
  return transaction(async (c) => {
    const before = await header(c, id, true);
    if (action === "cancel") {
      check(before.status === "draft", "locked", 409);
      const reason = text(data.reason, 500, true);
      await c.execute(
        "UPDATE purchase_invoices SET status='cancelled' WHERE id=?",
        [id],
      );
      await audit(c, actor, id, action, before, { reason });
    } else if (action === "payment") {
      check(before.status === "received", "locked", 409);
      const values = payment(data);
      await c.query("UPDATE purchase_invoices SET ? WHERE id=?", [values, id]);
      await attachDocument(
        c,
        "invoice",
        id,
        "payment",
        files.payment,
        actor.userId,
      );
      await audit(c, actor, id, action, before, values);
    } else {
      check(action === "return" && before.status === "received", "locked", 409);
      await returnItems(c, before, data, files, actor);
    }
    return { id };
  });
}

async function returnItems(c, invoice, data, files, actor) {
  const id = invoice.id;
  const reason = text(data.reason, 500, true);
  const credit = decimal(data.credit_eur);
  const [[prev]] = await c.execute(
    "SELECT COUNT(*) n,COALESCE(SUM(credit_eur),0) credit FROM purchase_returns WHERE invoice_id=?",
    [id],
  );
  check(prev.n === data.revision, "stale", 409);
  const balance = decimal(invoice.total_eur) - decimal(prev.credit);
  check(credit <= balance, "overCredit");
  check(
    Array.isArray(data.items) &&
      data.items.length > 0 &&
      data.items.length <= 100,
  );
  const requested = new Map(
    data.items.map((item) => [
      integer(item?.id),
      integer(item.quantity, 1000000),
    ]),
  );
  check(requested.size === data.items.length);
  const [lines] = await c.execute(
    `SELECT i.id,i.product_variant_id,l.id lot,l.remaining_quantity
    FROM purchase_invoice_items i JOIN stock_lots l ON l.purchase_item_id=i.id
    WHERE invoice_id=? ORDER BY i.product_variant_id,i.id FOR UPDATE`,
    [id],
  );
  check(
    lines.length &&
      [...requested.keys()].every((key) => lines.some((l) => l.id === key)),
  );
  const [variants] = await c.query(
    "SELECT id,stock_quantity,reserved_quantity FROM product_variants WHERE id IN (?) ORDER BY id FOR UPDATE",
    [lines.map((l) => l.product_variant_id)],
  );
  const documentId = await attachDocument(
    c,
    "invoice",
    id,
    "credit_note",
    files.credit_note,
    actor.userId,
  );
  const [ret] = await c.execute(
    `INSERT INTO purchase_returns
    (invoice_id,sequence_number,reason,credit_eur,document_id,created_by) VALUES(?,?,?,?,?,?)`,
    [id, prev.n + 1, reason, credit / 100, documentId, actor.userId],
  );
  for (const line of lines) {
    const qty = requested.get(line.id);
    if (!qty) continue;
    check(qty <= line.remaining_quantity, "stock", 409);
    const variant = variants.find((v) => v.id === line.product_variant_id);
    const movementId = await movement(
      c,
      variant,
      -qty,
      "purchase_return",
      ret.insertId,
      actor,
      reason,
    );
    await c.execute(
      "UPDATE stock_lots SET remaining_quantity=remaining_quantity-? WHERE id=?",
      [qty, line.lot],
    );
    await c.execute(
      "INSERT INTO purchase_return_items(return_id,purchase_item_id,quantity,movement_id) VALUES(?,?,?,?)",
      [ret.insertId, line.id, qty, movementId],
    );
  }
  const [[totals]] = await c.execute(
    `SELECT
    (SELECT SUM(quantity) FROM purchase_invoice_items WHERE invoice_id=?) bought,
    (SELECT SUM(ri.quantity) FROM purchase_return_items ri JOIN purchase_returns r ON r.id=ri.return_id WHERE r.invoice_id=?) returned`,
    [id, id],
  );
  if (totals.bought === totals.returned && balance === credit) {
    await c.execute(
      "UPDATE purchase_invoices SET status='reversed' WHERE id=?",
      [id],
    );
  }
  await audit(
    c,
    actor,
    id,
    "return",
    { status: invoice.status },
    {
      returnId: ret.insertId,
      reason,
      credit_eur: credit / 100,
      items: data.items,
    },
  );
}
