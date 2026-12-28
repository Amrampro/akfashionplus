// Amounts in this module are integer cents, inclusive of VAT where applicable.
// An operation draft is never an invoice or an authorization to transmit one.
// AT, Tabela dos códigos de motivo de isenção ou não liquidação.
// The SAF-T field name does not make all of these exemptions.
export const reasons = {
  M05: ["exempt", "CIVA 14.º"],
  M07: ["exempt", "CIVA 9.º"],
  M10: ["exempt", "CIVA 53.º, 1"],
  M13: ["margin", "DL 199/96"],
  M16: ["exempt", "RITI 14.º"],
  M30: ["reverse", "CIVA 2.º, 1 i)"],
  M31: ["reverse", "CIVA 2.º, 1 j)"],
  M32: ["reverse", "CIVA 2.º, 1 l)"],
  M33: ["reverse", "CIVA 2.º, 1 m)"],
  M34: ["reverse", "CIVA 2.º, 1 n)"],
  M44: ["nonLocal", "CIVA 6.º, 7+"],
  M45: ["exempt", "CIVA 58.º-A"],
  M46: ["taxFree", "DL 19/2017"],
  M99: ["nonTax", "CIVA"],
};

const eu = new Set(
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL RO SK SI ES SE".split(
    " ",
  ),
);
export function market(country) {
  if (country === "PT") return "domestic";
  if (eu.has(country)) return "eu";
  return /^[A-Z]{2}$/.test(country || "") && !["XX", "ZZ"].includes(country)
    ? "international"
    : "unknown";
}

export function eligibleReason(code, item, order) {
  const place = market(order.country);
  if (!Object.hasOwn(reasons, code) || place === "unknown")
    return false;
  const goods = item.type === "purchase";
  if (code === "M13")
    return (
      goods &&
      place === "domestic" &&
      item.condition === "second_hand" &&
      item.m13 === true
    );
  if (code === "M05")
    return (
      goods && place === "international" &&
      (order.fulfillment === "delivery" || (order.country === "AO" && order.fulfillment === "pickup"))
    );
  if (code === "M16")
    return (
      goods &&
      place === "eu" &&
      order.fulfillment === "delivery" &&
      !!order.vatProvided
    );
  if (code === "M45") return place === "eu";
  if (code === "M46")
    return goods && place === "domestic" && order.fulfillment === "pickup";
  if (code === "M10") return place === "domestic";
  return true;
}

export const operations = {
  sale: "normal",
  second_hand: "margin",
  shippingSale: "normal",
  shippingUsed: "margin",
  rental: "normal",
  advance: "normal",
  deposit: "outside",
  refund: "outside",
  compensation: "outside",
  supplement: "normal",
  VFU: "atIssue",
  VFM: "deferred",
  cardUse: "underlying",
  cardExpiry: "review",
  gift: "review",
};

export const cents = (value) => Math.round(value * 100);
const amount = (n) => Number.isSafeInteger(n) && n >= 0;
// Rate in basis points. Round only the included VAT, once per line.
const inclusive = (gross, bps) =>
  Number(
    (BigInt(gross) * BigInt(bps) * 2n + BigInt(10000 + bps)) /
      (2n * BigInt(10000 + bps)),
  );
const normal = (gross) => inclusive(gross, 2300);

export function validRates(rows, categories, countries) {
  if (!Array.isArray(rows) || rows.length > 300) return false;
  const keys = new Set();
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 5) return false;
    const { country, categoryId, kind, bps, evidence } = row;
    const key = [country, categoryId, kind].join(":");
    if (
      keys.has(key) ||
      !countries.includes(country) ||
      market(country) === "unknown" ||
      !categories.some((c) => c.id === categoryId) ||
      !["sale", "rental"].includes(kind) ||
      !amount(bps) ||
      bps < 1 ||
      bps > 10000 ||
      (country === "PT" && bps !== 2300) ||
      typeof evidence !== "string" ||
      evidence.trim().length < 2 ||
      evidence.length > 160
    )
      return false;
    keys.add(key);
  }
  return true;
}

