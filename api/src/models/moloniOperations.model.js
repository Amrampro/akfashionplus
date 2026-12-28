import { db, transaction } from "../config/database.js";
import { withInvoiceLock } from "../services/moloniIssuance.service.js";
import { operationControls } from "../services/moloniOperationControls.service.js";
import { saleMarginEvidence } from "./openingLot.model.js";
import { depositRefunds } from "./depositRefunds.model.js";
import { taxReviews } from "./moloniReviews.model.js";
import { voucherAccounts } from "./moloniVouchers.model.js";
import { decisions } from "./moloniDecisions.model.js";
import {
  depositLedger,
  mainland,
  operations,
  prepareOperation,
  rentalAccount,
  rentalTiming,
  validDraft,
  validEntry,
  validRates,
  reasons,
  eligibleReason,
} from "../services/moloniOperations.service.js";

// A review is tied to one immutable transaction, never to the product or country alone.
export async function proposeTreatment(companyId, actor, data) {
  const { subject, target, treatment, reason, evidence, version, revision } =
    data;
  if (
    !Number.isSafeInteger(target) ||
    target < 1 ||
    !["item", "voucher"].includes(subject) ||
    typeof reason !== "string" ||
    reason.trim().length < 3 ||
    reason.length > 500 ||
    typeof evidence !== "string" ||
    evidence.trim().length < 2 ||
    evidence.length > 160 ||
    typeof treatment !== "string"
  )
    return false;
  // Destination alone does not establish an export from Portugal.
  const exportPrefix = treatment === "M05" ? "PT · exportação comprovada: " : "";
  if (exportPrefix && (data.exportConfirmed !== true || exportPrefix.length + reason.length > 500))
    return false;
  async function record(c) {
    const [[settings]] = await c.execute(
      "SELECT revision FROM moloni_fiscal_settings WHERE company_id=? FOR UPDATE",
      [companyId],
    );
    if (!settings || settings.revision !== revision) return false;
    const latest = (await taxReviews(c, companyId, subject, [target])).get(
      target,
    );
    if ((latest?.id ?? 0) !== version) return false;
    let destination = null;
    if (subject === "item") {
      const [[item]] = await c.execute(
        `SELECT i.id,i.item_type AS type,i.condition_type AS \`condition\`,i.is_gift AS gift,
          ${country} AS country,${fulfillment} AS fulfillment,${billing} AS vatProvided
        FROM order_items i JOIN orders o ON o.id=i.order_id ${reviewBranch}
        WHERE i.id=? AND o.payment_status='paid' AND o.status<>'cancelled'
          AND NOT EXISTS (SELECT 1 FROM moloni_order_invoices j WHERE j.order_id=o.id
            AND j.company_id=? AND j.phase<>'pending') FOR UPDATE`,
        [target, companyId],
      );
      if (!item || item.country !== data.destination) return false;
      destination = item.country;
      if (
        treatment === "M13" &&
        item.condition === "second_hand" &&
        item.type === "purchase"
      )
        item.m13 = (await saleMarginEvidence(c, [target])).has(target);
      if (!eligibleReason(treatment, item, item)) return false;
    } else {
      if (!["VFU", "VFM"].includes(treatment)) return false;
      const [[payment]] = await c.execute(
        `SELECT id,gift_card_id AS cardId FROM payments p WHERE id=? AND purpose='gift_card_purchase'
        AND status='succeeded' AND gift_card_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM stripe_payment_refunds r WHERE r.payment_id=p.id AND r.failed_at IS NULL)
        FOR UPDATE`,
        [target],
      );
      if (!payment) return false;
      const [[confirmed]] = await c.execute(
        "SELECT id FROM moloni_operation_documents WHERE company_id=? AND source_kind='voucher' AND source_id=?",
        [companyId, target]);
      if (confirmed) return false;
      const account = (await voucherAccounts(c, companyId, [payment.cardId])).get(payment.cardId);
      if (!account?.canPropose || account.issueId !== target) return false;
    }
    const [result] = await c.execute(
      `INSERT INTO moloni_tax_reviews
      (company_id,subject,subject_id,fiscal_revision,treatment,destination,evidence,reason,recorded_by)
      VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        companyId,
        subject,
        target,
        revision,
        treatment,
        destination,
        evidence.trim(),
        exportPrefix + reason.trim(),
        actor,
      ],
    );
    return {
      id: result.insertId,
      treatment,
      reason: exportPrefix + reason.trim(),
      evidence: evidence.trim(),
      destination,
      revision,
    };
  }
  // Serialize with the worker's last eligibility check and the remote creation.
  return withInvoiceLock(companyId, async (c) => {
    await c.beginTransaction();
    try {
      const result = await record(c);
      await c.commit();
      return result;
    } catch (error) {
      await c.rollback();
      throw error;
    }
  });
}

const domestic = `((o.fulfillment_type='delivery' AND o.shipping_country_code='PT')
 OR (o.fulfillment_type='pickup' AND b.country_code='PT'))`;
// A gift can store its pickup branch only on the line. Do not infer a
// destination if lines are mixed, missing their gift record or disagree.
const reviewBranch = `LEFT JOIN branches b ON b.id=IF(o.is_gift,
  (SELECT IF(COUNT(*)=COUNT(g.branch_id) AND COUNT(DISTINCT g.branch_id)=1, MAX(g.branch_id), NULL)
   FROM order_items gi LEFT JOIN order_gifts g ON g.order_item_id=gi.id WHERE gi.order_id=o.id),
  o.branch_id)`;
const fulfillment = "IF(o.is_gift,'pickup',o.fulfillment_type)";
const zip =
  "IF(o.is_gift OR o.fulfillment_type='pickup',b.postal_code,o.shipping_postal_code)";
const country =
  `CASE ${fulfillment} WHEN 'pickup' THEN b.country_code WHEN 'delivery' THEN o.shipping_country_code END`;
const billing =
  "EXISTS (SELECT 1 FROM order_billing ob WHERE ob.order_id=o.id AND TRIM(ob.vat)<>'')";
const entriesSql = `SELECT id,order_item_id AS itemId,kind,amount_cents AS amount,reference,reason,
 recorded_by AS actor,(SELECT a.refund_id FROM moloni_deposit_refunds a WHERE a.entry_id=moloni_rental_entries.id) AS refundId,
 UNIX_TIMESTAMP(recorded_at)*1000 AS recordedAt FROM moloni_rental_entries WHERE company_id=?`;

export function listOperations(companyId, page, search, depositsOnly = false) {
  return transaction(async (c) => {
    const [orders] = await c.execute(
      `SELECT o.id,o.order_number AS reference,o.status,o.payment_status AS paymentStatus,
        ${country} AS country,${fulfillment} AS fulfillment,${billing} AS vatProvided,
        EXISTS (SELECT 1 FROM moloni_order_invoices j WHERE j.order_id=o.id AND j.company_id=? AND j.phase<>'pending') AS started,
        UNIX_TIMESTAMP(o.paid_at)*1000 AS paidAt,${zip} AS postalCode,
        ROUND(o.shipping_total_eur*100) AS shipping,ROUND(o.discount_total_eur*100) AS discount,
        ROUND(o.refunded_total_eur*100) AS refunded,ROUND(o.paid_total_eur*100) AS paid,
        ROUND(o.total_eur*100) AS total,COALESCE((SELECT ROUND(SUM(p.amount_eur)*100)
          FROM payments p WHERE p.order_id=o.id AND p.purpose='order'
          AND p.method='gift_card' AND p.status='succeeded'),0) AS giftCard
       FROM orders o ${reviewBranch}
       WHERE o.payment_status IN ('paid','partially_refunded','refunded')
       ${depositsOnly ? "AND EXISTS (SELECT 1 FROM order_items ri WHERE ri.order_id=o.id AND ri.item_type='rental' AND ri.rental_deposit_eur>0)" : ""}
       ${search ? "AND LOCATE(?,o.order_number)>0" : ""}
       ORDER BY o.id DESC LIMIT 11 OFFSET ${(page - 1) * 10}`,
      search ? [companyId, search] : [companyId],
    );
    if (!orders.length) return { companyId, items: [], more: false };
    const ids = orders.slice(0, 10).map((o) => o.id);
    if (orders.some((o) => o.giftCard > 0)) {
      const [tenders] = await c.query(
        `SELECT p.order_id AS orderId,p.method,p.gift_card_id AS cardId,ROUND(p.amount_eur*100) AS amount
        FROM payments p WHERE p.order_id IN (?) AND p.purpose='order'
          AND p.status='succeeded' ORDER BY p.id`,
        [ids],
      );
      const accounts = await voucherAccounts(c, companyId, tenders.map((p) => p.cardId));
      for (const tender of tenders) {
        const order = orders.find((o) => o.id === tender.orderId);
        if (tender.method === "stripe") {
          order.stripePaid = (order.stripePaid ?? 0) + tender.amount;
          continue;
        }
        (order.cards ??= []).push({
          amount: tender.amount,
          treatment: accounts.get(tender.cardId)?.treatment ?? "review",
        });
      }
    }
    const [items] = await c.query(
      `SELECT id,order_id AS orderId,product_name AS name,item_type AS type,condition_type AS \`condition\`,
         (SELECT c.name_pt FROM products p JOIN categories c ON c.id=p.category_id WHERE p.id=i.product_id) AS category,
         (SELECT p.category_id FROM products p WHERE p.id=i.product_id) AS categoryId,
         i.is_gift AS gift, ROUND(line_total_eur*100) AS total,
         ROUND(rental_deposit_eur*100) AS deposit, rental_status AS status,
         rental_days AS days, DATEDIFF(rental_end_date,rental_start_date) AS duration,
         ROUND(rental_price_per_day_eur*100) AS daily,quantity AS qty,
         UNIX_TIMESTAMP(rental_picked_up_at)*1000 AS collectedAt,
         UNIX_TIMESTAMP(rental_returned_at)*1000 AS returnedAt
       FROM order_items i WHERE order_id IN (?) ORDER BY order_id,id`,
      [ids],
    );
    const lots = await saleMarginEvidence(
      c,
      items
        .filter((i) => i.condition === "second_hand" && i.type === "purchase")
        .map((i) => i.id),
    );
    const reviews = await taxReviews(
      c,
      companyId,
      "item",
      items.map((i) => i.id),
    );
    for (const i of items) {
      i.m13 = lots.has(i.id);
      i.cost = lots.get(i.id);
      i.review = reviews.get(i.id);
    }
    const rentals = items.filter((i) => i.type === "rental").map((i) => i.id);
    if (rentals.length) {
      const refunds = await depositRefunds(c, ids);
      for (const order of orders) order.stripe = refunds.get(order.id);
    }
    const [entries] = rentals.length
      ? await c.query(entriesSql + " AND order_item_id IN (?) ORDER BY id", [
          companyId,
          rentals,
        ])
      : [[]];
    const guarantees = await decisions(c,companyId,"guarantee",rentals);
    const [automatic] = rentals.length ? await c.query(
      `SELECT order_item_id AS itemId,amount_cents AS amount,advance_number AS reference,
        document_number AS number,phase,last_error AS error FROM moloni_rental_advances
        WHERE company_id=? AND order_item_id IN (?)`,[companyId,rentals]) : [[]];
    const settled = new Map(automatic.map(a => [a.itemId,a]));
    const evidence = entries.concat(automatic.map(a => ({...a, kind:"advance", automatic:true})));
    const supplements = await decisions(c,companyId,"supplement",entries.filter(e => e.kind === "supplement").map(e => e.id));
    for (const e of entries) if (supplements.has(e.id)) e.document = supplements.get(e.id);
    const draft = await readOperationRules(companyId, c);
    const rates = draft.stale ? [] : draft.categoryRates;
    return {
      companyId,
      more: orders.length > 10,
      items: orders.slice(0, 10).map((o) => {
        const order = prepareOperation(
          o,
          items.filter((i) => i.orderId === o.id),
          evidence,
          rates,
        );
        for (const row of order.rows) {
          if (guarantees.has(row.id)) row.guarantee = guarantees.get(row.id);
          if (row.account && settled.has(row.id)) {
            row.settlement = settled.get(row.id);
            // Manual entry versioning counts only the operator's own records.
            row.account.entries = row.account.entries.filter(e => !e.automatic);
          }
        }
        return order;
      }),
    };
  });
}

