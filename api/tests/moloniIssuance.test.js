import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/config/database.js";
import { issueApproved, moloniRequest } from "../src/services/moloni.service.js";
import { processDueInvoices } from "../src/services/moloniInvoices.service.js";
import {
  isPortugueseConsumer,
  receiptPlan,
  sendReceipt,
  verifyReceipt,
} from "../src/services/moloniReceipt.service.js";

const midnight = Date.parse("2027-01-01T00:00:00Z");
const job = { company_id: 57, fiscal_revision: 3, mode: "issue", reference: "test" };
const plan = {
  total: 100,
  data: { documentSetId: 7, customerId: 8, products: [], payments: [], status: 0 },
};

function setup(t, now) {
  const previous = process.env;
  process.env = {
    ...previous,
    MOLONI_COMPANY_ID: "57",
    MOLONI_API_KEY: "apik:test:fixture",
    MOLONI_INVOICE_MODE: "issue",
    MOLONI_INVOICE_FISCAL_REVISION: "3",
    MOLONI_ISSUE_APPROVAL: "57:3",
  };
  t.after(() => { process.env = previous; });
  t.mock.timers.enable({ apis: ["Date"], now });
  return t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({ data: { invoiceReceiptUpdate: { data: { status: 1 } } } }),
  }));
}

