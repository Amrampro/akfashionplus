import { db } from "../config/database.js";
import { fiscalSettings } from "./moloniFiscal.service.js";
import {
  approvalMatches,
  firstIssueDate,
  firstIssueTime,
  issuanceOpen,
  moloniConfig,
} from "./moloni.service.js";

export function invoiceConfig() {
  const mode = process.env.MOLONI_INVOICE_MODE;
  const revision = Number(process.env.MOLONI_INVOICE_FISCAL_REVISION);
  return {
    mode: ["draft", "issue"].includes(mode) ? mode : "off",
    revision:
      Number.isInteger(revision) && revision > 0 && revision <= 4294967295
        ? revision
        : 0,
  };
}

const lisbon = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Lisbon",
  dateStyle: "short",
  timeStyle: "short",
});

// Resolve a calendar date, not the browser's or server's local midnight.
export function lisbonMidnight(date) {
  if (
    typeof date !== "string" ||
    !/^20\d\d-\d\d-\d\d$/.test(date) ||
    date < firstIssueDate
  )
    return null;
  const utc = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(utc)) return null;
  return (
    [utc, utc - 3600000].find((ms) => lisbon.format(ms) === date + " 00:00") ??
    null
  );
}

export async function invoicePolicy(companyId, c = db) {
  const config = invoiceConfig();
  const [[row]] = await c.execute(
    `SELECT m.enabled,p.id,p.selection,p.starts_at_ms,p.fiscal_revision
     FROM moloni_connections m LEFT JOIN moloni_issuance_policies p ON p.company_id=m.company_id
     WHERE m.company_id=? ORDER BY p.id DESC LIMIT 1`,
    [companyId],
  );
  const settings = await fiscalSettings(companyId, c);
  const series = settings.catalog?.series?.FR?.find(
    (s) => s.active && s.id === Number(settings.draft?.["series.FR"]),
  );
  const serverReady =
    config.mode === "issue" && approvalMatches(companyId, config.revision);
  const canEnable = Boolean(
    serverReady &&
    row?.enabled &&
    moloniConfig().keyStatus === "configured" &&
    settings.savedAt &&
    settings.revision === config.revision &&
    settings.catalog?.zone === "PT" &&
    series,
  );
  const selection = row?.selection ?? "off";
  const startsAt = row?.starts_at_ms ?? null;
  const armed =
    canEnable &&
    row?.fiscal_revision === config.revision &&
    ["scheduled", "issue"].includes(selection) &&
    Number.isSafeInteger(startsAt) &&
    startsAt >= firstIssueTime;
  const active = armed && issuanceOpen() && Date.now() >= startsAt;
  const mode = active ? "issue" : config.mode === "draft" ? "draft" : "off";
  return {
    mode,
    revision: config.revision,
    issueApproved: active,
    policy: {
      version: row?.id ?? 0,
      selection,
      startsAt,
      series: series?.name ?? null,
      firstDate: firstIssueDate,
      canEnable,
      serverReady,
      canStartNow: issuanceOpen(),
      status: active
        ? "issue"
        : armed
          ? "scheduled"
          : selection === "off"
            ? "off"
            : "blocked",
    },
  };
}

// A pause must not race a worker between its last check and a remote write.
export async function withInvoiceLock(companyId, action) {
  const c = await db.getConnection();
  const lock = "ak:moloni:invoices:" + companyId;
  let locked = false;
  try {
    const [[row]] = await c.execute("SELECT GET_LOCK(?,0) AS acquired", [lock]);
    locked = row.acquired === 1;
    return locked ? await action(c) : null;
  } finally {
    try {
      if (locked) await c.execute("SELECT RELEASE_LOCK(?)", [lock]);
      c.release();
    } catch {
      c.destroy();
    }
  }
}

export async function setInvoicePolicy(input, actor) {
  const { companyId } = moloniConfig();
  const { selection, version, revision, date, confirmed } = input ?? {};
  if (
    !companyId ||
    input?.companyId !== companyId ||
    confirmed !== true ||
    !["off", "issue", "scheduled"].includes(selection) ||
    !Number.isSafeInteger(version) ||
    !Number.isSafeInteger(revision) ||
    (selection !== "scheduled" && date != null)
  )
    return { error: "invalid" };
  const result = await withInvoiceLock(companyId, async (c) => {
    const current = await invoicePolicy(companyId, c);
    if (version !== current.policy.version || revision !== current.revision)
      return { error: "fiscal.stale" };
    let startsAt = null;
    if (selection !== "off") {
      if (!current.policy.canEnable || current.policy.series !== input.series)
        return { error: "invoice.approval" };
      if (selection === "issue") {
        if (!issuanceOpen() || current.issueApproved)
          return { error: "invalid" };
        // Orders have second precision. Never include a payment from earlier in this second.
        startsAt = Math.ceil(Date.now() / 1000) * 1000;
      } else {
        startsAt = lisbonMidnight(date);
        if (!startsAt || startsAt <= Date.now()) return { error: "invalid" };
      }
    }
    await c.execute(
      `INSERT INTO moloni_issuance_policies
        (company_id,fiscal_revision,selection,starts_at_ms,updated_by) VALUES (?,?,?,?,?)`,
      [companyId, revision, selection, startsAt, actor],
    );
    return invoicePolicy(companyId, c);
  });
  return result ?? { error: "fiscal.stale" };
}
