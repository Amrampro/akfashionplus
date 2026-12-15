import express from "express";
import multer from "multer";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  requireCommercialPermission,
  requireRole,
} from "../middlewares/role.middleware.js";
import { created, fail, ok } from "../utils/apiResponse.js";
import { integer } from "../services/purchase.service.js";
import {
  downloadDocument,
  readDocuments,
  uploadDocuments,
} from "../services/commercialDocuments.service.js";
import * as Expense from "../models/expense.model.js";

const router = express.Router();
const upload = uploadDocuments("evidence");
const actor = (req) => ({ userId: req.user.id, ip: req.ip });

router.use(
  requireAuth,
  requireRole("admin"),
  requireCommercialPermission("expenses.manage"),
);
router.get("/", async (req, res) => ok(res, await Expense.list(req.query)));
router.get("/options", async (_req, res) => ok(res, await Expense.options()));
router.get("/:id/documents/:document", downloadDocument("expense"));

async function save(req, res) {
  const { data, files } = readDocuments(req, ["evidence"]);
  const id = req.params.id ? integer(req.params.id) : null;
  const result = await Expense.save(id, data, files.evidence, actor(req));
  return id ? ok(res, result) : created(res, result);
}
router.post("/", upload, save);
router.put("/:id", upload, save);
router.post("/:id/cancel", async (req, res) =>
  ok(
    res,
    await Expense.cancel(integer(req.params.id), req.body ?? {}, actor(req)),
  ),
);

router.use((error, _req, res, next) => {
  if (error instanceof multer.MulterError)
    return fail(res, 422, "purchase.file");
  if (error.purchaseStatus)
    return fail(
      res,
      error.purchaseStatus,
      error.message.replace(/^purchase\./, "expense."),
    );
  if (error.code === "ER_DUP_ENTRY") return fail(res, 409, "expense.duplicate");
  if (error.code === "ER_NO_SUCH_TABLE")
    return fail(res, 503, "supplierMigration");
  next(error);
});
export default router;
