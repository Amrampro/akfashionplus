import { db } from "../config/database.js";
import { moloniRequest } from "./moloni.service.js";
import { receiptTotal } from "../models/moloniDecisions.model.js";

const types = { FR: "invoiceReceipt", FF: "supplierInvoice", NC: "creditNote" };
export const documentType = (kind) =>
  Object.hasOwn(types, kind) ? types[kind] : null;

// Recording an action must never turn a completed remote write into a retry.
export async function recordActivity(
  {
    companyId,
    kind,
    id,
    action,
    actor = null,
    remoteId = null,
    state = null,
    number = null,
    error = null,
  },
  connection = db,
) {
  try {
    await connection.execute(
      `INSERT INTO moloni_activity
       (company_id,kind,local_id,action,actor_id,remote_id,document_state,document_number,error_code)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [companyId, kind, id, action, actor, remoteId, state, number, error],
    );
  } catch {
    console.error("Moloni activity unavailable", kind, action);
  }
}

const sources = {
  FR: `SELECT 'FR' kind, j.order_id id, o.order_number label, j.reference referenceCode,
    j.document_id remoteId, j.document_number number, ${receiptTotal} amount, j.created_at createdAt,
    j.phase phase, j.mode mode, j.last_error lastError, j.attempts attempts,
    UNIX_TIMESTAMP(j.next_attempt_at)*1000 retryAt, NULL seriesId, NULL partyId, NULL sourceId
    FROM moloni_order_invoices j JOIN orders o ON o.id=j.order_id WHERE j.company_id=?`,
  FF: `SELECT 'FF' kind, j.invoice_id id, i.invoice_number label, CONCAT('AK-P-',j.invoice_id) referenceCode,
    j.document_id remoteId,NULL number,i.total_eur amount,j.requested_at createdAt,
    IF(j.document_id IS NULL,'unconfirmed','draft') phase,NULL mode,NULL lastError,0 attempts,
    NULL retryAt, j.document_set_id seriesId, e.remote_id partyId, NULL sourceId
    FROM moloni_purchase_links j JOIN purchase_invoices i ON i.id=j.invoice_id
    LEFT JOIN moloni_entity_links e ON e.company_id=j.company_id AND e.kind='supplier' AND e.local_id=i.supplier_id
    WHERE j.company_id=?`,
  NC: `SELECT 'NC' kind, j.refund_id id, o.order_number label, CONCAT('AK-NC-',j.source_document_id,'-',j.refund_id) referenceCode,
    j.document_id remoteId,NULL number,r.amount_eur amount,j.requested_at createdAt,
    IF(j.document_id IS NULL,'unconfirmed','draft') phase,NULL mode,IF(r.failed_at IS NULL,NULL,'special.failed') lastError,0 attempts,
    NULL retryAt, j.document_set_id seriesId, NULL partyId, j.source_document_id sourceId
    FROM moloni_credit_notes j JOIN stripe_payment_refunds r ON r.id=j.refund_id
    JOIN orders o ON o.id=j.order_id WHERE j.company_id=?`,
};

export async function adminDocument(companyId, kind, id) {
  const [rows] = await db.execute(
    "SELECT * FROM (" + sources[kind] + ") d WHERE d.id=?",
    [companyId, id],
  );
  return rows[0];
}

export async function purchaseAccess(role) {
  const [[row]] = await db.execute(
    "SELECT COUNT(*) AS n FROM commercial_role_permissions WHERE role=? AND permission IN ('suppliers.manage','purchases.manage')",
    [role],
  );
  return row.n === 2;
}

export async function adminOverview(companyId, filters, purchases) {
  const {
    view = "documents",
    kind = "",
    state = "",
    search = "",
    month = "",
    page = "1",
  } = filters;
  const history = view === "history";
  const kinds = history
    ? [...Object.keys(types), "supplier", "customer", "variant"]
    : Object.keys(types);
  const states = history
    ? ["ok", "blocked"]
    : ["pending", "blocked", "draft", "issued", "void"];
  if (
    Object.keys(filters).some(
      (k) => !["view", "kind", "state", "search", "month", "page"].includes(k),
    ) ||
    ![view, kind, state, search, month, page].every(
      (v) => typeof v === "string",
    ) ||
    !["documents", "history"].includes(view) ||
    (kind && !kinds.includes(kind)) ||
    (state && !states.includes(state)) ||
    search.length > 100 ||
    (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) ||
    !/^\d{1,5}$/.test(page) ||
    Number(page) < 1
  )
    return null;
  const allowed = kinds.filter(
    (k) => purchases || !["FF", "supplier"].includes(k),
  );
  const selected = allowed.filter((k) => !kind || k === kind);
  if (!selected.length) return { denied: true };
  const params = [];
  let sql;
  if (history) {
    sql = `SELECT a.id,a.kind,a.local_id localId,a.remote_id remoteId,a.action,a.actor_id actorId,
       a.document_number number,a.error_code reason, a.document_state phase,
       IF(a.error_code IS NULL,'ok','blocked') state, a.created_at createdAt,
       COALESCE(o.order_number,i.invoice_number,co.order_number,CONCAT('#',a.local_id)) label,
       CASE a.kind
         WHEN 'FR' THEN CONCAT('AK-',o.order_number)
         WHEN 'FF' THEN CONCAT('AK-P-',a.local_id)
         WHEN 'NC' THEN CONCAT('AK-NC-',c.source_document_id,'-',a.local_id)
         WHEN 'supplier' THEN CONCAT('AK-S-',a.local_id)
         WHEN 'customer' THEN CONCAT('AK-C-',a.local_id)
         WHEN 'variant' THEN CONCAT('AK-V-',a.local_id)
       END referenceCode
       FROM moloni_activity a
       LEFT JOIN orders o ON a.kind='FR' AND a.local_id=o.id
       LEFT JOIN purchase_invoices i ON a.kind='FF' AND a.local_id=i.id
       LEFT JOIN stripe_payment_refunds r ON a.kind='NC' AND a.local_id=r.id
       LEFT JOIN moloni_credit_notes c ON c.refund_id=r.id AND c.company_id=a.company_id
       LEFT JOIN payments p ON p.id=r.payment_id LEFT JOIN orders co ON co.id=p.order_id
       WHERE a.company_id=? AND a.kind IN (${selected.map(() => "?").join(",")})`;
    params.push(companyId, ...selected);
  } else {
    // Use the last remote observation only for the exact document originally linked.
    const union = selected.map((k) => sources[k]).join(" UNION ALL ");
    sql = `SELECT d.kind,d.id,d.label,d.referenceCode,d.remoteId,d.amount,d.createdAt,d.phase,d.mode,
      d.attempts,d.retryAt,COALESCE(a.document_number,d.number) number,
      UNIX_TIMESTAMP(a.created_at)*1000 checkedAt,
      COALESCE(d.lastError,a.error_code,IF(d.phase='unconfirmed','invoice.uncertain',NULL)) reason,
      CASE WHEN d.phase='unconfirmed' OR (d.lastError IS NOT NULL AND d.retryAt IS NULL) THEN 'blocked'
        WHEN d.phase IN ('creating','finalizing','pending') THEN 'pending'
        WHEN a.document_state IN ('void','draft') THEN a.document_state
        WHEN a.error_code IS NOT NULL THEN 'blocked'
        ELSE COALESCE(a.document_state,d.phase) END state
      FROM (${union}) d
      LEFT JOIN moloni_activity a ON a.id=(
        SELECT h.id FROM moloni_activity h WHERE h.company_id=? AND h.kind=d.kind
        AND h.local_id=d.id AND h.remote_id=d.remoteId AND h.action IN ('check','pdf')
        ORDER BY h.id DESC LIMIT 1)`;
    params.push(...selected.map(() => companyId), companyId);
  }
  let base = " FROM (" + sql + ") rowsAK WHERE 1=1";
  if (month) {
    base += " AND createdAt>=? AND createdAt<DATE_ADD(?,INTERVAL 1 MONTH)";
    params.push(month + "-01", month + "-01");
  }
  const term = search.trim();
  if (term) {
    base +=
      " AND (LOCATE(?,label) OR LOCATE(?,referenceCode) OR LOCATE(?,number) OR remoteId = ?)";
    params.push(term, term, term, /^\d+$/.test(term) ? term : "0");
  }
  const [totals] = await db.execute(
    "SELECT state, COUNT(*) n" + base + " GROUP BY state",
    params,
  );
  const counts = { all: 0 };
  for (const row of totals) {
    counts[row.state] = row.n;
    counts.all += row.n;
  }
  const size = 12;
  const pages = Math.max(1, Math.ceil((counts[state || "all"] || 0) / size));
  const current = Math.min(Number(page), pages);
  if (state) {
    base += " AND state=?";
    params.push(state);
  }
  const [items] = await db.execute(
    "SELECT rowsAK.*,UNIX_TIMESTAMP(createdAt)*1000 AS timeMs" +
      base +
      ` ORDER BY createdAt DESC,id DESC,kind LIMIT ${size} OFFSET ${(current - 1) * size}`,
    params,
  );
  return { companyId, purchases, counts, items, page: current, pages };
}

const extraFields = {
  FR: "",
  FF: "yourReference supplier{supplierId}",
  NC: "relatedWith{relatedDocument{documentId} value}",
};
export async function inspectDocument(companyId, local, signal) {
  const op = documentType(local.kind);
  const result = await moloniRequest(
    op,
    `query DocumentAK($companyId:Int!,$id:Int!){
    ${op}(companyId:$companyId,documentId:$id){errors{field msg} data{
      companyId documentId ourReference documentSetId documentSetName number status nullified totalValue
      ${extraFields[local.kind]}
    }}}`,
    { companyId, id: local.remoteId },
    signal,
  );
  if (result.result) return { error: result.result };
  const d = result.data;
  if (
    d.companyId !== companyId ||
    d.documentId !== local.remoteId ||
    d.ourReference !== local.referenceCode ||
    (local.seriesId && d.documentSetId !== local.seriesId) ||
    ![0, 1].includes(d.status) ||
    typeof d.nullified !== "boolean" ||
    (local.kind === "FF" &&
      (!local.partyId ||
        d.supplier?.supplierId !== local.partyId ||
        d.yourReference !== local.label)) ||
    (local.kind === "NC" &&
      (d.relatedWith?.length !== 1 ||
        d.relatedWith[0].relatedDocument?.documentId !== local.sourceId ||
        d.relatedWith[0].value !== local.amount))
  )
    return { error: "invoice.documentMismatch" };
  if (d.totalValue !== local.amount) return { error: "invoice.totalMismatch" };
  if (d.nullified) return { state: "void" };
  if (d.status === 0)
    return local.phase === "issued"
      ? { error: "invoice.documentMismatch" }
      : { state: "draft" };
  if (
    !Number.isSafeInteger(d.number) ||
    d.number <= 0 ||
    typeof d.documentSetName !== "string" ||
    !d.documentSetName.trim() ||
    d.documentSetName.length > 130 ||
    d.documentSetName.includes("apik:")
  )
    return { error: "invoice.documentMismatch" };
  const number = local.kind + " " + d.documentSetName + "/" + d.number;
  if (local.number && local.number !== number)
    return { error: "invoice.documentMismatch" };
  return { state: "issued", number };
}
