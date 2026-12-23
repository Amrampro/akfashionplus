import { query, transaction } from "../config/database.js";
import { writeAudit } from "../services/audit.service.js";

export const DEFAULT_THRESHOLD = 3;
// Cast before subtracting: legacy reservations may exceed the unsigned stock.
const available =
  "GREATEST(0, CAST(v.stock_quantity AS SIGNED) - CAST(v.reserved_quantity AS SIGNED))";
const threshold = "COALESCE(t.low_stock_threshold, " + DEFAULT_THRESHOLD + ")";
const fromVariants =
  "FROM product_variants v JOIN products p ON p.id = v.product_id";
const joinThreshold =
  "LEFT JOIN inventory_thresholds t ON t.product_variant_id = v.id";

export async function dashboardStock(withThresholds = true) {
  const limit = withThresholds ? threshold : DEFAULT_THRESHOLD;
  const source = `${fromVariants} ${withThresholds ? joinThreshold : ""}
    WHERE v.status = 'active' AND p.status = 'active'`;
  try {
    return await Promise.all([
      query(`SELECT COUNT(*) AS variants,
               COALESCE(SUM(v.stock_quantity),0) AS stock_quantity,
               COALESCE(SUM(v.reserved_quantity),0) AS reserved_quantity,
               COUNT(CASE WHEN ${available}=0 THEN 1 END) AS out_of_stock,
               COUNT(CASE WHEN ${available} BETWEEN 1 AND ${limit} THEN 1 END) AS low_stock
             ${source}`),
      query(`SELECT v.id, p.name_fr AS product_name, v.size, v.color_name,
               v.stock_quantity, v.reserved_quantity, ${available} AS available_quantity
             ${source} AND ${available} <= ${limit}
             ORDER BY available_quantity, p.name_fr, v.id LIMIT 10`),
    ]);
  } catch (error) {
    // The existing dashboard must still work before the manual SQL import.
    if (withThresholds && error.code === "ER_NO_SUCH_TABLE")
      return dashboardStock(false);
    throw error;
  }
}

export async function listStock() {
  const rows =
    await query(`SELECT v.id,v.sku,v.size,v.color_name,v.stock_quantity,v.reserved_quantity,
      p.name_fr,p.name_en,p.name_pt,p.sku product_sku,p.condition_type,p.sale_enabled,
      (v.status='active' AND p.status='active') AS active,
      ${available} available, ${threshold} threshold, t.product_variant_id IS NOT NULL customized,
      COALESCE(l.quantity,0) lot_quantity, COALESCE(l.costed,0) costed,
      COALESCE(l.known_value,0) known_value, COALESCE(l.lots,0) lots,
      l.opening_review
    ${fromVariants}
    ${joinThreshold}
    LEFT JOIN (
      SELECT product_variant_id, COUNT(*) lots, SUM(remaining_quantity) quantity,
        MAX(CASE WHEN source='opening' THEN COALESCE(r.review_status,
          IF(unit_cost_eur IS NULL,'missing','legacy')) END) opening_review,
        SUM(CASE WHEN unit_cost_eur IS NOT NULL THEN remaining_quantity ELSE 0 END) costed,
        ROUND(SUM(remaining_quantity * unit_cost_eur),2) known_value
      FROM stock_lots sl LEFT JOIN opening_lot_reviews r ON r.lot_id=sl.id
      GROUP BY product_variant_id
    ) l ON l.product_variant_id=v.id
    ORDER BY active DESC,available,v.sku`);
  return rows.map((row) => {
    // A surplus of recorded lots cannot be assigned to physical units reliably.
    const excess = row.lot_quantity > row.stock_quantity;
    const costed = excess ? 0 : row.costed;
    const unknown = row.stock_quantity - costed;
    return {
      ...row,
      status: !row.active
        ? "inactive"
        : !row.available
          ? "out"
          : row.available <= row.threshold
            ? "low"
            : "ok",
      discrepancy:
        row.lot_quantity !== row.stock_quantity ||
        row.reserved_quantity > row.stock_quantity,
      unknown,
      costed,
      known_value: excess || (!costed && unknown) ? null : row.known_value,
    };
  });
}

