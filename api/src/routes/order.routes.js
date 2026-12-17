import express from "express";
import { downloadInvoice, limitInvoiceDownloads } from "../controllers/invoice.controller.js";
import {
  cancelPendingOrderPayment,
  checkout,
  directCheckout,
  getOrder,
  listOrders,
  returnOrderItem,
  updateOrderAdmin,
  updateOrderStatus,
} from "../controllers/order.controller.js";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  requireRole,
  requireCommercialPermission,
} from "../middlewares/role.middleware.js";

const router = express.Router();

router.get("/", requireAuth, listOrders);
router.post("/checkout", requireAuth, checkout);
router.post("/direct-checkout", requireAuth, directCheckout);
router.get("/:id", requireAuth, getOrder);
router.get("/:id/invoice.pdf", requireAuth, requireRole("user"), limitInvoiceDownloads, downloadInvoice);
router.post(
  "/:id/cancel-pending-payment",
  requireAuth,
  cancelPendingOrderPayment,
);
router.put("/:id/admin", requireAuth, requireRole("admin"), updateOrderAdmin);
router.post(
  "/:id/returns",
  requireAuth,
  requireRole("admin"),
  requireCommercialPermission("stock.adjust"),
  returnOrderItem,
);
router.put(
  "/:id/status",
  requireAuth,
  requireRole("admin", "cashier"),
  updateOrderStatus,
);

export default router;
