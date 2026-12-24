import { createHash, createHmac } from "node:crypto";
import { db } from "../config/database.js";
import { moloniRequest } from "./moloni.service.js";
import { withMoloniConnection } from "./moloniEntities.service.js";
import {
  checkDocumentSeries,
  InvoiceProblem,
} from "./moloniReceipt.service.js";
import { fiscalSettings } from "./moloniFiscal.service.js";
import { invoiceConfig } from "./moloniInvoices.service.js";
import { cardState, cents } from "./moloniOperations.service.js";
import {taxReviews} from "../models/moloniOperations.model.js";

const writable = () =>
  process.env.MOLONI_CREDIT_WRITES_ENABLED === "true" &&
  invoiceConfig().mode !== "off";
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
function check(value, code = "special.conflict") {
  if (!value) throw Object.assign(new Error(code), { moloniResult: code });
}

// These are financial events, not additional sales. Never expose a voucher code.
const lists = {
  refunds: `SELECT r.id,o.order_number AS reference,r.amount_eur AS amount,
    j.document_number AS invoice,c.document_id AS creditId,
    CASE WHEN r.failed_at IS NOT NULL THEN 'failed'
      WHEN c.document_id IS NOT NULL THEN 'linked'
      WHEN j.phase IS NULL OR j.phase<>'issued' THEN 'noInvoice'
      WHEN c.refund_id IS NOT NULL THEN 'pending' ELSE 'confirmed' END AS state
    FROM stripe_payment_refunds r JOIN payments p ON p.id=r.payment_id
    JOIN orders o ON o.id=p.order_id
    LEFT JOIN moloni_order_invoices j ON j.order_id=o.id AND j.company_id=?
    LEFT JOIN moloni_credit_notes c ON c.refund_id=r.id AND c.company_id=j.company_id
    WHERE p.purpose='order' ORDER BY r.id DESC`,
  review: `SELECT o.id,o.order_number AS reference,o.total_eur AS amount,j.document_number AS invoice,
    CASE WHEN o.payment_status IN ('partially_refunded','refunded') THEN 'unverified'
      WHEN o.status='cancelled' THEN 'cancelled' ELSE 'returned' END AS state
    FROM orders o LEFT JOIN moloni_order_invoices j ON j.order_id=o.id AND j.company_id=?
    WHERE o.payment_status IN ('paid','refunded','partially_refunded') AND
      (o.payment_status<>'paid' OR o.status='cancelled' OR EXISTS (
        SELECT 1 FROM order_items i JOIN sale_cost_allocations a ON a.order_item_id=i.id
        WHERE i.order_id=o.id AND a.returned_quantity>0))
      AND NOT EXISTS (SELECT 1 FROM stripe_payment_refunds r JOIN payments p ON p.id=r.payment_id
        WHERE p.order_id=o.id AND r.failed_at IS NULL)
    ORDER BY o.updated_at DESC,o.id DESC`,
  cards: `SELECT p.id,p.payment_reference AS reference,p.amount_eur AS amount,p.status,
    g.status AS cardStatus,g.initial_balance_eur AS initial,g.current_balance_eur AS balance,
    g.reserved_balance_eur AS reserved, UNIX_TIMESTAMP(g.expires_at)*1000 AS expiresAt,
    (g.status='expired' OR g.expires_at<=NOW()) AS expired,
    EXISTS (SELECT 1 FROM stripe_payment_refunds r WHERE r.payment_id=p.id AND r.failed_at IS NULL) AS refunded
    FROM payments p JOIN gift_cards g ON g.id=p.gift_card_id
    WHERE p.purpose='gift_card_purchase' AND p.status IN ('succeeded','refunded')
    ORDER BY p.id DESC`,
  rentals: `SELECT i.id,o.order_number AS reference,i.product_name AS name,j.document_number AS invoice,
    i.line_total_eur-i.rental_deposit_eur AS amount,i.rental_deposit_eur AS deposit,i.rental_days AS days,
    i.quantity,i.rental_status AS rentalStatus
    FROM order_items i JOIN orders o ON o.id=i.order_id
    LEFT JOIN moloni_order_invoices j ON j.order_id=o.id AND j.company_id=?
    WHERE i.item_type='rental' AND o.payment_status IN ('paid','partially_refunded','refunded')
    ORDER BY i.id DESC`,
  gifts: `SELECT g.id,o.order_number AS reference,i.product_name AS name,j.document_number AS invoice,
    g.amount_eur AS amount,g.payout_amount_aoa AS payout,g.status AS giftStatus
    FROM company_resales g JOIN order_items i ON i.id=g.order_item_id JOIN orders o ON o.id=i.order_id
    LEFT JOIN moloni_order_invoices j ON j.order_id=o.id AND j.company_id=?
    WHERE o.payment_status IN ('paid','partially_refunded','refunded')
    ORDER BY g.id DESC`,
};
export async function listSpecial(companyId, kind, page, target = null) {
  if (
    !Object.hasOwn(lists, kind) ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100000
  )
    return null;
  const [rows] = await db.execute(
    target
      ? "SELECT * FROM (" + lists.refunds + ") singleRefund WHERE id=?"
      : lists[kind] + " LIMIT 13 OFFSET " + (page - 1) * 12,
    target ? [companyId, target] : kind === "cards" ? [] : [companyId],
  );
  const items = rows.slice(0, 12);
  if (kind === "cards") {
    const reviews=await taxReviews(db,companyId,"voucher",items.map(item=>item.id));
    for (const card of items) {
      card.review=reviews.get(card.id);
      card.state = cardState({
        ...card, balance: cents(card.balance), amount: cents(card.amount), initial: cents(card.initial),
      });
    }
  }
  return {
    companyId,
    items,
    more: rows.length > 12,
    writeEnabled: writable(),
  };
}

