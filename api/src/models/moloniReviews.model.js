export async function taxReviews(c, companyId, subject, ids) {
  if (!ids.length) return new Map();
  const [rows] = await c.execute(
    `SELECT r.id,r.subject_id AS target,r.treatment,r.evidence,r.reason,r.destination,r.fiscal_revision AS revision
       FROM moloni_tax_reviews r JOIN (
         SELECT MAX(id) id FROM moloni_tax_reviews WHERE company_id=? AND subject=?
           AND subject_id IN (${ids.map(() => "?").join(",")}) GROUP BY subject_id
       ) latest ON r.id=latest.id`,
    [companyId, subject, ...ids],
  );
  return new Map(rows.map((r) => [r.target, r]));
}
