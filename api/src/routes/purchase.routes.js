import express from "express";
import multer from "multer";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  requireCommercialPermission,
  requireRole,
} from "../middlewares/role.middleware.js";
import { fail, ok, created } from "../utils/apiResponse.js";
import { calculate, check, integer } from "../services/purchase.service.js";
import * as Purchase from "../models/purchase.model.js";
import {
  downloadDocument,
  readDocuments,
  uploadDocuments,
} from "../services/commercialDocuments.service.js";

const router = express.Router();
router.use(
  requireAuth,
  requireRole("admin"),
  requireCommercialPermission("purchases.manage"),
);
router.param("id", (_req, _res, next, value) => {
  integer(value);
  next();
});

const upload = uploadDocuments("invoice", "payment", "credit_note");

router.get("/", async (_req, res) => ok(res, await Purchase.listInvoices()));
router.get("/options", async (_req, res) => ok(res, await Purchase.options()));
router.get("/:id", async (req, res) =>
  ok(res, await Purchase.detail(integer(req.params.id))),
);
router.get("/:id/documents/:document", downloadDocument("invoice"));

async function submit(req, res) {
  const actor = { userId: req.user.id, ip: req.ip };
  const action = req.params.action;
  const allowed =
    action === "return"
      ? ["credit_note"]
      : action === "payment"
        ? ["payment"]
        : action
          ? []
          : ["invoice", "payment"];
  const { data, files } = readDocuments(req, allowed);
  const id = req.params.id ? integer(req.params.id) : null;
  const result = action
    ? await Purchase.change(id, action, data, files, actor)
    : await Purchase.save(id, data, files, actor);
  return id ? ok(res, result) : created(res, result);
}

router.post("/preview", (req, res) => {
  const { header, items } = calculate(req.body);
  const cents = Math.round(
    (header.subtotal_eur -
      header.discount_eur +
      header.shipping_eur +
      header.tax_eur) *
      100,
  );
  return ok(res, {
    ...header,
    total_eur: cents / 100,
    costs: items.map((item) => item.cost),
  });
});
router.post("/", upload, submit);
router.put("/:id", upload, submit);
router.post("/:id/:action", upload, submit);
router.use((error, _req, res, next) => {
  if (error instanceof multer.MulterError)
    return fail(res, 422, "purchase.file");
  if (error.purchaseStatus)
    return fail(res, error.purchaseStatus, error.message);
  if (error.code === "ER_DUP_ENTRY")
    return fail(res, 409, "purchase.duplicate");
  if (error.code === "ER_NO_SUCH_TABLE")
    return fail(res, 503, "supplierMigration");
  next(error);
});
export default router;