async function remote(op, query, variables, signal) {
  const result = await moloniRequest(op, query, variables, signal);
  check(!result.result, result.result);
  return result;
}

const creditFields = `companyId documentId ourReference customerId documentSetId status nullified totalValue
  relatedWith {relatedDocument{documentId} value}
  products { productId relatedDocumentProduct {documentProductId} qty price movedStock discount
    exemptionReason taxes{taxId value} }`;

async function findCredit(companyId, reference, signal) {
  const { data, pagination } = await remote(
    "creditNotes",
    `query CreditsAK($id:Int!,$reference:String!){
    creditNotes(companyId:$id,options:{search:{field:ourReference,value:$reference},pagination:{page:1,qty:20}}){
      errors{field msg} data{${creditFields}} options{pagination{count}}
    }}`,
    { id: companyId, reference },
    signal,
  );
  check(Array.isArray(data) && data.length === pagination?.count);
  const hits = data.filter((d) => d.ourReference === reference);
  check(hits.length <= 1);
  return hits[0];
}

async function localRefund(c, companyId, id) {
  const [[r]] = await c.execute(
    `SELECT r.id,r.amount_eur AS amount,j.order_id,j.document_id AS sourceId,j.reference,
      o.total_eur AS total,o.refunded_total_eur AS refunded,o.order_number AS orderNumber
      FROM stripe_payment_refunds r JOIN payments p ON p.id=r.payment_id
      JOIN orders o ON o.id=p.order_id JOIN moloni_order_invoices j ON j.order_id=o.id
      WHERE j.company_id=? AND j.phase='issued' AND r.id=? AND r.failed_at IS NULL
      AND p.method='stripe' AND p.purpose='order' AND p.status IN ('succeeded','refunded')
      AND o.payment_status IN ('refunded','partially_refunded')`,
    [companyId, id],
  );
  check(
    r && r.amount > 0 && r.refunded >= r.amount && r.total >= r.refunded,
    "special.noInvoice",
  );
  return r;
}

const parse = (value) =>
  typeof value === "string" ? JSON.parse(value) : value;