export function listLots(id) {
  return query(
    `SELECT l.id,l.source,l.initial_quantity,l.remaining_quantity,l.unit_cost_eur,
      DATE_FORMAT(l.received_at,'%Y-%m-%d') received_date,
      ROUND(l.remaining_quantity * l.unit_cost_eur,2) remaining_value,
      i.invoice_number,i.supplier_name
    FROM stock_lots l
    LEFT JOIN purchase_invoice_items pi ON pi.id=l.purchase_item_id
    LEFT JOIN purchase_invoices i ON i.id=pi.invoice_id
    WHERE l.product_variant_id=:id
    ORDER BY l.received_at,l.id`,
    { id },
  );
}

export function setThreshold(id, value, actor) {
  return transaction(async (connection) => {
    const [[variant]] = await connection.execute(
      "SELECT id FROM product_variants WHERE id=? FOR UPDATE",
      [id],
    );
    if (!variant) return false;
    const [[current]] = await connection.execute(
      "SELECT low_stock_threshold FROM inventory_thresholds WHERE product_variant_id=?",
      [id],
    );
    const old = current?.low_stock_threshold ?? null;
    if (old === value) return true;
    if (value === null) {
      await connection.execute(
        "DELETE FROM inventory_thresholds WHERE product_variant_id=?",
        [id],
      );
    } else {
      await connection.execute(
        `INSERT INTO inventory_thresholds
          (product_variant_id,low_stock_threshold,updated_by) VALUES(?,?,?)
          ON DUPLICATE KEY UPDATE low_stock_threshold=?,updated_by=?`,
        [id, value, actor.userId, value, actor.userId],
      );
    }
    await writeAudit(
      {
        ...actor,
        entityType: "product_variant",
        entityId: id,
        action: "inventory.threshold",
        oldData: { threshold: old },
        newData: { threshold: value },
      },
      connection,
    );
    return true;
  });
}

// Only these three views contribute SQL identifiers. All filter values are bound.
const activityViews = {
  adjustments: {
    time: "a.created_at",
    filter: "a.status",
    ref: "c.count_reference",
    joins: `stock_adjustments a
      LEFT JOIN inventory_counts c ON c.id=a.count_id
      LEFT JOIN inventory_movements m ON m.id=a.movement_id
      LEFT JOIN audit_logs req ON req.entity_type='stock_adjustment' AND req.entity_id=a.id
        AND req.action='stock.request' AND a.status='rejected'
      LEFT JOIN stock_adjustments reversal ON reversal.reversal_of=a.id
      LEFT JOIN users reviewer ON reviewer.id=a.reviewed_by`,
    actor: "a.created_by",
    columns: `a.reason, a.notes, a.status, a.quantity_change, a.reversal_of, reversal.id AS reversed_by,
      a.reviewed_at, CONCAT_WS(' ',reviewer.first_name,reviewer.last_name) AS reviewer,
      COALESCE(c.expected_quantity,m.quantity_before,CAST(JSON_EXTRACT(req.new_data,'$.expected') AS SIGNED),v.stock_quantity) AS quantity_before,
      COALESCE(c.counted_quantity,m.quantity_after,
        COALESCE(CAST(JSON_EXTRACT(req.new_data,'$.expected') AS SIGNED),CAST(v.stock_quantity AS SIGNED))+a.quantity_change) AS quantity_after,
      (SELECT JSON_UNQUOTE(JSON_EXTRACT(logs.new_data,'$.notes')) FROM audit_logs logs
       WHERE logs.entity_type='stock_adjustment' AND logs.entity_id=a.id AND logs.action='stock.reject'
       ORDER BY logs.id DESC LIMIT 1) AS rejection_note`,
  },
  counts: {
    time: "a.counted_at",
    filter: "COALESCE(adj.status,'matched')",
    ref: "a.count_reference",
    joins: `inventory_counts a LEFT JOIN stock_adjustments adj ON adj.count_id=a.id
      LEFT JOIN stock_adjustments reversal ON reversal.reversal_of=adj.id`,
    actor: "a.counted_by",
    columns: `COALESCE(adj.status,'matched') AS status, adj.notes, adj.id AS adjustment_id, reversal.id AS reversed_by,
      a.expected_quantity AS quantity_before,a.counted_quantity AS quantity_after,
      CAST(a.counted_quantity AS SIGNED)-CAST(a.expected_quantity AS SIGNED) AS quantity_change`,
  },
  movements: {
    time: "a.created_at",
    filter: "a.movement_type",
    ref: "COALESCE(o.order_number,i.invoice_number,CONCAT('#',a.reference_id))",
    actor: "a.created_by",
    joins: `inventory_movements a
      LEFT JOIN order_items oi ON a.reference_type='order_item' AND oi.id=a.reference_id
      LEFT JOIN orders o ON o.id=oi.order_id
      LEFT JOIN purchase_returns pr ON a.reference_type='purchase_return' AND pr.id=a.reference_id
      LEFT JOIN purchase_invoices i ON i.id=IF(a.reference_type='purchase_invoice',a.reference_id,pr.invoice_id)
      LEFT JOIN stock_adjustments adj ON a.reference_type='stock_adjustment' AND adj.id=a.reference_id`,
    columns: `a.movement_type, a.quantity_before, a.quantity_after, a.quantity_change, a.notes, a.reference_type,
      adj.reason,adj.reversal_of`,
  },
};

