import express from "express";
import { decideDocument } from "../services/moloniOperationDocuments.service.js";
import { rateLimit } from "express-rate-limit";
import { query } from "../config/database.js";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  requireCommercialPermission,
  requireRole,
} from "../middlewares/role.middleware.js";
import {
  moloniConfig,
  readMoloniFiscalData,
  testMoloniConnection,
} from "../services/moloni.service.js";
import {
  fiscalCatalog,
  fiscalSettings,
  updateFiscalSettings,
} from "../services/moloniFiscal.service.js";
import { fail, ok } from "../utils/apiResponse.js";
import {
  listOperations,
  proposeTreatment,
  readOperationRules,
  registerEntry,
  saveOperationRules,
} from "../models/moloniOperations.model.js";
import {
  lastClosedMonth,
  monthRange,
  retrieveSaft,
  SaftError,
} from "../services/moloniSaft.service.js";
import { sendSaft, validRecipient } from "../services/moloniSaftMail.service.js";
import {
  availableExport,
  exportHistory,
  finishExport,
  recordDownload,
  startExport,
} from "../models/moloniSaft.model.js";
import {
  creditOperation,
  listSpecial,
} from "../services/moloniCredits.service.js";
import {
  listPurchases,
  purchaseOperation,
} from "../services/moloniPurchases.service.js";
import {
  invoiceQueue,
  retryInvoice,
} from "../services/moloniInvoices.service.js";
import { invoicePolicy, setInvoicePolicy } from "../services/moloniIssuance.service.js";
import {
  administerDocument,
  downloadInvoice,
  limitInvoiceDownloads,
} from "../controllers/invoice.controller.js";
import {
  adminOverview,
  purchaseAccess,
  recordActivity,
} from "../services/moloniAdmin.service.js";
import {
  entityOperation,
  listEntities,
} from "../services/moloniEntities.service.js";

const router = express.Router();
router.use(
  (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  },
  requireAuth,
  requireRole("admin"),
  requireCommercialPermission("moloni.manage"),
);

async function connectionEnabled(companyId) {
  const [row] = await query(
    "SELECT enabled FROM moloni_connections WHERE company_id = :companyId",
    { companyId },
  );
  return row?.enabled === 1;
}

router.get("/", async (_req, res) => {
  const config = moloniConfig();
  const enabled = await connectionEnabled(config.companyId);
  const checks = await query(
    `SELECT id, result, company_name AS companyName,
            UNIX_TIMESTAMP(checked_at) * 1000 AS checkedAt
     FROM moloni_connection_checks WHERE company_id = :companyId
     ORDER BY id DESC LIMIT 10`,
    { companyId: config.companyId },
  );
  return ok(res, { ...config, enabled, checks });
});

router.put("/", async (req, res) => {
  const { companyId, keyStatus } = moloniConfig();
  const { enabled } = req.body || {};
  if (typeof enabled !== "boolean" || Object.keys(req.body).length !== 1)
    return fail(res, 422, "moloni.invalid");
  if (!companyId || (enabled && keyStatus !== "configured"))
    return fail(res, 409, "moloni.notConfigured");
  await query(
    `INSERT INTO moloni_connections (company_id, enabled, updated_by)
     VALUES (:companyId, :enabled, :actor)
     ON DUPLICATE KEY UPDATE enabled = :enabled, updated_by = :actor`,
    { companyId, enabled: Number(enabled), actor: req.user.id },
  );
  return ok(res, { enabled });
});

const limitTests = rateLimit({
  windowMs: 60000,
  limit: 5,
  keyGenerator: (req) => String(req.user.id),
  handler: (_req, res) => fail(res, 429, "moloni.limited"),
});

router.get("/saft", async (req, res) => {
  const { companyId } = moloniConfig();
  const page = Number(req.query.page ?? 1);
  if (!Number.isInteger(page) || page < 1 || page > 100000)
    return fail(res, 422, "moloni.invalid");
  return ok(res, {
    companyId,
    lastMonth: lastClosedMonth(),
    mailConfigured: !!process.env.SMTP_HOST?.trim(),
    ...(await exportHistory(companyId, page)),
  });
});

const limitSaft = rateLimit({
  windowMs: 60000,
  limit: 12,
  keyGenerator: (req) => String(req.user.id),
  handler: (_req, res) => fail(res, 429, "moloni.limited"),
});

