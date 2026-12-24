import { db } from "../config/database.js";
import { writeAudit } from "./audit.service.js";

function conflict(message) {
  throw Object.assign(new Error(message), { status: 409 });
}

export function availableQuantity(variant) {
  return Number(variant.stock_quantity) - Number(variant.reserved_quantity);
}

export function hasEnoughQuantity(variant, requestedQuantity) {
  return availableQuantity(variant) >= Number(requestedQuantity);
}

export default { availableQuantity, hasEnoughQuantity };

export async function lockVariants(connection, items) {
  const ids = [...new Set(items.map((item) => item.product_variant_id))].sort(
    (a, b) => a - b,
  );
  if (!ids.length) return new Map();
  const [rows] = await connection.query(
    "SELECT id, stock_quantity, reserved_quantity, sku, status FROM product_variants WHERE id IN (?) ORDER BY id FOR UPDATE",
    [ids],
  );
  if (rows.length !== ids.length) conflict("Variant not found");
  return new Map(rows.map((row) => [row.id, row]));
}

// The end date is the return date. One piece can cover consecutive bookings.
// Permanent sales must leave enough pieces for the busiest rental day.
function peak(rentals) {
  const changes = new Map();
  for (const { start_day, end_day, quantity } of rentals) {
    changes.set(start_day, (changes.get(start_day) || 0) + quantity);
    changes.set(end_day, (changes.get(end_day) || 0) - quantity);
  }
  let current = 0,
    maximum = 0;
  for (const day of [...changes.keys()].sort()) {
    current += changes.get(day);
    maximum = Math.max(maximum, current);
  }
  return maximum;
}

async function rentalSchedule(connection, variantId) {
  const [rows] = await connection.execute(
    `SELECT i.id, r.quantity, CAST(i.rental_start_date AS CHAR) AS start_day,
      CAST(i.rental_end_date AS CHAR) AS end_day, i.rental_status
     FROM order_items i JOIN stock_reservations r ON r.order_item_id = i.id
     WHERE i.product_variant_id = ? AND i.item_type = 'rental' AND r.status = 'reserved'`,
    [variantId],
  );
  return rows;
}

export async function rentalAvailable({
  product_variant_id,
  rental_start_date,
  rental_end_date,
  quantity,
}) {
  if (
    !Number.isSafeInteger(quantity) ||
    quantity <= 0 ||
    rental_start_date >= rental_end_date
  )
    return false;
  const [[variant]] = await db.execute(
    `SELECT pv.stock_quantity, pv.reserved_quantity FROM product_variants pv
     JOIN products p ON p.id = pv.product_id
     WHERE pv.id = ? AND pv.status = 'active' AND p.status = 'active' AND p.rental_enabled = 1
       AND DATE(?) >= CURRENT_DATE AND DATEDIFF(?, ?) > 0`,
    [product_variant_id, rental_start_date, rental_end_date, rental_start_date],
  );
  if (!variant) return false;
  const schedule = await rentalSchedule(db, product_variant_id);
  const added =
    peak([
      ...schedule,
      { start_day: rental_start_date, end_day: rental_end_date, quantity },
    ]) - peak(schedule);
  return hasEnoughQuantity(variant, added);
}

async function lines(connection, orderId) {
  const [rows] = await connection.execute(
    `SELECT i.id, i.product_variant_id, i.quantity, i.item_type, i.rental_status, i.rental_days,
       CAST(i.rental_start_date AS CHAR) AS start_day, CAST(i.rental_end_date AS CHAR) AS end_day,
       DATEDIFF(i.rental_end_date, i.rental_start_date) AS days, i.rental_start_date < CURRENT_DATE AS past,
       r.status AS reservation, r.quantity AS held
     FROM order_items i LEFT JOIN stock_reservations r ON r.order_item_id = i.id
     WHERE i.order_id = ? ORDER BY i.product_variant_id, i.id`,
    [orderId],
  );
  return rows;
}

async function changeStock(connection, variant, stockDelta, reservedDelta) {
  const stock = variant.stock_quantity + stockDelta;
  const reserved = variant.reserved_quantity + reservedDelta;
  if (reserved < 0 || stock < reserved)
    conflict("Insufficient stock for " + variant.sku);
  await connection.execute(
    "UPDATE product_variants SET stock_quantity = ?, reserved_quantity = ? WHERE id = ?",
    [stock, reserved, variant.id],
  );
  variant.stock_quantity = stock;
  variant.reserved_quantity = reserved;
}

