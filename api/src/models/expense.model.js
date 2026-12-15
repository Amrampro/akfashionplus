import { query, transaction } from "../config/database.js";
import { writeAudit } from "../services/audit.service.js";
import { attachDocument } from "../services/commercialDocuments.service.js";
import { check, decimal, integer, text } from "../services/purchase.service.js";

const categories = [
  "rent",
  "transport",
  "packaging",
  "marketing",
  "utilities",
  "maintenance",
  "services",
  "fees",
  "insurance",
  "other",
];
const methods = ["bank", "card", "cash", "other"];
const pageSize = 20;

function date(value) {
  check(
    typeof value === "string" &&
      /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value) &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 10) === value,
  );
  return value;
}

export async function options() {
  const suppliers = await query(
    "SELECT id,name,tax_number,archived_at FROM suppliers ORDER BY name,id",
  );
  return { suppliers, categories, methods };
}

export function list(filters) {
  const page = integer(filters.page ?? 1, 1000000);
  const clauses = [];
  const params = {};
  if (filters.from) {
    clauses.push("e.expense_date >= :from");
    params.from = date(filters.from);
  }
  if (filters.to) {
    clauses.push("e.expense_date <= :to");
    params.to = date(filters.to);
  }
  check(!params.from || !params.to || params.from <= params.to);
  if (filters.supplier) {
    clauses.push("e.supplier_id=:supplier");
    params.supplier = integer(filters.supplier);
  }
  for (const [key, allowed] of [
    ["category", categories],
    ["payment_method", methods],
    ["status", ["draft", "posted", "cancelled"]],
  ]) {
    if (!filters[key]) continue;
    check(allowed.includes(filters[key]));
    clauses.push("e." + key + "=:" + key);
    params[key] = filters[key];
  }
  const term = text(filters.q, 120);
  if (term) {
    clauses.push(
      "CONCAT_WS(' ',e.reference,e.description,t.supplier_name,t.supplier_tax_number,CONCAT('#',e.id)) LIKE :term",
    );
    params.term = "%" + term + "%";
  }
  const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
  const source = "FROM expenses e JOIN expense_tracking t ON t.expense_id=e.id";
  return transaction(async (c) => {
    // Totals use the entire filtered period, not the current page.
    const [[totals]] = await c.execute(
      `SELECT COUNT(*) AS records, COUNT(IF(e.status='posted',1,NULL)) AS posted,
       COALESCE(SUM(IF(e.status='posted',e.amount_excl_tax_eur,0)),0) AS net,
       COALESCE(SUM(IF(e.status='posted',e.tax_eur,0)),0) AS tax,
       COALESCE(SUM(IF(e.status='posted',e.amount_excl_tax_eur+e.tax_eur,0)),0) AS gross
       ${source} ${where}`,
      params,
    );
    const [rows] = await c.execute(
      `SELECT e.id,e.supplier_id,DATE_FORMAT(e.expense_date,'%Y-%m-%d') AS expense_date,
       e.description,e.category,e.reference,e.amount_excl_tax_eur,e.tax_eur,e.payment_method,e.status,
       e.amount_excl_tax_eur+e.tax_eur AS total_eur, t.revision,t.supplier_name,t.supplier_tax_number,
       e.created_at,t.posted_at,t.cancelled_at,t.cancellation_reason,
       CONCAT_WS(' ',creator.first_name,creator.last_name) AS creator,
       CONCAT_WS(' ',reviewer.first_name,reviewer.last_name) AS reviewer,
       CONCAT_WS(' ',canceller.first_name,canceller.last_name) AS canceller,
       d.id AS document_id,d.original_name
       ${source}
       JOIN users creator ON creator.id=e.created_by
       LEFT JOIN users reviewer ON reviewer.id=t.posted_by
       LEFT JOIN users canceller ON canceller.id=t.cancelled_by
       LEFT JOIN commercial_documents d ON d.expense_id=e.id AND d.document_type='evidence'
       ${where} ORDER BY e.expense_date DESC,e.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      params,
    );
    return { rows, totals, pages: Math.ceil(totals.records / pageSize) };
  });
}

async function lockExpense(c, id, revision) {
  const [[row]] = await c.execute(
    `SELECT e.*, t.revision FROM expenses e JOIN expense_tracking t ON t.expense_id=e.id
     WHERE e.id=? FOR UPDATE`,
    [id],
  );
  check(row, "missing", 404);
  check(row.revision === revision, "stale", 409);
  return row;
}

export function save(id, data, file, actor) {
  const posted = data.action === "post";
  check(posted || data.action === "draft");
  check(categories.includes(data.category));
  const amount = decimal(data.amount_excl_tax_eur);
  const tax = decimal(data.tax_eur ?? 0);
  const method = data.payment_method || null;
  check(
    amount > 0 && (methods.includes(method) || (!posted && method === null)),
  );
  const values = {
    expense_date: date(data.expense_date),
    supplier_id:
      data.supplier_id == null || data.supplier_id === ""
        ? null
        : integer(data.supplier_id),
    description: text(data.description, 255, true),
    reference: text(data.reference, 120),
    category: data.category,
    payment_method: method,
    amount_excl_tax_eur: amount / 100,
    tax_eur: tax / 100,
    status: posted ? "posted" : "draft",
  };
  return transaction(async (c) => {
    const before = id ? await lockExpense(c, id, data.revision) : null;
    if (before) check(before.status === "draft", "locked", 409);
    let supplier = null;
    if (values.supplier_id) {
      [[supplier]] = await c.execute(
        "SELECT name,tax_number FROM suppliers WHERE id=? AND archived_at IS NULL FOR UPDATE",
        [values.supplier_id],
      );
      check(supplier, "inactive");
      if (values.reference) {
        const [[bill]] = await c.execute(
          "SELECT id FROM purchase_invoices WHERE supplier_id=? AND invoice_number=? AND status<>'cancelled' LIMIT 1",
          [values.supplier_id, values.reference],
        );
        check(!bill, "purchaseConflict", 409);
      }
    }

    if (before) {
      await c.query("UPDATE expenses SET ? WHERE id=?", [values, id]);
    } else {
      const [result] = await c.query("INSERT INTO expenses SET ?", [
        { ...values, created_by: actor.userId },
      ]);
      id = result.insertId;
    }
    if (file) {
      await c.execute(
        "DELETE FROM commercial_documents WHERE expense_id=? AND document_type='evidence'",
        [id],
      );
      await attachDocument(c, "expense", id, "evidence", file, actor.userId);
    }
    const [[proof]] = await c.execute(
      `SELECT d.id,d.sha256 FROM commercial_documents d JOIN commercial_document_files f ON f.document_id=d.id
       WHERE d.expense_id=? AND d.document_type='evidence'`,
      [id],
    );
    check(!posted || proof, "proof");
    const tracking = {
      revision: (before?.revision ?? 0) + 1,
      supplier_name: supplier?.name ?? null,
      supplier_tax_number: supplier?.tax_number ?? null,
      active_reference:
        values.reference && values.supplier_id
          ? values.supplier_id + ":" + values.reference
          : null,
      active_proof_hash: proof?.sha256 ?? null,
      posted_by: posted ? actor.userId : null,
    };
    if (before)
      await c.query("UPDATE expense_tracking SET ? WHERE expense_id=?", [
        tracking,
        id,
      ]);
    else
      await c.query("INSERT INTO expense_tracking SET ?", [
        { expense_id: id, ...tracking },
      ]);
    if (posted)
      await c.execute(
        "UPDATE expense_tracking SET posted_at=NOW() WHERE expense_id=?",
        [id],
      );
    await writeAudit(
      {
        ...actor,
        action: "expense." + data.action,
        entityType: "expense",
        entityId: id,
        oldData: before,
        newData: { ...values, ...tracking, document_id: proof?.id ?? null },
      },
      c,
    );
    return { id, status: values.status, revision: tracking.revision };
  });
}

export function cancel(id, data, actor) {
  const reason = text(data.reason, 500, true);
  return transaction(async (c) => {
    const before = await lockExpense(c, id, data.revision);
    check(before.status !== "cancelled", "locked", 409);
    await c.execute("UPDATE expenses SET status='cancelled' WHERE id=?", [id]);
    await c.execute(
      `UPDATE expense_tracking SET cancelled_by=?,cancelled_at=NOW(),cancellation_reason=?,
        active_reference=NULL,active_proof_hash=NULL,revision=revision+1 WHERE expense_id=?`,
      [actor.userId, reason, id],
    );
    await writeAudit(
      {
        ...actor,
        action: "expense.cancel",
        entityType: "expense",
        entityId: id,
        oldData: before,
        newData: { status: "cancelled", reason },
      },
      c,
    );
    return { id, status: "cancelled" };
  });
}