export function mainland(order) {
  const zip = order.postalCode?.trim() || "";
  // Do not infer the mainland from a PT billing address or from the currency.
  return /^[1-8]\d{3}-?\d{3}$/.test(zip);
}

// Allocate once per regime, not per SKU. Largest remainders with a fixed tie
// break prevent differences from rounding or a change in the cart's order.
export function splitShipping(shipping, items) {
  if (!amount(shipping)) return null;
  if (!shipping) return [];
  const kinds = ["sale", "second_hand", "rental"];
  const weights = new Map();
  for (const { kind, gross, rate } of items) {
    if (!kinds.includes(kind) || !amount(gross)) return null;
    const key = kind + ":" + (rate ?? "");
    const bucket = weights.get(key) ?? { kind, rate, gross: 0 };
    bucket.gross += gross;
    weights.set(key, bucket);
  }
  const buckets = [...weights.values()]
    .filter((b) => b.gross)
    .sort(
      (a, b) =>
        kinds.indexOf(a.kind) - kinds.indexOf(b.kind) ||
        (a.rate ?? 0) - (b.rate ?? 0),
    );
  const shares = freightShares(shipping, buckets);
  if (!shares) return null;
  return buckets.map(({ kind, rate }, i) => ({
    kind, gross: shares[i], ...(rate !== undefined && { rate }),
  })).filter((p) => p.gross);
}

// Inputs must already be in deterministic tie-break order. Keep zero shares
// so that the second pass (within a margin regime) stays aligned by item.
function freightShares(shipping, buckets) {
  const total = buckets.reduce((a, b) => a + b.gross, 0);
  if (!amount(total) || total === 0) return null;
  const denominator = BigInt(total);
  const parts = buckets.map(({ gross: n }) => {
    const numerator = BigInt(n) * BigInt(shipping);
    return {
      gross: Number(numerator / denominator),
      remainder: numerator % denominator,
    };
  });
  const left = shipping - parts.reduce((sum, p) => sum + p.gross, 0);
  const sorted = [...parts].sort((a, b) => Number(b.remainder - a.remainder));
  for (let i = 0; i < left; i++) sorted[i].gross++;
  return parts.map((p) => p.gross);
}

const lisbonDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Lisbon" });

// Handover starts the rental, it does not prove that the service ended.
export function rentalTiming({ status, collectedAt, returnedAt, paidAt }) {
  const timestamp = (t) => Number.isSafeInteger(t) && t > 0 && t <= 8640000000000000;
  if (!timestamp(paidAt)) return "review";
  if (["reserved", "ready_for_pickup"].includes(status) && !collectedAt && !returnedAt) return "prepaid";
  if (!timestamp(collectedAt)) return "review";
  if (["active", "return_due", "overdue"].includes(status) && !returnedAt) return "prepaid";
  if (status !== "returned" || !timestamp(returnedAt) || returnedAt < collectedAt)
    return "review";
  if (paidAt < returnedAt) return "prepaid";
  return lisbonDay.format(paidAt) === lisbonDay.format(returnedAt) ? "direct" : "review";
}

export function rentalAccount(item, entries, continental, supplementTaxable = continental) {
  if (!amount(item.gross) || !amount(item.deposit)) return null;
  const totals = { advance: 0, refund: 0, compensation: 0, supplement: 0 };
  for (const e of entries) {
    if (!Object.hasOwn(totals, e.kind) || !amount(e.amount)) return null;
    totals[e.kind] += e.amount;
  }
  const open =
    item.deposit - totals.refund - totals.compensation - totals.supplement;
  const final = item.gross - totals.advance;
  if (!amount(open) || !amount(final)) return null;
  // Only an evidenced advance invoice can be deducted. Deduct its rounded
  // tax too, rather than recalculating it on the outstanding balance.
  const advanceVat = entries
    .filter((e) => e.kind === "advance")
    .reduce((n, e) => n + normal(e.amount), 0);
  if (
    advanceVat > normal(item.gross) ||
    normal(item.gross) - advanceVat > final
  )
    return null;
  return {
    ...totals,
    open,
    final,
    entries,
    advanceVat: continental ? advanceVat : null,
    finalVat: continental ? normal(item.gross) - advanceVat : null,
    supplementVat: supplementTaxable
      ? entries
          .filter((e) => e.kind === "supplement")
          .reduce((n, e) => n + normal(e.amount), 0)
      : null,
    prepaid: item.paidAt < item.collectedAt || rentalTiming(item) === "prepaid",
  };
}

