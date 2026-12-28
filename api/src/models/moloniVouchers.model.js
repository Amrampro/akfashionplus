import { voucherLedger } from "../services/moloniVouchers.service.js";
import { decisions } from "./moloniDecisions.model.js";
import { taxReviews } from "./moloniReviews.model.js";
import { transaction } from "../config/database.js";

export function listVouchers(companyId, page, search = "") {
  return transaction(async (c) => {
    const [rows] = await c.execute(
      `SELECT p.id,p.payment_reference AS reference,p.amount_eur AS amount,p.gift_card_id AS cardId
       FROM payments p
       WHERE p.purpose='gift_card_purchase' AND p.status IN ('succeeded','refunded')
         ${search ? `AND (LOCATE(?,p.payment_reference)>0 OR EXISTS (
           SELECT 1 FROM payments u JOIN orders o ON o.id=u.order_id
           WHERE u.gift_card_id=p.gift_card_id AND u.purpose='order' AND u.method='gift_card'
           AND LOCATE(?,o.order_number)>0))` : ""}
       ORDER BY p.id DESC LIMIT 13 OFFSET ${(page - 1) * 12}`,
      search ? [search, search] : [],
    );
    const pageRows = rows.slice(0, 12);
    const accounts = await voucherAccounts(c, companyId, pageRows.map((p) => p.cardId));
    const ids = pageRows.map(p => p.id);
    const purchases = await decisions(c,companyId,"voucher",ids);
    const expiries = await decisions(c,companyId,"expiry",ids);
    const items = pageRows.map(({ id, reference, amount, cardId }) => {
      const ledger = accounts.get(cardId);
      if (!ledger || ledger.issueId !== id)
        return { id, reference, amount, state: "cardReview", issues: ["voucherOrigin"] };
      return { id, reference, amount, state: ledger.state, review: ledger.review,
        purchase:purchases.get(id), expiry:expiries.get(id),
        balance: ledger.balance / 100, reserved: ledger.reserved / 100,
        expiresAt: ledger.expiresAt, ledger };
    });
    return { companyId, items, more: rows.length > 12, writeEnabled: false };
  });
}

// Batch by internal card id. Do not select card numbers, Stripe identifiers,
// customer information or transaction descriptions.
export async function voucherAccounts(c, companyId, cardIds) {
  const ids = [...new Set(cardIds.filter(Boolean))];
  const accounts = new Map();
  if (!ids.length) return accounts;
  const [[settings]] = await c.execute(
    "SELECT revision FROM moloni_fiscal_settings WHERE company_id=?", [companyId]);
  const [cards] = await c.query(
    `SELECT id,source,status AS cardStatus,ROUND(initial_balance_eur*100) AS initial,
       ROUND(current_balance_eur*100) AS balance,ROUND(reserved_balance_eur*100) AS reserved,
       UNIX_TIMESTAMP(expires_at)*1000 AS expiresAt, expires_at<=NOW() AS matured,
       (status='expired' OR expires_at<=NOW()) AS expired
     FROM gift_cards WHERE id IN (?)`, [ids]);
  const [payments] = await c.query(
    `SELECT p.id,p.gift_card_id AS cardId,p.order_id AS orderId,p.method,p.purpose,p.status,
       ROUND(p.amount_eur*100) AS amount,UNIX_TIMESTAMP(p.succeeded_at)*1000 AS paidAt,
       COALESCE((SELECT ROUND(SUM(r.amount_eur)*100) FROM stripe_payment_refunds r
         WHERE r.payment_id=p.id AND r.failed_at IS NULL),0) AS refunded,
       o.order_number AS reference,o.status AS orderStatus,o.payment_status AS paymentStatus,
       ROUND(o.refunded_total_eur*100) AS orderRefunded,UNIX_TIMESTAMP(o.paid_at)*1000 AS orderPaidAt,
       ROUND(o.paid_total_eur*100) AS orderPaid,ROUND(o.total_eur*100) AS orderTotal,
       COALESCE((SELECT ROUND(SUM(s.amount_eur)*100) FROM payments s WHERE s.order_id=o.id
         AND s.purpose='order' AND s.status='succeeded' AND s.method='stripe'),0) AS stripe,
       COALESCE((SELECT ROUND(SUM(s.amount_eur)*100) FROM payments s WHERE s.order_id=o.id
         AND s.purpose='order' AND s.status='succeeded' AND s.method='gift_card'),0) AS cards
     FROM payments p LEFT JOIN orders o ON o.id=p.order_id
     WHERE p.gift_card_id IN (?) AND ((p.purpose='gift_card_purchase' AND p.status IN ('succeeded','refunded'))
       OR (p.purpose='order' AND p.method='gift_card'))`, [ids]);
  const [events] = await c.query(
    `SELECT gift_card_id AS cardId,payment_id AS paymentId,order_id AS orderId,type,
       UNIX_TIMESTAMP(created_at)*1000 AS \`at\`,ROUND(amount_eur*100) AS amount,
       ROUND(balance_before_eur*100) AS \`before\`,ROUND(balance_after_eur*100) AS \`after\`,
       ROUND(reserved_before_eur*100) AS reservedBefore,ROUND(reserved_after_eur*100) AS reservedAfter
     FROM gift_card_transactions WHERE gift_card_id IN (?) ORDER BY id`, [ids]);
  const reviews = await taxReviews(c, companyId, "voucher",
    payments.filter((p) => p.purpose === "gift_card_purchase").map((p) => p.id));
  for (const card of cards) {
    const rows = payments.filter((p) => p.cardId === card.id);
    const issue = rows.find((p) => p.purpose === "gift_card_purchase");
    const review = reviews.get(issue?.id);
    const ledger = voucherLedger(card, rows, events.filter((t) => t.cardId === card.id),
      review, settings?.revision);
    accounts.set(card.id, {
      ...ledger, review: ledger.issueId ? review : undefined, paidAt: issue?.paidAt,
      expiresAt: card.expiresAt, initial: card.initial, balance: card.balance, reserved: card.reserved,
    });
  }
  return accounts;
}
