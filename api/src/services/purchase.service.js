// Values used for money calculations are integers (cents, 1/10000 EUR or
// basis points). Round once per invoice line, never from a browser total.
export function check(value, code = "invalid", status = 422) {
  if (!value)
    throw Object.assign(new Error("purchase." + code), {
      purchaseStatus: status,
    });
}

export function integer(value, max = Number.MAX_SAFE_INTEGER) {
  check(
    /^[1-9]\d*$/.test(String(value)) &&
      Number(value) <= max &&
      (typeof value === "number" || typeof value === "string"),
  );
  return Number(value);
}

export function decimal(value, digits = 2) {
  check(typeof value === "string" || typeof value === "number");
  const raw = String(value).trim().replace(",", ".");
  check(/^\d{1,10}(\.\d+)?$/.test(raw));
  const [whole, fraction = ""] = raw.split(".");
  check(fraction.length <= digits);
  return Number(whole + fraction.padEnd(digits, "0"));
}

export function text(value, limit, required = false) {
  check(value == null || typeof value === "string");
  const result = value?.trim() || null;
  check((!required || result) && (!result || result.length <= limit));
  return result;
}

export function payment(data) {
  check(
    ["paid", "unpaid", "partial", "refunded"].includes(data.payment_status),
  );
  check(
    ["bank", "cash", "card", "other", null].includes(
      data.payment_method || null,
    ),
  );
  return {
    payment_status: data.payment_status,
    payment_method: data.payment_method || null,
  };
}

function prorate(amount, weight, sum) {
  if (!sum) return 0;
  return Number(
    (BigInt(amount) * BigInt(weight) + BigInt(Math.floor(sum / 2))) /
      BigInt(sum),
  );
}

export function calculate(data) {
  const date = data.invoice_date;
  check(
    typeof date === "string" &&
      /^[1-9]\d{3}-\d\d-\d\d$/.test(date) &&
      Number.isFinite(Date.parse(date)) &&
      new Date(date).toISOString().slice(0, 10) === date,
  );
  check(
    Array.isArray(data.items) && data.items.length && data.items.length <= 100,
  );
  const items = data.items.map((item) => {
    const variantId = integer(item?.product_variant_id);
    const quantity = integer(item.quantity, 1000000);
    const price = decimal(item.unit_price_eur, 4);
    const rate = decimal(item.tax_rate ?? 0);
    check(rate <= 10000 && Number.isSafeInteger(price * quantity));
    return {
      variantId,
      quantity,
      price,
      rate,
      base: prorate(price, quantity, 100),
    };
  });
  const subtotal = items.reduce((sum, line) => sum + line.base, 0);
  const discount = decimal(data.discount_eur ?? 0);
  const shipping = decimal(data.shipping_eur ?? 0);
  let tax = decimal(data.shipping_tax_eur ?? 0);
  check(subtotal + shipping < 1e12 && discount <= subtotal && tax <= shipping);
  // Allocate transport and the invoice discount by value, using running
  // totals so the line shares always add back to the exact invoice cents.
  const weight = subtotal || items.reduce((s, i) => s + i.quantity, 0);
  let previous = 0;
  for (const line of items) {
    const next = previous + (subtotal ? line.base : line.quantity);
    const share = (amount) =>
      prorate(amount, next, weight) - prorate(amount, previous, weight);
    const net = line.base - share(discount);
    line.net = net;
    line.tax = prorate(net, line.rate, 10000);
    tax += line.tax;
    line.cost = prorate(net + share(shipping), 100, line.quantity) / 10000;
    previous = next;
  }
  return {
    items,
    header: {
      supplier_id: integer(data.supplier_id),
      invoice_number: text(data.invoice_number, 120, true),
      invoice_date: date,
      ...payment(data),
      notes: text(data.notes, 4000),
      subtotal_eur: subtotal / 100,
      discount_eur: discount / 100,
      shipping_eur: shipping / 100,
      tax_eur: tax / 100,
    },
  };
}