// The original paid order is the receipt. A return ends custody of the item,
// not the guarantee. Only evidenced movements reduce the deposit balance.
export function depositLedger(item, account, stripe) {
  const blocked = { state: "depositReview", actions: [], refunds: [] };
  if (!account || !item.consistent || !item.settled || item.gift || item.discount ||
      !Number.isSafeInteger(item.paidAt) || item.paidAt <= 0 ||
      !amount(item.refunded) || (stripe?.total ?? 0) !== item.refunded || stripe?.invalid ||
      !["paid", "partially_refunded", "refunded"].includes(item.paymentStatus) ||
      (item.paymentStatus === "paid") !== (item.refunded === 0)) return blocked;
  const cancelled = item.status === "cancelled" || item.orderStatus === "cancelled";
  const ended = ["returned", "damaged", "lost"].includes(item.status) &&
    Number.isSafeInteger(item.collectedAt) && item.collectedAt > 0 &&
    Number.isSafeInteger(item.returnedAt) && item.returnedAt >= item.collectedAt;
  if (!ended && !(cancelled && !item.collectedAt && !item.returnedAt)) {
    if (!cancelled && ["reserved", "ready_for_pickup", "active", "return_due", "overdue"].includes(item.status) &&
        rentalTiming(item) === "prepaid" && !item.refunded && account.open === item.deposit)
      return { ...blocked, state: "depositWaiting" };
    return blocked;
  }
  const linked = new Set(account.entries.filter((e) => e.refundId).map((e) => e.refundId));
  const refunds = (stripe?.options ?? []).filter((r) => r.available > 0 && !linked.has(r.id));
  const unassigned = item.refunded > (stripe?.assigned ?? 0);
  if (!account.open) {
    if (unassigned && account.entries.some((e) => e.kind === "refund" && !e.refundId)) return blocked;
    return { ...blocked, state: "closed" };
  }
  if (unassigned && !refunds.length) return blocked;
  const actions = ["refund"];
  if (ended && !cancelled && !unassigned && item.paymentStatus !== "refunded")
    actions.push("compensation", "supplement");
  return {
    state: account.open === item.deposit ? "open" : "depositPartial",
    actions, refunds,
  };
}

// Local reconciliation only: an amount still to document is NOT a second
// payment. A zero balance still needs a final document with references.
function rentalDocuments(item, account, paidAt) {
  const timing = rentalTiming({ ...item, paidAt });
  if (timing === "review" || (timing === "direct" && account.advance)) return null;
  const references = account.entries.filter((e) => e.kind === "advance")
    .map((e) => e.reference?.trim());
  if (references.some((ref) => !ref) || new Set(references.map((r) => r.toUpperCase())).size !== references.length)
    return null;
  const gross = item.total - item.deposit;
  return {
    timing,
    paidAt,
    returnedAt: item.returnedAt ?? null,
    net: gross - normal(gross),
    pendingAdvance: account.prepaid ? account.final : 0,
    pendingVat: account.prepaid ? account.finalVat : 0,
    references,
    finalReady: !!item.returnedAt && (!account.prepaid || account.final === 0),
    finalNet: account.final - account.finalVat,
  };
}

export function classifyItem(item) {
  if (item.type === "rental") return "rental";
  if (item.type === "purchase" && item.condition === "new") return "sale";
  if (item.type === "purchase" && item.condition === "second_hand")
    return "second_hand";
  return "unknown";
}