async function buildPlan(c, companyId, id, signal) {
  const r = await localRefund(c, companyId, id);
  const [history] = await c.execute(
    `SELECT n.*,r.amount_eur,r.failed_at FROM moloni_credit_notes n
    JOIN stripe_payment_refunds r ON r.id=n.refund_id WHERE n.order_id=? AND n.company_id=? ORDER BY n.refund_id`,
    [r.order_id, companyId],
  );
  const pending = history.find((h) => h.refund_id === id);
  check(!pending?.document_id, "fiscal.stale");
  const previous = history.filter((h) => h !== pending);
  check(
    previous.every(
      (h) =>
        h.document_id && !h.failed_at && h.source_document_id === r.sourceId,
    ),
  );
  check(
    previous.reduce((sum, h) => sum + cents(h.amount_eur), cents(r.amount)) <=
      cents(r.refunded),
  );
  const settings = await fiscalSettings(companyId, c);
  const series =
    pending?.document_set_id || Number(settings.draft["series.NC"]);
  check(
    pending ||
      (settings.savedAt &&
        settings.revision === invoiceConfig().revision &&
        settings.catalog?.series.NC?.some((s) => s.id === series && s.active)),
    "special.series",
  );
  try {
    await checkDocumentSeries(companyId, series, "creditNote", signal);
  } catch (e) {
    if (e instanceof InvoiceProblem)
      check(false, e.message === "series" ? "special.series" : e.message);
    throw e;
  }
  const { data: doc } = await remote(
    "invoiceReceipt",
    `query CreditSourceAK($companyId:Int!,$id:Int!){
    invoiceReceipt(companyId:$companyId,documentId:$id){
      errors{field msg} data{companyId documentId status nullified customerId ourReference totalValue
        relatedIn{mainDocument{documentId} relatedDocument{documentId}}
        products{documentProductId productId name ordering qty price discount exemptionReason taxes{taxId value}}}
    }}`,
    { companyId, id: r.sourceId },
    signal,
  );
  check(
    doc.companyId === companyId &&
      doc.documentId === r.sourceId &&
      doc.status === 1 &&
      doc.nullified === false &&
      doc.customerId > 0 &&
      doc.ourReference === r.reference &&
      cents(doc.totalValue) === cents(r.total) &&
      doc.products?.length,
  );
  const reference = "AK-NC-" + r.sourceId + "-" + id;
  const found = await findCredit(companyId, reference, signal);
  if (pending && !found) check(false, "special.uncertain");
  check(!!found === !!pending);
  // Never offset an invoice with an unaccounted external correction.
  const known = new Set(previous.map((h) => h.document_id));
  if (found) known.add(found.documentId);
  for (const link of doc.relatedIn ?? []) {
    const other = [link.mainDocument, link.relatedDocument].find(
      (d) => d?.documentId && d.documentId !== doc.documentId,
    );
    check(known.has(other?.documentId));
  }
  const lines = doc.products
    .sort((a, b) => a.ordering - b.ordering)
    .map((p, k) => {
      check(
        p.documentProductId > 0 &&
          p.productId > 0 &&
          p.ordering === k + 1 &&
          p.discount === 0 &&
          Number.isInteger(p.qty) &&
          p.qty > 0 &&
          Number.isFinite(p.price) &&
          p.price >= 0,
      );
      const tax = p.taxes?.[0];
      check(
        tax
          ? p.taxes.length === 1 &&
              tax.taxId > 0 &&
              tax.value > 0 &&
              !p.exemptionReason
          : !!p.exemptionReason,
      );
      const unit = cents(p.price * (1 + (tax?.value ?? 0) / 100));
      const remaining =
        p.qty - previous.reduce((s, h) => s + parse(h.quantities)[k], 0);
      check(Number.isSafeInteger(remaining) && remaining >= 0);
      return { p, unit, remaining };
    });
  check(
    lines.reduce((sum, l) => sum + l.unit * l.p.qty, 0) === cents(r.total),
    "special.amount",
  );
  // A Moloni draft may have been edited after linking. Do not rely solely on
  // the quantities reserved locally when preparing a subsequent partial credit.
  for (const note of previous) {
    const prior = {
      companyId,
      reference: "AK-NC-" + r.sourceId + "-" + note.refund_id,
      series: note.document_set_id,
      customerId: doc.customerId,
      r: { ...r, amount: note.amount_eur },
      lines: lines.map((line) => ({ ...line, remaining: line.p.qty })),
    };
    const original = creditData(prior, parse(note.quantities));
    check(digest(original) === note.request_hash);
    const result = await remote(
      "creditNote",
      `query PreviousCreditAK($id:Int!,$documentId:Int!){
        creditNote(companyId:$id,documentId:$documentId){
          errors{field msg} data{${creditFields}}
        }}`,
      { id: companyId, documentId: note.document_id },
      signal,
    );
    check(result.data.documentId === note.document_id);
    verify(result.data, prior, original, true);
  }
  return {
    companyId,
    r,
    reference,
    series,
    customerId: doc.customerId,
    lines,
    pending,
    found,
  };
}

function creditData(plan, quantities) {
  const { lines, r, series, customerId, reference } = plan;
  check(
    Array.isArray(quantities) &&
      quantities.length === lines.length &&
      quantities.every(
        (q, i) => Number.isSafeInteger(q) && q >= 0 && q <= lines[i].remaining,
      ),
    "special.amount",
  );
  check(
    lines.reduce((s, l, k) => s + l.unit * quantities[k], 0) ===
      cents(r.amount),
    "special.amount",
  );
  const products = [];
  lines.forEach(({ p }, k) => {
    if (!quantities[k]) return;
    products.push({
      productId: p.productId,
      relatedDocumentId: r.sourceId,
      relatedDocumentProductId: p.documentProductId,
      qty: quantities[k],
      ordering: products.length + 1,
      movedStock: false,
      price: p.price,
      discount: 0,
      ...(p.exemptionReason
        ? { exemptionReason: p.exemptionReason, taxes: [] }
        : {
            taxes: [
              {
                taxId: p.taxes[0].taxId,
                value: p.taxes[0].value,
                ordering: 1,
                cumulative: false,
              },
            ],
          }),
    });
  });
  return {
    documentSetId: series,
    customerId,
    ourReference: reference,
    status: 0,
    notes: "Reembolso Stripe · " + r.orderNumber,
    relatedWith: [{ relatedDocumentId: r.sourceId, value: r.amount }],
    products,
  };
}

