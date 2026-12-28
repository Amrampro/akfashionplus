import { depositRefunds } from "../models/depositRefunds.model.js";
import { confirmedRecord } from "../models/moloniDecisions.model.js";
import { readOperationRules, rentalSource } from "../models/moloniOperations.model.js";
import { fiscalSettings } from "./moloniFiscal.service.js";
import { operationsAllowed } from "./moloniOperationControls.service.js";
import { fingerprint } from "./moloniOperationDocuments.service.js";
import { findReceipt, invoiceLine, InvoiceProblem, orderCustomer } from "./moloniReceipt.service.js";

const day = new Intl.DateTimeFormat("sv-SE", { timeZone:"Europe/Lisbon" });
const eur = cents => (cents / 100).toFixed(2).replace(".", ",");

function requireProof(condition, reason = "operationsReview") {
  if (!condition) throw new InvoiceProblem(reason);
}

// Keep the verified FR as evidence, without storing customer data or relying
// on the order of fields in GraphQL responses.
function advanceHash(doc, ordering) {
  const line = doc.products?.find(p => p.ordering === ordering);
  requireProof(line && doc.status === 1 && !doc.nullified, "documentMismatch");
  return fingerprint([doc.companyId, doc.documentId, doc.documentSetId, doc.documentSetName,
    doc.number, doc.ourReference, doc.customerId, doc.entityVat, doc.date, doc.totalValue,
    ordering, line.name, line.productId, line.qty, line.price, line.discount, line.movedStock,
    line.taxes?.map(t => [t.taxId,t.value])]);
}

// In the same transaction as the issued FR. Each item can be returned
// independently, even when the checkout also included sales or delivery.
export async function saveAdvances(c, job, plan, doc, number) {
  for (const a of plan.advances) {
    await c.execute(
      `INSERT INTO moloni_rental_advances
       (company_id,order_item_id,fiscal_revision,proposal_id,paid_ms,amount_cents,
        tax_id,product_id,advance_id,advance_number,advance_hash,line_order,reference)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [job.company_id,a.itemId,job.fiscal_revision,a.proposalId,a.paidAt,a.amount,
        plan.rentalService.taxId,plan.rentalService.productId,doc.documentId,number,
        advanceHash(doc,a.ordering),a.ordering,"AK-SOLDO-" + a.itemId],
    );
  }
}

export async function dueSettlements(c, companyId, revision, cutoff) {
  const [rows] = await c.execute(
    `SELECT a.* FROM moloni_rental_advances a JOIN order_items i ON i.id=a.order_item_id
     WHERE a.company_id=? AND a.fiscal_revision=? AND a.paid_ms BETWEEN ? AND ?
       AND a.phase IN ('pending','creating','finalizing') AND a.next_attempt_at<=NOW()
       AND (i.rental_returned_at IS NOT NULL OR i.rental_status IN ('returned','cancelled','damaged','lost'))
     ORDER BY a.next_attempt_at,a.id LIMIT 5`,
    [companyId,revision,cutoff,Date.now()]);
  return rows.map(row => ({ ...row, settlement:true, mode:"issue", document_type:"FT", cutoff }));
}

export async function settlementPlan(c, job) {
  const {company_id:companyId, order_item_id:itemId, paid_ms:paidAt} = job;
  const settings = await fiscalSettings(companyId,c);
  const proposal = await readOperationRules(companyId,c);
  const source = await rentalSource(c,companyId,itemId);
  requireProof(source && job.mode === "issue" && job.document_type === "FT" &&
    job.reference === "AK-SOLDO-" + itemId && settings.revision === job.fiscal_revision &&
    proposal.version === job.proposal_id && paidAt >= job.cutoff, "approval");
  const { item, entries } = source;
  requireProof(item.status === "returned" && item.collectedAt && item.returnedAt >= item.collectedAt &&
    item.returnedAt > paidAt && item.returnedAt <= Date.now() && item.paidAt === paidAt &&
    item.consistent && item.settled && !item.discount && !item.gift && !item.orderGift &&
    !["cancelled","pending_payment"].includes(item.orderStatus) &&
    item.gross === job.amount_cents && item.gross > 0 && !entries.some(e => e.kind === "advance"));
  const required = item.deposit ? ["rental","deposit"] : ["rental"];
  requireProof(await operationsAllowed(required,settings,async () => proposal,paidAt), "approval");
  if (item.deposit) requireProof(await confirmedRecord(c,settings,proposal,"guarantee",itemId,item.deposit,paidAt));
  const refunds = (await depositRefunds(c,[item.orderId])).get(item.orderId);
  requireProof(!refunds?.invalid && item.refunded === (refunds?.total ?? 0) &&
    item.refunded === (refunds?.assigned ?? 0) &&
    item.paymentStatus === (item.refunded ? "partially_refunded" : "paid"), "payment");
  const [[receipt]] = await c.execute(
    `SELECT reference FROM moloni_order_invoices WHERE company_id=? AND order_id=? AND phase='issued'
       AND document_id=? AND document_number=? AND fiscal_revision=?
       AND NOT EXISTS (SELECT 1 FROM moloni_tax_reviews WHERE company_id=? AND subject='item' AND subject_id=?)`,
    [companyId,item.orderId,job.advance_id,job.advance_number,job.fiscal_revision,companyId,itemId]);
  requireProof(receipt?.reference, "documentMismatch");
  const { billing, customerId } = await orderCustomer(c,companyId,item.userId,item.orderId);
  const documentSetId = Number(settings.draft["series.FT"]);
  requireProof(settings.catalog.series.FT?.some(s => s.active && s.id === documentSetId), "series");
  requireProof(job.tax_id === settings.rentalVatId &&
    job.product_id === Number(process.env.MOLONI_RENTAL_PRODUCT_ID), "service");

  // The full rent (excluding the guarantee) was collected at checkout.
  // Show the base, the matching deduction and its FR on the settled line.
  // No artificial discount, negative invoice, exemption or second payment.
  const net = item.gross - Math.round(item.gross * 23 / 123);
  const name = `Aluguer #${itemId} · Base ${eur(net)} EUR - adiantamento ${job.advance_number} ${eur(net)} EUR = 0,00 EUR · IVA já liquidado: ${eur(item.gross-net)} EUR`;
  requireProof(name.length <= 150 && Number.isSafeInteger(net) && net > 0);
  const product = invoiceLine({kind:"rental",remoteId:job.product_id,name,qty:1,price:0,total:0},1,settings);
  return {
    billing, userId:item.userId, total:0, variants:[null], returnedAt:item.returnedAt,
    rentalService:{productId:job.product_id,taxId:job.tax_id},
    sourceReceipt:{ reference:receipt.reference, hash:job.advance_hash },
    data:{ourReference:job.reference,documentSetId,customerId,products:[product],
      expirationDate:day.format(Date.now()),status:0},
  };
}

export async function checkAdvance(job, plan, signal) {
  const doc = await findReceipt({company_id:job.company_id,document_id:job.advance_id},signal);
  requireProof(doc?.documentId === job.advance_id && doc.companyId === job.company_id &&
    doc.customerId === plan.data.customerId && doc.ourReference === plan.sourceReceipt.reference &&
    "FR " + doc.documentSetName + "/" + doc.number === job.advance_number &&
    advanceHash(doc,job.line_order) === plan.sourceReceipt.hash, "documentMismatch");
}
