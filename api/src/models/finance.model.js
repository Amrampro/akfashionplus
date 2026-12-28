import { transaction } from "../config/database.js";
import { depositRefunds, incomeRefund } from "./depositRefunds.model.js";

// The report follows the delivery cohort: later refunds and returns restate the
// original delivery. A refund alone never puts an item back into inventory.
const deliveredLines = `
  WITH delivered AS (
    SELECT o.id AS order_id,o.order_number,o.payment_status,
      o.discount_total_eur,o.shipping_total_eur,o.refunded_total_eur,
      i.id AS item_id,i.product_variant_id AS variant_id,i.product_name,i.sku,
      i.item_type,i.quantity,i.unit_price_eur,i.rental_days,
      CASE WHEN i.item_type='rental'
        THEN GREATEST(0,i.line_total_eur - COALESCE(i.rental_deposit_eur,0))
        ELSE i.line_total_eur END AS gross,
      CASE
        WHEN i.item_type='rental' THEN i.rental_picked_up_at
        WHEN r.status='fulfilled' THEN m.created_at
      END AS handed_at,
      CASE WHEN r.order_item_id IS NULL AND o.status='completed'
        THEN COALESCE(o.completed_at,o.paid_at,o.created_at) END AS legacy_at
    FROM orders o
    JOIN order_items i ON i.order_id=o.id
    LEFT JOIN stock_reservations r ON r.order_item_id=i.id
    LEFT JOIN inventory_movements m ON m.id=r.movement_id
    WHERE o.status<>'cancelled' AND o.payment_status IN ('paid','refunded','partially_refunded')
      AND (i.item_type<>'rental' OR i.rental_status<>'cancelled')
  ), dated AS (
    SELECT d.*, COALESCE(handed_at,legacy_at) AS delivery
    FROM delivered d WHERE COALESCE(handed_at,legacy_at) IS NOT NULL
  )
  SELECT d.order_id,d.order_number,d.item_id,d.variant_id,d.product_name,d.sku,d.item_type,
    EXISTS (SELECT 1 FROM order_items ri WHERE ri.order_id=d.order_id AND ri.item_type='rental'
      AND ri.rental_deposit_eur>0) AS has_deposit,
    d.quantity,d.unit_price_eur,d.rental_days,d.gross,d.payment_status,
    d.discount_total_eur,d.shipping_total_eur,d.refunded_total_eur,
    DATE_FORMAT(d.delivery,'%Y-%m-%d') AS day,
    a.lot_id,a.quantity AS allocated,a.returned_quantity,a.unit_cost_eur,
    p.invoice_number,p.supplier_name,p.id AS invoice_id
  FROM dated d
  JOIN (SELECT DISTINCT order_id FROM dated
        WHERE delivery >= :from AND delivery < DATE_ADD(:to,INTERVAL 1 DAY)) period_orders
    ON period_orders.order_id=d.order_id
  LEFT JOIN sale_cost_allocations a ON a.order_item_id=d.item_id
  LEFT JOIN stock_lots l ON l.id=a.lot_id
  LEFT JOIN purchase_invoice_items pi ON pi.id=l.purchase_item_id
  LEFT JOIN purchase_invoices p ON p.id=pi.invoice_id
  ORDER BY d.order_id,d.delivery,d.item_id,l.received_at,l.id`;

