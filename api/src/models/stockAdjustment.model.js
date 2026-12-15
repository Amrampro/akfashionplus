import { stockTransaction } from "../config/database.js";
import { writeAudit } from "../services/audit.service.js";
import { reference } from "../utils/reference.js";

function ensure(valid, code = "invalid", status = 422) {
  if (!valid) throw Object.assign(new Error("inventory." + code), { status });
}

const reasons = new Set(["defect", "damage", "lost", "theft", "other"]);
const maxQuantity = 2147483647;
function note(value) {
  ensure(
    typeof value === "string" && value.trim() && value.length <= 500,
    "needNote",
  );
  return value.trim();
}

async function lockVariant(c, id) {
  const [[row]] = await c.execute(
    "SELECT id,stock_quantity,reserved_quantity FROM product_variants WHERE id=? FOR UPDATE",
    [id],
  );
  ensure(row, "missing", 404);
  return row;
}

function checkChange(variant, expected, delta) {
  ensure(expected === variant.stock_quantity, "stale", 409);
  ensure(
    Number.isInteger(delta) && delta !== 0 && Math.abs(delta) <= maxQuantity,
  );
  const after = expected + delta;
  ensure(
    after <= 4294967295 && after >= variant.reserved_quantity,
    "protected",
    409,
  );
}

async function request(
  c,
  variant,
  delta,
  reason,
  notes,
  actor,
  countId = null,
  reversalOf = null,
) {
  const [[pending]] = await c.execute(
    "SELECT id FROM stock_adjustments WHERE product_variant_id=? AND status='pending' LIMIT 1",
    [variant.id],
  );
  ensure(!pending, "alreadyPending", 409);
  const [created] = await c.execute(
    `INSERT INTO stock_adjustments
       (product_variant_id, quantity_change, reason, notes, created_by, count_id, reversal_of)
     VALUES (?,?,?,?,?,?,?)`,
    [variant.id, delta, reason, notes, actor.userId, countId, reversalOf],
  );
  await writeAudit(
    {
      ...actor,
      action: "stock.request",
      entityType: "stock_adjustment",
      entityId: created.insertId,
      newData: {
        variantId: variant.id,
        expected: variant.stock_quantity,
        delta,
        reason,
        notes,
        countId,
        reversalOf,
      },
    },
    c,
  );
  return created.insertId;
}

export function submitAdjustment(id, body, actor) {
  return stockTransaction(async (c) => {
    const variant = await lockVariant(c, id);
    const { quantity, expected, reason } = body;
    ensure(
      Number.isInteger(quantity) && quantity >= 0 && quantity <= maxQuantity,
    );
    ensure(expected === variant.stock_quantity, "stale", 409);
    const counting = reason === "count";
    ensure(counting || reasons.has(reason));
    const delta = counting ? quantity - expected : -quantity;
    const notes =
      delta === 0 && counting && !body.notes ? null : note(body.notes);
    let countId = null;
    if (counting) {
      const [count] = await c.execute(
        `INSERT INTO inventory_counts
          (count_reference, product_variant_id, expected_quantity, counted_quantity, counted_by)
         VALUES (?,?,?,?,?)`,
        [reference("INV"), id, expected, quantity, actor.userId],
      );
      countId = count.insertId;
      await writeAudit(
        {
          ...actor,
          action: "stock.count",
          entityType: "inventory_count",
          entityId: countId,
          newData: { variantId: id, expected, counted: quantity, notes },
        },
        c,
      );
      if (!delta) return { countId, status: "matched" };
    }
    checkChange(variant, expected, delta);
    const adjustmentId = await request(
      c,
      variant,
      delta,
      reason,
      notes,
      actor,
      countId,
    );
    return { id: adjustmentId, countId, status: "pending" };
  });
}

// Decreases follow the same FIFO order as sales. Reversals never substitute
// another lot, even when the variant still has enough total stock.
async function updateLots(c, variant, adjustment, movementId) {
  const { id, quantity_change: delta, reversal_of: original } = adjustment;
  const [lots] = await c.execute(
    `SELECT id, initial_quantity, remaining_quantity, unit_cost_eur
     FROM stock_lots WHERE product_variant_id=? ORDER BY received_at,id FOR UPDATE`,
    [variant.id],
  );
  ensure(
    lots.reduce((sum, l) => sum + l.remaining_quantity, 0) ===
      variant.stock_quantity,
    "mismatch",
    409,
  );
  async function record(lotId, change, price) {
    await c.execute(
      "INSERT INTO stock_adjustment_lots (adjustment_id,lot_id,quantity_change,unit_cost_eur) VALUES (?,?,?,?)",
      [id, lotId, change, price],
    );
  }
  async function apply(lot, change, price) {
    const after = lot.remaining_quantity + change;
    ensure(after >= 0 && after <= lot.initial_quantity, "lotUsed", 409);
    await c.execute("UPDATE stock_lots SET remaining_quantity=? WHERE id=?", [
      after,
      lot.id,
    ]);
    await record(lot.id, change, price);
  }
  if (original) {
    const [parts] = await c.execute(
      "SELECT lot_id,quantity_change,unit_cost_eur FROM stock_adjustment_lots WHERE adjustment_id=?",
      [original],
    );
    ensure(
      parts.reduce((sum, p) => sum - p.quantity_change, 0) === delta,
      "mismatch",
      409,
    );
    const byId = new Map(lots.map((l) => [l.id, l]));
    for (const part of parts) {
      const lot = byId.get(part.lot_id);
      ensure(lot, "mismatch", 409);
      await apply(lot, -part.quantity_change, part.unit_cost_eur);
    }
  } else if (delta > 0) {
    const [lot] = await c.execute(
      `INSERT INTO stock_lots (product_variant_id,source,adjustment_id,movement_id,
         received_at,initial_quantity,remaining_quantity,unit_cost_eur)
       VALUES (?,'adjustment',?,?,NOW(),?,?,NULL)`,
      [variant.id, id, movementId, delta, delta],
    );
    await record(lot.insertId, delta, null);
  } else {
    let remaining = -delta;
    for (const lot of lots) {
      if (!lot.remaining_quantity) continue;
      const used = Math.min(remaining, lot.remaining_quantity);
      await apply(lot, -used, lot.unit_cost_eur);
      remaining -= used;
      if (!remaining) break;
    }
    ensure(!remaining, "mismatch", 409);
  }
}

