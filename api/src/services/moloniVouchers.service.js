import { cardState } from "./moloniOperations.service.js";

const money = (value) => Number.isSafeInteger(value) && value >= 0;

// All values here are cents. A card is a means of payment, not a discount
// or a second sale. Keep failed refunds and released holds out of turnover.
export function voucherLedger(card, payments, movements, proposal, revision) {
  const issues = new Set();
  const issue = payments.filter((p) => p.purpose === "gift_card_purchase");
  const purchase = issue.length === 1 ? issue[0] : null;
  const credits = movements.filter((t) => t.type === "created");
  if (!purchase || purchase.method !== "stripe" || !purchase.paidAt ||
      card.source !== "customer_purchase" || purchase.amount !== card.initial ||
      credits.length !== 1 || credits[0].paymentId !== purchase.id ||
      credits[0].amount !== card.initial || credits[0].before !== 0 ||
      credits[0].after !== card.initial) issues.add("voucherOrigin");
  const refunded = issue.reduce((sum, p) => sum + p.refunded, 0);
  if (refunded || issue.some((p) => p.status === "refunded")) issues.add("cardRefund");
  const redeemed = new Set();
  const pending = new Map();
  const byId = new Map(payments.map((p) => [p.id, p]));
  let used = 0, reserved = 0;
  const history = [];
  for (const t of movements) {
    if (["created", "activated", "assigned", "blocked", "unblocked", "expired"].includes(t.type)) continue;
    if (!["payment_reserved", "payment_released", "payment_completed"].includes(t.type)) {
      issues.add("voucherAdjustment");
      continue;
    }
    const p = byId.get(t.paymentId);
    if (!p || p.method !== "gift_card" || p.purpose !== "order" ||
        !p.orderId || p.orderId !== t.orderId || !p.reference ||
        !money(t.amount) || !t.amount || t.amount !== p.amount ||
        t.before !== card.initial - used || t.reservedBefore !== reserved ||
        redeemed.has(t.paymentId)) {
      issues.add("voucherMismatch");
      continue;
    }
    if (t.type === "payment_reserved") {
      if (pending.has(p.id)) issues.add("voucherMismatch");
      pending.set(p.id, t.amount);
      reserved += t.amount;
    } else {
      const held = pending.get(p.id) ?? 0;
      pending.delete(p.id);
      reserved -= held;
      if (t.type === "payment_released") {
        if (!held || p.status !== "cancelled") issues.add("voucherMismatch");
      } else {
        if (p.status !== "succeeded" || p.orderStatus === "cancelled" ||
            p.paymentStatus !== "paid" || p.orderRefunded || p.orderPaid !== p.orderTotal ||
            p.cards + p.stripe !== p.orderTotal || p.cards < t.amount ||
            !p.orderPaidAt || p.orderPaidAt < purchase?.paidAt ||
            (card.expiresAt && p.orderPaidAt >= card.expiresAt)) issues.add("voucherOrder");
        used += t.amount;
      }
      redeemed.add(p.id);
    }
    if (t.after !== card.initial - used || t.reservedAfter !== reserved ||
        reserved > t.after || !money(t.after) || !money(reserved)) issues.add("voucherMismatch");
    history.push({ type: t.type, at: t.at, reference: p.reference, amount: t.amount,
      after: t.after, stripe: t.type === "payment_completed" ? p.stripe : null });
  }
  for (const p of payments) {
    if (p.purpose !== "order") continue;
    if ((p.status === "succeeded" && !redeemed.has(p.id)) ||
        (pending.has(p.id) !== (p.status === "reserved"))) issues.add("voucherMismatch");
  }
  if (!money(card.initial) || !card.initial || !money(card.balance) || !money(card.reserved) ||
      card.balance !== card.initial - used || card.reserved !== reserved || reserved > card.balance ||
      (card.cardStatus === "fully_used" && card.balance !== 0)) issues.add("voucherMismatch");
  if (!["active","expired","fully_used","unassigned"].includes(card.cardStatus))
    issues.add("voucherBlocked");
  if (card.expired && (!card.matured || reserved || !card.expiresAt ||
      card.expiresAt <= purchase?.paidAt)) issues.add("voucherExpiryCheck");
  const sound = issues.size === 0;
  const review = proposal && revision > 0 && proposal.revision === revision &&
    ["VFM", "VFU"].includes(proposal.treatment) ? proposal : null;
  if (proposal && !review) issues.add("voucherStale");
  const treatment = sound && review ? review.treatment : "review";
  const state = issues.has("cardRefund") ? "cardRefund" : !sound ? "cardReview" :
    cardState({ ...card, amount: purchase.amount, review });
  return {
    state, treatment, issues: [...issues], history, used, refunded,
    available: sound && !card.expired && card.cardStatus === "active" ? card.balance - reserved : 0,
    // Not proof of a taxable expiry: restitution outside Stripe still needs checking.
    expiryReview: state === "cardExpiry" ? card.balance : null,
    issueId: purchase?.id ?? null,
    canPropose: sound,
  };
}