const periodQueries = {
  expenses: `SELECT DATE_FORMAT(expense_date,'%Y-%m') AS month, category,
    SUM(amount_excl_tax_eur) AS net, SUM(tax_eur) AS tax, COUNT(*) AS records
    FROM expenses WHERE status='posted' AND expense_date BETWEEN :from AND :to
    GROUP BY DATE_FORMAT(expense_date,'%Y-%m'),category`,
  purchases: `SELECT DATE_FORMAT(invoice_date,'%Y-%m') AS month,
    SUM(total_eur) AS gross, SUM(tax_eur) AS tax
    FROM purchase_invoices WHERE status IN ('received','reversed') AND invoice_date BETWEEN :from AND :to
    GROUP BY DATE_FORMAT(invoice_date,'%Y-%m')`,
  credits: `SELECT DATE_FORMAT(created_at,'%Y-%m') AS month,SUM(credit_eur) AS credit
    FROM purchase_returns WHERE created_at>=:from AND created_at<DATE_ADD(:to,INTERVAL 1 DAY)
    GROUP BY DATE_FORMAT(created_at,'%Y-%m')`,
  // A positive count is not income. Only the reversal of a prior loss offsets a loss.
  losses: `SELECT DATE_FORMAT(m.created_at,'%Y-%m') AS month,
    COALESCE(a.reversal_of,a.id) AS adjustment_id,
    SUM(CASE WHEN l.unit_cost_eur IS NULL THEN -l.quantity_change ELSE 0 END) AS unknown,
    SUM(-l.quantity_change * COALESCE(l.unit_cost_eur,0)) AS loss
    FROM stock_adjustments a JOIN inventory_movements m ON m.id=a.movement_id
    JOIN stock_adjustment_lots l ON l.adjustment_id=a.id
    LEFT JOIN stock_adjustments original ON original.id=a.reversal_of
    WHERE a.status='approved' AND COALESCE(original.quantity_change,a.quantity_change)<0
      AND m.created_at>=:from AND m.created_at<DATE_ADD(:to,INTERVAL 1 DAY)
    GROUP BY DATE_FORMAT(m.created_at,'%Y-%m'),COALESCE(a.reversal_of,a.id)`,
};

const cents = (value) => Math.round(Number(value) * 100);
const euros = (value) => (value == null ? null : value / 100);
const roundCost = (units) =>
  Math.sign(units) * Math.round(Math.abs(units) / 100);
const share = (amount, part, total) =>
  total
    ? Number(
        (BigInt(amount) * BigInt(part) + BigInt(Math.floor(total / 2))) /
          BigInt(total),
      )
    : 0;

function groupOrders(rows) {
  const orders = new Map();
  for (const row of rows) {
    if (!orders.has(row.order_id))
      orders.set(row.order_id, { header: row, items: new Map(), gross: 0 });
    const order = orders.get(row.order_id);
    if (!order.items.has(row.item_id)) {
      order.gross += cents(row.gross);
      order.items.set(row.item_id, {
        id: row.item_id,
        order: row.order_number,
        variantId: row.variant_id,
        sku: row.sku,
        name: row.product_name,
        day: row.day,
        type: row.item_type,
        quantity: row.quantity,
        unitPrice: row.unit_price_eur,
        days: row.rental_days,
        gross: cents(row.gross),
        costUnits: 0,
        returned: 0,
        unknown: row.item_type === "purchase" ? row.quantity : 0,
        lots: [],
      });
    }
    const item = order.items.get(row.item_id);
    if (row.lot_id) {
      const remaining = row.allocated - row.returned_quantity;
      item.returned += row.returned_quantity;
      item.unknown -= row.returned_quantity;
      if (row.unit_cost_eur !== null) {
        item.unknown -= remaining;
        item.costUnits += Math.round(row.unit_cost_eur * 10000) * remaining;
      }
      item.lots.push({
        id: row.lot_id,
        quantity: row.allocated,
        returned: row.returned_quantity,
        unitCost: row.unit_cost_eur,
        invoiceId: row.invoice_id,
        invoice: row.invoice_number,
        supplier: row.supplier_name,
      });
    }
  }
  return orders;
}

function bucket() {
  return {
    sales: 0,
    rentals: 0,
    shipping: 0,
    discount: 0,
    refunds: 0,
    unknownRefunds: 0,
    costUnits: 0,
    unknown: 0,
    sold: 0,
    returned: 0,
    expense: 0,
    expenseTax: 0,
    purchases: 0,
    purchaseTax: 0,
    credits: 0,
    lossUnits: 0,
    unknownLoss: 0,
  };
}

