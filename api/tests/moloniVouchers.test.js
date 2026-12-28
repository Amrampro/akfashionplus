import test from "node:test";
import assert from "node:assert/strict";
import { voucherLedger } from "../src/services/moloniVouchers.service.js";
import { prepareOperation } from "../src/services/moloniOperations.service.js";

const card = { source: "customer_purchase", cardStatus: "active", initial: 100000,
  balance: 96000, reserved: 0 };
const issue = { id: 1, purpose: "gift_card_purchase", method: "stripe",
  status: "succeeded", paidAt: 100, amount: 100000, refunded: 0 };
const payment = { id: 2, orderId: 7, reference: "Order 7", purpose: "order", method: "gift_card",
  status: "succeeded", amount: 4000, paymentStatus: "paid", orderStatus: "confirmed",
  orderTotal: 4000, orderPaid: 4000, cards: 4000, stripe: 0, orderPaidAt: 200 };
const created = { type: "created", amount: 100000, paymentId: 1, before: 0, after: 100000 };
const use = { type: "payment_completed", at: 200, amount: 4000, paymentId: 2, orderId: 7,
  before: 100000, after: 96000, reservedBefore: 0, reservedAfter: 0 };
const hold = { ...use, type: "payment_reserved", after: 100000, reservedAfter: 4000 };
const proposed = { treatment: "VFM", revision: 4 };
const read = (updates = {}, payments = [issue, payment], events = [created, use], review = proposed) =>
  voucherLedger({ ...card, ...updates }, payments, events, review, 4);

test("KAVULA 1000 EUR: a 40 EUR VAT-inclusive purchase debits 40 exactly once", () => {
  const a = read();
  assert.deepEqual([a.used, a.available, a.history.length, a.state], [4000, 96000, 1, "VFM"]);
  const order = { paid:4000, total:4000, giftCard:4000, shipping:0, discount:0,
    paymentStatus:"paid", country:"PT", postalCode:"1000-001", paidAt:200 };
  const preview = (cards, more = {}) => prepareOperation({ ...order, cards, ...more },
    [{ id:1, type:"purchase", condition:"new", total:4000 }], []).rows[0].vat;
  assert.equal(preview([{ amount:4000, treatment:a.treatment }]),748);
  assert.equal(preview([{ amount:1000, treatment:"VFM" }, { amount:2000, treatment:"VFM" }],
    { giftCard:3000, stripePaid:1000 }),748);
  assert.equal(preview([{ amount:2000, treatment:"VFM" }, { amount:2000, treatment:"VFU" }]),null);
  assert.equal(preview([{ amount:4000, treatment:"review" }]),null);
  assert.equal(preview([{ amount:4000, treatment:"VFM" }],{ country:"AO" }),null);
  assert.equal(preview([{ amount:4000, treatment:"VFM" }],{ paid:3900 }),null);
});

test("pending and released holds never constitute a sale; a split settlement counts only once", () => {
  const pending = read({ balance:100000, reserved:4000 },
    [issue, { ...payment, status:"reserved" }], [created,hold]);
  assert.deepEqual([pending.used, pending.available, pending.issues], [0,96000,[]]);
  const released = read({ balance:100000 }, [issue,{ ...payment, status:"cancelled" }],
    [created, hold, { ...hold, type:"payment_released", reservedBefore:4000, reservedAfter:0 }]);
  assert.deepEqual([released.used,released.available,released.issues],[0,100000,[]]);
  const split = read({}, [issue,{ ...payment, stripe:8300, orderPaid:12300, orderTotal:12300 }],
    [created, hold, { ...use, reservedBefore:4000 }]);
  assert.deepEqual([split.used,split.available,split.history[1].stripe,split.issues],[4000,96000,8300,[]]);
});

test("expiry only flags a documented VFM remainder, never the entire initial value or a second charge", () => {
  const expired = { expired:1, matured:1, expiresAt:300 };
  const a = read(expired);
  assert.deepEqual([a.expiryReview,a.available,a.state],[96000,0,"cardExpiry"]);
  for (const blocked of [
    read(expired,undefined,undefined,null),
    read(expired,undefined,undefined,{ ...proposed, treatment:"VFU" }),
    read(expired,undefined,undefined,{ ...proposed, revision:3 }),
    read(expired,[{ ...issue,refunded:1 },payment]),
    read({ ...expired, balance:100000,reserved:4000 },[issue,{...payment,status:"reserved"}],[created,hold]),
    read({ ...expired, expiresAt:200 }),
    read({ ...expired, matured:0 }),
    read({ ...expired, cardStatus:"blocked" }),
  ]) assert.equal(blocked.expiryReview,null);
  const fullyUsed = read({ ...expired, initial:4000, balance:0,cardStatus:"fully_used" },
    [{ ...issue,amount:4000 },payment],[{...created,amount:4000,after:4000},{ ...use,before:4000,after:0 }]);
  assert.deepEqual([fullyUsed.issues,fullyUsed.expiryReview],[[],null]);
});

test("ambiguous funding, duplicated or missing movements and changes to an order require review", () => {
  for (const a of [
    read({},[issue,issue,payment]), read({},[payment]), read({source:"admin_created"}),
    read({},undefined,[created,use,use]),read({},undefined,[created]),
    read({},undefined,[created,use,{type:"admin_credit"}]),
    read({},undefined,[created,{...use,orderId:999}]),
    read({balance:95999}),read({reserved:1}),read({cardStatus:"blocked"}),
    read({},[{...issue,refunded:500},payment]),
    read({},[issue,{...payment,stripe:1}]),read({},[issue,{...payment,orderRefunded:1}]),
    read({},[issue,{...payment,orderStatus:"cancelled"}]),
  ]) {
    assert.equal(a.canPropose,false);
    assert.equal(a.treatment,"review");
    assert.ok(a.issues.length);
  }
});
