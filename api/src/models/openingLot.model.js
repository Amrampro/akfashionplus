import { query, stockTransaction } from "../config/database.js";
import { attachDocument } from "../services/commercialDocuments.service.js";
import { decimal, integer, text } from "../services/purchase.service.js";
import { writeAudit } from "../services/audit.service.js";

function requireLot(ok, key = "lotInvalid", status = 422) {
  if (!ok) throw Object.assign(new Error("inventory." + key), { status });
}

export function acquisition(data, received) {
  const { seller_status, acquisition_country, acquired_on } = data;
  const price = decimal(data.unit_price_eur, 4);
  const seller = text(data.seller_name, 190, true);
  requireLot(
    price > 0 &&
      !/[\x00-\x1f]/.test(seller) &&
      data.same_terms === true &&
      ["private", "margin_dealer", "other"].includes(seller_status) &&
      typeof acquisition_country === "string" &&
      /^[A-Z]{2}$/.test(acquisition_country) &&
      typeof acquired_on === "string" &&
      /^[1-9]\d{3}-\d\d-\d\d$/.test(acquired_on) &&
      Number.isFinite(Date.parse(acquired_on)) &&
      new Date(acquired_on).toISOString().slice(0, 10) === acquired_on &&
      acquired_on <= received &&
      acquired_on <= new Date().toISOString().slice(0, 10),
  );
  return {
    seller_name: seller,
    seller_status,
    acquisition_country,
    acquired_on,
    unit_price_eur: price / 10000,
  };
}

export function reviewForLot(id) {
  return query(
    `SELECT r.document_id,d.original_name,r.seller_name,r.seller_status,
        r.acquisition_country,DATE_FORMAT(r.acquired_on,'%Y-%m-%d') acquired_on,
        r.unit_price_eur,r.review_status
       FROM opening_lot_reviews r
       JOIN commercial_documents d ON d.id=r.document_id AND d.lot_id=r.lot_id
       WHERE r.lot_id=:id`,
    { id },
  ).then(([review]) => review ?? null);
}

export async function coveredByOpeningReview(connection, variantId) {
  const [[coverage]] = await connection.execute(
    `SELECT v.id
     FROM product_variants v JOIN stock_lots l ON l.product_variant_id=v.id
     JOIN opening_lot_reviews r ON r.lot_id=l.id AND r.review_status='m13'
     JOIN commercial_documents d ON d.id=r.document_id AND d.lot_id=l.id
     JOIN commercial_document_files f ON f.document_id=d.id
     WHERE v.id=? AND l.source='opening' AND l.unit_cost_eur=r.unit_price_eur
       AND v.stock_quantity>0 AND l.remaining_quantity=v.stock_quantity
       AND r.acquisition_country='PT' AND r.seller_status IN ('private','margin_dealer')
       AND d.document_type='evidence' AND d.sha256=SHA2(f.content,256)
       AND NOT EXISTS (SELECT 1 FROM stock_lots other
         WHERE other.product_variant_id=v.id AND other.id<>l.id AND other.remaining_quantity>0)`,
    [variantId],
  );
  return Boolean(coverage);
}

// Lock in the same order as fulfillment. Do not touch reservations, movements,
// historical sale allocations or the original receipt date.
async function lockLot(c, id, data) {
  const variant = integer(data.variant_id);
  const [[product]] = await c.execute(
    `SELECT p.condition_type, p.sale_enabled, v.stock_quantity, v.reserved_quantity
     FROM product_variants v JOIN products p ON p.id=v.product_id
     WHERE v.id=? FOR UPDATE`,
    [variant],
  );
  requireLot(product?.condition_type === "second_hand" && product.sale_enabled);
  const [lots] = await c.execute(
    `SELECT id,source,DATE_FORMAT(received_at,'%Y-%m-%d') received,
        initial_quantity,remaining_quantity,unit_cost_eur
     FROM stock_lots WHERE product_variant_id=? FOR UPDATE`,
    [variant],
  );
  const lot = lots.find((l) => l.id === id && l.source === "opening");
  requireLot(lot, "missing", 404);
  requireLot(
    lot.unit_cost_eur === null &&
      lot.initial_quantity === data.initial &&
      lot.remaining_quantity === data.remaining &&
      product.reserved_quantity <= product.stock_quantity &&
      lots.reduce((n, l) => n + l.remaining_quantity, 0) ===
        product.stock_quantity,
    "lotConflict",
    409,
  );
  const [[current]] = await c.execute(
    "SELECT * FROM opening_lot_reviews WHERE lot_id=? FOR UPDATE",
    [id],
  );
  requireLot(
    (current?.document_id ?? null) === data.document_id &&
      (!current || current.review_status === "pending"),
    "lotConflict",
    409,
  );
  return { current, lot };
}