export async function reserveOrder(connection, orderId) {
  const items = await lines(connection, orderId);
  const variants = await lockVariants(connection, items);
  for (const item of items) {
    const variant = variants.get(item.product_variant_id);
    if (variant.status !== "active" || item.reservation)
      conflict("Variant unavailable");
    let required = item.quantity;
    if (item.item_type === "rental") {
      if (
        item.past ||
        !item.days ||
        item.days < 1 ||
        item.days !== item.rental_days
      ) {
        throw Object.assign(new Error("Invalid rental dates or duration"), {
          status: 422,
        });
      }
      const schedule = await rentalSchedule(connection, variant.id);
      required = peak([...schedule, item]) - peak(schedule);
    }
    await changeStock(connection, variant, 0, required);
    await connection.execute(
      `INSERT INTO stock_reservations (order_item_id, quantity, expires_at)
       VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 30 MINUTE))`,
      [item.id, item.quantity],
    );
  }
}

export async function confirmReservations(connection, orderId) {
  await connection.execute(
    `UPDATE stock_reservations r JOIN order_items i ON i.id = r.order_item_id
     SET r.expires_at = NULL WHERE i.order_id = ? AND r.status = 'reserved'`,
    [orderId],
  );
}

async function movement(
  connection,
  variant,
  itemId,
  type,
  delta,
  actor,
  notes = null,
) {
  const [result] = await connection.execute(
    `INSERT INTO inventory_movements (product_variant_id, movement_type, quantity_change,
      quantity_before, quantity_after, reference_type, reference_id, created_by, notes)
     VALUES (?, ?, ?, ?, ?, 'order_item', ?, ?, ?)`,
    [
      variant.id,
      type,
      delta,
      variant.stock_quantity,
      variant.stock_quantity + delta,
      itemId,
      actor,
      notes,
    ],
  );
  return result.insertId;
}

async function fulfill(connection, item, variant, actor) {
  const [lots] = await connection.execute(
    `SELECT id, remaining_quantity, unit_cost_eur FROM stock_lots
     WHERE product_variant_id = ? AND remaining_quantity > 0 ORDER BY received_at, id FOR UPDATE`,
    [variant.id],
  );
  let remaining = item.held;
  for (const lot of lots) {
    const used = Math.min(remaining, lot.remaining_quantity);
    await connection.execute(
      "UPDATE stock_lots SET remaining_quantity = remaining_quantity - ? WHERE id = ?",
      [used, lot.id],
    );
    await connection.execute(
      `INSERT INTO sale_cost_allocations (order_item_id, lot_id, quantity, unit_cost_eur) VALUES (?, ?, ?, ?)`,
      [item.id, lot.id, used, lot.unit_cost_eur],
    );
    remaining -= used;
    if (!remaining) break;
  }
  if (remaining) conflict("Insufficient stock lots for " + variant.sku);
  const movementId = await movement(
    connection,
    variant,
    item.id,
    "sale",
    -item.held,
    actor,
  );
  await changeStock(connection, variant, -item.held, -item.held);
  await connection.execute(
    "UPDATE stock_reservations SET status = 'fulfilled', closed_at = NOW(), expires_at = NULL, movement_id = ? WHERE order_item_id = ?",
    [movementId, item.id],
  );
}

const inUse = ["active", "return_due", "overdue", "damaged", "lost"];

async function release(connection, item, variant, actor, returned = false) {
  let freed = item.held;
  if (item.item_type === "rental") {
    if (!returned && inUse.includes(item.rental_status))
      conflict("Rental already collected");
    const schedule = await rentalSchedule(connection, variant.id);
    freed = peak(schedule) - peak(schedule.filter((row) => row.id !== item.id));
    if (returned)
      await movement(connection, variant, item.id, "rental_return", 0, actor);
    else
      await connection.execute(
        "UPDATE order_items SET rental_status = 'cancelled' WHERE id = ?",
        [item.id],
      );
  }
  await changeStock(connection, variant, 0, -freed);
  await connection.execute(
    "UPDATE stock_reservations SET status = 'released', closed_at = NOW(), expires_at = NULL WHERE order_item_id = ?",
    [item.id],
  );
}

async function collectRental(connection, item, variant, actor) {
  if (inUse.includes(item.rental_status)) return;
  const schedule = await rentalSchedule(connection, variant.id);
  const collected = schedule.reduce(
    (sum, row) => sum + (inUse.includes(row.rental_status) ? row.quantity : 0),
    0,
  );
  if (collected + item.held > peak(schedule))
    conflict("Rental awaiting previous return");
  await movement(connection, variant, item.id, "rental_out", 0, actor);
  await connection.execute(
    "UPDATE order_items SET rental_status = 'active', rental_picked_up_at = NOW() WHERE id = ?",
    [item.id],
  );
}

