import {
  checkCompany,
  firstIssueDate,
  firstIssueTime,
  issueApproved,
  moloniRequest,
} from "./moloni.service.js";
import { fiscalSettings } from "./moloniFiscal.service.js";
import { mainland, rentalTiming, splitShipping } from "./moloniOperations.service.js";
import { documentServices, operationsAllowed } from "./moloniOperationControls.service.js";
import { readOperationRules } from "../models/moloniOperations.model.js";
import { confirmedRecord } from "../models/moloniDecisions.model.js";
import { voucherAccounts } from "../models/moloniVouchers.model.js";
import { saleMarginEvidence } from "../models/openingLot.model.js";

export class InvoiceProblem extends Error {}
function requireValue(condition, reason) {
  if (!condition) throw new InvoiceProblem(reason);
}

const positiveId = (n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
const cents = (v) => (typeof v === "number" ? Math.round(v * 100) : NaN);
const text = (v) => (v ?? "").trim();
const lisbonDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Lisbon" });

// The approved mapping is limited to this company's Portuguese catalogue.
export function portugueseSaleRule(catalog, draft, kind) {
  if (catalog?.zone !== "PT") return false;
  const rule = draft["PT." + kind];
  if (kind === "sale")
    return catalog.vat.some((t) => "vat:" + t.id === rule && t.value === 23);
  return kind === "second_hand" && rule === "exempt:M13" &&
    catalog.exemptions.some((t) => t.code === "M13");
}

export function invoiceLine(item, ordering, { catalog, draft, rentalVatId, serviceVatId }) {
  const regime = item.regime ?? item.kind;
  const rule = regime === "service" ? "vat:" + serviceVatId :
    regime === "rental" ? "vat:" + rentalVatId : draft["PT." + regime];
  if (regime === "sale" || regime === "second_hand")
    requireValue(portugueseSaleRule(catalog, draft, regime), "taxRule");
  const vat = catalog.vat.find((t) => "vat:" + t.id === rule);
  if (regime === "rental" || regime === "service") requireValue(vat?.value === 23, "taxRule");
  const exempt = catalog.exemptions.find((t) => "exempt:" + t.code === rule);
  requireValue(vat || exempt, "taxRule");
  requireValue(positiveId(item.remoteId), "productLink");
  requireValue(
    positiveId(item.qty) &&
      item.price >= 0 &&
      cents(item.price) * item.qty === cents(item.total),
    "lineAmount",
  );
  // AK checkout currently charges the stored price, with no separate VAT surcharge.
  // Never add VAT on top of a settled payment.
  requireValue(
    draft.priceBasis === "inclusive" ||
      (draft.priceBasis === "exclusive" && exempt),
    "priceBasis",
  );
  const price = vat ? item.price / (1 + vat.value / 100) : item.price;
  return {
    productId: item.remoteId,
    ordering,
    qty: item.qty,
    name: item.name.slice(0, 150),
    price: Number(price.toFixed(6)),
    movedStock: false,
    discount: 0,
    ...(vat
      ? {
          taxes: [
            { taxId: vat.id, value: vat.value, ordering: 1, cumulative: false },
          ],
        }
      : { taxes: [], exemptionReason: exempt.code }),
  };
}

export async function orderCustomer(connection,companyId,userId,orderId) {
  const [[billing]] = await connection.execute(
    `SELECT b.name,b.country,b.city,b.zip_code,b.vat,b.address,l.remote_id AS customerId
     FROM order_billing b LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind='customer'
     AND l.local_id=? WHERE b.order_id=?`,
    [companyId, userId, orderId],
  );
  requireValue(!billing || billing.country === "PT", "destination");
  const customerId = billing ? billing.customerId : Number(process.env.MOLONI_CONSUMER_CUSTOMER_ID);
  requireValue(positiveId(customerId), "customerLink");
  return { billing: billing ?? null, customerId };
}

export async function receiptPlan(connection, job) {
  const { company_id: companyId, order_id: orderId } = job;
  // Keep the paid order in the queue, but never start or close a live receipt
  // on the basis of an approval for another company or fiscal revision.
  if (job.mode === "issue")
    requireValue(issueApproved(companyId, job.fiscal_revision), "approval");
  const [[order]] = await connection.execute(
    `SELECT o.user_id,o.total_eur,o.subtotal_eur,o.shipping_total_eur,o.discount_total_eur,
       o.paid_total_eur,o.refunded_total_eur,o.payment_status,o.status,o.is_gift,
       o.fulfillment_type,o.shipping_country_code,b.country_code AS branchCountry,
       IF(o.fulfillment_type='pickup',b.postal_code,o.shipping_postal_code) AS postalCode,
       UNIX_TIMESTAMP(o.paid_at)*1000 AS paidAt
     FROM orders o LEFT JOIN branches b ON b.id=o.branch_id WHERE o.id=?`,
    [orderId],
  );
  requireValue(
    order?.payment_status === "paid" &&
      !["cancelled", "pending_payment"].includes(order.status) &&
      order.paidAt &&
      order.total_eur > 0 &&
      !order.refunded_total_eur &&
      cents(order.paid_total_eur) === cents(order.total_eur),
    "payment",
  );
  if (job.mode === "issue")
    requireValue(
      order.paidAt >= Math.max(firstIssueTime, job.cutoff ?? 0) && order.paidAt <= Date.now(),
      "payment",
    );
  requireValue(!order.discount_total_eur, "specialCase");
  // A missing pickup location must not turn a foreign order into a PT sale.
  const domestic =
    (order.fulfillment_type === "delivery" && order.shipping_country_code === "PT") ||
    (order.fulfillment_type === "pickup" && order.branchCountry === "PT");
  requireValue(domestic && mainland(order), "destination");
  const settings = await fiscalSettings(companyId, connection);
  const { catalog, draft } = settings;
  requireValue(
    settings.savedAt &&
      catalog &&
      settings.revision === job.fiscal_revision &&
      job.fiscal_revision ===
        Number(process.env.MOLONI_INVOICE_FISCAL_REVISION),
    "fiscalRevision",
  );
  requireValue(catalog.zone === "PT", "destination");
  const documentSetId = Number(draft["series.FR"]);
  requireValue(
    catalog.series.FR.some((s) => s.id === documentSetId && s.active),
    "series",
  );
  const { billing, customerId } = await orderCustomer(connection,companyId,order.user_id,orderId);

  const [lines] = await connection.execute(
    `SELECT i.id,i.item_type,i.is_gift,i.product_variant_id AS variantId,
       EXISTS (SELECT 1 FROM moloni_tax_reviews r WHERE r.company_id=l.company_id
        AND r.subject='item' AND r.subject_id=i.id) AS underReview,
       i.product_name,i.size,i.color,i.condition_type,i.quantity AS qty,
       i.unit_price_eur AS price,i.line_total_eur AS total,l.remote_id AS remoteId,
       i.rental_days,i.rental_price_per_day_eur,i.rental_deposit_eur,i.rental_status,
       UNIX_TIMESTAMP(i.rental_picked_up_at)*1000 AS collectedAt,
       UNIX_TIMESTAMP(i.rental_returned_at)*1000 AS returnedAt,
       EXISTS (SELECT 1 FROM moloni_rental_entries e WHERE e.company_id=?
         AND e.order_item_id=i.id AND e.kind='advance') AS hasAdvance,
       DATE_FORMAT(i.rental_start_date,'%Y-%m-%d') AS startDate,
       DATEDIFF(i.rental_end_date,i.rental_start_date) AS duration,
       DATE_FORMAT(i.rental_end_date,'%Y-%m-%d') AS endDate,
       g.status AS giftStatus
     FROM order_items i LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind='variant'
       AND l.local_id=i.product_variant_id LEFT JOIN order_gifts g ON g.order_item_id=i.id
       WHERE i.order_id=? ORDER BY i.id`,
    [companyId, companyId, orderId],
  );
  requireValue(
    lines.length &&
      !!order.is_gift === lines.some((i) => i.is_gift),
    "specialCase",
  );
  // A gift is merchandise. Cross-border handover needs export review, not a payment service.
  if (lines.some(i => i.giftStatus || i.is_gift))
    throw new InvoiceProblem("operationsReview");
  const subtotal = lines.reduce((sum, i) => sum + cents(i.total), 0);
  const shipping = cents(order.shipping_total_eur);
  requireValue(
    Number.isSafeInteger(shipping) && shipping >= 0 &&
      shipping / 100 === order.shipping_total_eur &&
      (!shipping || order.fulfillment_type === "delivery") &&
      subtotal === cents(order.subtotal_eur) &&
      subtotal + shipping === cents(order.total_eur),
    "lineAmount",
  );
  const items = [];
  requireValue(!lines.some(i=>i.underReview), "operationsReview");
  let proposal;
  const loadProposal = () => proposal ??= readOperationRules(companyId, connection);
  const evidence = [];
  const advances = [];
  let guarantee = 0;
  if (job.mode !== "draft") {
    const required = [];
    if (shipping) required.push("shipping");
    if (lines.some(i => i.item_type === "rental")) required.push("rental");
    if (lines.some(i => i.item_type === "rental" && i.rental_deposit_eur))
      required.push("deposit");
    requireValue(await operationsAllowed(required, settings, loadProposal, order.paidAt), "operationsReview");
  }
  const used=lines.filter(i=>i.condition_type==="second_hand" && i.item_type==="purchase");
  if(used.length) {
    requireValue(job.mode==="draft","specialCase");
    const lots=await saleMarginEvidence(connection,used.map(i=>i.id));
    requireValue(used.every(i=>lots.has(i.id)),"operationsReview");
  }
  function service(kind, name, qty, price, total, regime) {
    const raw = process.env["MOLONI_" + kind.toUpperCase() + "_PRODUCT_ID"];
    const remoteId = Number(raw);
    requireValue(positiveId(remoteId) && String(remoteId) === raw, kind);
    requireValue(
      !items.some((i) => i.remoteId === remoteId && i.kind !== kind),
      "service",
    );
    items.push({ kind, name, qty, price, total, remoteId, regime });
  }
  let rentalService;
  for (const i of lines) {
    const name = [i.product_name, i.size, i.color].filter(Boolean).join(" · ");
    if (i.item_type === "rental") {
      requireValue(
          !i.giftStatus &&
          positiveId(i.qty) && positiveId(i.rental_days) &&
          i.rental_days === i.duration &&
          i.startDate &&
          i.endDate &&
          !["cancelled", "not_applicable"].includes(i.rental_status),
        "specialCase",
      );
      const units = i.qty * i.rental_days;
      const deposit = i.rental_deposit_eur;
      const fee = cents(i.price) * units;
      requireValue(
        i.price === i.rental_price_per_day_eur && cents(i.price) / 100 === i.price &&
          Number.isSafeInteger(fee) && fee > 0 &&
          deposit >= 0 &&
          fee + cents(deposit) === cents(i.total),
        "lineAmount",
      );
      const timing = rentalTiming({
        status: i.rental_status, collectedAt: i.collectedAt, returnedAt: i.returnedAt, paidAt: order.paidAt,
      });
      requireValue(!i.hasAdvance && timing !== "review", "operationsReview");
      if (timing === "prepaid") {
        // Checkout collects the entire rent, never a partial instalment. Do not
        // create a late advance or one that cannot be settled on the FT series.
        requireValue(job.mode === "issue" && positiveId(i.id) &&
          lisbonDay.format(order.paidAt) === lisbonDay.format(Date.now()) &&
          (!i.collectedAt || i.collectedAt <= Date.now()) &&
          (!i.returnedAt || i.returnedAt <= Date.now()) &&
          catalog.series.FT?.some(s => s.active && s.id === Number(draft["series.FT"])),
          "operationsReview");
        advances.push({ itemId:i.id, ordering:items.length + 1, amount:fee,
          proposalId:(await loadProposal()).version, paidAt:order.paidAt });
      }
      if (deposit) {
        requireValue(job.mode === "issue" && cents(deposit) > 0, "operationsReview");
        const proof = await confirmedRecord(connection, settings, await loadProposal(),
          "guarantee", i.id, cents(deposit), order.paidAt);
        requireValue(proof, "operationsReview");
        evidence.push(proof);
        guarantee += cents(deposit);
      }
      requireValue(positiveId(settings.rentalVatId), "taxRule");
      const productId = Number(process.env.MOLONI_RENTAL_PRODUCT_ID);
      requireValue(productId !== Number(process.env.MOLONI_SHIPPING_PRODUCT_ID) &&
        !lines.some((line) => line.remoteId === productId), "service");
      rentalService = { productId, taxId: settings.rentalVatId };
      service(
        "rental",
        (timing === "prepaid" ? `Adiantamento de aluguer #${i.id} · ` : "Aluguer ") +
          `${i.startDate} / ${i.endDate} · ${name}`,
        units,
        i.price,
        fee / 100,
      );
    } else {
      requireValue(i.item_type === "purchase" && !i.giftStatus, "specialCase");
      requireValue(["new", "second_hand"].includes(i.condition_type), "specialCase");
      items.push({
        ...i,
        kind: i.condition_type === "new" ? "sale" : "second_hand",
        name,
      });
    }
  }
  let shippingService;
  if (shipping) {
    // Use the amount captured at checkout, never today's tariff or the service list price.
    const parts = splitShipping(shipping,
      items.map(i => ({kind:i.kind,gross:cents(i.total)})));
    requireValue(parts?.reduce((sum, p) => sum + p.gross, 0) === shipping, "lineAmount");
    requireValue(portugueseSaleRule(catalog, draft, "sale"), "taxRule");
    const productId = Number(process.env.MOLONI_SHIPPING_PRODUCT_ID);
    requireValue(productId !== Number(process.env.MOLONI_RENTAL_PRODUCT_ID), "service");
    shippingService = { productId, taxId: Number(draft["PT.sale"].slice(4)) };
    const names = {sale:"venda",second_hand:"segunda mão",rental:"aluguer"};
    for (const {kind,gross} of parts)
      service("shipping", "Portes de envio · " + names[kind], 1, gross/100, gross/100, kind);
  }
  const products = items.map((item, index) =>
    invoiceLine(item, index + 1, settings),
  );
  const [paid] = await connection.execute(
    `SELECT method,SUM(amount_eur) AS amount FROM payments
     WHERE order_id=? AND purpose='order' AND status='succeeded' GROUP BY method ORDER BY method`,
    [orderId],
  );
  requireValue(
    paid.reduce((sum, p) => sum + cents(p.amount), 0) ===
      cents(order.total_eur),
    "payment",
  );
  const date = new Date(order.paidAt).toISOString();
  const card = paid.find(p => p.method === "gift_card");
  if (card) {
    // A mixed tender cannot tell us which method paid the guarantee.
    requireValue(job.mode === "issue" && !guarantee &&
      await operationsAllowed(["giftCard"], settings, loadProposal, order.paidAt), "operationsReview");
    const [uses] = await connection.execute(
      `SELECT gift_card_id AS cardId,ROUND(amount_eur*100) AS amount FROM payments
       WHERE order_id=? AND purpose='order' AND method='gift_card' AND status='succeeded' ORDER BY id`,
      [orderId]);
    requireValue(uses.length && uses.every(u => u.amount > 0) &&
      uses.reduce((n,u) => n + u.amount,0) === cents(card.amount), "payment");
    const accounts = await voucherAccounts(connection, companyId, uses.map(u => u.cardId));
    for (const use of uses) {
      const a = accounts.get(use.cardId);
      requireValue(a?.treatment === "VFM" && a.review?.id && a.paidAt >= job.cutoff &&
        a.paidAt <= order.paidAt &&
        await operationsAllowed(["giftCard"], settings, loadProposal, a.paidAt), "operationsReview");
      const proof = await confirmedRecord(connection, settings, await loadProposal(), "voucher",
        a.issueId, a.initial, a.paidAt, a.review.id);
      requireValue(proof, "operationsReview");
      evidence.push(proof);
    }
  }
  if (guarantee)
    requireValue(paid.length === 1 && paid[0].method === "stripe" &&
      cents(paid[0].amount) > guarantee, "payment");
  const total = cents(order.total_eur) - guarantee;
  const payments = paid.map((p) => {
    const paymentMethodId = Number(draft["payments." + p.method]);
    requireValue(
      ["stripe","gift_card"].includes(p.method) && p.amount > 0 &&
        catalog.payments.some((m) => m.id === paymentMethodId),
      "paymentMethod",
    );
    return { paymentMethodId, value: (cents(p.amount) - guarantee) / 100, date };
  });
  requireValue(payments.reduce((n,p) => n + cents(p.value),0) === total &&
    items.reduce((n,i) => n + cents(i.total),0) === total, "totalMismatch");
  return {
    billing: billing ?? null,
    total,
    ...(evidence.length && { evidence }),
    ...(advances.length && { advances, finalSeriesId:Number(draft["series.FT"]) }),
    userId: order.user_id,
    variants: items.map((i) => i.variantId ?? null),
    ...(shippingService && { shippingService }),
    ...(rentalService && { rentalService }),
    destination: "PT",
    data: {
      ourReference: job.reference,
      documentSetId,
      customerId,
      products,
      payments,
      status: 0,
    },
  };
}

const commonFields = `documentId companyId documentSetId documentSetName number ourReference date
  status nullified totalValue customerId entityName entityVat entityAddress entityCity entityZipCode
  products { productId ordering name qty price discount exemptionReason movedStock taxes { taxId value } }`;

function documentApi(job) {
  return job.document_type === "FT"
    ? { name:"invoice", type:"Invoice", fields: commonFields + " expirationDate" }
    : { name:"invoiceReceipt", type:"InvoiceReceipt", fields: commonFields + " payments { paymentMethodId value }" };
}

async function request(companyId, operation, query, params, signal) {
  const result = await moloniRequest(
    operation,
    query,
    { companyId, ...params },
    signal,
  );
  if (result.result) throw new InvoiceProblem(result.result);
  return result;
}

export async function checkDocumentSeries(id, documentSetId, apiCode, signal) {
  const company = await checkCompany(signal, false);
  requireValue(company.data?.companyId === id, company.result || "mismatch");
  const series = await request(
    id,
    "documentSet",
    `query SeriesAK($companyId:Int!,$documentSetId:Int!){
    documentSet(companyId:$companyId,documentSetId:$documentSetId) {
      errors {field msg} data {documentSetId visible companyId documentTypes {documentType {apiCode} at {state}}}
    }}`,
    { documentSetId },
    signal,
  );
  requireValue(
    series.data.companyId === id &&
      series.data.documentSetId === documentSetId &&
      series.data.visible === 1 &&
      series.data.documentTypes?.some(
        (t) => t.documentType?.apiCode === apiCode && t.at?.state === "active",
      ),
    "series",
  );
}

export function isPortugueseConsumer(c) {
  return positiveId(c?.customerId) && c.visible === 1 && c.isDefault === true &&
    c.country?.iso3166_1?.toUpperCase() === "PT" &&
    (c.vat === null || (typeof c.vat === "string" && !c.vat.trim()));
}

// The same read-only verification runs in the deployment diagnostic and
// immediately before the worker writes a draft or closes it.
const serviceReferences = {
  rental:"AK-S-ALUGUER-PT", shipping:"AK-S-PORTES-PT",
  ...Object.fromEntries(Object.entries(documentServices).map(([k,s]) => [k,s.reference])),
};
export async function checkService(companyId, productId, taxId, signal, kind = "shipping") {
  requireValue(positiveId(productId) && positiveId(taxId) &&
    Object.hasOwn(serviceReferences,kind), "service");
  const { data: p } = await request(
    companyId,
    "product",
    `query ShippingAK($companyId:Int!,$productId:Int!){
    product(companyId:$companyId,productId:$productId){
      errors {field msg}
      data {productId reference type visible hasStock exemptionReason taxes {tax {taxId value}}}
    }}`,
    { productId },
    signal,
  );
  requireValue(p?.productId === productId && p.type === 2 &&
    p.visible === 1 && p.hasStock === false, "service");
  const reference = serviceReferences[kind];
  const tax = p.taxes?.[0]?.tax;
  requireValue(p.reference === reference && !text(p.exemptionReason) &&
    p.taxes?.length === 1 && tax?.taxId === taxId && tax.value === 23, kind);
}

export async function checkReceiptAccount(job, plan, signal) {
  const id = job.company_id;
  const { documentSetId, customerId } = plan.data;
  await checkDocumentSeries(id, documentSetId, documentApi(job).name, signal);
  if (plan.advances) await checkDocumentSeries(id, plan.finalSeriesId, "invoice", signal);
  const { data: c } = await request(
    id,
    "customer",
    `query BillingAK($companyId:Int!,$customerId:Int!){
    customer(companyId:$companyId,customerId:$customerId){
      errors {field msg} data {customerId number visible isDefault name vat address city zipCode country {iso3166_1}}
    }}`,
    { customerId },
    signal,
  );
  const b = plan.billing;
  requireValue(
    c.customerId === customerId &&
      c.visible === 1 &&
      (b
        ? c.number === "AK-C-" + plan.userId &&
          text(c.name) === b.name &&
          text(c.vat) === text(b.vat) &&
          text(c.address) === b.address &&
          text(c.city) === b.city &&
          text(c.zipCode) === b.zip_code &&
          c.country?.iso3166_1?.toUpperCase() === b.country
        : isPortugueseConsumer(c)),
    "customerMismatch",
  );
  const services = new Set(
    plan.data.products
      .filter((_, k) => plan.variants[k] === null)
      .map((p) => p.productId),
  );
  for (const productId of services) {
    requireValue(
      !plan.data.products.some(
        (p, k) => p.productId === productId && plan.variants[k] !== null,
      ),
      "service",
    );
    const rental = plan.rentalService?.productId === productId;
    const service = plan.operationService ?? (rental ? plan.rentalService : plan.shippingService);
    requireValue(service?.productId === productId, "service");
    await checkService(id, productId, service.taxId, signal, service.kind ?? (rental ? "rental" : "shipping"));
  }
}

export async function findReceipt(job, signal) {
  const {name, fields} = documentApi(job);
  if (job.document_id) {
    const result = await request(
      job.company_id,
      name,
      `query ReceiptAK($companyId:Int!,$id:Int!){
      ${name}(companyId:$companyId,documentId:$id){errors {field msg} data {${fields}}}
    }`,
      { id: job.document_id },
      signal,
    );
    return result.data;
  }
  const result = await request(
    job.company_id,
    name + "s",
    `query ReceiptsAK($companyId:Int!,$ref:String!){
    ${name}s(companyId:$companyId,options:{search:{field:ourReference,value:$ref},pagination:{page:1,qty:2}}){
      errors {field msg} data {${fields}} options {pagination {count page}}
    }}`,
    { ref: job.reference },
    signal,
  );
  requireValue(
    Array.isArray(result.data) &&
      result.pagination?.count === result.data.length &&
      result.data.length <= 1 &&
      result.data.every((d) => d.ourReference === job.reference),
    "referenceConflict",
  );
  return result.data[0] ?? null;
}

export async function sendReceipt(job, plan, signal) {
  const create = !job.document_id;
  if (plan.advances)
    requireValue(plan.advances.every(a => lisbonDay.format(a.paidAt) === lisbonDay.format(Date.now())), "operationsReview");
  if (!create || job.mode === "issue")
    requireValue(
      job.mode === "issue" && issueApproved(job.company_id, job.fiscal_revision),
      "approval",
    );
  const {name,type:base,fields} = documentApi(job);
  const operation = name + (create ? "Create" : "Update");
  const type = base + (create ? "Insert" : "Update");
  const data = create
    ? { ...plan.data, date: new Date().toISOString() }
    : { documentId: job.document_id, status: 1 };
  const result = await request(
    job.company_id,
    operation,
    `mutation ReceiptWriteAK($companyId:Int!,$data:${type}!){
    ${operation}(companyId:$companyId,data:$data){errors {field msg} data {${fields}}}
  }`,
    { data },
    signal,
  );
  return result.data;
}

// Validate Moloni's own computation before closing a draft, including during recovery.
export function verifyReceipt(job, plan, doc) {
  const { data, billing: b } = plan;
  requireValue(
    positiveId(doc?.documentId) &&
      (!job.document_id || doc.documentId === job.document_id) &&
      doc.companyId === job.company_id &&
      doc.ourReference === job.reference &&
      doc.documentSetId === data.documentSetId &&
      doc.customerId === data.customerId &&
      !doc.nullified &&
      [0, 1].includes(doc.status),
    "documentMismatch",
  );
  // Re-read the issue date even for a draft recovered after a restart.
  if (job.mode === "issue" && doc.status === 0)
    requireValue(
      typeof doc.date === "string" &&
        /^\d{4}-\d{2}-\d{2}(?:T| |$)/.test(doc.date) &&
        doc.date.slice(0, 10) >= firstIssueDate &&
        Number.isFinite(Date.parse(doc.date)),
      "documentMismatch",
    );
  if (b)
    requireValue(
      text(doc.entityVat) === text(b.vat) &&
        text(doc.entityName) === b.name &&
        text(doc.entityAddress) === b.address &&
        text(doc.entityCity) === b.city &&
        text(doc.entityZipCode) === b.zip_code,
      "customerMismatch",
    );
  else requireValue(!text(doc.entityVat), "customerMismatch");
  if (job.document_type === "FT")
    requireValue(data.expirationDate && doc.expirationDate === data.expirationDate &&
      !data.payments && !doc.payments?.length, "documentMismatch");
  requireValue(
    cents(doc.totalValue) === plan.total && (plan.total !== 0 || doc.totalValue === 0) &&
      doc.products?.length === data.products.length &&
      (job.document_type === "FT" || doc.payments?.length === data.payments.length),
    "totalMismatch",
  );
  for (const item of data.products) {
    const line = doc.products.find((p) => p.ordering === item.ordering);
    requireValue(
      line &&
        line.productId === item.productId &&
        line.name === item.name &&
        line.qty === item.qty &&
        Number.isFinite(line.price) && Math.abs(line.price - item.price) < 0.000001 &&
        line.discount === 0 &&
        !line.movedStock &&
        text(line.exemptionReason) === text(item.exemptionReason) &&
        (item.taxes.length
          ? line.taxes?.length === 1 &&
            line.taxes[0].taxId === item.taxes[0].taxId &&
            line.taxes[0].value === item.taxes[0].value
          : !line.taxes?.length),
      "lineMismatch",
    );
  }
  const keys = (payments) =>
    payments
      .map((p) => p.paymentMethodId + ":" + cents(p.value))
      .sort()
      .join(",");
  if (job.document_type !== "FT")
    requireValue(keys(doc.payments) === keys(data.payments), "totalMismatch");
  if (doc.status === 1)
    requireValue(
      positiveId(doc.number) && text(doc.documentSetName),
      "documentMismatch",
    );
}
