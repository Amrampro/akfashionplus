// Existing web and mobile builds use the historical field names. Convert at
// the HTTP boundary only; the database and order logic use physical gifts.
export function isGiftRequest(body) {
  return Boolean(body.is_gift ?? body.resell_to_company);
}

export function giftStatus(status) {
  if (status === "ready_for_payout") return "ready_for_pickup";
  return status === "paid" ? "processed" : status;
}

function previousStatus(status) {
  if (status === "ready_for_pickup") return "ready_for_payout";
  return status === "processed" ? "paid" : status;
}

export function previousGift(row) {
  return {
    ...row,
    status: previousStatus(row.status),
    payout_amount_aoa: row.value_aoa,
    paid_at: row.processed_at,
  };
}

export function orderWithGiftAliases(row) {
  if (!row) return row;
  const result = { ...row, resell_to_company: row.is_gift };
  for (const [key, value] of Object.entries(row)) {
    if (!key.startsWith("gift_") || key.startsWith("gift_card")) continue;
    result[key.replace(/^gift_/, "resale_")] = value;
  }
  result.resale_payout_amount_aoa = row.gift_value_aoa;
  result.resale_status = previousStatus(row.gift_status);
  result.resale_statuses = row.gift_statuses?.split(", ").map(previousStatus).join(", ") ?? row.gift_statuses;
  result.resale_paid_at = row.gift_processed_at;
  return result;
}
