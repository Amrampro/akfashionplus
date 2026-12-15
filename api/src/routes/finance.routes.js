import express from "express";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  requireCommercialPermission,
  requireRole,
} from "../middlewares/role.middleware.js";
import { fail, ok } from "../utils/apiResponse.js";
import { financeReport } from "../models/finance.model.js";
import {
  exportFormats,
  sendFinanceExport,
} from "../services/financeExport.service.js";

const router = express.Router();
router.use(
  requireAuth,
  requireRole("admin"),
  requireCommercialPermission("finance.read"),
);

function validDate(value) {
  return (
    typeof value === "string" &&
    /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
function period(req, res, next) {
  const { from, to } = req.query;
  if (
    !validDate(from) ||
    !validDate(to) ||
    from > to ||
    Date.parse(to) - Date.parse(from) > 365 * 86400000
  )
    return fail(res, 422, "finance.invalid");
  res.set("Cache-Control", "private, no-store");
  res.locals.period = { from, to };
  next();
}

router.get("/", period, async (_req, res) => {
  return ok(res, await financeReport(res.locals.period));
});

router.use("/export", requireCommercialPermission("finance.export"));
const originals = express.Router();
originals.use(
  requireCommercialPermission("purchases.manage"),
  requireCommercialPermission("expenses.manage"),
);
router.get(
  "/export/:format",
  period,
  (req, res, next) =>
    req.params.format === "zip" ? originals(req, res, next) : next(),
  async (req, res) => {
    const { format } = req.params;
    const language = req.query.language ?? req.get("X-Language") ?? "pt";
    if (
      !exportFormats.includes(format) ||
      !["pt", "fr", "en"].includes(language)
    )
      return fail(res, 422, "finance.exportError");
    const data = await financeReport(res.locals.period, format);
    return sendFinanceExport(req, res, data, format, language);
  },
);

router.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.status === 413 || err.status === 409)
    return fail(res, err.status, err.message);
  if (err.code === "ER_NO_SUCH_TABLE")
    return fail(res, 503, "supplierMigration");
  next(err);
});
export default router;
