import express from "express";
import {
  listGifts,
  collectGift,
  updateGiftStatus,
} from "../controllers/gift.controller.js";
import { requireAuth } from "../middlewares/auth.middleware.js";
import { requireRole } from "../middlewares/role.middleware.js";

const router = express.Router();

router.get("/", requireAuth, listGifts);
router.put(
  "/:id/status",
  requireAuth,
  requireRole("admin"),
  updateGiftStatus,
);
router.post(
  ["/:id/collect", "/:id/pay"], // Older clients call /pay to record the same handover.
  requireAuth,
  requireRole("cashier", "admin"),
  collectGift,
);

export default router;
