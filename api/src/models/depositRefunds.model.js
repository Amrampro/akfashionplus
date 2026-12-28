// One confirmed refund can cover deposits on several items. Never match by
// amount alone, or expose the processor's external identifiers to the browser.
export async function depositRefunds(c, ids, lock = false) {
  const orders = new Map();
  if (!ids.length) return orders;
  const [rows] = await c.query(
    `SELECT p.order_id AS orderId,r.id,ROUND(r.amount_eur*100) AS amount,
      (r.failed_at IS NOT NULL OR p.status NOT IN ('succeeded','refunded')) AS failed,
      e.amount_cents AS assigned,i.order_id AS sourceOrder,e.kind
     FROM payments p JOIN stripe_payment_refunds r ON r.payment_id=p.id
     LEFT JOIN moloni_deposit_refunds a ON a.refund_id=r.id
     LEFT JOIN moloni_rental_entries e ON e.id=a.entry_id
     LEFT JOIN order_items i ON i.id=e.order_item_id
     WHERE p.order_id IN (?) AND p.method='stripe' AND p.purpose='order'
     ORDER BY p.order_id,r.id${lock ? " FOR UPDATE" : ""}`,
    [ids],
  );
  for (const row of rows) {
    if (!orders.has(row.orderId)) orders.set(row.orderId, { total: 0, assigned: 0, invalid: false, options: [] });
    const state = orders.get(row.orderId);
    if (row.failed) {
      if (row.assigned != null) state.invalid = true;
      continue;
    }
    if (state.options.at(-1)?.id !== row.id) {
      state.total += row.amount;
      state.options.push({ id: row.id, available: row.amount });
    }
    if (row.assigned == null) continue;
    state.assigned += row.assigned;
    const option = state.options.at(-1);
    option.available -= row.assigned;
    if (row.kind !== "refund" || row.sourceOrder !== row.orderId || option.available < 0)
      state.invalid = true;
  }
  return orders;
}

// Deposits were already excluded from rental income. A partial refund that
// might still cover an open deposit must not silently reduce rental income.
export function incomeRefund(status, billed, refunded, state, pending) {
  if (status === "refunded") return billed;
  if (state?.invalid) return null;
  if (status === "partially_refunded" && !refunded) return null;
  const rest = refunded - (state?.assigned ?? 0);
  if (rest < 0 || rest > billed || (pending && rest > 0) ||
      (state && state.total !== refunded)) return null;
  return rest;
}
