import test from "node:test";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import express from "express";
import mysql from "mysql2/promise";
import router from "../src/routes/moloni.routes.js";
import { signToken } from "../src/utils/jwt.js";
import { stripeChargeTime } from "../src/models/payment.model.js";
import { invoicePolicy, lisbonMidnight } from "../src/services/moloniIssuance.service.js";
import assert from "node:assert/strict";
import { db } from "../src/config/database.js";
import { issueApproved, moloniRequest } from "../src/services/moloni.service.js";
import { processDueInvoices, queuePaidOrder, retryInvoice } from "../src/services/moloniInvoices.service.js";
import {
  checkService,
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
    MOLONI_SHIPPING_START_DATE: "",
    MOLONI_SHIPPING_APPROVAL: "",
    MOLONI_RENTAL_PRODUCT_ID: "",
    MOLONI_RENTAL_VAT: "",
    MOLONI_RENTAL_APPROVAL: "",
    MOLONI_RENTAL_START_DATE: "",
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

function preparePT({ order, billing, condition = "new", zone = "PT", rules, mode = "draft", items, paid, evidence = true, proposal } = {}) {
  const rows = [
    [{
      payment_status: "paid", status: "paid", paidAt: midnight, total_eur: 123,
      paid_total_eur: 123, subtotal_eur: 123, shipping_total_eur: 0,
      fulfillment_type: "delivery", shipping_country_code: "PT", postalCode:"1000-001", ...order,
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
    items ?? [{
      id:4, product_name: "AK", variantId: 5, item_type: "purchase", condition_type: condition,
      qty: 1, total: 123, price: 123, remoteId: 3,
    }],
    ...(condition==="second_hand" || items?.some(i=>i.condition_type==="second_hand") ? [evidence?[{id:4,cost:3000}]:[]]:[]),
    paid ?? [{ method: "stripe", amount: 123 }],
  ];
  if (proposal) rows.splice(4, 0, rows[1], [proposal], [], []);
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
  for(const postalCode of [null,"9000-001","123"])
    await assert.rejects(preparePT({ order:{postalCode} }), /destination/);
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
  await assert.rejects(preparePT({condition,evidence:false}),/operationsReview/);
  await assert.rejects(preparePT({ condition, mode: "issue" }), /specialCase/);
  await assert.rejects(preparePT({ condition: "unknown" }), /specialCase/);
  await assert.rejects(preparePT({mode:"issue",items:[{id:4,underReview:1,total:123}]}),/operationsReview/);
  await assert.rejects(preparePT({ rules: { "PT.sale": "vat:4" } }), /taxRule/);
  await assert.rejects(preparePT({ condition, rules: { "PT.second_hand": "exempt:M99" } }), /taxRule/);
  assert.equal(network.mock.callCount(), 0);
});

const shippingProposal = {
  id: 5, revision: 3, rules: {
    shippingSale: { document: "FR", reason: "Portes", moloni: "", saft: "" },
    shippingUsed: { document: "FR", reason: "Margem", moloni: "M13", saft: "M13" },
  },
};

test("delivery uses the settled freight once, from its Lisbon cutoff, without authorising other operations", async (t) => {
  const start = Date.parse("2027-06-30T23:00:00Z");
  const network = setup(t, start);
  process.env.MOLONI_SHIPPING_PRODUCT_ID = "11";
  process.env.MOLONI_SHIPPING_START_DATE = "2027-07-01";
  const args = {
    mode: "issue", billing: { country: "PT", customerId: 8 }, proposal: shippingProposal,
    order: { paidAt: start, subtotal_eur: 116.85, shipping_total_eur: 6.15 },
    items: [{ id: 2, variantId: 2, remoteId: 4, item_type: "purchase", condition_type: "new",
      product_name: "AK", qty: 1, total: 116.85, price: 116.85 }],
  };
  await assert.rejects(preparePT(args), /operationsReview/);
  process.env.MOLONI_SHIPPING_APPROVAL = "57:3:5";
  const result = await preparePT(args);
  assert.deepEqual(result.shippingService, { productId: 11, taxId: 1 });
  assert.equal(result.data.products.length, 2);
  const port = result.data.products[1];
  assert.deepEqual([port.productId, port.price, port.qty, port.movedStock, port.taxes[0].value],
    [11, 5, 1, false, 23]);
  assert.equal(result.data.payments[0].value, 123);
  assert.equal(result.total, 12300);
  await assert.rejects(preparePT({ ...args, order: { ...args.order, paidAt: start - 1 } }), /operationsReview/);
  await assert.rejects(preparePT({ ...args, proposal: { ...shippingProposal, id: 6 } }), /operationsReview/);
  await assert.rejects(preparePT({ ...args, paid: [{ method: "gift_card", amount: 123 }] }), /operationsReview/);
  for (const change of [{ fulfillment_type: "pickup", branchCountry: "PT" },
    { shipping_total_eur: 6.151 }, { shipping_total_eur: -1 }, { shipping_total_eur: 6.16 }])
    await assert.rejects(preparePT({ ...args, order: { ...args.order, ...change } }), /lineAmount/);
  process.env.MOLONI_SHIPPING_PRODUCT_ID = "4";
  await assert.rejects(preparePT(args), /service/);
  process.env.MOLONI_SHIPPING_PRODUCT_ID = "11e0";
  await assert.rejects(preparePT(args), /operationsReview/);
  assert.equal(network.mock.callCount(), 0);
});

test("delivery verifies the real service identity, stock and VAT with a read-only product query", async (t) => {
  const network = setup(t, midnight);
  const service = { productId: 11, type: 2, visible: 1, hasStock: false, reference: "AK-S-PORTES-PT",
    exemptionReason: null, taxes: [{ tax: { taxId: 1, value: 23 } }] };
  let product = service;
  network.mock.mockImplementation(async (_, init) => {
    const body = JSON.parse(init.body);
    assert.match(body.query, /^query ShippingAK/);
    assert.deepEqual(body.variables, { companyId: 57, productId: 11 });
    return { ok: true, json: async () => ({ data: { product: { data: product } } }) };
  });
  await checkService(57, 11, 1);
  for (const change of [{ productId: 7 }, { type: 1 }, { hasStock: true }, { visible: 0 },
    { reference: "AK-S-OTHER" }, { exemptionReason: "M13" }, { taxes: [] },
    { taxes: [{ tax: { taxId: 1, value: 6 } }] }, { taxes: [{ tax: { taxId: 2, value: 23 } }] }]) {
    product = { ...service, ...change };
    await assert.rejects(checkService(57, 11, 1), /shipping|service/);
  }
});

test("rental service is separate from shipping and must be a non-stock mainland service", async t => {
  const network = setup(t, midnight);
  const data = { productId: 12, type: 2, visible: 1, hasStock: false, reference: "AK-S-ALUGUER-PT",
    taxes: [{ tax: { taxId: 1, value: 23 } }] };
  network.mock.mockImplementation(async () => ({
    ok: true, json: async () => ({ data: { product: { data } } }),
  }));
  const verify = () => checkService(57, 12, 1, undefined, "rental");
  await verify();
  await assert.rejects(checkService(57, 12, 1), /shipping/);
  data.hasStock = true;
  await assert.rejects(verify(), /service/);
  data.hasStock = false;
  data.taxes[0].tax.value = 6;
  await assert.rejects(verify(), /rental/);
});

test("only direct rental settlement passes a separate cutoff, never a prepayment or guarantee", async t => {
  const paidAt = midnight + 3 * 86400000;
  const network = setup(t, paidAt);
  Object.assign(process.env, {
    MOLONI_RENTAL_VAT: "57:3:1", MOLONI_RENTAL_PRODUCT_ID: "12",
    MOLONI_RENTAL_START_DATE: "2027-01-04", MOLONI_SHIPPING_PRODUCT_ID: "11",
  });
  const item = { id: 8, item_type: "rental", product_name: "Fato", variantId: 4, qty: 2,
    rental_days: 3, duration: 3, rental_status: "returned", rental_price_per_day_eur: 20.5,
    price: 20.5, total: 123, rental_deposit_eur: 0, collectedAt: midnight, returnedAt: paidAt,
    startDate: "2027-01-01", endDate: "2027-01-04" };
  const rules = { ...shippingProposal.rules,
    rental: { document: "FT", reason: "Aluguer", moloni: "", saft: "" },
    advance: { document: "FT", reason: "Adiantamento", moloni: "", saft: "" } };
  const args = { mode: "issue", order: { paidAt }, billing: { country: "PT", customerId: 8 },
    items: [item], proposal: { ...shippingProposal, rules } };
  await assert.rejects(preparePT(args), /operationsReview/);
  process.env.MOLONI_RENTAL_APPROVAL = "57:3:5";
  const result = await preparePT(args);
  assert.deepEqual(result.rentalService, { productId: 12, taxId: 1 });
  const line = result.data.products[0];
  assert.deepEqual([line.productId, line.qty, line.movedStock, line.taxes[0].value], [12, 6, false, 23]);
  assert.equal(Math.round(line.qty * line.price * 123), 12300);
  assert.equal(result.data.payments[0].value, 123);
  assert.equal(result.data.status, 0);
  await assert.rejects(preparePT({ ...args, order: { paidAt: paidAt - 1 } }), /operationsReview/);
  for (const change of [{ returnedAt: paidAt + 1 }, { returnedAt: null, rental_status: "active" },
    { hasAdvance: 1 }, { rental_status: "damaged" }, { rental_deposit_eur: 3, price: 20, rental_price_per_day_eur: 20 }])
    await assert.rejects(preparePT({ ...args, items: [{ ...item, ...change }] }), /operationsReview/);
  await assert.rejects(preparePT({ ...args, items: [{ ...item, duration: 1 }] }), /specialCase/);
  const withPort = { ...args, order: { paidAt, total_eur: 129.15, paid_total_eur: 129.15,
    shipping_total_eur: 6.15 }, paid: [{ method: "stripe", amount: 129.15 }] };
  await assert.rejects(preparePT(withPort), /operationsReview/);
  process.env.MOLONI_SHIPPING_APPROVAL = "57:3:5";
  process.env.MOLONI_SHIPPING_START_DATE = "2027-01-04";
  const combined = await preparePT(withPort);
  assert.deepEqual(combined.data.products.map(p => p.productId), [12, 11]);
  assert.equal(combined.total, 12915);
  assert.equal(network.mock.callCount(), 0);
});

test("mixed shipping uses the underlying regimes and never inherits an unrelated flat rate", async (t) => {
  const network = setup(t, midnight);
  process.env.MOLONI_SHIPPING_PRODUCT_ID="11";
  const args = {
    order:{postalCode:"1000-001",shipping_total_eur:3,subtotal_eur:120},
    billing:{country:"PT",customerId:8},
    rules:{"PT.shipping":"vat:4"},
    items:["new","second_hand"].map((condition_type,k)=>({
      id:k+3,product_name:"Test",variantId:k+3,remoteId:k+5,item_type:"purchase",
      condition_type,qty:1,price:k?40:80,total:k?40:80,
    })),
  };
  const {data}=await preparePT(args);
  assert.equal(data.products.length,4);
  assert.equal(data.products[2].taxes[0].value,23);
  assert.equal(Math.round(data.products[2].price*123),200);
  assert.equal(data.products[3].exemptionReason,"M13");
  assert.equal(data.products[3].price,1);
  await assert.rejects(preparePT({...args,mode:"issue"}),/operationsReview/);
  await assert.rejects(preparePT({...args,order:{...args.order,postalCode:"9000-001"}}),/destination/);
  await assert.rejects(preparePT({...args,evidence:false}),/operationsReview/);
  process.env.MOLONI_SHIPPING_START_DATE = "2027-01-01";
  process.env.MOLONI_SHIPPING_APPROVAL = "57:3:5";
  await assert.rejects(preparePT({...args,mode:"issue",proposal:shippingProposal}),/specialCase/);
  assert.equal(network.mock.callCount(),0);
});

test("legacy approval cannot turn a deposit, advance, gift or voucher into an ordinary receipt",async t=>{
  const network=setup(t,midnight);
  const args={mode:"issue",billing:{country:"PT",customerId:8},
    rules:{"payments.gift_card":"2","PT.deposit":"exempt:M99","PT.rental":"vat:1"}};
  await assert.rejects(preparePT({...args,paid:[{method:"gift_card",amount:23},{method:"stripe",amount:100}]}),/operationsReview/);
  await assert.rejects(preparePT({...args,order:{is_gift:1},items:[{is_gift:1,total:123}]}),/operationsReview/);
  const rental={item_type:"rental",rental_status:"reserved",qty:1,rental_days:1,duration:1,
    rental_price_per_day_eur:100,price:100,total:123,rental_deposit_eur:23,startDate:"2027-01-03",endDate:"2027-01-04"};
  for(const mode of ["issue","draft"])
    await assert.rejects(preparePT({...args,order:{postalCode:"1000-001"},mode,items:[rental]}),/operationsReview/);
  assert.equal(network.mock.callCount(),0);
});

test("even explicit operation flags cannot release unfinished workflows or disrupt a simple sale", async (t) => {
  const network = setup(t, midnight);
  for (const key of ["SHIPPING", "RENTAL", "DEPOSIT", "GIFT_CARD"])
    process.env["MOLONI_" + key + "_APPROVAL"] = "57:3:5";
  process.env.MOLONI_SHIPPING_PRODUCT_ID = "11";
  process.env.MOLONI_RENTAL_PRODUCT_ID = "12";
  const args = { mode: "issue", billing: { country: "PT", customerId: 8 },
    rules: { "payments.gift_card": "3", "PT.rental": "vat:1" } };
  const result = await preparePT(args);
  assert.equal(result.data.payments[0].value, 123);
  assert.equal(result.data.payments[0].paymentMethodId, 2);
  const item = { item_type: "purchase", condition_type: "new", remoteId: 9, qty: 1, price: 120, total: 120 };
  await assert.rejects(preparePT({ ...args, order: { subtotal_eur: 120, shipping_total_eur: 3 },
    items: [item] }), /operationsReview/);
  for (const deposit of [0, 23]) {
    const rental = { item_type: "rental", rental_status: "collected", collectedAt: midnight,
      rental_days: 1, duration: 1, qty: 1, price: 123 - deposit, rental_price_per_day_eur: 123 - deposit,
      rental_deposit_eur: deposit, total: 123, startDate: "2027-01-01", endDate: "2027-01-02" };
    await assert.rejects(preparePT({ ...args, items: [rental] }), /operationsReview/);
  }
  for (const paid of [[{ method: "gift_card", amount: 123 }],
    [{ method: "gift_card", amount: 23 }, { method: "stripe", amount: 100 }]])
    await assert.rejects(preparePT({ ...args, paid }), /operationsReview/);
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

test("scheduled dates use Lisbon midnight, including summer time", () => {
  assert.equal(lisbonMidnight("2027-01-01"), midnight);
  assert.equal(
    lisbonMidnight("2027-07-01"),
    Date.parse("2027-06-30T23:00:00Z"),
  );
  for (const date of ["2026-12-31", "2027-02-29", "2027-01-01T00:00Z", null])
    assert.equal(lisbonMidnight(date), null);
});

test("December Stripe charges arriving in January cannot produce a receipt", async (t) => {
  setup(t, midnight + 86400000);
  const charge = {
    paid: true,
    captured: true,
    status: "succeeded",
    payment_intent: "pi_test",
    created: midnight / 1000 - 1,
  };
  const intent = { id: "pi_test", status: "succeeded", latest_charge: charge };
  assert.equal(stripeChargeTime(intent), charge.created);
  for (const latest_charge of [
    "ch_test",
    { ...charge, captured: false },
    { ...charge, payment_intent: "other" },
    { ...charge, created: undefined },
  ])
    assert.equal(stripeChargeTime({ ...intent, latest_charge }), null);
  await assert.rejects(
    preparePT({
      mode: "issue",
      order: { paidAt: stripeChargeTime(intent) * 1000 },
    }),
    /payment/,
  );
});

const port = Number(process.env.AKF_TEST_DB_PORT);
test(
  "admin schedule and transactional outbox across Lisbon midnight",
  { skip: !port },
  async (t) => {
    const localFetch = globalThis.fetch;
    const network = setup(t, midnight - 1000);
    const database = "akf_issuance_test_" + randomBytes(8).toString("hex");
    const cfg = {
      host: "127.0.0.1",
      port,
      user: "root",
      password: process.env.AKF_TEST_DB_PASSWORD,
    };
    const root = await mysql.createConnection(cfg);
    await root.query("CREATE DATABASE " + database);
    const pool = mysql.createPool({
      ...cfg,
      database,
      multipleStatements: true,
      namedPlaceholders: true,
    });
    t.after(async () => {
      await pool.end();
      await root.query("DROP DATABASE " + database);
      await root.end();
    });
    t.mock.method(db, "getConnection", () => pool.getConnection());
    t.mock.method(db, "execute", (...args) => pool.execute(...args));
    const migration = await readFile(
      new URL("../migrations/commercial_019.sql", import.meta.url),
      "utf8",
    );
    const schema = await readFile(
      new URL("../migrations/gestion-commerciale.sql", import.meta.url),
      "utf8",
    );
    const invoices = schema.match(
      /CREATE TABLE IF NOT EXISTS moloni_order_invoices[^;]+;/,
    )[0];
    await pool.query(`
    CREATE TABLE users (id BIGINT UNSIGNED PRIMARY KEY,role TEXT,status TEXT,branch_id INT,preferred_language TEXT);
    INSERT INTO users VALUES (1,'admin','active',NULL,'pt'),(2,'customer','active',NULL,'pt');
    CREATE TABLE commercial_role_permissions (role TEXT, permission TEXT);
    INSERT INTO commercial_role_permissions VALUES ('admin','moloni.manage');
    CREATE TABLE moloni_connections (company_id INT PRIMARY KEY,enabled INT);
    INSERT INTO moloni_connections VALUES (57,1);
    CREATE TABLE moloni_fiscal_settings (company_id INT,revision INT,catalog TEXT,draft TEXT,saved_at DATETIME,synced_at DATETIME);
    INSERT INTO moloni_fiscal_settings VALUES (57,3,'{"zone":"PT","series":{"FR":[{"id":7,"name":"AKF2027","active":true}]}}','{"series.FR":"7"}',NOW(),NOW());
    CREATE TABLE orders (id BIGINT UNSIGNED PRIMARY KEY,order_number TEXT,status TEXT,payment_status TEXT,paid_at DATETIME);
    INSERT INTO orders VALUES (1,'before','confirmed','paid',FROM_UNIXTIME(${midnight / 1000 - 1})),
       (2,'on-time','confirmed','paid',FROM_UNIXTIME(${midnight / 1000})),
       (3,'unknown','confirmed','paid',NULL),
       (4,'later','confirmed','paid',FROM_UNIXTIME(${midnight / 1000 + 60}));
    CREATE TABLE schema_migrations (version VARCHAR(50) PRIMARY KEY);
    ${invoices}
    ${migration}
    ${migration}
  `);
    const app = express();
    app.use(express.json(), router);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const base = {
      companyId: 57,
      revision: 3,
      selection: "scheduled",
      date: "2027-01-01",
      version: 0,
      series: "AKF2027",
      confirmed: true,
    };
    const post = async (patch = {}, id = 1) =>
      localFetch("http://127.0.0.1:" + server.address().port + "/issuance", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(id ? { Authorization: "Bearer " + signToken({ id }) } : {}),
        },
        body: JSON.stringify({ ...base, ...patch }),
      });
    const queued = async () =>
      (
        await pool.query(
          "SELECT order_id FROM moloni_order_invoices ORDER BY order_id",
        )
      )[0].map((r) => r.order_id);
    await t.test(
      "no automatic activation on upgrade; only confirmed admin decisions for the approved series",
      async () => {
        assert.equal((await invoicePolicy(57)).policy.status, "off");
        assert.equal((await post({}, 0)).status, 401);
        assert.equal((await post({}, 2)).status, 403);
        for (const patch of [
          { companyId: 58 },
          { confirmed: false },
          { date: "2026-12-31" },
          { selection: "issue", date: null },
        ])
          assert.equal((await post(patch)).status, 422);
        for (const patch of [{ series: "other" }, { revision: 4 }])
          assert.equal((await post(patch)).status, 409);
        process.env.MOLONI_INVOICE_MODE = "off";
        assert.equal((await post()).status, 409);
        process.env.MOLONI_INVOICE_MODE = "issue";
        const saved = (await (await post()).json()).data;
        assert.equal(saved.policy.status, "scheduled");
        assert.equal(saved.policy.startsAt, midnight);
        assert.equal(saved.mode, "off");
        assert.equal((await post()).status, 409);
        await queuePaidOrder(pool, 1);
        assert.deepEqual(await queued(), []);
      },
    );
    await t.test(
      "automatic start, no backfill, missing dates excluded, duplicate callbacks deduplicated",
      async () => {
        t.mock.timers.tick(1000);
        assert.equal((await invoicePolicy(57)).mode, "issue");
        assert.deepEqual(await queued(), []);
        for (const id of [1, 2, 2, 3, 4]) await queuePaidOrder(pool, id);
        assert.deepEqual(await queued(), [2]);
        await pool.query(`UPDATE moloni_order_invoices SET next_attempt_at=NULL,last_error='paused';
      INSERT INTO moloni_order_invoices (order_id,company_id,reference,mode,fiscal_revision,last_error)
      VALUES (1,57,'old','issue',3,'paused')`);
        assert.equal(await retryInvoice(57, 1), false);
        await pool.query(
          "UPDATE moloni_order_invoices SET next_attempt_at=NOW() WHERE order_id=1",
        );
        await processDueInvoices();
        assert.equal(
          (
            await pool.query(
              "SELECT attempts FROM moloni_order_invoices WHERE order_id=1",
            )
          )[0][0].attempts,
          0,
        );
        assert.equal(await retryInvoice(57, 2), true);
      },
    );
    await t.test(
      "revision drift and server lock block issuance; stopping and restarting never catch up",
      async () => {
        await pool.query("UPDATE moloni_fiscal_settings SET revision=4");
        assert.equal((await invoicePolicy(57)).policy.status, "blocked");
        await pool.query("UPDATE moloni_fiscal_settings SET revision=3");
        process.env.MOLONI_ISSUE_APPROVAL = "";
        assert.equal((await invoicePolicy(57)).mode, "off");
        process.env.MOLONI_ISSUE_APPROVAL = "57:3";
        const stop = await post({ selection: "off", version: 1, date: null });
        assert.equal((await stop.json()).data.mode, "off");
        t.mock.timers.tick(61000);
        await queuePaidOrder(pool, 4);
        assert.equal((await post({ version: 2 })).status, 422);
        const resume = await post({
          selection: "issue",
          version: 2,
          date: null,
        });
        assert.equal((await resume.json()).data.mode, "issue");
        await queuePaidOrder(pool, 4);
        assert.deepEqual(await queued(), [1, 2]);
        assert.equal(await retryInvoice(57, 2), false);
        assert.equal(network.mock.callCount(), 0);
      },
    );
  },
);
