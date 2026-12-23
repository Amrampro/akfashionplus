import {
  db,
  query,
  stockTransaction as transaction,
} from "../config/database.js";
import { stripe } from "../config/stripe.js";
import { lockOrder, updateStatus } from "./order.model.js";
import { queuePaidOrder } from "../services/moloniInvoices.service.js";
import { issuanceOpen } from "../services/moloni.service.js";
import {
  confirmReservations,
  transitionStock,
} from "../services/inventory.service.js";
import { reference } from "../utils/reference.js";
import { money } from "../utils/currency.js";

async function listReservedGiftCardPayments(orderId, connection) {
  const [rows] = await connection.execute(
    `SELECT
       p.id AS payment_id,
       p.user_id,
       p.order_id,
       p.gift_card_id,
       p.amount_eur,
       gc.current_balance_eur,
       gc.reserved_balance_eur,
       gc.status AS gift_card_status
     FROM payments p
     INNER JOIN gift_cards gc ON gc.id = p.gift_card_id
     WHERE p.order_id = ?
       AND p.purpose = 'order'
       AND p.method = 'gift_card'
       AND p.status = 'reserved'
     ORDER BY p.id ASC
     FOR UPDATE`,
    [orderId],
  );
  return rows;
}

export async function completeOrderGiftCardReservations(
  orderId,
  connection = db,
) {
  const reservedPayments = await listReservedGiftCardPayments(
    orderId,
    connection,
  );

  for (const payment of reservedPayments) {
    const amount = money(payment.amount_eur);
    const currentBefore = money(payment.current_balance_eur);
    const reservedBefore = money(payment.reserved_balance_eur);
    const currentAfter = money(Math.max(currentBefore - amount, 0));
    const reservedAfter = money(Math.max(reservedBefore - amount, 0));
    const nextStatus = currentAfter <= 0 ? "fully_used" : "active";

    await connection.execute(
      `UPDATE gift_cards
       SET current_balance_eur = ?,
         reserved_balance_eur = ?,
         status = ?
       WHERE id = ?`,
      [currentAfter, reservedAfter, nextStatus, payment.gift_card_id],
    );

    await connection.execute(
      `UPDATE payments
       SET status = 'succeeded', succeeded_at = COALESCE(succeeded_at, NOW())
       WHERE id = ?`,
      [payment.payment_id],
    );

    await connection.execute(
      `INSERT INTO gift_card_transactions (
        transaction_reference,
        gift_card_id,
        payment_id,
        order_id,
        type,
        amount_eur,
        balance_before_eur,
        balance_after_eur,
        reserved_before_eur,
        reserved_after_eur,
        description,
        created_by
      )
      VALUES (?, ?, ?, ?, 'payment_completed', ?, ?, ?, ?, ?, ?, ?)`,
      [
        reference("GCT"),
        payment.gift_card_id,
        payment.payment_id,
        payment.order_id,
        amount,
        currentBefore,
        currentAfter,
        reservedBefore,
        reservedAfter,
        "Reservation carte cadeau finalisee apres paiement Stripe",
        payment.user_id,
      ],
    );
  }

  return reservedPayments;
}

export async function releaseOrderGiftCardReservations(
  orderId,
  message = "Paiement Stripe annule ou echoue",
  connection = db,
) {
  const reservedPayments = await listReservedGiftCardPayments(
    orderId,
    connection,
  );

  for (const payment of reservedPayments) {
    const amount = money(payment.amount_eur);
    const currentBefore = money(payment.current_balance_eur);
    const reservedBefore = money(payment.reserved_balance_eur);
    const reservedAfter = money(Math.max(reservedBefore - amount, 0));

    await connection.execute(
      "UPDATE gift_cards SET reserved_balance_eur = ? WHERE id = ?",
      [reservedAfter, payment.gift_card_id],
    );

    await connection.execute(
      `UPDATE payments
       SET status = 'cancelled', failure_message = ?
       WHERE id = ?`,
      [message, payment.payment_id],
    );

    await connection.execute(
      `INSERT INTO gift_card_transactions (
        transaction_reference,
        gift_card_id,
        payment_id,
        order_id,
        type,
        amount_eur,
        balance_before_eur,
        balance_after_eur,
        reserved_before_eur,
        reserved_after_eur,
        description,
        created_by
      )
      VALUES (?, ?, ?, ?, 'payment_released', ?, ?, ?, ?, ?, ?, ?)`,
      [
        reference("GCT"),
        payment.gift_card_id,
        payment.payment_id,
        payment.order_id,
        amount,
        currentBefore,
        currentBefore,
        reservedBefore,
        reservedAfter,
        message,
        payment.user_id,
      ],
    );
  }

  await connection.execute(
    `UPDATE orders
     SET payment_status = CASE
       WHEN payment_status = 'paid' THEN payment_status
       ELSE 'failed'
     END
     WHERE id = ?`,
    [orderId],
  );

  return reservedPayments;
}