test("the issue worker leaves the queue and retries untouched before Lisbon midnight", async (t) => {
  const network = setup(t, midnight - 1);
  const acquire = t.mock.method(db, "getConnection", () => assert.fail("unexpected database access"));
  assert.equal(issueApproved(57, 3), false);
  await processDueInvoices();
  await assert.rejects(sendReceipt(job, plan), /approval/);
  await assert.rejects(sendReceipt({ ...job, document_id: 5 }, plan), /approval/);
  assert.equal(acquire.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
});

test("direct fiscal writes fail closed before launch even with a future document date", async (t) => {
  const network = setup(t, midnight - 1);
  for (const kind of ["invoice", "invoiceReceipt", "creditNote", "receipt"]) {
    for (const action of ["Create", "Update"]) {
      for (const status of [1, undefined]) {
        const data = { status, date: "2027-01-02T00:00:00Z" };
        const reply = await moloniRequest(kind + action, "mutation", { data });
        assert.equal(reply.result, "paused");
      }
    }
  }
  assert.equal(network.mock.callCount(), 0);
});

test("midnight removes only the date gate, never the existing approval or off mode", async (t) => {
  const network = setup(t, midnight);
  const close = { ...job, document_id: 5 };
  assert.equal(issueApproved(57, 3), true);
  assert.equal(issueApproved(58, 3), false);
  assert.equal(issueApproved(57, 4), false);
  await assert.rejects(sendReceipt({ ...close, mode: "draft" }, plan), /approval/);
  await assert.rejects(sendReceipt({ ...close, fiscal_revision: 4 }, plan), /approval/);
  assert.deepEqual(await sendReceipt(close, plan), { status: 1 });
  process.env.MOLONI_INVOICE_MODE = "off";
  await assert.rejects(sendReceipt(close, plan), /paused/);
  const acquire = t.mock.method(db, "getConnection", () => assert.fail("worker started"));
  await processDueInvoices();
  assert.equal(acquire.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 1);
});

test("a draft with an early, missing or invalid issue date cannot be finalized on retry", (t) => {
  setup(t, midnight + 86400000);
  const draft = {
    ...plan.data, companyId: 57, documentId: 5, ourReference: job.reference, totalValue: 1,
  };
  const verify = (date) => verifyReceipt({ ...job, document_id: 5 }, plan, { ...draft, date });
  for (const date of ["2026-12-31T23:59:59Z", undefined, "invalid", "2027-13-01"])
    assert.throws(() => verify(date), /documentMismatch/);
  assert.doesNotThrow(() => verify("2027-01-01T00:00:00Z"));
});

function preparePT({ order, billing, condition = "new", zone = "PT", rules, mode = "draft" } = {}) {
  const rows = [
    [{
      payment_status: "paid", status: "paid", paidAt: midnight, total_eur: 123,
      paid_total_eur: 123, subtotal_eur: 123, shipping_total_eur: 0,
      fulfillment_type: "delivery", shipping_country_code: "PT", ...order,
    }],
    [{
      revision: 3, savedAt: midnight,
      catalog: {
        zone, payments: [{ id: 2 }], series: { FR: [{ id: 7, active: true }] },
        vat: [{ id: 1, value: 23 }, { id: 4, value: 6 }],
        exemptions: [{ code: "M13" }, { code: "M99" }],
      },
      draft: {
        "series.FR": "7", priceBasis: "inclusive", "payments.stripe": "2",
        "PT.sale": "vat:1", "PT.second_hand": "exempt:M13", "AO.sale": "vat:1", ...rules,
      },
    }],
    billing ? [billing] : [],
    [{
      product_name: "AK", variantId: 5, item_type: "purchase", condition_type: condition,
      qty: 1, total: 123, price: 123, remoteId: 3,
    }],
    [{ method: "stripe", amount: 123 }],
  ];
  return receiptPlan({ execute: async () => [rows.shift()] }, { ...job, mode });
}

test("PT delivery and pickup preserve the price paid and the named customer's link", async (t) => {
  const network = setup(t, midnight);
  for (const order of [{}, { fulfillment_type: "pickup", branchCountry: "PT" }]) {
    const result = await preparePT({ order, billing: { country: "PT", customerId: 8 } });
    assert.equal(result.destination, "PT");
    assert.equal(result.data.customerId, 8);
    assert.equal(result.data.products[0].price, 100);
    assert.equal(result.data.products[0].taxes[0].value, 23);
    assert.equal(result.data.payments[0].value, 123);
    assert.equal(result.data.status, 0);
  }
  assert.equal(network.mock.callCount(), 0);
});

test("PT scope rejects foreign or unknown destinations, including legacy AO rules and pickup fallback", async (t) => {
  const network = setup(t, midnight);
  process.env.MOLONI_PICKUP_COUNTRY = "PT";
  for (const order of [
    { shipping_country_code: "AO" }, { shipping_country_code: null },
    { fulfillment_type: "pickup", branchCountry: "AO" }, { fulfillment_type: "pickup" },
    { fulfillment_type: "unknown", branchCountry: "PT" },
  ]) await assert.rejects(preparePT({ order }), /destination/);
  await assert.rejects(preparePT({ zone: "AO" }), /destination/);
  await assert.rejects(preparePT({ billing: { country: "AO", customerId: 8 } }), /destination/);
  assert.equal(network.mock.callCount(), 0);
});

test("PT mappings refuse an unexpected VAT rate or exemption, and never issue M13 on condition alone", async (t) => {
  const network = setup(t, midnight);
  process.env.MOLONI_CONSUMER_CUSTOMER_ID = "9";
  const condition = "second_hand";
  const { data } = await preparePT({ condition });
  assert.equal(data.products[0].exemptionReason, "M13");
  assert.deepEqual(data.products[0].taxes, []);
  assert.equal(data.products[0].price, 123);
  await assert.rejects(preparePT({ condition, mode: "issue" }), /specialCase/);
  await assert.rejects(preparePT({ condition: "unknown" }), /specialCase/);
  await assert.rejects(preparePT({ rules: { "PT.sale": "vat:4" } }), /taxRule/);
  await assert.rejects(preparePT({ condition, rules: { "PT.second_hand": "exempt:M99" } }), /taxRule/);
  assert.equal(network.mock.callCount(), 0);
});

test("the generic customer cannot replace a missing billing link and must be anonymous, active, default and Portuguese", async (t) => {
  setup(t, midnight);
  process.env.MOLONI_CONSUMER_CUSTOMER_ID = "9";
  assert.equal((await preparePT()).data.customerId, 9);
  await assert.rejects(preparePT({ billing: { country: "PT", customerId: null } }), /customerLink/);
  const consumer = { customerId: 9, visible: 1, isDefault: true, country: { iso3166_1: "pt" }, vat: null };
  assert.ok(isPortugueseConsumer(consumer));
  for (const change of [
    { customerId: 0 }, { visible: 0 }, { isDefault: false }, { vat: "123" },
    { vat: undefined }, { country: null }, { country: { iso3166_1: "AO" } },
  ]) assert.equal(isPortugueseConsumer({ ...consumer, ...change }), false);
});