function totals(b) {
  const income = b.sales + b.rentals + b.shipping - b.discount - b.refunds;
  const cost = roundCost(b.costUnits);
  const loss = roundCost(b.lossUnits);
  const margin = b.unknown || b.unknownRefunds ? null : income - cost;
  return {
    sales: euros(b.sales),
    rentals: euros(b.rentals),
    shipping: euros(b.shipping),
    discount: euros(b.discount),
    refunds: b.unknownRefunds ? null : euros(b.refunds),
    unknownRefunds: b.unknownRefunds,
    revenue: b.unknownRefunds ? null : euros(income),
    knownCost: euros(cost),
    unknown: b.unknown,
    sold: b.sold,
    returned: b.returned,
    margin: euros(margin),
    rate:
      margin !== null && income > 0
        ? Math.round((margin * 10000) / income) / 100
        : null,
    expenses: euros(b.expense),
    expenseTax: euros(b.expenseTax),
    purchases: euros(b.purchases),
    purchaseTax: euros(b.purchaseTax),
    credits: euros(b.credits),
    netPurchases: euros(b.purchases - b.credits),
    loss: b.unknownLoss ? null : euros(loss),
    unknownLoss: b.unknownLoss,
    result:
      margin === null || b.unknownLoss
        ? null
        : euros(margin - b.expense - loss),
  };
}

// Use cumulative shares so rounding and mixed orders never duplicate a charge.
// The shipping charge belongs to the first actual handover, not every item.
function addSales(rows, months, { from, to }, deposits) {
  const sales = [];
  for (const { header, items, gross } of groupOrders(rows).values()) {
    const shipping = cents(header.shipping_total_eur);
    const discount = Math.min(gross, cents(header.discount_total_eur));
    const billed = gross - discount + shipping;
    const verified = incomeRefund(header.payment_status, billed,
      cents(header.refunded_total_eur), deposits.get(header.order_id), header.has_deposit);
    const unresolved = verified === null;
    const refund = verified ?? 0;
    let previous = 0,
      netPrevious = 0,
      first = true;
    const flagged = new Set();
    for (const entry of items.values()) {
      const { costUnits, ...item } = entry;
      const ship = first ? shipping : 0;
      first = false;
      const rebate =
        share(discount, previous + item.gross, gross) -
        share(discount, previous, gross);
      previous += item.gross;
      const base = item.gross - rebate + ship;
      const refunded =
        share(refund, netPrevious + base, billed) -
        share(refund, netPrevious, billed);
      netPrevious += base;
      if (item.day < from || item.day > to) continue;
      const b = months.get(item.day.slice(0, 7));
      if (item.type === "purchase") {
        b.sales += item.gross;
        b.sold += item.quantity;
        b.returned += item.returned;
      } else b.rentals += item.gross;
      if (unresolved && !flagged.has(b)) {
        b.unknownRefunds++;
        flagged.add(b);
      }
      b.shipping += ship;
      b.discount += rebate;
      b.refunds += refunded;
      b.costUnits += costUnits;
      b.unknown += item.unknown;
      const cost = roundCost(costUnits);
      sales.push({
        ...item,
        gross: euros(item.gross),
        shipping: euros(ship),
        discount: euros(rebate),
        refunds: unresolved ? null : euros(refunded),
        net: unresolved ? null : euros(base - refunded),
        cost: item.unknown ? null : euros(cost),
        margin:
          item.unknown || unresolved ? null : euros(base - refunded - cost),
      });
    }
  }
  return sales.sort((a, b) => b.day.localeCompare(a.day) || b.id - a.id);
}

const invoicePeriod =
  "i.status IN ('received','reversed') AND i.invoice_date BETWEEN :from AND :to";
