import { fingerprint, operationPlan } from "./moloniOperationDocuments.service.js";
import { checkAdvance, dueSettlements, saveAdvances, settlementPlan } from "./moloniRentalAdvances.service.js";
import { query } from "../config/database.js";
import { receiptTotal } from "../models/moloniDecisions.model.js";
import {
  moloniConfig,
  issuanceOpen,
  issueApproved,
  firstIssueTime,
} from "./moloni.service.js";
import {
  invoiceConfig,
  invoicePolicy,
  withInvoiceLock,
} from "./moloniIssuance.service.js";
import { recordActivity } from "./moloniAdmin.service.js";
import {
  InvoiceProblem,
  checkReceiptAccount,
  findReceipt,
  receiptPlan,
  sendReceipt,
  verifyReceipt,
} from "./moloniReceipt.service.js";

export { invoiceConfig };

// Transactional outbox: no remote calls or historical scans on payment.
export async function queuePaidOrder(connection, orderId) {
  const { companyId } = moloniConfig();
  const { mode, revision } = invoiceConfig();
  if (mode === "off" || !companyId) return;
  let cutoff = 0;
  if (mode === "issue") {
    if (!issueApproved(companyId, revision)) return;
    const [[policy]] = await connection.execute(
      `SELECT selection,starts_at_ms,fiscal_revision FROM moloni_issuance_policies
       WHERE company_id=? ORDER BY id DESC LIMIT 1`,
      [companyId],
    );
    if (
      !policy ||
      policy.selection === "off" ||
      policy.fiscal_revision !== revision ||
      !Number.isSafeInteger(policy.starts_at_ms) ||
      policy.starts_at_ms < firstIssueTime ||
      policy.starts_at_ms > Date.now()
    )
      return;
    cutoff = policy.starts_at_ms;
  }
  await connection.execute(
    `INSERT INTO moloni_order_invoices (order_id,company_id,reference,mode,fiscal_revision,next_attempt_at)
     SELECT id,?,CONCAT('AK-',order_number),?,?,NOW() FROM orders
     WHERE id=? AND payment_status='paid' AND status NOT IN ('cancelled','pending_payment')
       AND UNIX_TIMESTAMP(paid_at)*1000 BETWEEN ? AND ?
     ON DUPLICATE KEY UPDATE order_id=moloni_order_invoices.order_id`,
    [companyId, mode, revision, orderId, cutoff, Date.now()],
  );
}

function buildPlan(c, job) {
  if (job.settlement) return settlementPlan(c,job);
  return job.source_kind ? operationPlan(c,job) : receiptPlan(c,job);
}

// Only these internal tables share the claim/recover/finalize protocol.
function target(job) {
  if (job.settlement) return {table:"moloni_rental_advances",key:"id",id:job.id};
  return job.source_kind
    ? { table:"moloni_operation_documents", key:"id", id:job.id }
    : { table:"moloni_order_invoices", key:"order_id", id:job.order_id };
}

async function readyToSend(c, job, hash) {
  const config = moloniConfig();
  const [[state]] = await c.execute(
    "SELECT enabled FROM moloni_connections WHERE company_id=?",
    [job.company_id],
  );
  if (
    !state?.enabled ||
    config.companyId !== job.company_id ||
    config.keyStatus !== "configured" ||
    (await invoicePolicy(job.company_id, c)).mode !== job.mode
  )
    throw new InvoiceProblem("paused");
  if (fingerprint(await buildPlan(c, job)) !== hash)
    throw new InvoiceProblem("orderChanged");
}

