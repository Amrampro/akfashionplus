export async function decisions(c, companyId, kind, ids) {
  if (!ids.length) return new Map();
  const [rows] = await c.query(
    `SELECT source_id AS sourceId, reference, phase, document_number AS number,
       last_error AS error, amount_cents AS amount FROM moloni_operation_documents
       WHERE company_id=? AND source_kind=? AND source_id IN (?)`,[companyId,kind,ids]);
  return new Map(rows.map(d => [d.sourceId,d]));
}

// Only an independently confirmed record can support an order document.
// Draft tax reviews alone never release a fiscal write.
export async function confirmedRecord(c, settings, proposal, kind, id, amount, at, reviewId = null) {
  const [[decision]] = await c.execute(
    `SELECT id,amount_cents AS amount,event_ms AS eventAt,review_id AS reviewId
       FROM moloni_operation_documents WHERE company_id=? AND source_kind=? AND source_id=?
       AND treatment=? AND phase='recorded' AND document_type='record'
       AND fiscal_revision=? AND proposal_id=?`,
    [settings.companyId,kind,id,kind === "voucher" ? "VFM" : "guarantee",settings.revision,proposal.version],
  );
  return decision?.amount === amount && decision.eventAt === at && decision.reviewId === reviewId
    ? decision.id : null;
}

// Exclude only the guarantees documented separately from these orders.
export const receiptTotal = `(o.total_eur - COALESCE((
  SELECT SUM(d.amount_cents)/100 FROM moloni_operation_documents d
    JOIN order_items gi ON gi.id=d.source_id
    WHERE gi.order_id=o.id AND d.company_id=j.company_id AND d.source_kind='guarantee'
      AND d.phase='recorded' AND d.treatment='guarantee'),0))`;