export async function listPayments(user, filters = {}) {
  const isAdmin = user.role === "admin";
  const where = ["(:admin = 1 OR p.user_id = :user_id)"];
  const params = {
    admin: isAdmin ? 1 : 0,
    user_id: user.id,
  };

  if (filters.order_id) {
    where.push("p.order_id = :order_id");
    params.order_id = Number(filters.order_id);
  }

  if (filters.status) {
    where.push("p.status = :status");
    params.status = filters.status;
  }

  if (filters.method) {
    where.push("p.method = :method");
    params.method = filters.method;
  }

  if (filters.purpose) {
    where.push("p.purpose = :purpose");
    params.purpose = filters.purpose;
  }

  if (filters.created_from) {
    where.push("DATE(p.created_at) >= :created_from");
    params.created_from = filters.created_from;
  }

  if (filters.created_to) {
    where.push("DATE(p.created_at) <= :created_to");
    params.created_to = filters.created_to;
  }

  if (filters.q) {
    where.push(`(
      p.payment_reference LIKE :q
      OR o.order_number LIKE :q
      OR gc.serial_number LIKE :q
      OR u.email LIKE :q
      OR CONCAT(u.first_name, ' ', u.last_name) LIKE :q
    )`);
    params.q = `%${filters.q}%`;
  }

  return query(
    `SELECT
       p.*,
       o.order_number,
       o.total_eur AS order_total_eur,
       o.payment_status AS order_payment_status,
       o.status AS order_status,
       gc.serial_number AS gift_card_serial,
       gct.name AS gift_card_name,
       CONCAT(u.first_name, ' ', u.last_name) AS customer_name,
       u.email AS customer_email,
       u.phone AS customer_phone
     FROM payments p
     LEFT JOIN orders o ON o.id = p.order_id
     LEFT JOIN gift_cards gc ON gc.id = p.gift_card_id
     LEFT JOIN gift_card_types gct ON gct.id = gc.gift_card_type_id
     INNER JOIN users u ON u.id = p.user_id
     WHERE ${where.join(" AND ")}
     ORDER BY p.created_at DESC, p.id DESC`,
    params,
  );
}

export async function createPayment(payload, connection = db) {
  const [result] = await connection.execute(
    `INSERT INTO payments (
      payment_reference,
      user_id,
      order_id,
      gift_card_id,
      purpose,
      method,
      amount_eur,
      status,
      stripe_payment_intent_id,
      stripe_checkout_session_id,
      metadata
    )
    VALUES (
      :payment_reference,
      :user_id,
      :order_id,
      :gift_card_id,
      :purpose,
      :method,
      :amount_eur,
      :status,
      :stripe_payment_intent_id,
      :stripe_checkout_session_id,
      :metadata
    )`,
    { payment_reference: reference("PAY"), ...payload },
  );
  return result;
}

export async function recordStripeEvent(event) {
  try {
    await query(
      `INSERT INTO stripe_webhook_events (
        stripe_event_id,
        event_type,
        status,
        payload
      )
      VALUES (:stripe_event_id, :event_type, 'received', :payload)`,
      {
        stripe_event_id: event.id,
        event_type: event.type,
        payload: JSON.stringify(event),
      },
    );
    return true;
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      const [row] = await query(
        "SELECT status FROM stripe_webhook_events WHERE stripe_event_id = :id",
        { id: event.id },
      );
      return row?.status !== "processed";
    }
    throw error;
  }
}

export function awaitingPayment(order) {
  return (
    order.status === "pending_payment" &&
    ["unpaid", "partially_paid", "failed"].includes(order.payment_status)
  );
}

function rejectPayment(message) {
  throw Object.assign(new Error(message), { status: 409 });
}