// Append-only records of events already documented outside the checkout.
// Never initiate a transfer, alter the order total or infer a refund from a return.
export async function rentalSource(c, companyId, itemId, lock = false) {
      const [[item]] = await c.execute(
        `SELECT o.user_id AS userId, o.is_gift AS orderGift,
          ROUND((i.line_total_eur-i.rental_deposit_eur)*100) AS gross,
          ROUND(i.rental_deposit_eur*100) AS deposit,i.rental_status AS status,
          UNIX_TIMESTAMP(i.rental_picked_up_at)*1000 AS collectedAt,
          UNIX_TIMESTAMP(i.rental_returned_at)*1000 AS returnedAt,
          i.order_id AS orderId,i.is_gift AS gift,o.discount_total_eur AS discount,
          ROUND(o.refunded_total_eur*100) AS refunded,
          o.paid_total_eur=o.total_eur AS settled,
          i.rental_days=DATEDIFF(i.rental_end_date,i.rental_start_date)
            AND i.rental_days>0 AND i.quantity>0 AND i.rental_price_per_day_eur>0
            AND i.rental_days*i.quantity*i.rental_price_per_day_eur+i.rental_deposit_eur=i.line_total_eur AS consistent,
          UNIX_TIMESTAMP(o.paid_at)*1000 AS paidAt,${zip} AS postalCode,
          o.payment_status AS paymentStatus,o.status AS orderStatus
         FROM order_items i JOIN orders o ON o.id=i.order_id LEFT JOIN branches b ON b.id=o.branch_id
         WHERE i.id=? AND i.item_type='rental' AND o.paid_at IS NOT NULL AND ${domestic}
           AND o.payment_status IN ('paid','partially_refunded','refunded') ${lock ? "FOR UPDATE" : ""}`,
        [itemId],
      );
      if (!item || !mainland(item)) return null;
      const [entries] = await c.execute(
        entriesSql + " AND order_item_id=?" + (lock ? " FOR UPDATE" : ""),
        [companyId, itemId],
      );
      return { item, entries };
}

