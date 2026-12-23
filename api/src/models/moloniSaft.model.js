import { query, transaction } from "../config/database.js";

export async function exportHistory(companyId, page) {
  const size = 10;
  const rows = await query(
    `SELECT e.id, e.period_month AS month, e.invoice_count AS invoices, e.file_bytes AS bytes,
            UNIX_TIMESTAMP(e.requested_at)*1000 AS requestedAt,
            UNIX_TIMESTAMP(e.completed_at)*1000 AS completedAt,
            UNIX_TIMESTAMP(e.last_download_at)*1000 AS downloadedAt,
            CONCAT_WS(' ',u.first_name,u.last_name) AS requester,
            IF(e.status='pending' AND e.requested_at < NOW() - INTERVAL 2 MINUTE, 'failed', e.status) AS status,
            e.failure
       FROM moloni_saft_exports e LEFT JOIN users u ON e.requested_by=u.id
      WHERE e.company_id=:companyId ORDER BY e.id DESC LIMIT 11 OFFSET :offset`,
    { companyId, offset: (page - 1) * size },
  );
  return { rows: rows.slice(0, size), hasNext: rows.length > size };
}

export function startExport(companyId, month, actor) {
  // Serialize only the reservation. No transaction stays open while Moloni prepares the file.
  return transaction(async (c) => {
    const [[connection]] = await c.execute(
      "SELECT enabled FROM moloni_connections WHERE company_id=? FOR UPDATE",
      [companyId],
    );
    if (!connection?.enabled) return { error: "moloni.paused" };
    await c.execute(
      `UPDATE moloni_saft_exports SET status='failed', failure='moloni.timeout', completed_at=NOW()
        WHERE company_id=? AND status='pending' AND requested_at < NOW() - INTERVAL 2 MINUTE`,
      [companyId],
    );
    const [[pending]] = await c.execute(
      "SELECT id FROM moloni_saft_exports WHERE company_id=? AND status='pending' LIMIT 1",
      [companyId],
    );
    if (pending) return { error: "moloni.saft.busy" };
    const [row] = await c.execute(
      "INSERT INTO moloni_saft_exports (company_id, period_month, requested_by) VALUES (?,?,?)",
      [companyId, month, actor],
    );
    return { id: row.insertId };
  });
}

export async function finishExport(id, result, failure) {
  const row = await query(
    `UPDATE moloni_saft_exports
        SET status=:status, completed_at=NOW(), failure=:failure,
            provider_reference=:reference, digest=:digest, invoice_count=:invoices, file_bytes=:bytes
      WHERE id=:id AND status='pending'`,
    {
      id,
      status: result ? "ready" : "failed",
      failure,
      reference: result?.reference ?? null,
      digest: result?.digest ?? null,
      invoices: result?.invoices ?? null,
      bytes: result?.file.length ?? null,
    },
  );
  return row.affectedRows === 1;
}

export async function availableExport(companyId, id) {
  const [row] = await query(
    `SELECT period_month AS month, provider_reference AS reference, digest
      FROM moloni_saft_exports WHERE company_id=:companyId AND id=:id AND status='ready'`,
    { companyId, id },
  );
  return row;
}

export function recordDownload(companyId, id) {
  return query(
    "UPDATE moloni_saft_exports SET last_download_at=NOW() WHERE company_id=:companyId AND id=:id",
    { companyId, id },
  );
}