export async function validateOrderPayment(connection, orderId, userId, cents) {
  const order = await lockOrder(orderId, connection);
  if (!order || order.user_id !== userId || !awaitingPayment(order))
    rejectPayment("Order unavailable");
  const [[balances]] = await connection.execute(
    `SELECT COALESCE(SUM(IF(method='gift_card' AND status='reserved',amount_eur,0)),0) AS reserved,
      COUNT(IF(method='stripe' AND status IN ('pending','requires_action','succeeded'),1,NULL)) AS active
      FROM payments WHERE order_id = ?`,
    [orderId],
  );
  if (
    balances.active ||
    cents !== Math.round((order.total_eur - balances.reserved) * 100)
  )
    rejectPayment("Invalid or duplicate payment");
  const [[expired]] = await connection.execute(
    `SELECT 1 FROM stock_reservations r JOIN order_items i ON i.id = r.order_item_id
     WHERE i.order_id = ? AND (r.expires_at <= NOW() OR r.status <> 'reserved') LIMIT 1`,
    [orderId],
  );
  if (expired) rejectPayment("Reservation expired");
}

// Only close checkout when the provider can no longer collect the payment.
// A network failure leaves the hold intact for the next reconciliation.
async function closeStripeAttempt(connection, payment) {
  if (!stripe) rejectPayment("Stripe unavailable");
  const options = { timeout: 5000, maxNetworkRetries: 0 };
  const sessionId = payment.stripe_checkout_session_id;
  if (sessionId) {
    const session = await stripe.checkout.sessions.retrieve(
      sessionId,
      { expand: ["payment_intent.latest_charge"] },
      options,
    );
    if (session.payment_status === "paid") {
      const intentId =
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : session.payment_intent?.id;
      if (!intentId) rejectPayment("Missing payment reference");
      return { id: intentId, paidAt: stripeChargeTime(session.payment_intent) };
    }
    if (session.status === "open")
      await stripe.checkout.sessions.expire(sessionId, {}, options);
    else if (session.status !== "expired")
      rejectPayment("Stripe payment in progress or completed");
  } else {
    const intent = await stripe.paymentIntents.retrieve(
      payment.stripe_payment_intent_id,
      { expand: ["latest_charge"] },
      options,
    );
    if (intent.status === "succeeded") return { id: intent.id, paidAt: stripeChargeTime(intent) };
    if (intent.status === "processing")
      rejectPayment("Stripe payment in progress");
    if (intent.status !== "canceled")
      await stripe.paymentIntents.cancel(intent.id, {}, options);
  }
  await connection.execute(
    "UPDATE payments SET status='cancelled' WHERE id=?",
    [payment.id],
  );
}

export async function cancelUnpaidOrder(
  connection,
  order,
  message,
  actor = null,
  reconcile = false,
) {
  if (order.status === "cancelled") return;
  if (!awaitingPayment(order))
    rejectPayment("Order no longer awaiting payment");
  const [attempts] = await connection.execute(
    "SELECT * FROM payments WHERE order_id=? AND method='stripe' AND status IN ('pending','requires_action') FOR UPDATE",
    [order.id],
  );
  for (const payment of attempts) {
    const paidIntent = await closeStripeAttempt(connection, payment);
    if (paidIntent) {
      if (!reconcile) rejectPayment("Stripe payment completed");
      return settleStripePayment(connection, order, payment, paidIntent.id, paidIntent.paidAt);
    }
  }
  await transitionStock(connection, order, "cancelled", actor);
  await releaseOrderGiftCardReservations(order.id, message, connection);
  await updateStatus(
    order.id,
    order.status,
    "cancelled",
    message,
    actor,
    connection,
  );
}

export async function expireReservations() {
  const orders = await query(
    `SELECT DISTINCT i.order_id FROM stock_reservations r
     JOIN order_items i ON i.id = r.order_item_id JOIN orders o ON o.id = i.order_id
     WHERE r.status = 'reserved' AND r.expires_at <= NOW() AND o.status = 'pending_payment'
     AND o.payment_status IN ('unpaid','partially_paid','failed') LIMIT 100`,
  );
  for (const { order_id } of orders) {
    try {
      await transaction(async (connection) => {
        const order = await lockOrder(order_id, connection);
        if (!order || !awaitingPayment(order)) return;
        const [[due]] = await connection.execute(
          `SELECT 1 FROM stock_reservations r JOIN order_items i ON i.id = r.order_item_id
           WHERE i.order_id = ? AND r.status = 'reserved' AND r.expires_at <= NOW() LIMIT 1`,
          [order.id],
        );
        if (due)
          await cancelUnpaidOrder(
            connection,
            order,
            "Reservation expired",
            null,
            true,
          );
      });
    } catch (error) {
      console.error(
        "Reservation expiry deferred",
        order_id,
        error.code || error.status,
      );
    }
  }
}