export async function registerEntry(companyId, actor, data) {
  if (!validEntry(data)) return false;
  try {
    return await transaction(async (c) => {
      const source = await rentalSource(c, companyId, data.itemId, true);
      if (!source) return false;
      const { item, entries } = source;
      if (
        entries.length !== data.version ||
        !rentalAccount(item, [...entries, data], true)
      )
        return false;
      if (
        data.kind === "advance" &&
        (item.orderStatus === "cancelled" ||
          item.paymentStatus !== "paid" ||
          item.discount || item.refunded || !item.settled || !item.consistent ||
          rentalTiming(item) !== "prepaid")
      )
        return false;
      if (data.kind === "advance") {
        const [[invoice]] = await c.execute(
          "SELECT phase FROM moloni_order_invoices WHERE company_id=? AND order_id=? FOR UPDATE",
          [companyId,item.orderId]);
        if (invoice && invoice.phase !== "pending") return false;
      }
      if (data.kind !== "advance") {
        // The parent order lock serializes splits across different rental items.
        const stripe = (await depositRefunds(c, [item.orderId], true)).get(item.orderId);
        const ledger = depositLedger(item, rentalAccount(item, entries, true), stripe);
        if (!ledger.actions.includes(data.kind)) return false;
        if (data.refundId != null || ledger.refunds.length) {
          const option = ledger.refunds.find((r) => r.id === data.refundId);
          if (!option || data.amount > option.available) return false;
        }
      }
      const [saved] = await c.execute(
        `INSERT INTO moloni_rental_entries
        (company_id,order_item_id,kind,amount_cents,reference,reason,recorded_by)
        VALUES (?,?,?,?,?,?,?)`,
        [
          companyId,
          data.itemId,
          data.kind,
          data.amount,
          data.refundId ? "Stripe #" + data.refundId : data.reference.trim(),
          data.reason.trim(),
          actor,
        ],
      );
      if (data.refundId)
        await c.execute("INSERT INTO moloni_deposit_refunds (entry_id,refund_id) VALUES (?,?)",
          [saved.insertId, data.refundId]);
      return true;
    });
  } catch (e) {
    if (e.code === "ER_DUP_ENTRY") return false;
    throw e;
  }
}