export function prepareOperation(order, items, entries, rates = []) {
  const continental = order.country === "PT" && mainland(order);
  const cards = order.cards ?? [];
  const underlying =
    !order.giftCard ||
    (amount(order.giftCard) && amount(order.stripePaid ?? 0) &&
      order.giftCard + (order.stripePaid ?? 0) === order.total &&
      cards.every((c) => c.treatment === "VFM" && amount(c.amount) && c.amount > 0) &&
      cards.reduce((s, c) => s + c.amount, 0) === order.giftCard);
  const preview =
    underlying &&
    (!order.giftCard || (order.paid === order.total && !!order.paidAt)) &&
    !order.discount &&
    !order.refunded &&
    order.paymentStatus === "paid" &&
    order.status !== "cancelled";
  const rows = [];
  let review =
    !underlying ||
    !!order.discount ||
    !!order.refunded ||
    order.status === "cancelled" ||
    order.paymentStatus !== "paid" ||
    !order.paidAt ||
    order.paid !== order.total ||
    !items.length;
  for (const i of items) {
    const kind = classifyItem(i);
    const deposit = kind === "rental" ? i.deposit : 0;
    const gross = i.total - deposit;
    const taxable =
      preview &&
      !i.review &&
      amount(gross) &&
      ["sale", "rental"].includes(kind);
    // Taxable comparison only. Destination never establishes a legal place
    // of supply; no proposed rate is consumed by the issuer.
    const mapping = rates.find(
      (r) =>
        r.country === order.country &&
        r.categoryId === i.categoryId &&
        r.kind === kind,
    );
    const rate = !taxable
      ? null
      : order.country === "PT"
        ? continental
          ? 2300
          : null
        : (mapping?.bps ?? null);
    const row = {
      id: i.id,
      kind,
      name: i.name,
      gift: Boolean(i.gift),
      gross,
      deposit,
      category: i.category,
      m13: i.m13,
      review: i.review,
      choices: order.started
        ? []
        : Object.keys(reasons).filter((k) => eligibleReason(k, i, order)),
      rate,
      vat: rate ? inclusive(gross, rate) : null,
    };
    if (
      kind === "second_hand" &&
      continental &&
      preview &&
      i.m13 &&
      amount(i.cost) &&
      i.cost > 0 &&
      (!i.review || i.review.treatment === "M13")
    ) {
      row.margin = gross - i.cost;
    }
    if (i.gift || !amount(gross) || !amount(deposit) || kind === "unknown") review = true;
    if (kind === "rental") {
      row.account = rentalAccount(
        { ...i, gross, paidAt: order.paidAt },
        entries.filter((e) => e.itemId === i.id),
        taxable && continental,
        continental && !i.review && !i.gift && !order.discount && order.status !== "cancelled" &&
          (taxable || (order.paymentStatus === "partially_refunded" && !order.stripe?.invalid &&
            order.stripe?.assigned === order.refunded && order.stripe?.total === order.refunded)),
      );
      const consistent = Number.isSafeInteger(i.days) && i.days > 0 &&
        Number.isSafeInteger(i.qty) && i.qty > 0 && amount(i.daily) && i.daily > 0 &&
        i.days === i.duration && i.qty * i.days * i.daily === gross;
      // The guarantee is reviewed separately; it never prices the rental or freight.
      if (row.account && deposit > 0) {
        row.account.ledger = depositLedger({
          ...i, consistent, settled: continental && order.paid === order.total,
          paidAt: order.paidAt, refunded: order.refunded, discount: order.discount,
          paymentStatus: order.paymentStatus, orderStatus: order.status,
        }, row.account, order.stripe);
        if (row.account.ledger.state === "depositReview") row.account.supplementVat = null;
      }
      if (!row.account || i.status === "cancelled" || i.status === "not_applicable" || !consistent)
        review = true;
    }
    rows.push(row);
  }
  const freight = order.shipping && order.fulfillment !== "delivery"
    ? null : splitShipping(order.shipping, rows);
  if (
    !freight ||
    items.reduce((sum, i) => sum + i.total, 0) +
      order.shipping -
      order.discount !==
      order.total
  )
    review = true;
  const shipping = (freight || []).map((part) => ({
    ...part,
    vat: part.rate ? inclusive(part.gross, part.rate) : null,
  }));
  rows.forEach((row, i) => {
    if (row.account && continental && !review && row.vat != null)
      row.account.documents = rentalDocuments(items[i], row.account, order.paidAt);
  });
  const usedPort = shipping.find((s) => s.kind === "second_hand");
  if (usedPort && !review) {
    const used = rows.filter((r) => r.kind === "second_hand" && r.gross > 0)
      .sort((a, b) => a.id - b.id);
    // Never present a whole group as M13 on the evidence of just one lot.
    if (used.length && used.every((r) => r.margin != null)) {
      const shares = freightShares(usedPort.gross, used);
      usedPort.marginPreview = true;
      used.forEach((r, i) => { r.marginWithShipping = r.margin + shares[i]; });
    }
  }
  return {
    id: order.id,
    reference: order.reference,
    total: order.total,
    paidAt: order.paidAt,
    market: market(order.country),
    country: order.country,
    giftCard: order.giftCard,
    stripePaid: order.stripePaid ?? 0,
    cards,
    shippingTotal: order.shipping,
    continental,
    review,
    rows,
    shipping,
  };
}