async function lockStripePayment(connection, intentId, sessionId = null) {
  const field = sessionId
    ? "stripe_checkout_session_id"
    : "stripe_payment_intent_id";
  const [[row]] = await connection.execute(
    "SELECT id,order_id FROM payments WHERE " + field + " = ?",
    [sessionId || intentId],
  );
  if (!row) return {};
  const order = row.order_id ? await lockOrder(row.order_id, connection) : null;
  const [[payment]] = await connection.execute(
    "SELECT * FROM payments WHERE id=? FOR UPDATE",
    [row.id],
  );
  return { order, payment };
}

async function settleStripePayment(
  connection,
  order,
  payment,
  paymentIntentId,
  chargedAt,
) {
  if (!payment || ["succeeded", "refunded"].includes(payment.status)) return;
  await connection.execute(
    "UPDATE payments SET status = 'succeeded', stripe_payment_intent_id = ?, succeeded_at = COALESCE(succeeded_at, FROM_UNIXTIME(?), NOW()), failure_message = NULL WHERE id = ?",
    [paymentIntentId, chargedAt, payment.id],
  );
  if (!order || !awaitingPayment(order)) return;
  await completeOrderGiftCardReservations(order.id, connection);
  await confirmReservations(connection, order.id);
  await connection.execute(
    `UPDATE orders SET payment_status = 'paid', status = 'confirmed',
       paid_at = COALESCE(paid_at, FROM_UNIXTIME(?), NOW()), paid_total_eur = total_eur WHERE id = ?`,
    [chargedAt, order.id],
  );
  // An unverified time must never turn a delayed December payment into a January invoice.
  if (!chargedAt && process.env.MOLONI_INVOICE_MODE === "issue") {
    if (issuanceOpen()) console.warn("Moloni: unverified Stripe charge time, invoice skipped", order.id);
    return;
  }
  await queuePaidOrder(connection, order.id);
}

// The payment and its order are locked by lockStripePayment. A refund is
// financial only: never return merchandise or release a rental here.
async function applyStripeRefunds(
  connection,
  payment,
  intent,
  reversal = false,
) {
  if (!payment || !["succeeded", "refunded"].includes(payment.status)) return;
  await connection.execute(
    "UPDATE stripe_payment_refunds SET payment_id=? WHERE stripe_intent_id=? AND payment_id IS NULL",
    [payment.id, intent],
  );
  const [[summary]] = await connection.execute(
    `SELECT COUNT(*) AS n, SUM(IF(failed_at IS NULL,amount_eur,0)) AS amount
     FROM stripe_payment_refunds WHERE payment_id=?`,
    [payment.id],
  );
  if (!summary.n || (!summary.amount && !reversal)) return;
  if (summary.amount > payment.amount_eur)
    throw new Error("Refund exceeds payment");
  const full = summary.amount === payment.amount_eur;
  await connection.execute(
    `UPDATE payments SET status=?,refunded_at=IF(?,COALESCE(refunded_at,NOW()),NULL) WHERE id=?`,
    [full ? "refunded" : "succeeded", Number(full), payment.id],
  );
  if (payment.purpose === "gift_card_purchase" && summary.amount > 0) {
    // Keep the balances intact for review, but prevent spending a refunded card.
    await connection.execute(
      "UPDATE gift_cards SET status='blocked' WHERE id=? AND status IN ('pending_payment','active','unassigned')",
      [payment.gift_card_id],
    );
  }
  if (!payment.order_id || payment.purpose !== "order") return;
  const [[totals]] = await connection.execute(
    `SELECT COALESCE(SUM(r.amount_eur),0) AS refunded FROM stripe_payment_refunds r
     JOIN payments p ON p.id=r.payment_id WHERE p.order_id=? AND p.purpose='order' AND r.failed_at IS NULL`,
    [payment.order_id],
  );
  await connection.execute(
    `UPDATE orders SET refunded_total_eur=?,payment_status=CASE
        WHEN total_eur=? THEN 'refunded' WHEN ?>0 THEN 'partially_refunded' ELSE 'paid' END
     WHERE id=? AND payment_status IN ('paid','partially_refunded','refunded') AND total_eur>=?
       AND (? OR refunded_total_eur<=?)`,
    [
      totals.refunded,
      totals.refunded,
      totals.refunded,
      payment.order_id,
      totals.refunded,
      Number(reversal),
      totals.refunded,
    ],
  );
}

