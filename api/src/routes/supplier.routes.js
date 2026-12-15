import express from "express";
import {
  listSuppliers,
  saveSupplier,
  setArchived,
  supplierInvoices,
} from "../controllers/supplier.controller.js";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  requireCommercialPermission,
  requireRole,
} from "../middlewares/role.middleware.js";
import { fail } from "../utils/apiResponse.js";

const router = express.Router();
router.use(
  requireAuth,
  requireRole("admin"),
  requireCommercialPermission("suppliers.manage"),
);
router.param("id", (_req, res, next, value) => {
  if (!/^[1-9][0-9]{0,18}$/.test(value))
    return fail(res, 422, "supplierInvalid");
  next();
});
router.get("/", listSuppliers);
router.post("/", saveSupplier);
router.get(
  "/:id/invoices",
  requireCommercialPermission("purchases.manage"),
  supplierInvoices,
);
router.put("/:id", saveSupplier);
router.put("/:id/archive", setArchived);

// During a manual rollout the web build can precede the commercial schema.
router.use((error, _req, res, next) => {
  if (error.code === "ER_NO_SUCH_TABLE")
    return fail(res, 503, "supplierMigration");
  next(error);
});

export default router;
