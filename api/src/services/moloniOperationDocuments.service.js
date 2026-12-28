import { createHash } from "node:crypto";
import { voucherAccounts } from "../models/moloniVouchers.model.js";
import { confirmedRecord } from "../models/moloniDecisions.model.js";
import { depositRefunds } from "../models/depositRefunds.model.js";
import { readOperationRules, rentalSource } from "../models/moloniOperations.model.js";
import { fiscalSettings } from "./moloniFiscal.service.js";
import { invoicePolicy, withInvoiceLock } from "./moloniIssuance.service.js";
import { depositLedger, rentalAccount, validDraft } from "./moloniOperations.service.js";
import { documentServices, operationsAllowed, serviceBinding } from "./moloniOperationControls.service.js";
import { InvoiceProblem, invoiceLine, orderCustomer } from "./moloniReceipt.service.js";

const sources = ["guarantee", "voucher", "supplement", "expiry"];
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Lisbon" });
const services = {
  supplement: "Suplemento de aluguer",
  expiry: "Saldo de vale de finalidade múltipla não restituído",
  VFU: "Vale de finalidade única",
};
export const fingerprint = (plan) =>
  createHash("sha256").update(JSON.stringify(plan)).digest("hex");

function requireProof(condition, reason = "operationsReview") {
  if (!condition) throw new InvoiceProblem(reason);
}

async function rentalEvent(c, settings, proposal, kind, id) {
  const {companyId} = settings;
  let itemId = id;
  if (kind === "supplement") {
    const [[source]] = await c.execute(
      "SELECT order_item_id AS itemId FROM moloni_rental_entries WHERE company_id=? AND id=? AND kind='supplement'",
      [companyId,id]);
    requireProof(source);
    itemId = source.itemId;
  }
  const source = await rentalSource(c,companyId,itemId);
  requireProof(source);
  const {item,entries} = source;
  const stripe = (await depositRefunds(c,[item.orderId])).get(item.orderId);
  const ledger = depositLedger(item,rentalAccount(item,entries,true),stripe);
  requireProof(ledger.state !== "depositReview" && !item.orderGift && item.deposit > 0 &&
    item.orderStatus !== "cancelled" && item.status !== "cancelled" &&
    item.refunded === (stripe?.assigned ?? 0));
  const [[funding]] = await c.execute(
    `SELECT SUM(p.amount_eur)=o.total_eur AND SUM(p.method<>'stripe')=0 AS verified
     FROM payments p JOIN orders o ON o.id=p.order_id
     WHERE p.order_id=? AND p.purpose='order' AND p.status IN ('succeeded','refunded')
     AND NOT EXISTS (SELECT 1 FROM moloni_tax_reviews WHERE company_id=? AND subject='item' AND subject_id=?)
     GROUP BY o.id,o.total_eur`,
    [item.orderId,companyId,itemId]);
  requireProof(funding?.verified === 1);
  const base = { paidAt:item.paidAt, itemId, orderId:item.orderId, userId:item.userId };
  if (kind === "guarantee")
    return {...base,treatment:kind,total:item.deposit,eventAt:item.paidAt};
  const entry = entries.find(e => e.id === id && e.kind === kind);
  requireProof(entry?.reason?.trim() && entry.reference?.trim() && !entry.refundId &&
    item.returnedAt && entry.recordedAt >= item.returnedAt);
  const proof = await confirmedRecord(c,settings,proposal,"guarantee",itemId,item.deposit,item.paidAt);
  requireProof(proof);
  return {...base,proof,treatment:kind,total:entry.amount,eventAt:entry.recordedAt};
}

async function voucherEvent(c, settings, proposal, kind, id) {
  const [[p]] = await c.execute(
    "SELECT gift_card_id AS cardId FROM payments WHERE id=? AND purpose='gift_card_purchase' AND status='succeeded'",
    [id]);
  requireProof(p?.cardId);
  const a = (await voucherAccounts(c,settings.companyId,[p.cardId])).get(p.cardId);
  requireProof(a?.canPropose && a.issueId === id && a.review?.id && ["VFM","VFU"].includes(a.treatment));
  const base = {paidAt:a.paidAt,reviewId:a.review.id,cardId:p.cardId};
  if (kind === "voucher") {
    if (a.treatment === "VFU") {
      const rule = proposal.rules.VFU;
      requireProof(rule && validDraft({VFU:rule}) && rule.document.trim() && rule.reason.trim() &&
        !a.used && !a.reserved && (!a.expiresAt || a.expiresAt > Date.now()));
    }
    return {...base,treatment:a.treatment,total:a.initial,eventAt:a.paidAt};
  }
  requireProof(a.treatment === "VFM" && a.expiryReview > 0 && !a.reserved &&
    a.expiryReview === a.initial - a.used);
  const proof = await confirmedRecord(c,settings,proposal,"voucher",id,a.initial,a.paidAt,a.review.id);
  requireProof(proof);
  return {...base,proof,treatment:"expiry",total:a.expiryReview,eventAt:a.expiresAt};
}

// Scope the product, VAT, document type and approval to this exact ruleset.
// The existence of a generic 23% tax in the catalogue is never enough.
export function operationService(settings, proposal, treatment, type, env = process.env) {
  const binding = serviceBinding(settings, proposal, treatment, env);
  requireProof(binding && documentServices[treatment].type === type, "service");
  return binding;
}