function verify(doc, plan, data, alreadyLinked = false) {
  const { companyId, reference, customerId, series, r } = plan;
  check(
    doc?.documentId > 0 &&
      doc.companyId === companyId &&
      doc.ourReference === reference &&
      doc.customerId === customerId &&
      doc.documentSetId === series &&
      doc.nullified === false &&
      (doc.status === 0 || (alreadyLinked && doc.status === 1)) &&
      cents(doc.totalValue) === cents(r.amount) &&
      doc.relatedWith?.length === 1 &&
      doc.relatedWith[0].relatedDocument?.documentId === r.sourceId &&
      cents(doc.relatedWith[0].value) === cents(r.amount) &&
      doc.products?.length === data.products.length,
  );
  for (const line of data.products) {
    const p = doc.products.find(
      (item) =>
        item.relatedDocumentProduct?.documentProductId ===
        line.relatedDocumentProductId,
    );
    check(
      p &&
        p.productId === line.productId &&
        p.qty === line.qty &&
        p.movedStock === false &&
        p.discount === 0 &&
        Math.abs(p.price - line.price) < 0.000001 &&
        (line.exemptionReason
          ? p.exemptionReason === line.exemptionReason && !p.taxes?.length
          : !p.exemptionReason &&
            p.taxes?.length === 1 &&
            p.taxes[0].taxId === line.taxes[0].taxId &&
            p.taxes[0].value === line.taxes[0].value),
    );
  }
}

export function creditOperation(companyId, actor, input, write) {
  return withMoloniConnection(companyId, write, async (c, signal) => {
    check(!write || writable(), "sync.readOnly");
    const plan = await buildPlan(c, companyId, input.id, signal);
    const { r, series, lines, pending, found, reference, customerId } = plan;
    const signature = createHmac("sha256", process.env.JWT_SECRET)
      .update(
        JSON.stringify([
          "credit",
          actor,
          companyId,
          r,
          series,
          customerId,
          lines,
          found?.documentId,
        ]),
      )
      .digest("hex");
    const quantities = pending ? parse(pending.quantities) : input.quantities;
    if (!write) {
      if (found) verify(found, plan, creditData(plan, quantities));
      return {
        data: {
          signature,
          reference,
          amount: r.amount,
          recover: !!pending,
          lines: lines.map(({ p, unit, remaining }, k) => ({
            name: p.name,
            price: unit / 100,
            max: remaining,
            selected: quantities?.[k] ?? (r.amount === r.total ? remaining : 0),
          })),
        },
      };
    }
    check(signature === input.signature, "fiscal.stale");
    const data = creditData(plan, quantities);
    const hash = digest(data);
    let doc = found;
    const [[state]] = await c.execute(
      "SELECT enabled FROM moloni_connections WHERE company_id=?",
      [companyId],
    );
    check(state?.enabled && writable(), "paused");
    check(
      digest(await localRefund(c, companyId, r.id)) === digest(r),
      "fiscal.stale",
    );
    if (pending) {
      check(
        pending.request_hash === hash &&
          pending.source_document_id === r.sourceId,
      );
    } else {
      // The durable reservation survives a lost HTTP response. Retries only reconcile.
      await c.execute(
        `INSERT INTO moloni_credit_notes
        (refund_id,company_id,order_id,source_document_id,document_set_id,quantities,request_hash,requested_by)
        VALUES(?,?,?,?,?,?,?,?)`,
        [
          r.id,
          companyId,
          r.order_id,
          r.sourceId,
          series,
          JSON.stringify(quantities),
          hash,
          actor,
        ],
      );
      try {
        const result = await remote(
          "creditNoteCreate",
          `mutation DraftCreditAK($id:Int!,$data:CreditNoteInsert!){
          creditNoteCreate(companyId:$id,data:$data){errors{field msg} data{${creditFields}}}
        }`,
          { id: companyId, data: { ...data, date: new Date().toISOString() } },
          signal,
        );
        doc = result.data;
      } catch {
        return { result: "special.uncertain" };
      }
    }
    verify(doc, plan, data);
    const [linked] = await c.execute(
      "UPDATE moloni_credit_notes SET document_id=?,synced_at=NOW() WHERE refund_id=? AND company_id=? AND document_id IS NULL",
      [doc.documentId, r.id, companyId],
    );
    check(linked.affectedRows === 1);
    return { data: { documentId: doc.documentId } };
  });
}