// The caller holds the order lock. Historical orders without reservations stay untouched.
export async function transitionStock(
  connection,
  order,
  status,
  actor,
  itemId = null,
) {
  const cancel = status === "cancelled";
  if (!itemId && order.status === status) return;
  if (status === "pending_payment") conflict("Cannot reopen payment");
  if (order.status === "cancelled" || (order.status === "completed" && !itemId))
    conflict("Order already closed");
  if (!cancel && !["paid", "partially_refunded"].includes(order.payment_status))
    conflict("Order not paid");
  if (!cancel && status !== "completed") return;
  const items = (await lines(connection, order.id)).filter(
    (i) => i.reservation && (!itemId || i.id === itemId),
  );
  if (
    !cancel &&
    items.length &&
    items.every(
      (i) => i.reservation === "released" && i.rental_status !== "returned",
    )
  ) {
    conflict("All reservations released");
  }
  const variants = await lockVariants(connection, items);
  for (const item of items) {
    if (item.reservation === "fulfilled" && cancel)
      conflict("Item already delivered");
    if (item.reservation === "released" && !cancel && itemId)
      conflict("Gift cancelled");
    if (item.reservation !== "reserved") continue;
    const variant = variants.get(item.product_variant_id);
    if (cancel) await release(connection, item, variant, actor);
    else if (item.item_type === "purchase")
      await fulfill(connection, item, variant, actor);
    else await collectRental(connection, item, variant, actor);
  }
  if (cancel && !itemId) {
    await connection.execute(
      `UPDATE order_gifts cr JOIN order_items i ON i.id = cr.order_item_id
       SET cr.status = 'cancelled' WHERE i.order_id = ? AND cr.status NOT IN ('processed','rejected','cancelled')`,
      [order.id],
    );
  }
}

export async function transitionRental(connection, rental, status, actor) {
  if (rental.rental_status === status) return;
  const item = (await lines(connection, rental.order_id)).find(
    (row) => row.id === rental.id,
  );
  if (!item.reservation) return;
  if (item.reservation !== "reserved") conflict("Rental already closed");
  const variants = await lockVariants(connection, [item]);
  const variant = variants.get(item.product_variant_id);
  if (status === "cancelled") return release(connection, item, variant, actor);
  if (status === "returned") {
    if (!inUse.includes(item.rental_status)) conflict("Rental not collected");
    return release(connection, item, variant, actor, true);
  }
  if (!["paid", "partially_refunded"].includes(rental.payment_status))
    conflict("Order not paid");
  if (status === "active")
    return collectRental(connection, item, variant, actor);
  if (inUse.includes(status) !== inUse.includes(item.rental_status))
    conflict("Invalid rental transition");
}

export async function receiveReturn(connection, orderId, body, actor) {
  const quantity = Number(body.quantity);
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (
    !Number.isSafeInteger(quantity) ||
    quantity <= 0 ||
    !reason ||
    reason.length > 500 ||
    body.expected_returned == null
  ) {
    throw Object.assign(new Error("Invalid return details"), { status: 422 });
  }
  const item = (await lines(connection, orderId)).find(
    (i) => i.id === Number(body.order_item_id),
  );
  if (item?.reservation !== "fulfilled" || item.item_type !== "purchase")
    conflict("Item not delivered");
  const variants = await lockVariants(connection, [item]);
  const variant = variants.get(item.product_variant_id);
  const [allocations] = await connection.execute(
    `SELECT a.* FROM sale_cost_allocations a JOIN stock_lots l ON a.lot_id = l.id
     WHERE a.order_item_id = ? ORDER BY l.received_at DESC, l.id DESC FOR UPDATE`,
    [item.id],
  );
  const returned = allocations.reduce((sum, a) => sum + a.returned_quantity, 0);
  if (
    returned !== Number(body.expected_returned) ||
    returned + quantity > item.held
  )
    conflict("Return quantity changed or exceeded");
  let remaining = quantity;
  for (const allocation of allocations) {
    const restored = Math.min(
      remaining,
      allocation.quantity - allocation.returned_quantity,
    );
    if (!restored) continue;
    await connection.execute(
      "UPDATE stock_lots SET remaining_quantity = remaining_quantity + ? WHERE id = ?",
      [restored, allocation.lot_id],
    );
    await connection.execute(
      "UPDATE sale_cost_allocations SET returned_quantity = returned_quantity + ? WHERE order_item_id = ? AND lot_id = ?",
      [restored, item.id, allocation.lot_id],
    );
    remaining -= restored;
    if (!remaining) break;
  }
  if (remaining) conflict("Missing sale allocation");
  const movementId = await movement(
    connection,
    variant,
    item.id,
    "sale_cancelled",
    quantity,
    actor,
    reason,
  );
  await changeStock(connection, variant, quantity, 0);
  await writeAudit(
    {
      userId: actor,
      action: "sale.return",
      entityType: "order_item",
      entityId: item.id,
      newData: { orderId, quantity, reason, movementId },
    },
    connection,
  );
}
