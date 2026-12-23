import { randomUUID } from "node:crypto";
import { moloniConfig } from "../services/moloni.service.js";

// Commit the intent with the catalogue change. Always read the current price
// at execution time; a new change supersedes even a job already in flight.
export async function queueProducts(
  connection,
  actor,
  { productId, variantId },
) {
  const { companyId } = moloniConfig();
  if (!companyId) return;
  await connection.execute(
    `INSERT INTO moloni_product_queue
       (company_id, variant_id, change_id, requested_by, next_attempt_at)
     SELECT ?,v.id,?,?,NOW()
       FROM product_variants v JOIN products p ON p.id=v.product_id
      WHERE ${variantId != null ? "v.id" : "v.product_id"}=?
        AND p.status='active' AND v.status='active' AND p.sale_enabled=1
     ON DUPLICATE KEY UPDATE change_id=VALUES(change_id), requested_by=VALUES(requested_by),
       attempts=0, next_attempt_at=NOW(), last_error=NULL`,
    [companyId, randomUUID(), actor, variantId ?? productId],
  );
}
