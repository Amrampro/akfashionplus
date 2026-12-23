import { moloniConfig } from "./moloni.service.js";
import { recordActivity } from "./moloniAdmin.service.js";
import {
  canWriteEntities,
  syncQueuedProduct,
  withMoloniConnection,
} from "./moloniEntities.service.js";

const temporary = new Set([
  "limited",
  "timeout",
  "unavailable",
  "fiscal.stale",
]);

async function notifyAdmins(connection, id) {
  await connection.execute(
    `INSERT INTO notifications (user_id,type,title,message,data)
     SELECT id,'moloni_product',CONCAT('Moloni ON · AK-V-',?),
       CASE preferred_language
         WHEN 'fr' THEN 'Synchronisation bloquée. Consultez Moloni ON > Fiches.'
         WHEN 'en' THEN 'Sync blocked. Check Moloni ON > Records.'
         ELSE 'Sincronização bloqueada. Consulte Moloni ON > Fichas.'
       END, ?
     FROM users WHERE role='admin' AND status='active'`,
    [id, JSON.stringify({ variantId: id })],
  );
}

async function failed(connection, companyId, job, reason) {
  const key = [companyId, job.id, job.changeId];
  if (reason === "sync.missing") {
    await connection.execute(
      "DELETE FROM moloni_product_queue WHERE company_id=? AND variant_id=? AND change_id=?",
      key,
    );
    return;
  }
  const retry = temporary.has(reason) && job.attempts < 5;
  const [result] = await connection.execute(
    `UPDATE moloni_product_queue SET attempts=attempts+1, last_error=?,
       next_attempt_at=IF(?,TIMESTAMPADD(MINUTE,?,NOW()),NULL)
     WHERE company_id=? AND variant_id=? AND change_id=?`,
    [reason, retry, 2 ** job.attempts, ...key],
  );
  if (!result.affectedRows || retry) return;
  // An alert failure must never cause a remote write to be replayed.
  await notifyAdmins(connection, job.id).catch(() =>
    console.error("Moloni product notification unavailable", job.id),
  );
}

// Use the same company lock as manual writes. Pick the job only after locking:
// a second process must see the result of the previous attempt, not a stale job.
export async function processDueProduct() {
  const { companyId, keyStatus } = moloniConfig();
  if (!companyId || keyStatus !== "configured" || !canWriteEntities()) return;
  return withMoloniConnection(companyId, true, async (connection, signal) => {
    const [[job]] = await connection.execute(
      `SELECT q.variant_id AS id,q.change_id AS changeId,q.requested_by AS actor,q.attempts
       FROM moloni_product_queue q JOIN moloni_connections m ON m.company_id=q.company_id
       WHERE q.company_id=? AND m.enabled=1 AND q.next_attempt_at<=NOW()
       ORDER BY q.next_attempt_at,q.variant_id LIMIT 1`,
      [companyId],
    );
    if (!job) return;
    let result;
    try {
      result = await syncQueuedProduct(connection, companyId, job, signal);
    } catch (error) {
      if (error.code?.startsWith("ER_")) throw error;
      result = { result: signal.aborted ? "timeout" : "unavailable" };
    }
    if (result.result === "paused") return;
    if (result.result) await failed(connection, companyId, job, result.result);
    await recordActivity(
      {
        companyId,
        actor: job.actor,
        kind: "variant",
        id: job.id,
        action: "sync",
        error: result.result,
        remoteId: result.data?.remoteId,
      },
      connection,
    );
    return result;
  });
}