export async function operationPlan(c, job) {
  const {company_id:companyId,source_kind:kind,source_id:id,cutoff} = job;
  requireProof(sources.includes(kind) && positive(id) && positive(cutoff));
  const settings = await fiscalSettings(companyId,c);
  const proposal = await readOperationRules(companyId,c);
  const control = ["guarantee","supplement"].includes(kind) ? "deposit" : "giftCard";
  requireProof(settings.revision === job.fiscal_revision &&
    proposal.controls.some(x => x.kind === control && x.enabled), "approval");
  const event = await (control === "deposit" ? rentalEvent : voucherEvent)(c,settings,proposal,kind,id);
  const {paidAt,eventAt,total,treatment} = event;
  requireProof(positive(total) && paidAt >= cutoff && eventAt >= paidAt && eventAt <= Date.now() &&
    await operationsAllowed([control],settings,async () => proposal,paidAt));
  const type = treatment === "VFU" ? "FR" : Object.hasOwn(services,treatment) ? "FT" : "record";
  const reference = "AK-OP-" + kind.toUpperCase() + "-" + id;
  const plan = {...event,companyId,revision:settings.revision,version:proposal.version,type,reference};
  if (job.id) {
    requireProof(job.proposal_id === proposal.version && job.document_type === type &&
      job.treatment === treatment && job.reference === reference && job.amount_cents === total &&
      job.event_ms === eventAt && job.review_id === (event.reviewId ?? null), "orderChanged");
  }
  if (type === "record") return plan;
  const {catalog,draft} = settings;
  const documentSetId = Number(draft["series."+type]);
  requireProof(catalog.series[type]?.some(s => s.id === documentSetId && s.active), "series");
  const service = operationService(settings,proposal,treatment,type);
  const {billing,customerId} = event.orderId
    ? await orderCustomer(c,companyId,event.userId,event.orderId)
    : {billing:null,customerId:Number(process.env.MOLONI_CONSUMER_CUSTOMER_ID)};
  requireProof(positive(customerId), "customerLink");
  const product = invoiceLine({kind:"service",remoteId:service.productId,qty:1,
    price:total/100,total:total/100,name:services[treatment]},1,{...settings,serviceVatId:service.taxId});
  // FT has no fresh cash collection. A VFU receipt records the original Stripe
  // payment once. A VFU can never pass the VFM redemption path.
  const settlement = type === "FT" ? {expirationDate:day.format(Date.now())} : {
    payments:[{paymentMethodId:Number(draft["payments.stripe"]),value:total/100,date:new Date(paidAt).toISOString()}],
  };
  return {...plan,billing,variants:[null],operationService:service,
    data:{ourReference:reference,documentSetId,customerId,products:[product],...settlement,status:0}};
}

export async function decideDocument(companyId, actor, input) {
  const {kind,id,action,evidence,confirmed,hash} = input;
  if (!positive(id) || !sources.includes(kind) || !["preview","confirm"].includes(action)) return null;
  if (action === "confirm" && (confirmed !== true || typeof evidence !== "string" ||
      evidence.trim().length < 3 || evidence.length > 160 || /[\u0000-\u001f]/.test(evidence))) return null;
  try {
    return await withInvoiceLock(companyId,async (c) => {
      const current = await invoicePolicy(companyId,c);
      if (current.mode !== "issue") return null;
      const plan = await operationPlan(c,{company_id:companyId,source_kind:kind,source_id:id,
        cutoff:current.policy.startsAt,fiscal_revision:current.revision});
      const preview = {hash:fingerprint(plan),reference:plan.reference,total:plan.total,
        type:plan.type,treatment:plan.treatment,eventAt:plan.eventAt};
      if (action === "preview") return preview;
      if (preview.hash !== hash) return null;
      const phase = plan.type === "record" ? "recorded" : "pending";
      await c.execute(
        `INSERT INTO moloni_operation_documents
         (company_id,source_kind,source_id,treatment,document_type,reference,fiscal_revision,proposal_id,
          review_id,amount_cents,event_ms,request_hash,evidence,recorded_by,phase,next_attempt_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,IF(?='pending',NOW(),NULL))`,
        [companyId,kind,id,plan.treatment,plan.type,plan.reference,plan.revision,plan.version,plan.reviewId ?? null,
          plan.total,plan.eventAt,hash,evidence.trim(),actor,phase,phase]);
      if (kind === "guarantee") {
        // Resume only an unclaimed receipt waiting for evidence. Never retry
        // a remote creation or change the original payment cutoff.
        await c.execute(
          `UPDATE moloni_order_invoices SET next_attempt_at=NOW(),last_error=NULL
           WHERE company_id=? AND order_id=? AND fiscal_revision=? AND mode='issue'
             AND phase='pending' AND last_error='operationsReview' AND document_id IS NULL`,
          [companyId,plan.orderId,plan.revision]);
      }
      return {...preview,phase};
    });
  } catch (e) {
    if (e instanceof InvoiceProblem || e.code === "ER_DUP_ENTRY") return null;
    throw e;
  }
}