export async function readOperationRules(companyId, c = db) {
  const [[state]] = await c.execute(
    `SELECT revision,catalog,draft,saved_at AS savedAt FROM moloni_fiscal_settings WHERE company_id=?`,
    [companyId],
  );
  const [[row]] = await c.execute(
    `SELECT id,fiscal_revision AS revision,rules,category_rates AS categoryRates FROM moloni_operation_drafts WHERE company_id=? ORDER BY id DESC LIMIT 1`,
    [companyId],
  );
  const [categories] = await c.execute(
    "SELECT id,name_pt AS name FROM categories ORDER BY name_pt,id",
  );
  const [destinations] = await c.execute(
    "SELECT country_code AS country FROM delivery_countries ORDER BY country_code",
  );
  const decode = (v) => (typeof v === "string" ? JSON.parse(v) : v);
  const catalog = decode(state?.catalog);
  const proposal = {
    companyId,
    revision: state?.revision ?? 0,
    version: row?.id ?? 0,
    stale: !!row && row.revision !== state?.revision,
    operations,
    rules: decode(row?.rules) ?? {},
    categories,
    countries: destinations.map((d) => d.country),
    categoryRates: decode(row?.categoryRates) ?? [],
    reasons: Object.entries(reasons).map(([code, [group, law]]) => ({
      code,
      group,
      law,
      available:
        catalog?.zone === "PT" &&
        !!catalog.exemptions?.some((v) => v.code === code),
    })),
    rates:
      catalog?.zone === "PT" ? catalog.vat.filter((v) => v.value === 23) : [],
  };
  return {
    ...proposal,
    controls: operationControls(
      { companyId, revision: state?.revision, savedAt: state?.savedAt, catalog, draft: decode(state?.draft) ?? {} },
      proposal,
    ),
  };
}

export async function saveOperationRules(companyId, actor, data) {
  if (!validDraft(data.rules)) return false;
  return transaction(async (c) => {
    const [[state]] = await c.execute(
      "SELECT revision FROM moloni_fiscal_settings WHERE company_id=? FOR UPDATE",
      [companyId],
    );
    if (!state || data.revision !== state.revision) return false;
    const previous = await readOperationRules(companyId, c);
    if (
      previous.version !== data.version ||
      !validRates(data.categoryRates, previous.categories, previous.countries)
    )
      return false;
    await c.execute(
      `INSERT INTO moloni_operation_drafts (company_id,fiscal_revision,rules,category_rates,recorded_by)
       VALUES (?,?,?,?,?)`,
      [
        companyId,
        state.revision,
        JSON.stringify(data.rules),
        JSON.stringify(data.categoryRates),
        actor,
      ],
    );
    return readOperationRules(companyId, c);
  });
}