const journals = {
  invoices: `SELECT i.id,DATE_FORMAT(i.invoice_date,'%Y-%m-%d') AS day,i.invoice_number,i.supplier_name,
    i.supplier_tax_number,i.payment_status,i.payment_method,i.subtotal_eur,i.discount_eur,
    i.shipping_eur,i.total_eur-i.tax_eur AS net,i.tax_eur,i.total_eur
    FROM purchase_invoices i WHERE ${invoicePeriod} ORDER BY i.invoice_date,i.id`,
  items: `SELECT i.id,DATE_FORMAT(i.invoice_date,'%Y-%m-%d') AS day,i.invoice_number,i.supplier_name,
    p.sku,p.product_name,p.quantity,p.unit_price_eur,p.tax_rate,p.tax_eur,l.id AS lot,l.unit_cost_eur
    FROM purchase_invoices i JOIN purchase_invoice_items p ON p.invoice_id=i.id
    LEFT JOIN stock_lots l ON l.purchase_item_id=p.id
    WHERE ${invoicePeriod} ORDER BY i.invoice_date,i.id,p.line_number`,
  credits: `SELECT r.id,DATE_FORMAT(r.created_at,'%Y-%m-%d') AS day,r.invoice_id,i.invoice_number,
    i.supplier_name,i.supplier_tax_number,r.credit_eur,r.reason,r.document_id
    FROM purchase_returns r JOIN purchase_invoices i ON r.invoice_id=i.id
    WHERE r.created_at>=:from AND r.created_at<DATE_ADD(:to,INTERVAL 1 DAY)
    ORDER BY r.created_at,r.id`,
  expenses: `SELECT e.id,DATE_FORMAT(e.expense_date,'%Y-%m-%d') AS day,e.reference,e.description,
    e.category,t.supplier_name,t.supplier_tax_number,e.amount_excl_tax_eur,e.tax_eur,
    e.amount_excl_tax_eur+e.tax_eur AS total_eur,e.payment_method
    FROM expenses e LEFT JOIN expense_tracking t ON t.expense_id=e.id
    WHERE e.status='posted' AND e.expense_date BETWEEN :from AND :to ORDER BY e.expense_date,e.id`,
  movements: `SELECT m.id,DATE_FORMAT(m.created_at,'%Y-%m-%d %H:%i:%s') AS day,
    v.sku,m.movement_type,m.quantity_before,m.quantity_change,m.quantity_after,
    COALESCE(o.order_number,i.invoice_number,CONCAT('#',m.reference_id)) AS reference,
    a.reason, r.id AS credit_id
    FROM inventory_movements m JOIN product_variants v ON v.id=m.product_variant_id
    LEFT JOIN order_items oi ON m.reference_type='order_item' AND oi.id=m.reference_id
    LEFT JOIN orders o ON o.id=oi.order_id
    LEFT JOIN purchase_returns r ON m.reference_type='purchase_return' AND r.id=m.reference_id
    LEFT JOIN purchase_invoices i ON i.id=IF(m.reference_type='purchase_invoice',m.reference_id,r.invoice_id)
    LEFT JOIN stock_adjustments a ON m.reference_type='stock_adjustment' AND a.id=m.reference_id
    WHERE m.created_at>=:from AND m.created_at<DATE_ADD(:to,INTERVAL 1 DAY)
    ORDER BY m.created_at,m.id`,
};

