import express from "express";
import multer from "multer";
import {
  reviewForLot,
  submitEvidence,
  validateEvidence,
} from "../models/openingLot.model.js";
import {
  downloadDocument,
  readDocuments,
  uploadDocuments,
} from "../services/commercialDocuments.service.js";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  requireCommercialPermission,
  requireRole,
} from "../middlewares/role.middleware.js";
import { created, fail, ok } from "../utils/apiResponse.js";
import {
  submitAdjustment,
  reviewAdjustment,
} from "../models/stockAdjustment.model.js";
import {
  DEFAULT_THRESHOLD,
  listStock,
  listLots,
  listActivity,
  setThreshold,
} from "../models/inventory.model.js";

const router = express.Router();
router.use(
  requireAuth,
  requireRole("admin"),
  requireCommercialPermission("stock.read"),
);
router.param("id", (_req, res, next, id) => {
  if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id)))
    return fail(res, 422, "inventory.invalid");
  next();
});

router.get("/", async (_req, res) =>
  ok(res, { defaultThreshold: DEFAULT_THRESHOLD, rows: await listStock() }),
);
router.get("/activity", async (req, res) =>
  ok(res, await listActivity(req.query)),
);
const adjust = requireCommercialPermission("stock.adjust");
const actor = (req) => ({ userId: req.user.id, ip: req.ip });
const purchases = requireCommercialPermission("purchases.manage");
router.get("/opening/:id", purchases, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  return ok(res, await reviewForLot(Number(req.params.id)));
});
router.get(
  "/opening/:id/documents/:document",
  purchases,
  downloadDocument("lot"),
);
router.post(
  "/opening/:id",
  purchases,
  adjust,
  uploadDocuments("evidence"),
  async (req, res) => {
    const { data, files } = readDocuments(req, ["evidence"]);
    return created(
      res,
      await submitEvidence(
        Number(req.params.id),
        data,
        files.evidence,
        actor(req),
      ),
    );
  },
);
router.post("/opening/:id/review", purchases, adjust, async (req, res) =>
  ok(
    res,
    await validateEvidence(Number(req.params.id), req.body ?? {}, actor(req)),
  ),
);
router.post("/:id/adjustments", adjust, async (req, res) =>
  created(
    res,
    await submitAdjustment(Number(req.params.id), req.body ?? {}, actor(req)),
  ),
);
router.post("/adjustments/:id/:action", adjust, async (req, res) =>
  ok(
    res,
    await reviewAdjustment(
      Number(req.params.id),
      req.params.action,
      req.body ?? {},
      actor(req),
    ),
  ),
);
router.get("/:id/lots", async (req, res) =>
  ok(res, await listLots(req.params.id)),
);
router.put("/:id/threshold", adjust, async (req, res) => {
  const value = req.body?.threshold;
  if (
    value !== null &&
    (!Number.isInteger(value) || value < 0 || value > 4294967295)
  )
    return fail(res, 422, "inventory.invalid");
  const saved = await setThreshold(req.params.id, value, {
    userId: req.user.id,
    ip: req.ip,
  });
  return saved
    ? ok(res, { threshold: value ?? DEFAULT_THRESHOLD })
    : fail(res, 404, "inventory.missing");
});
router.use((error, _req, res, next) => {
  if (error instanceof multer.MulterError || error.message === "purchase.file")
    return fail(res, 422, "purchase.file");
  if (error.purchaseStatus)
    return fail(res, error.purchaseStatus, "inventory.lotInvalid");
  if (error.status && error.message?.startsWith("inventory."))
    return fail(res, error.status, error.message);
  if (error.code === "ER_NO_SUCH_TABLE")
    return fail(res, 503, "supplierMigration");
  next(error);
});
export default router;