async function processOne(c, job, signal) {
  const {table,key,id} = target(job);
  const plan = await buildPlan(c, job);
  const hash = fingerprint(plan);
  if (job.request_hash && job.request_hash !== hash)
    throw new InvoiceProblem("orderChanged");
  await checkReceiptAccount(job, plan, signal);
  if (job.settlement) await checkAdvance(job, plan, signal);
  let doc = await findReceipt(job, signal);
  if (job.phase === "pending") {
    if (doc) throw new InvoiceProblem("referenceConflict");
    await readyToSend(c, job, hash);
    // Persist BEFORE sending: after a crash, only look up this reference. A missing
    // response cannot prove that the remote system did not create the document.
    const noManualAdvance = plan.advances ? ` AND NOT EXISTS (
      SELECT 1 FROM moloni_rental_entries e JOIN order_items i ON i.id=e.order_item_id
      WHERE e.company_id=? AND i.order_id=? AND e.kind='advance')` : "";
    const [claimed] = await c.execute(
      `UPDATE ${table} SET phase='creating',request_hash=? WHERE ${key}=? AND phase='pending'${noManualAdvance}`,
      plan.advances ? [hash,id,job.company_id,job.order_id] : [hash, id],
    );
    if (claimed.affectedRows !== 1) throw new InvoiceProblem("orderChanged");
    doc = await sendReceipt(job, plan, signal);
  }
  if (!doc) throw new InvoiceProblem("uncertain");
  verifyReceipt(job, plan, doc);
  if (doc.status === 0 && job.mode === "issue") {
    // Always close by the persisted ID. Re-read the remote draft on a separate
    // pass so any edit, refund, or pause in the meantime stops finalization.
    if (job.phase !== "finalizing") {
      await c.execute(
        `UPDATE ${table} SET phase='finalizing',document_id=?,
        attempts=0,next_attempt_at=NOW(),last_error=NULL WHERE ${key}=?`,
        [doc.documentId, id],
      );
      return;
    }
    await readyToSend(c, job, hash);
    doc = await sendReceipt(job, plan, signal);
    verifyReceipt(job, plan, doc);
    if (doc.status !== 1) throw new InvoiceProblem("uncertain");
  }
  const issued = doc.status === 1;
  const number = issued ? (job.document_type ?? "FR") + " " + doc.documentSetName + "/" + doc.number : null;
  const recordAdvances = issued && plan.advances?.length;
  if (recordAdvances) await c.beginTransaction();
  try {
    await c.execute(
      `UPDATE ${table} SET phase=?, document_id=?, document_number=?,
       last_error=NULL,next_attempt_at=NULL WHERE ${key}=?`,
      [issued ? "issued" : "draft", doc.documentId, number, id],
    );
    if (recordAdvances) {
      await saveAdvances(c,job,plan,doc,number);
      await c.commit();
    }
  } catch (error) {
    if (recordAdvances) await c.rollback();
    throw error;
  }
  if (job.source_kind || job.settlement) return;
  await recordActivity(
    {
      companyId: job.company_id,
      kind: "FR",
      id: job.order_id,
      action: "sync",
      remoteId: doc.documentId,
      state: issued ? "issued" : "draft",
      number,
    },
    c,
  );
}

const transient = new Set([
  "unavailable",
  "timeout",
  "limited",
  "uncertain",
  "paused",
]);
async function attempt(c, job) {
  const signal = AbortSignal.timeout(25000);
  try {
    await processOne(c, job, signal);
  } catch (e) {
    // No remote response body, customer data or secrets in diagnostics.
    const reason =
      e instanceof InvoiceProblem
        ? e.message
        : signal.aborted
          ? "timeout"
          : e.code === "ER_DUP_ENTRY"
            ? "referenceConflict"
            : "unavailable";
    const retry = transient.has(reason) && job.attempts < 6;
    const {table,key,id} = target(job);
    if (!job.source_kind && !job.settlement) await recordActivity(
      {
        companyId: job.company_id,
        kind: "FR",
        id: job.order_id,
        action: "sync",
        remoteId: job.document_id,
        error: reason,
      },
      c,
    );
    await c.execute(
      `UPDATE ${table} SET last_error=?,attempts=attempts+1,
      next_attempt_at=IF(?,TIMESTAMPADD(SECOND,?,NOW()),NULL) WHERE ${key}=?`,
      [
        reason,
        Number(retry),
        30 * 2 ** Math.min(job.attempts, 6),
        id,
      ],
    );
  }
}

