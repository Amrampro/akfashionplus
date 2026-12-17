import { db, transaction } from "../config/database.js";

const documents = {
  FT: "invoice",
  FR: "invoiceReceipt",
  RE: "receipt",
  NC: "creditNote",
};
const operations = [
  "sale",
  "second_hand",
  "rental",
  "shipping",
  "deposit",
  "gift",
];
const validId = (id) => Number.isSafeInteger(id) && id > 0;
const validText = (s) =>
  typeof s === "string" && s.trim() && s.length <= 512 && !s.includes("apik:");

export function fiscalCatalog({
  companyId,
  name,
  fiscalZone,
  sets,
  payments,
  taxes,
}) {
  const zone = fiscalZone.fiscalZone;
  const reasons = fiscalZone.exemption?.reasons;
  if (
    !validText(zone) ||
    !Array.isArray(reasons) ||
    [...sets, ...payments, ...taxes].some(
      (item) => !Number.isInteger(item?.visible),
    )
  )
    return null;
  const vatTypes = new Set(
    fiscalZone.fiscalZoneFinanceTypes
      .filter((t) => t?.isVAT === true && validId(t.id))
      .map((t) => t.id),
  );
  const visible = (items) => items.filter((item) => item?.visible === 1);
  const series = {};
  const visibleSets = visible(sets);
  if (
    visibleSets.some(
      (set) =>
        set.companyId !== companyId ||
        !Array.isArray(set.documentTypes) ||
        set.documentTypes.some((d) => !validText(d?.documentType?.apiCode)),
    )
  )
    return null;
  for (const [code, apiCode] of Object.entries(documents)) {
    series[code] = [];
    for (const set of visibleSets) {
      const doc = set.documentTypes.find(
        (d) => d.documentType.apiCode === apiCode,
      );
      if (doc)
        series[code].push({
          id: set.documentSetId,
          name: set.name,
          active: doc.at?.state === "active",
        });
    }
  }
  const methods = visible(payments).map((p) => ({
    id: p.paymentMethodId,
    name: p.name,
  }));
  const vat = visible(taxes)
    .filter(
      (t) =>
        t.fiscalZone === zone &&
        vatTypes.has(t.fiscalZoneFinanceType) &&
        Number.isFinite(t.value) &&
        t.value > 0 &&
        !t.exemptionReason,
    )
    .map((t) => ({ id: t.taxId, name: t.name, value: t.value }));
  const exemptions = reasons
    .filter((r) => r && !r.legacy)
    .map((r) => ({ code: r.code, name: r.name }));
  for (const list of [...Object.values(series), methods, vat]) {
    if (
      list.some((row) => !validId(row.id) || !validText(row.name)) ||
      new Set(list.map((row) => row.id)).size !== list.length
    )
      return null;
  }
  if (
    exemptions.some((r) => !validText(r.code) || !validText(r.name)) ||
    new Set(exemptions.map((r) => r.code)).size !== exemptions.length
  )
    return null;
  return {
    companyName: name.trim(),
    zone,
    series,
    payments: methods,
    vat,
    exemptions,
  };
}

// A draft may be incomplete but every selection must come from this company's catalog.
function choices(catalog) {
  const allowed = new Map([
    ["priceBasis", new Set(["inclusive", "exclusive"])],
  ]);
  for (const [code, list] of Object.entries(catalog.series)) {
    allowed.set(
      "series." + code,
      new Set(list.filter((s) => s.active).map((s) => String(s.id))),
    );
  }
  const methods = new Set(catalog.payments.map((p) => String(p.id)));
  allowed.set("payments.stripe", methods);
  allowed.set("payments.gift_card", methods);
  const rules = new Set([
    ...catalog.vat.map((t) => "vat:" + t.id),
    ...catalog.exemptions.map((r) => "exempt:" + r.code),
  ]);
  for (const country of ["PT", "AO"]) {
    for (const item of operations) allowed.set(country + "." + item, rules);
  }
  return allowed;
}

export function reconcile(previous, catalog) {
  const allowed = choices(catalog);
  const draft = {};
  let removed = 0;
  for (const [key, value] of Object.entries(previous.draft)) {
    const changedRate =
      value.startsWith("vat:") &&
      previous.catalog.vat.find((t) => "vat:" + t.id === value)?.value !==
        catalog.vat.find((t) => "vat:" + t.id === value)?.value;
    const changedZone =
      /^(PT|AO)\./.test(key) && previous.catalog.zone !== catalog.zone;
    if (changedRate || changedZone || !allowed.get(key)?.has(value)) removed++;
    else draft[key] = value;
  }
  return { draft, removed };
}

const decode = (value) =>
  typeof value === "string" ? JSON.parse(value) : value;

export async function fiscalSettings(companyId, connection = db) {
  const [[row]] = await connection.execute(
    `SELECT revision, catalog, draft, UNIX_TIMESTAMP(synced_at)*1000 AS syncedAt,
            UNIX_TIMESTAMP(saved_at)*1000 AS savedAt
     FROM moloni_fiscal_settings WHERE company_id = ?`,
    [companyId],
  );
  if (!row)
    return {
      companyId,
      revision: 0,
      catalog: null,
      draft: {},
      syncedAt: null,
      savedAt: null,
    };
  return {
    companyId,
    ...row,
    catalog: decode(row.catalog),
    draft: decode(row.draft),
  };
}

export function updateFiscalSettings({
  companyId,
  revision,
  actor,
  catalog,
  draft,
}) {
  return transaction(async (connection) => {
    // The parent also serializes the first import and a simultaneous connection pause.
    const [[state]] = await connection.execute(
      "SELECT enabled FROM moloni_connections WHERE company_id = ? FOR UPDATE",
      [companyId],
    );
    if (state?.enabled !== 1) return { error: "moloni.paused" };
    const current = await fiscalSettings(companyId, connection);
    if (revision !== current.revision) return { error: "moloni.fiscal.stale" };
    let removed = 0;
    if (catalog) {
      const clean = reconcile(current, catalog);
      removed = clean.removed;
      await connection.execute(
        `INSERT INTO moloni_fiscal_settings (company_id,revision,catalog,draft,synced_at,updated_by)
         VALUES (?,1,?,?,NOW(),?)
         ON DUPLICATE KEY UPDATE revision=revision+1, catalog=VALUES(catalog),
         draft=VALUES(draft), synced_at=NOW(), saved_at=NULL, updated_by=VALUES(updated_by)`,
        [
          companyId,
          JSON.stringify(catalog),
          JSON.stringify(clean.draft),
          actor,
        ],
      );
    } else {
      if (!current.catalog) return { error: "moloni.fiscal.empty" };
      const allowed = choices(current.catalog);
      if (Object.entries(draft).some(([k, v]) => !allowed.get(k)?.has(v)))
        return { error: "moloni.fiscal.invalidDraft" };
      await connection.execute(
        `UPDATE moloni_fiscal_settings SET draft=?, revision=revision+1, saved_at=NOW(),
         updated_by=? WHERE company_id=?`,
        [JSON.stringify(draft), actor, companyId],
      );
    }
    return {
      data: { ...(await fiscalSettings(companyId, connection)), removed },
    };
  });
}