router.use("/saft", limitSaft, async (_req, res, next) => {
  const { companyId, keyStatus } = moloniConfig();
  if (!companyId || keyStatus !== "configured")
    return fail(res, 409, "moloni.notConfigured");
  if (!(await connectionEnabled(companyId)))
    return fail(res, 409, "moloni.paused");
  res.locals.companyId = companyId;
  next();
});

router.post("/saft", async (req, res) => {
  const { companyId } = res.locals;
  if (req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  if (Object.keys(req.body).length !== 2)
    return fail(res, 422, "moloni.invalid");
  const { month } = req.body;
  let range;
  try {
    range = monthRange(month);
  } catch {
    return fail(res, 422, "moloni.saft.period");
  }
  const { id, error } = await startExport(companyId, month, req.user.id);
  if (error) return fail(res, 409, error);
  let result;
  try {
    result = await retrieveSaft(companyId, range, "generate");
  } catch (e) {
    const reason = e instanceof SaftError ? "moloni." + e.message : "moloni.unavailable";
    await finishExport(id, null, reason);
    return fail(res, 502, reason);
  }
  if (!(await finishExport(id, result, null))) return fail(res, 409, "moloni.timeout");
  return ok(res, { id, month, invoices: result.invoices });
});

router.use("/saft/:id", (req, res, next) => {
  const { id } = req.params;
  if (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))
    return fail(res, 422, "moloni.invalid");
  next();
});