export async function listActivity(filters) {
  const view =
    Object.hasOwn(activityViews, filters.view) && activityViews[filters.view];
  const page = Number(filters.page ?? 1);
  const { q = "", from = "", to = "", filter = "" } = filters;
  const validDay = (day) =>
    !day ||
    (/^\d{4}-\d{2}-\d{2}$/.test(day) &&
      Number.isFinite(Date.parse(day)) &&
      new Date(day).toISOString().slice(0, 10) === day);
  if (
    !view ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000 ||
    ![q, from, to, filter].every(
      (x) => typeof x === "string" && x.length <= 120,
    ) ||
    !validDay(from) ||
    !validDay(to) ||
    (from && to && from > to)
  ) {
    throw Object.assign(new Error("inventory.invalid"), { status: 422 });
  }
  const params = { q: "%" + q.trim() + "%", from, to, filter };
  const source = `FROM ${view.joins}
    JOIN product_variants v ON v.id=a.product_variant_id JOIN products p ON p.id=v.product_id
    LEFT JOIN users u ON u.id=${view.actor}
    WHERE 1=1
    ${q.trim() ? "AND (CONCAT_WS(' ',v.sku,p.sku,p.name_pt,p.name_en,p.name_fr," + view.ref + ") LIKE :q OR CONCAT('#',a.id) LIKE :q)" : ""}
    ${filter ? "AND " + view.filter + "=:filter" : ""}
    ${from ? "AND " + view.time + ">=:from" : ""}
    ${to ? "AND " + view.time + "<DATE_ADD(:to,INTERVAL 1 DAY)" : ""}`;
  const size = 20;
  const rows = await query(
    `SELECT a.id, v.id AS variant_id,v.sku,v.size,v.color_name,v.stock_quantity,v.reserved_quantity,
    p.name_pt,p.name_en,p.name_fr, ${view.time} AS occurred_at, ${view.ref} AS reference,
    CONCAT_WS(' ',u.first_name,u.last_name) AS actor,${view.columns}
    ${source} ORDER BY a.id DESC LIMIT ${size + 1} OFFSET ${(page - 1) * size}`,
    params,
  );
  return { rows: rows.slice(0, size), hasNext: rows.length > size };
}