export async function recordStripeRefund(refund) {
  const intent =
    typeof refund.payment_intent === "string"
      ? refund.payment_intent
      : refund.payment_intent?.id;
  if (
    !intent ||
    !refund.id ||
    refund.currency !== "eur" ||
    !Number.isSafeInteger(refund.amount) ||
    refund.amount <= 0 ||
    !["succeeded", "failed"].includes(refund.status)
  )
    return;
  await transaction(async (connection) => {
    const { payment } = await lockStripePayment(connection, intent);
    const [[prior]] = await connection.execute(
      "SELECT stripe_intent_id,amount_eur,failed_at,payment_id FROM stripe_payment_refunds WHERE stripe_refund_id=? FOR UPDATE",
      [refund.id],
    );
    if (prior) {
      if (
        prior.stripe_intent_id !== intent ||
        prior.amount_eur !== refund.amount / 100
      )
        throw new Error("Refund identity mismatch");
      if (prior.failed_at || refund.status === "succeeded") return;
    }
    // Checkout may attach the intent only after this signed notification.
    await connection.execute(
      `INSERT INTO stripe_payment_refunds(stripe_refund_id,stripe_intent_id,amount_eur,failed_at)
       VALUES(?,?,?,IF(?,NOW(),NULL)) ON DUPLICATE KEY UPDATE
       failed_at=IF(VALUES(failed_at) IS NULL,failed_at,COALESCE(failed_at,VALUES(failed_at)))`,
      [
        refund.id,
        intent,
        refund.amount / 100,
        Number(refund.status === "failed"),
      ],
    );
    if (payment)
      await applyStripeRefunds(
        connection,
        payment,
        intent,
        !!prior?.payment_id,
      );
  });
}

export function stripeChargeTime(intent) {
  const charge = intent?.latest_charge;
  return intent?.status === "succeeded" && charge?.status === "succeeded" &&
    charge.paid === true && charge.captured === true && charge.payment_intent === intent.id &&
    Number.isSafeInteger(charge.created) && charge.created > 0 && charge.created * 1000 <= Date.now()
    ? charge.created : null;
}

export async function markStripePaymentSucceeded(paymentIntentId, intent) {
  let chargedAt = intent?.id === paymentIntentId ? stripeChargeTime(intent) : null;
  // Webhooks normally contain only the charge ID. Resolve it outside the order lock.
  if (!chargedAt && stripe && process.env.MOLONI_INVOICE_MODE === "issue" && issuanceOpen()) {
    try {
      const verified = await stripe.paymentIntents.retrieve(paymentIntentId,
        { expand: ["latest_charge"] }, { timeout: 5000, maxNetworkRetries: 1 });
      if (verified.id === paymentIntentId) chargedAt = stripeChargeTime(verified);
    } catch {
      // Payment is already confirmed. Only fiscal automation needs this extra evidence.
    }
  }
  await transaction(async (connection) => {
    const { order, payment } = await lockStripePayment(
      connection,
      paymentIntentId,
    );
    await settleStripePayment(connection, order, payment, paymentIntentId, chargedAt);
    if (payment && !["succeeded", "refunded"].includes(payment.status))
      await applyStripeRefunds(
        connection,
        { ...payment, status: "succeeded" },
        paymentIntentId,
      );
  });
  return activatePaidGiftCard(paymentIntentId);
}

export async function findPaymentByCheckoutSession(sessionId) {
  const rows = await query(
    `SELECT id, purpose, order_id, gift_card_id, status
     FROM payments
     WHERE stripe_checkout_session_id = :stripe_checkout_session_id
     LIMIT 1`,
    { stripe_checkout_session_id: sessionId },
  );
  return rows[0] || null;
}