router.post("/saft/:id/send", async (req, res) => {
  const { companyId } = res.locals;
  const body = req.body;
  if (body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  if (Object.keys(body).length !== 5 || body.confirmed !== true ||
      typeof body.month !== "string" ||
      (body.previousId !== null && (!Number.isSafeInteger(body.previousId) || body.previousId < 1)))
    return fail(res, 422, "moloni.invalid");
  if (!validRecipient(body.recipient))
    return fail(res, 422, "moloni.saft.invalidRecipient");
  const result = await sendSaft(companyId, req.params.id, req.user.id, body);
  if (result.error) return fail(res, result.status, result.error);
  return ok(res, result);
});

router.get("/saft/:id/download", async (req, res) => {
  const { companyId } = res.locals;
  const { id } = req.params;
  const row = await availableExport(companyId, id);
  if (!row) return fail(res, 404, "moloni.saft.notFound");
  let result;
  try {
    result = await retrieveSaft(companyId, monthRange(row.month), "download", row);
  } catch (e) {
    return fail(res, 502, e instanceof SaftError ? "moloni." + e.message : "moloni.unavailable");
  }
  await recordDownload(companyId, id);
  return res.attachment("SAF-T_PT_" + row.month + ".xml")
    .type("application/xml").set("X-Content-Type-Options", "nosniff").send(result.file);
});

router.post("/test", limitTests, async (req, res) => {
  if (Object.keys(req.body || {}).length)
    return fail(res, 422, "moloni.invalid");
  const { companyId, keyStatus } = moloniConfig();
  if (!companyId || keyStatus !== "configured")
    return fail(res, 409, "moloni.notConfigured");
  if (!(await connectionEnabled(companyId)))
    return fail(res, 409, "moloni.paused");

  const { result, companyName = null } = await testMoloniConnection();
  await query(
    `INSERT INTO moloni_connection_checks (company_id, company_name, result, checked_by)
     VALUES (:companyId, :companyName, :result, :actor)`,
    { companyId, companyName, result, actor: req.user.id },
  );
  if (result !== "verified") return fail(res, 502, "moloni." + result);
  return ok(res, { companyId, companyName, result });
});

router.get("/operations", async (req, res) => {
  const { companyId } = moloniConfig();
  const page = Number(req.query.page ?? 1);
  const search = req.query.search ?? "";
  if (!companyId) return fail(res, 409, "moloni.notConfigured");
  if (!Number.isInteger(page) || page < 1 || page > 100000 ||
      typeof search !== "string" || search.length > 80)
    return fail(res, 422, "moloni.invalid");
  return ok(res, await listOperations(companyId, page, search.trim(), req.query.scope === "deposits"));
});

const limitOperations=rateLimit({
  windowMs:60000,limit:30,keyGenerator:req=>String(req.user.id),
  handler:(_req,res)=>fail(res,429,"moloni.limited"),
});
router.post("/operations/document", limitOperations, async (req, res) => {
  const { companyId } = moloniConfig();
  if (!companyId || req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  const result = await decideDocument(companyId, req.user.id, req.body);
  if (!result) return fail(res,409,"moloni.ops.documentBlocked");
  return ok(res,result);
});
router.post("/operations/reviews", limitOperations, async (req, res) => {
  const { companyId } = moloniConfig();
  if (!companyId || req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  const result=await proposeTreatment(companyId,req.user.id,req.body);
  if(!result)return fail(res,409,"moloni.ops.invalidReview");
  return ok(res,result);
});

router.post("/operations/entries", limitOperations, async (req, res) => {
  const { companyId } = moloniConfig();
  if (!companyId || req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  if (!(await registerEntry(companyId, req.user.id, req.body)))
    return fail(res, 409, "moloni.ops.conflict");
  return ok(res, { recorded: true });
});

router.get("/operations/rules", async (_req, res) => {
  const { companyId } = moloniConfig();
  if (!companyId) return fail(res, 409, "moloni.notConfigured");
  return ok(res, await readOperationRules(companyId));
});

router.put("/operations/rules", limitOperations, async (req, res) => {
  const { companyId } = moloniConfig();
  if (!companyId || req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  const result = await saveOperationRules(companyId, req.user.id, req.body);
  if (!result) return fail(res, 409, "moloni.ops.invalidRules");
  return ok(res, result);
});

router.get("/fiscal", async (_req, res) => {
  return ok(res, await fiscalSettings(moloniConfig().companyId));
});

async function changeFiscal(req, res, refresh) {
  const { companyId, keyStatus } = moloniConfig();
  const { revision, draft } = req.body || {};
  if (!companyId || keyStatus !== "configured")
    return fail(res, 409, "moloni.notConfigured");
  if (req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    Object.keys(req.body).length !== (refresh ? 2 : 3) ||
    (!refresh && (!draft || typeof draft !== "object" || Array.isArray(draft)))
  )
    return fail(res, 422, "moloni.invalid");
  let catalog;
  if (refresh) {
    if (!(await connectionEnabled(companyId)))
      return fail(res, 409, "moloni.paused");
    const result = await readMoloniFiscalData();
    if (result.result) return fail(res, 502, "moloni." + result.result);
    if (result.data.companyId !== companyId)
      return fail(res, 409, "moloni.mismatch");
    catalog = fiscalCatalog(result.data);
    if (!catalog) return fail(res, 502, "moloni.unavailable");
  }
  const outcome = await updateFiscalSettings({
    companyId,
    revision,
    actor: req.user.id,
    catalog,
    draft,
  });
  if (outcome.error)
    return fail(
      res,
      outcome.error === "moloni.fiscal.invalidDraft" ? 422 : 409,
      outcome.error,
    );
  return ok(res, outcome.data);
}

router.post("/fiscal/refresh", limitTests, (req, res) =>
  changeFiscal(req, res, true),
);
router.put("/fiscal", (req, res) => changeFiscal(req, res, false));

const validKind = (kind) => ["variant", "customer", "supplier"].includes(kind);
const suppliers = requireCommercialPermission("suppliers.manage");
router.use("/entities", (req, res, next) => {
  const kind = req.method === "POST" ? req.body?.kind : req.query.kind;
  return kind === "supplier" ? suppliers(req, res, next) : next();
});
router.get("/entities", async (req, res) => {
  const { kind, search = "", m13 } = req.query;
  const page = Number(req.query.page ?? 1);
  if (
    !validKind(kind) ||
    (m13 !== undefined && (m13 !== "1" || kind !== "variant")) ||
    typeof search !== "string" ||
    search.length > 100 ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100000
  )
    return fail(res, 422, "moloni.invalid");
  return ok(
    res,
    await listEntities(moloniConfig().companyId, kind, search.trim(), page, m13 === "1"),
  );
});

const limitEntities = rateLimit({
  windowMs: 60000,
  limit: 30,
  keyGenerator: (req) => String(req.user.id),
  handler: (_req, res) => fail(res, 429, "moloni.limited"),
});
router.post("/entities/:operation", limitEntities, async (req, res) => {
  const { operation } = req.params;
  const { companyId, keyStatus } = moloniConfig();
  if (!companyId || keyStatus !== "configured")
    return fail(res, 409, "moloni.notConfigured");
  if (req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  const { kind, id, categoryId, unitId, signature } = req.body;
  const fields = ["companyId"];
  const validId = (n) => Number.isSafeInteger(n) && n > 0;
  if (operation !== "options") {
    if (
      !["preview", "sync"].includes(operation) ||
      !validKind(kind) ||
      !validId(id)
    )
      return fail(res, 422, "moloni.invalid");
    fields.push("kind", "id");
    if (kind === "variant") {
      if (!validId(categoryId) || !validId(unitId))
        return fail(res, 422, "moloni.sync.options");
      fields.push("categoryId", "unitId");
    }
    if (operation === "sync") {
      if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature))
        return fail(res, 422, "moloni.invalid");
      fields.push("signature");
    }
  }
  if (Object.keys(req.body).some((key) => !fields.includes(key)))
    return fail(res, 422, "moloni.invalid");
  if (!(await connectionEnabled(companyId)))
    return fail(res, 409, "moloni.paused");
  const result = await entityOperation(
    companyId,
    req.user.id,
    req.body,
    operation,
  );
  if (operation === "sync")
    await recordActivity({
      companyId,
      kind,
      id,
      actor: req.user.id,
      action: "sync",
      remoteId: result.data?.remoteId,
      error: result.result,
    });
  if (result.result)
    return fail(
      res,
      result.result.startsWith("sync.") || result.result === "fiscal.stale"
        ? 409
        : 502,
      "moloni." + result.result,
    );
  return ok(res, result.data);
});

router.use(
  "/purchases",
  suppliers,
  requireCommercialPermission("purchases.manage"),
);
router.get("/purchases", async (req, res) => {
  const { search = "", id } = req.query;
  const page = Number(req.query.page ?? 1);
  if (
    (id !== undefined && !validTarget(id)) ||
    typeof search !== "string" ||
    search.length > 100 ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100000
  )
    return fail(res, 422, "moloni.invalid");
  return ok(
    res,
    await listPurchases(moloniConfig().companyId, search.trim(), page, id),
  );
});
router.post("/purchases/:operation", limitEntities, async (req, res) => {
  const { companyId, keyStatus } = moloniConfig();
  const { operation } = req.params;
  if (!companyId || keyStatus !== "configured")
    return fail(res, 409, "moloni.notConfigured");
  if (req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  const fields = ["companyId"];
  if (operation !== "options") {
    const { id, seriesId, expirationDate, exemption, signature } = req.body;
    if (
      !["preview", "sync"].includes(operation) ||
      ![id, seriesId].every((n) => Number.isSafeInteger(n) && n > 0) ||
      (exemption !== undefined &&
        (typeof exemption !== "string" || exemption.length > 64))
    )
      return fail(res, 422, "moloni.invalid");
    if (
      typeof expirationDate !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(expirationDate) ||
      !Number.isFinite(Date.parse(expirationDate)) ||
      new Date(expirationDate).toISOString().slice(0, 10) !== expirationDate
    )
      return fail(res, 422, "moloni.purchase.date");
    fields.push("id", "seriesId", "expirationDate", "exemption");
    if (operation === "sync") {
      if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature))
        return fail(res, 422, "moloni.invalid");
      fields.push("signature");
    }
  }
  if (Object.keys(req.body).some((k) => !fields.includes(k)))
    return fail(res, 422, "moloni.invalid");
  if (!(await connectionEnabled(companyId)))
    return fail(res, 409, "moloni.paused");
  const outcome = await purchaseOperation(
    companyId,
    req.user.id,
    req.body,
    operation,
  );
  if (operation === "sync")
    await recordActivity({
      companyId,
      kind: "FF",
      id: req.body.id,
      actor: req.user.id,
      action: "sync",
      remoteId: outcome.data?.documentId,
      state: outcome.data ? "draft" : null,
      error: outcome.result,
    });
  if (outcome.result)
    return fail(
      res,
      /^(purchase\.|sync\.|fiscal\.|paused|mismatch)/.test(outcome.result)
        ? 409
        : 502,
      "moloni." + outcome.result,
    );
  return ok(res, outcome.data);
});

function validTarget(id) {
  return (
    typeof id === "string" &&
    /^[1-9]\d*$/.test(id) &&
    Number.isSafeInteger(Number(id))
  );
}

router.get("/special", async (req, res) => {
  const { kind = "refunds", page = 1, id } = req.query;
  if (
    typeof kind !== "string" ||
    (id !== undefined && (kind !== "refunds" || !validTarget(id)))
  )
    return fail(res, 422, "moloni.invalid");
  const data = await listSpecial(
    moloniConfig().companyId,
    kind,
    Number(page),
    id,
    req.query.search,
  );
  if (!data) return fail(res, 422, "moloni.invalid");
  return ok(res, data);
});
router.post("/special/:operation", limitEntities, async (req, res) => {
  const { companyId, keyStatus } = moloniConfig();
  const { operation } = req.params;
  const write = operation === "credit";
  const { id, signature, quantities } = req.body || {};
  if (!companyId || keyStatus !== "configured")
    return fail(res, 409, "moloni.notConfigured");
  if (req.body?.companyId !== companyId)
    return fail(res, 409, "moloni.mismatch");
  if (
    !["preview", "credit"].includes(operation) ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    Object.keys(req.body).length !== (write ? 4 : 2) ||
    (write &&
      (!Array.isArray(quantities) ||
        typeof signature !== "string" ||
        !/^[a-f0-9]{64}$/.test(signature)))
  )
    return fail(res, 422, "moloni.invalid");
  if (!(await connectionEnabled(companyId)))
    return fail(res, 409, "moloni.paused");
  const result = await creditOperation(companyId, req.user.id, req.body, write);
  if (write)
    await recordActivity({
      companyId,
      kind: "NC",
      id,
      actor: req.user.id,
      action: "sync",
      remoteId: result.data?.documentId,
      state: result.data ? "draft" : null,
      error: result.result,
    });
  if (result.result)
    return fail(
      res,
      /^(special\.|sync\.|fiscal\.|paused|mismatch)/.test(result.result)
        ? 409
        : 502,
      "moloni." + result.result,
    );
  return ok(res, result.data);
});

router.get("/documents", async (req, res) => {
  const overview = await adminOverview(
    moloniConfig().companyId,
    req.query,
    await purchaseAccess(req.user.role),
  );
  if (!overview) return fail(res, 422, "moloni.invalid");
  if (overview.denied) return fail(res, 403, "moloni.denied");
  return ok(res, { ...overview, ...await invoicePolicy(moloniConfig().companyId) });
});
router.post("/issuance", limitEntities, async (req, res) => {
  const result = await setInvoicePolicy(req.body, req.user.id);
  if (result.error)
    return fail(res, result.error === "invalid" ? 422 : 409, "moloni." + result.error);
  return ok(res, result);
});
router.post("/documents/:kind/:id/check", limitEntities, administerDocument);
router.get(
  "/documents/:kind/:id/pdf",
  limitInvoiceDownloads,
  administerDocument,
);

router.get("/invoices", async (_req, res) =>
  ok(res, await invoiceQueue(moloniConfig().companyId)),
);
router.get("/invoices/:id/pdf", limitInvoiceDownloads, downloadInvoice);
router.post("/invoices/:id/retry", limitEntities, async (req, res) => {
  const { companyId, keyStatus } = moloniConfig();
  const id = Number(req.params.id);
  if (
    !Number.isSafeInteger(id) ||
    id < 1 ||
    !companyId ||
    req.body?.companyId !== companyId
  )
    return fail(res, 422, "moloni.invalid");
  if (keyStatus !== "configured" || !(await connectionEnabled(companyId)))
    return fail(res, 409, "moloni.paused");
  const retried = await retryInvoice(companyId, id);
  if (!retried) return fail(res, 409, "moloni.fiscal.stale");
  await recordActivity({
    companyId,
    kind: "FR",
    id,
    actor: req.user.id,
    action: "retry",
  });
  return ok(res);
});

router.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.code === "ER_NO_SUCH_TABLE")
    return fail(res, 503, "supplierMigration");
  return fail(res, 500, "moloni.storageError");
});

export default router;