export function submitEvidence(id, data, file, actor) {
  requireLot(file, "lotProof");
  return stockTransaction(async (c) => {
    const { current, lot } = await lockLot(c, id, data);
    const entry = acquisition(data, lot.received);
    const doc = await attachDocument(
      c,
      "lot",
      id,
      "evidence",
      file,
      actor.userId,
    );
    const values = [
      doc,
      entry.seller_name,
      entry.seller_status,
      entry.acquisition_country,
      entry.acquired_on,
      entry.unit_price_eur,
      actor.userId,
      id,
    ];
    if (current) {
      await c.execute(
        `UPDATE opening_lot_reviews SET document_id=?,seller_name=?,seller_status=?,
          acquisition_country=?,acquired_on=?,unit_price_eur=?,submitted_by=?,submitted_at=NOW()
         WHERE lot_id=?`,
        values,
      );
    } else {
      await c.execute(
        `INSERT INTO opening_lot_reviews (document_id,seller_name,seller_status,
          acquisition_country,acquired_on,unit_price_eur,submitted_by,lot_id)
         VALUES(?,?,?,?,?,?,?,?)`,
        values,
      );
    }
    await writeAudit(
      {
        ...actor,
        entityType: "stock_lot",
        entityId: id,
        action: "opening.evidence",
        oldData: current && { document: current.document_id },
        newData: {
          document: doc,
          unitPrice: entry.unit_price_eur,
          country: entry.acquisition_country,
          sellerStatus: entry.seller_status,
          date: entry.acquired_on,
          initial: lot.initial_quantity,
        },
      },
      c,
    );
    return { document_id: doc, review_status: "pending" };
  });
}

export function validateEvidence(id, data, actor) {
  const decision = data.decision;
  requireLot(data.confirmed === true && ["m13", "excluded"].includes(decision));
  return stockTransaction(async (c) => {
    const { current } = await lockLot(c, id, data);
    requireLot(current, "lotProof");
    if (decision === "m13") {
      requireLot(
        current.acquisition_country === "PT" &&
          ["private", "margin_dealer"].includes(current.seller_status),
        "lotScope",
      );
    }
    const [[file]] = await c.execute(
      `SELECT d.id FROM commercial_documents d
       JOIN commercial_document_files f ON f.document_id=d.id
       WHERE d.lot_id=? AND d.id=? AND d.document_type='evidence'
         AND d.sha256=SHA2(f.content,256) FOR UPDATE`,
      [id, current.document_id],
    );
    requireLot(file, "lotProof");
    await c.execute(
      `UPDATE opening_lot_reviews SET review_status=?,reviewed_by=?,reviewed_at=NOW()
       WHERE lot_id=?`,
      [decision, actor.userId, id],
    );
    await c.execute("UPDATE stock_lots SET unit_cost_eur=? WHERE id=?", [
      current.unit_price_eur,
      id,
    ]);
    await writeAudit(
      {
        ...actor,
        entityType: "stock_lot",
        entityId: id,
        action: "opening.review",
        oldData: { cost: null, status: "pending" },
        newData: {
          document: current.document_id,
          status: decision,
          cost: current.unit_price_eur,
        },
      },
      c,
    );
    return { review_status: decision };
  });
}