export function cardState(c) {
  if (c.refunded || c.status === "refunded") return "cardRefund";
  if (!c.expired || c.balance === 0)
    return c.review?.treatment || "cardPurchase";
  if (c.review?.treatment !== "VFM") return "cardReview";
  if (
    !amount(c.balance) ||
    c.reserved ||
    c.balance > c.initial ||
    c.initial !== c.amount ||
    !["active", "expired", "unassigned"].includes(c.cardStatus)
  )
    return "cardReview";
  // A positive balance is not evidence that no refund was made elsewhere.
  return "cardExpiry";
}

export function validEntry(data) {
  return (
    data &&
    ["advance", "refund", "compensation", "supplement"].includes(data.kind) &&
    (data.kind === "advance" || data.confirmed === true) &&
    (data.refundId == null || (data.kind === "refund" &&
      Number.isSafeInteger(data.refundId) && data.refundId > 0)) &&
    Number.isSafeInteger(data.itemId) &&
    data.itemId > 0 &&
    amount(data.amount) &&
    data.amount > 0 &&
    amount(data.version) &&
    typeof data.reason === "string" &&
    data.reason.trim().length >= 3 &&
    data.reason.length <= 500 &&
    (data.refundId != null ||
      (typeof data.reference === "string" &&
        !/^stripe\s*#/i.test(data.reference.trim()) &&
        data.reference.trim().length >= 2 &&
        data.reference.length <= 100))
  );
}

export function validDraft(rules) {
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return false;
  return Object.entries(rules).every(([key, row]) => {
    if (
      !Object.hasOwn(operations, key) ||
      !row ||
      Array.isArray(row) ||
      typeof row !== "object" ||
      Object.keys(row).length !== 4
    )
      return false;
    const { document, reason, moloni, saft } = row;
    if (
      ![document, reason, moloni, saft].every(
        (s) => typeof s === "string" && !/[\u0000-\u001f]/.test(s),
      ) ||
      reason.length > 300 ||
      document.length > 90 ||
      moloni.length > 60 ||
      saft.length > 30
    )
      return false;
    // Do not route a guarantee, refund or compensation through the VAT
    // exemption selector. No free-text proposal is consumed by receiptPlan.
    for (const raw of [moloni, saft]) {
      const code = raw.trim().toUpperCase();
      if (code.startsWith("EXEMPT:")) return false;
      if (/^M\d{2}/.test(code)) {
        if (!Object.hasOwn(reasons, code)) return false;
        if (
          operations[key] === "margin"
            ? code !== "M13"
            : operations[key] === "normal" || code !== "M99"
        )
          return false;
      }
    }
    return true;
  });
}