// Keep the registers and document index in the same snapshot as the dashboard.
async function exportDetails(c, read, sales, format, { from, to }) {
  const full = format === "xlsx" || format === "zip";
  const details = {};
  let remaining =
    50000 - sales.length - sales.reduce((n, s) => n + s.lots.length, 0);
  const checkSize = () => {
    if (remaining < 0)
      throw Object.assign(new Error("finance.tooLarge"), { status: 413 });
  };
  checkSize();
  for (const [key, sql] of Object.entries(journals)) {
    if (!full && format !== key) continue;
    details[key] = await read(sql + " LIMIT " + (remaining + 1));
    remaining -= details[key].length;
    checkSize();
  }
  if (!full) return details;
  // Include earlier invoices supporting current sales and credits, but never
  // add those invoices to this period's purchases or unrelated credit notes.
  const sourceIds = new Set(details.credits.map((row) => row.invoice_id));
  for (const sale of sales)
    for (const lot of sale.lots) {
      if (lot.invoiceId) sourceIds.add(lot.invoiceId);
    }
  const [documents] = await c.query(
    `
    SELECT d.id,d.invoice_id,d.expense_id,d.document_type,d.original_name,d.mime_type,d.sha256,
      COALESCE(i.invoice_number,e.reference) AS reference, r.id AS credit_id,
      OCTET_LENGTH(f.content) AS bytes
    FROM commercial_documents d
    LEFT JOIN commercial_document_files f ON f.document_id=d.id
    LEFT JOIN purchase_invoices i ON i.id=d.invoice_id
    LEFT JOIN expenses e ON e.id=d.expense_id
    LEFT JOIN purchase_returns r ON r.document_id=d.id
    WHERE (d.document_type='evidence' AND e.status='posted' AND e.expense_date BETWEEN ? AND ?)
       OR (d.document_type='credit_note' AND r.created_at>=? AND r.created_at<DATE_ADD(?,INTERVAL 1 DAY))
       OR (d.document_type IN ('invoice','payment') AND i.status IN ('received','reversed')
          AND (i.invoice_date BETWEEN ? AND ? OR i.id IN (?)))
    ORDER BY d.id`,
    [from, to, from, to, from, to, sourceIds.size ? [...sourceIds] : [0]],
  );
  return { ...details, documents };
}

export async function financeReport(period, format = null) {
  const { from, to } = period;
  const months = new Map();
  for (
    let day = new Date(from);
    day <= new Date(to);
    day.setUTCMonth(day.getUTCMonth() + 1)
  ) {
    months.set(day.toISOString().slice(0, 7), bucket());
    day.setUTCDate(1);
  }
  const categories = new Map();
  return transaction(async (c) => {
    const read = async (sql) => (await c.execute(sql, { from, to }))[0];
    const lines = await read(deliveredLines);
    const ids = [...new Set(lines.filter((l) => l.has_deposit).map((l) => l.order_id))];
    const sales = addSales(lines, months, period, await depositRefunds(c, ids));
    for (const row of await read(periodQueries.expenses)) {
      const b = months.get(row.month);
      b.expense += cents(row.net);
      b.expenseTax += cents(row.tax);
      const category = categories.get(row.category) ?? {
        records: 0,
        net: 0,
        tax: 0,
      };
      category.records += row.records;
      category.net += cents(row.net);
      category.tax += cents(row.tax);
      categories.set(row.category, category);
    }
    for (const row of await read(periodQueries.purchases)) {
      const b = months.get(row.month);
      b.purchases += cents(row.gross);
      b.purchaseTax += cents(row.tax);
    }
    for (const row of await read(periodQueries.credits))
      months.get(row.month).credits += cents(row.credit);
    // Unknown costs can only cancel against the reversal of the same loss.
    const pendingLosses = new Map();
    for (const row of await read(periodQueries.losses)) {
      const b = months.get(row.month);
      b.lossUnits += Math.round(row.loss * 10000);
      b.unknownLoss += Math.abs(row.unknown);
      if (row.unknown) {
        const id = row.adjustment_id;
        pendingLosses.set(id, (pendingLosses.get(id) ?? 0) + row.unknown);
      }
    }
    const all = bucket();
    for (const values of months.values()) {
      for (const key of Object.keys(all)) all[key] += values[key];
    }
    all.unknownLoss = 0;
    for (const quantity of pendingLosses.values())
      all.unknownLoss += Math.abs(quantity);
    all.unknownRefunds = new Set(
      sales.filter((line) => line.refunds === null).map((line) => line.order),
    ).size;
    return {
      from,
      to,
      totals: totals(all),
      sales,
      ...(format && format !== "pdf"
        ? await exportDetails(c, read, sales, format, period)
        : {}),
      months: Array.from(months, ([month, b]) => ({ month, ...totals(b) })),
      categories: Array.from(categories, ([category, b]) => ({
        category,
        records: b.records,
        net: euros(b.net),
        tax: euros(b.tax),
      })).sort((a, b) => b.net - a.net),
    };
  });
}