export function reviewAdjustment(id, action, body, actor) {
  return stockTransaction(async (c) => {
    const [[source]] = await c.execute(
      "SELECT product_variant_id FROM stock_adjustments WHERE id=?",
      [id],
    );
    ensure(source, "missing", 404);
    // Always lock the variant first, including when two admins act at once.
    const variant = await lockVariant(c, source.product_variant_id);
    const [[row]] = await c.execute(
      "SELECT * FROM stock_adjustments WHERE id=? FOR UPDATE",
      [id],
    );
    let adjustment = row;
    if (action === "reverse") {
      ensure(row.status === "approved" && !row.reversal_of, "closed", 409);
      const [[previous]] = await c.execute(
        "SELECT id FROM stock_adjustments WHERE reversal_of=?",
        [id],
      );
      ensure(!previous, "closed", 409);
      const delta = -row.quantity_change;
      checkChange(variant, body.expected, delta);
      const notes = note(body.notes);
      const inverseId = await request(
        c,
        variant,
        delta,
        "reversal",
        notes,
        actor,
        null,
        id,
      );
      adjustment = {
        id: inverseId,
        reason: "reversal",
        quantity_change: delta,
        notes,
        reversal_of: id,
      };
    } else {
      ensure(row.status === "pending", "closed", 409);
      if (action === "reject") {
        await c.execute(
          "UPDATE stock_adjustments SET status='rejected',reviewed_at=NOW(),reviewed_by=? WHERE id=?",
          [actor.userId, id],
        );
        await writeAudit(
          {
            ...actor,
            action: "stock.reject",
            entityType: "stock_adjustment",
            entityId: id,
            oldData: { status: "pending" },
            newData: { status: "rejected", notes: note(body.notes) },
          },
          c,
        );
        return { id, status: "rejected" };
      }
      ensure(action === "approve");
      checkChange(variant, body.expected, row.quantity_change);
      if (row.count_id) {
        const [[count]] = await c.execute(
          "SELECT expected_quantity,counted_quantity FROM inventory_counts WHERE id=? AND product_variant_id=?",
          [row.count_id, variant.id],
        );
        ensure(
          count &&
            count.expected_quantity === variant.stock_quantity &&
            count.counted_quantity ===
              variant.stock_quantity + row.quantity_change,
          "stale",
          409,
        );
      }
    }
    const before = variant.stock_quantity;
    const after = before + adjustment.quantity_change;
    const type = ["defect", "damage"].includes(adjustment.reason)
      ? "damage"
      : ["lost", "theft"].includes(adjustment.reason)
        ? "lost"
        : "adjustment";
    const [movement] = await c.execute(
      `INSERT INTO inventory_movements
        (product_variant_id,movement_type,quantity_change,quantity_before,quantity_after,reference_type,reference_id,created_by,notes)
       VALUES (?,?,?,?,?,'stock_adjustment',?,?,?)`,
      [
        variant.id,
        type,
        adjustment.quantity_change,
        before,
        after,
        adjustment.id,
        actor.userId,
        adjustment.notes,
      ],
    );
    await updateLots(c, variant, adjustment, movement.insertId);
    await c.execute("UPDATE product_variants SET stock_quantity=? WHERE id=?", [
      after,
      variant.id,
    ]);
    await c.execute(
      "UPDATE stock_adjustments SET status='approved',movement_id=?,reviewed_at=NOW(),reviewed_by=? WHERE id=?",
      [movement.insertId, actor.userId, adjustment.id],
    );
    await writeAudit(
      {
        ...actor,
        action: "stock." + action,
        entityType: "stock_adjustment",
        entityId: adjustment.id,
        oldData: { stock: before },
        newData: {
          stock: after,
          variantId: variant.id,
          movementId: movement.insertId,
          reversalOf: adjustment.reversal_of,
        },
      },
      c,
    );
    return { id: adjustment.id, status: "approved", before, after };
  });
}