export async function processDueInvoices() {
  const { companyId, keyStatus } = moloniConfig();
  const { mode } = invoiceConfig();
  if (mode === "off" || !companyId || keyStatus !== "configured") return;
  // Leave pending and retried jobs intact instead of consuming their attempts.
  if (mode === "issue" && !issuanceOpen()) return;
  await withInvoiceLock(companyId, async (c) => {
    const current = await invoicePolicy(companyId, c);
    if (current.mode !== mode) return;
    const cutoff = mode === "issue" ? current.policy.startsAt : 0;
    if (mode === "issue" && process.env.MOLONI_RENTAL_APPROVAL) {
      for (const settlement of await dueSettlements(c,companyId,current.revision,cutoff))
        await attempt(c,settlement);
    }
    if (mode === "issue" && (process.env.MOLONI_DEPOSIT_APPROVAL || process.env.MOLONI_GIFT_CARD_APPROVAL)) {
      const [events] = await c.execute(
        `SELECT * FROM moloni_operation_documents WHERE company_id=? AND fiscal_revision=?
         AND phase IN ('pending','creating','finalizing') AND next_attempt_at<=NOW()
         AND document_type IN ('FT','FR') AND event_ms BETWEEN ? AND ?
         AND ((?=1 AND source_kind='supplement') OR (?=1 AND source_kind IN ('voucher','expiry')))
         ORDER BY next_attempt_at,id LIMIT 5`,
        [companyId,current.revision,cutoff,Date.now(),Number(!!process.env.MOLONI_DEPOSIT_APPROVAL),
          Number(!!process.env.MOLONI_GIFT_CARD_APPROVAL)]);
      for (const event of events) await attempt(c,{...event,mode,cutoff});
    }
    for (let i = 0; i < 10; i++) {
      const [[job]] = await c.execute(
        `SELECT j.* FROM moloni_order_invoices j JOIN moloni_connections m ON m.company_id=j.company_id
         JOIN orders o ON o.id=j.order_id
         WHERE j.company_id=? AND m.enabled=1 AND j.mode=? AND j.next_attempt_at<=NOW()
           AND UNIX_TIMESTAMP(o.paid_at)*1000 BETWEEN ? AND ?
           AND j.phase IN ('pending','creating','finalizing')
         ORDER BY j.next_attempt_at,j.order_id LIMIT 1`,
        [companyId, mode, cutoff, Date.now()],
      );
      if (!job) break;
      await attempt(c, { ...job, cutoff });
    }
  });
}

export async function issuedInvoice(orderId, userId) {
  const [invoice] = await query(
    `SELECT j.company_id,j.document_id,j.document_number,j.reference,${receiptTotal} AS total_eur
    FROM moloni_order_invoices j JOIN orders o ON o.id=j.order_id
    WHERE j.company_id=:companyId AND j.order_id=:orderId AND j.phase='issued'
    AND (:userId IS NULL OR o.user_id=:userId)`,
    { companyId: moloniConfig().companyId, orderId, userId },
  );
  return invoice;
}

export async function invoiceQueue(companyId) {
  const items = await query(
    `SELECT j.order_id AS orderId,o.order_number AS orderNumber,j.mode,j.phase,
      j.document_number AS documentNumber,j.last_error AS reason,j.attempts,
      j.next_attempt_at IS NULL AND j.last_error IS NOT NULL AS blocked
    FROM moloni_order_invoices j JOIN orders o ON o.id=j.order_id
    WHERE j.company_id=:companyId
    ORDER BY (j.last_error IS NOT NULL) DESC, j.updated_at DESC, j.order_id DESC LIMIT 50`,
    { companyId },
  );
  return { companyId, ...(await invoicePolicy(companyId)), items };
}

export async function retryInvoice(companyId, orderId) {
  const { mode, revision, policy } = await invoicePolicy(companyId);
  if (mode === "off" || !revision) return false;
  // A retry never resets an uncertain creation or promotes a draft to production.
  const result = await query(
    `UPDATE moloni_order_invoices SET next_attempt_at=NOW(),last_error=NULL,attempts=0,
    fiscal_revision=IF(phase='pending',:revision,fiscal_revision)
    WHERE company_id=:companyId AND order_id=:orderId AND mode=:mode AND next_attempt_at IS NULL
      AND last_error IS NOT NULL AND phase IN ('pending','creating','finalizing')
      AND EXISTS (SELECT 1 FROM orders WHERE id=:orderId
        AND UNIX_TIMESTAMP(paid_at)*1000 BETWEEN :cutoff AND :now)`,
    {
      companyId,
      orderId,
      mode,
      revision,
      cutoff: mode === "issue" ? policy.startsAt : 0,
      now: Date.now(),
    },
  );
  return result.affectedRows === 1;
}
