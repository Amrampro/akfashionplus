import { giftStatus, previousGift } from "../utils/giftCompatibility.js";
import { stockTransaction as transaction } from "../config/database.js";
import { transitionStock } from "../services/inventory.service.js";
import { lockOrder } from "../models/order.model.js";
import { fail, ok } from "../utils/apiResponse.js";
import * as Gift from "../models/gift.model.js";

const statuses = new Set([
  "pending",
  "approved",
  "ready_for_pickup",
  "processed",
  "rejected",
  "cancelled",
]);

export async function listGifts(req, res) {
  const legacy = req.baseUrl.endsWith("/resales");
  const filters = legacy ? { ...req.query, status: giftStatus(req.query.status) } : req.query;
  const rows = await Gift.listGifts(req.user, filters);
  return ok(res, legacy ? rows.map(previousGift) : rows);
}

async function lockGift(connection, id) {
  const [[item]] = await connection.execute(
    "SELECT i.order_id FROM order_gifts cr JOIN order_items i ON i.id = cr.order_item_id WHERE cr.id = ?",
    [id],
  );
  if (!item) throw Object.assign(new Error("Gift not found"), { status: 404 });
  const order = await lockOrder(item.order_id, connection);
  const gift = await Gift.lockGift(id, connection);
  if (
    !gift ||
    ["rejected", "cancelled", "processed"].includes(gift.status) ||
    order.status === "cancelled"
  ) {
    throw Object.assign(new Error("Gift already closed"), { status: 409 });
  }
  return { order, gift };
}

export async function updateGiftStatus(req, res) {
  const status = req.baseUrl.endsWith("/resales") ? giftStatus(req.body.status) : req.body.status;
  if (!statuses.has(status))
    return fail(res, 422, "Invalid gift status");
  if (status === "processed")
    return fail(res, 422, "Use the gift collection endpoint");

  await transaction(async (connection) => {
    const { order, gift } = await lockGift(connection, req.params.id);
    if (["rejected", "cancelled"].includes(status)) {
      await transitionStock(
        connection,
        order,
        "cancelled",
        req.user.id,
        gift.order_item_id,
      );
    }
    await Gift.updateGiftStatus(
      req.params.id,
      {
        status,
        approved_by: req.user.id,
        notes: req.body.notes || null,
      },
      connection,
    );
  });

  return ok(res, null, "Gift updated");
}

export async function collectGift(req, res) {
  await transaction(async (connection) => {
    const { order, gift } = await lockGift(connection, req.params.id);
    if (
      req.user.role === "cashier" &&
      req.user.branch_id &&
      Number(gift.branch_id) !== Number(req.user.branch_id)
    ) {
      throw Object.assign(new Error("Wrong branch"), { status: 403 });
    }

    await transitionStock(
      connection,
      order,
      "completed",
      req.user.id,
      gift.order_item_id,
    );
    await Gift.collectGift(
      gift.id,
      {
        cashier_id: req.user.id,
        identity_document_type: req.body.identity_document_type || null,
        identity_document_number: req.body.identity_document_number || null,
        notes: req.body.notes || null,
      },
      connection,
    );
  });

  return ok(res, null, "Gift processing recorded");
}

export default { listGifts, updateGiftStatus, collectGift };
