import { stockTransaction as transaction } from "../config/database.js";
import { transitionStock } from "../services/inventory.service.js";
import { lockOrder } from "../models/order.model.js";
import { fail, ok } from "../utils/apiResponse.js";
import * as Resale from "../models/resale.model.js";

const statuses = new Set([
  "pending",
  "approved",
  "ready_for_payout",
  "paid",
  "rejected",
  "cancelled",
]);

export async function listResales(req, res) {
  const rows = await Resale.listResales(req.user, req.query);
  return ok(res, rows);
}

async function lockGift(connection, id) {
  const [[item]] = await connection.execute(
    "SELECT i.order_id FROM company_resales cr JOIN order_items i ON i.id = cr.order_item_id WHERE cr.id = ?",
    [id],
  );
  if (!item) throw Object.assign(new Error("Gift not found"), { status: 404 });
  const order = await lockOrder(item.order_id, connection);
  const resale = await Resale.lockResale(id, connection);
  if (
    !resale ||
    ["rejected", "cancelled", "paid"].includes(resale.status) ||
    order.status === "cancelled"
  ) {
    throw Object.assign(new Error("Gift already closed"), { status: 409 });
  }
  return { order, resale };
}

export async function updateResaleStatus(req, res) {
  if (!statuses.has(req.body.status))
    return fail(res, 422, "Invalid gift status");
  if (req.body.status === "paid")
    return fail(res, 422, "Use the payout endpoint to mark paid");

  await transaction(async (connection) => {
    const { order, resale } = await lockGift(connection, req.params.id);
    if (["rejected", "cancelled"].includes(req.body.status)) {
      await transitionStock(
        connection,
        order,
        "cancelled",
        req.user.id,
        resale.order_item_id,
      );
    }
    await Resale.updateResaleStatus(
      req.params.id,
      {
        status: req.body.status,
        approved_by: req.user.id,
        notes: req.body.notes || null,
      },
      connection,
    );
  });

  return ok(res, null, "Gift updated");
}

export async function payResale(req, res) {
  await transaction(async (connection) => {
    const { order, resale } = await lockGift(connection, req.params.id);
    if (
      req.user.role === "cashier" &&
      req.user.branch_id &&
      Number(resale.branch_id) !== Number(req.user.branch_id)
    ) {
      throw Object.assign(new Error("Wrong branch"), { status: 403 });
    }

    await transitionStock(
      connection,
      order,
      "completed",
      req.user.id,
      resale.order_item_id,
    );
    await Resale.payResale(
      resale.id,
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

export default { listResales, updateResaleStatus, payResale };