export async function findPaymentByIntent(paymentIntentId) {
  const rows = await query(
    `SELECT
       p.id,
       p.user_id,
       p.order_id,
       p.gift_card_id,
       p.purpose,
       p.method,
       p.amount_eur,
       p.status,
       p.stripe_payment_intent_id,
       o.payment_status AS order_payment_status
     FROM payments p
     LEFT JOIN orders o ON o.id = p.order_id
     WHERE p.stripe_payment_intent_id = :stripe_payment_intent_id
     LIMIT 1`,
    { stripe_payment_intent_id: paymentIntentId },
  );
  return rows[0] || null;
}

export async function activatePaidGiftCard(paymentIntentId) {
  const rows = await query(
    `SELECT
      p.id AS payment_id,
      p.user_id,
      p.gift_card_id,
      gc.initial_balance_eur,
      gc.current_balance_eur,
      gc.reserved_balance_eur
     FROM payments p
     INNER JOIN gift_cards gc ON gc.id = p.gift_card_id
     WHERE p.stripe_payment_intent_id = :stripe_payment_intent_id
       AND p.purpose = 'gift_card_purchase'
       AND p.status = 'succeeded'
       AND p.gift_card_id IS NOT NULL
     LIMIT 1`,
    { stripe_payment_intent_id: paymentIntentId },
  );
  const payment = rows[0];
  if (!payment) return null;

  await query(
    `UPDATE gift_cards
     SET status = IF(status = 'pending_payment', 'active', status),
       activated_at = COALESCE(activated_at, NOW()),
       assigned_at = COALESCE(assigned_at, NOW())
     WHERE id = :gift_card_id`,
    { gift_card_id: payment.gift_card_id },
  );

  return query(
    `INSERT INTO gift_card_transactions (
      transaction_reference,
      gift_card_id,
      payment_id,
      type,
      amount_eur,
      balance_before_eur,
      balance_after_eur,
      reserved_before_eur,
      reserved_after_eur,
      description,
      created_by
    )
    SELECT
      CONCAT('GCT-', UPPER(SUBSTRING(REPLACE(UUID(), '-', ''), 1, 12))),
      :gift_card_id,
      :payment_id,
      'created',
      :amount_eur,
      0,
      :amount_eur,
      0,
      0,
      'Customer gift card purchase via Stripe',
      :user_id
    WHERE NOT EXISTS (
      SELECT 1
      FROM gift_card_transactions
      WHERE gift_card_id = :gift_card_id
        AND type = 'created'
        AND payment_id = :payment_id
    )`,
    {
      amount_eur: payment.initial_balance_eur,
      gift_card_id: payment.gift_card_id,
      payment_id: payment.payment_id,
      user_id: payment.user_id,
    },
  );
}

export async function attachStripePaymentIntentToCheckoutSession(
  sessionId,
  paymentIntentId,
) {
  return query(
    `UPDATE payments
     SET stripe_payment_intent_id = :stripe_payment_intent_id
     WHERE stripe_checkout_session_id = :stripe_checkout_session_id
       AND stripe_payment_intent_id IS NULL`,
    {
      stripe_checkout_session_id: sessionId,
      stripe_payment_intent_id: paymentIntentId,
    },
  );
}

export async function markStripePaymentFailed(
  paymentIntentId,
  message,
  sessionId = null,
) {
  await transaction(async (connection) => {
    const { order, payment } = await lockStripePayment(
      connection,
      paymentIntentId,
      sessionId,
    );
    if (
      !payment ||
      ["succeeded", "refunded", "cancelled", "failed"].includes(payment.status)
    )
      return;
    await connection.execute(
      "UPDATE payments SET status='failed', failure_message=? WHERE id=?",
      [message, payment.id],
    );
    if (order && awaitingPayment(order))
      await cancelUnpaidOrder(connection, order, message);
  });
}

export async function markStripeEventProcessed(eventId) {
  return query(
    `UPDATE stripe_webhook_events
     SET status = 'processed', processed_at = NOW()
     WHERE stripe_event_id = :stripe_event_id`,
    { stripe_event_id: eventId },
  );
}

export default {
  listPayments,
  createPayment,
  completeOrderGiftCardReservations,
  releaseOrderGiftCardReservations,
  recordStripeEvent,
  markStripePaymentSucceeded,
  activatePaidGiftCard,
  findPaymentByCheckoutSession,
  findPaymentByIntent,
  attachStripePaymentIntentToCheckoutSession,
  markStripePaymentFailed,
  markStripeEventProcessed,
};
