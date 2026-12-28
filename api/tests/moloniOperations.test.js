import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { db } from "../src/config/database.js";
import { listSpecial } from "../src/services/moloniCredits.service.js";
import { depositRefunds, incomeRefund } from "../src/models/depositRefunds.model.js";
import {
  depositLedger,
  validEntry,
  eligibleReason,
  reasons,
  market,
  splitShipping,
  rentalAccount,
  rentalTiming,
  prepareOperation,
  validDraft,
  validRates,
  cardState,
} from "../src/services/moloniOperations.service.js";
import { canUseGiftCard } from "../src/services/giftCard.service.js";
import {
  listOperations,
  saveOperationRules,
  readOperationRules,
  registerEntry,
  proposeTreatment,
} from "../src/models/moloniOperations.model.js";
import { reconcile } from "../src/services/moloniFiscal.service.js";
import { dueSettlements, saveAdvances } from "../src/services/moloniRentalAdvances.service.js";

const sale = { id: 1, type: "purchase", condition: "new", total: 12300 };
const pt = {
  country: "PT",
  postalCode: "1100-001",
  fulfillment: "delivery",
  shipping: 0,
  discount: 0,
  paidAt: 200,
  paymentStatus: "paid",
  paid: 12300,
  total: 12300,
};

test("requested AT codes distinguish exemptions, margin, reverse charge and non-taxation", () => {
  assert.deepEqual(
    Object.keys(reasons),
    "M05 M07 M10 M13 M16 M30 M31 M32 M33 M34 M44 M45 M46 M99".split(" "),
  );
  assert.deepEqual(
    ["M05", "M13", "M33", "M44", "M46", "M99"].map((k) => reasons[k][0]),
    ["exempt", "margin", "reverse", "nonLocal", "taxFree", "nonTax"],
  );
  const catalog = {
    zone: "PT",
    series: {},
    payments: [],
    vat: [{ id: 1, value: 23 }],
    exemptions: [{ code: "M05" }, { code: "M13" }],
  };
  const draft = {
    "PT.sale": "vat:1",
    "AO.sale": "exempt:M05",
    "PT.shipping": "vat:1",
    "PT.rental": "exempt:M13",
    "PT.deposit": "exempt:M05",
  };
  assert.deepEqual(reconcile({ draft, catalog }, catalog), {
    draft: { "PT.sale": "vat:1" },
    removed: 4,
  });
  const mapping = { reason: "review", document: "", moloni: "", saft: "M05" };
  assert.equal(validDraft({ deposit: mapping }), false);
  assert.equal(validDraft({ VFM: mapping }), false);
  assert.equal(validDraft({ second_hand: { ...mapping, saft: "M13" } }), true);
  assert.equal(validDraft({ sale: { ...mapping, saft: "M99" } }), false);
  assert.equal(validDraft({ issued: mapping }), false);
});

test("geography only narrows proposals: no automatic export, EU exemption or M13", () => {
  assert.deepEqual(["PT", "ES", "AO", null].map(market), [
    "domestic",
    "eu",
    "international",
    "unknown",
  ]);
  const ao = { ...pt, country: "AO" };
  const eu = { ...pt, country: "ES" };
  const line = prepareOperation(ao, [sale], []).rows[0];
  assert.ok(line.choices.includes("M05"));
  assert.equal(line.vat, null);
  assert.equal(line.review, undefined);
  assert.ok(eligibleReason("M05", sale, { ...ao, fulfillment: "pickup" }));
  assert.ok(!eligibleReason("M05", sale, { country: "US", fulfillment: "pickup" }));
  const present = prepareOperation({ ...ao, fulfillment: "pickup" }, [{ ...sale, gift: 1 }], []).rows[0];
  assert.equal(present.kind, "sale");
  assert.equal(present.gift, true);
  assert.ok(present.choices.includes("M05"));
  assert.ok(!eligibleReason("M05", { ...sale, type: "rental" }, ao));
  assert.ok(!eligibleReason("M05", sale, eu));
  assert.ok(!eligibleReason("M16", sale, eu));
  assert.ok(eligibleReason("M16", sale, { ...eu, vatProvided: true }));
  assert.ok(!eligibleReason("M16", sale, { ...pt, vatProvided: true }));
  assert.ok(!eligibleReason("M45", sale, ao));
  assert.ok(!eligibleReason("M13", { ...sale, condition: "second_hand" }, pt));
  assert.ok(!eligibleReason("M13", { ...sale, m13: true }, pt));
  const used = { ...sale, condition: "second_hand", m13: true, cost: 3000 };
  assert.ok(eligibleReason("M13", used, pt));
  assert.ok(!eligibleReason("M13", used, ao));
  assert.equal(prepareOperation(pt, [used], []).rows[0].margin, 9300);
  assert.equal(prepareOperation(pt, [used], []).rows[0].vat, null);
  assert.equal(prepareOperation(pt, [sale], []).rows[0].vat, 2300);
  for (const order of [
    { postalCode: null },
    { postalCode: "9000-001" },
    { discount: 100 },
    { refunded: 1 },
  ]) {
    assert.equal(
      prepareOperation({ ...pt, ...order }, [sale], []).rows[0].vat,
      null,
    );
  }
  assert.equal(
    prepareOperation(pt, [{ ...sale, review: { treatment: "M07" } }], [])
      .rows[0].vat,
    null,
  );
});

test("foreign comparison uses only exact category, country and type and preserves mixed rate freight", () => {
  const first = {
    country: "ES",
    categoryId: 1,
    kind: "sale",
    bps: 2000,
    evidence: "sample",
  };
  const rates = [first, { ...first, categoryId: 2, bps: 1000 }];
  const valid = (rows) =>
    validRates(rows, [{ id: 1 }, { id: 2 }], ["ES", "PT"]);
  assert.ok(valid(rates));
  assert.ok(!valid([...rates, first]));
  for (const entry of [
    { country: "PT" },
    { categoryId: 3 },
    { bps: 0 },
    { bps: -2 },
    { country: "AO" },
    { kind: "gift" },
    { evidence: " " },
  ]) {
    assert.ok(!valid([{ ...first, ...entry }]));
  }
  const items = [
    { ...sale, total: 12000, categoryId: 1 },
    { ...sale, id: 2, total: 11000, categoryId: 2 },
  ];
  const order = {
    ...pt,
    country: "ES",
    paid: 23230,
    total: 23230,
    shipping: 230,
  };
  const preview = prepareOperation(order, items, [], rates);
  assert.deepEqual(
    preview.rows.map((i) => i.vat),
    [2000, 1000],
  );
  assert.deepEqual(
    preview.shipping.map((i) => [i.gross, i.vat]),
    [
      [110, 10],
      [120, 20],
    ],
  );
  assert.equal(
    prepareOperation(order, items, [], [{ ...first, kind: "rental" }]).rows[0]
      .vat,
    null,
  );
});

test("mixed freight conserves every cent and never weights a guarantee", () => {
  const items = [
    { kind: "sale", gross: 100 },
    { kind: "rental", gross: 100 },
    { kind: "second_hand", gross: 100 },
  ];
  for (let n = 0; n < 500; n++) {
    const parts = splitShipping(n, items);
    assert.deepEqual(parts, splitShipping(n, [...items].reverse()));
    assert.equal(
      parts.reduce((sum, p) => sum + p.gross, 0),
      n,
    );
  }
  assert.equal(splitShipping(1, []), null);
  assert.equal(splitShipping(1, [{ kind: "gift", gross: 3 }]), null);
  const lines = [
    sale,
    { ...sale, id: 2, condition: "second_hand" },
    {
      id: 3,
      type: "rental",
      days: 1,
      duration: 1,
      qty: 1,
      daily: 12300,
      total: 62300,
      deposit: 50000,
    },
  ];
  const op = prepareOperation(
    { ...pt, total: 87269, paid: 87269, shipping: 369 },
    lines,
    [],
  );
  assert.equal(op.review, false);
  assert.deepEqual(
    op.shipping.map((p) => [p.gross, p.vat]),
    [
      [123, 23],
      [123, null],
      [123, 23],
    ],
  );
  assert.equal(op.rows[2].vat, 2300);
});

test("freight increases only documented margin previews and preserves cents per lot", () => {
  const order = { ...pt, shipping: 7, total: 36907, paid: 36907 };
  const used = { ...sale, id: 2, condition: "second_hand", cost: 8000, m13: true };
  const lines = [sale, { ...used, id: 3 }, used];
  for (const items of [lines, [...lines].reverse()]) {
    const preview = prepareOperation(order, items, []);
    assert.deepEqual(preview.shipping.map((p) => [p.gross, p.vat, p.marginPreview]),
      [[2, 0, undefined], [5, null, true]]);
    assert.equal(preview.rows.find((r) => r.id === 2).marginWithShipping, 4303);
    assert.equal(preview.rows.find((r) => r.id === 3).marginWithShipping, 4302);
  }
  for (const change of [{ m13: false }, { cost: 0 }, { review: { treatment: "M99" } }]) {
    const p = prepareOperation(order, [sale, lines[1], { ...used, ...change }], []);
    assert.equal(p.shipping[1].marginPreview, undefined);
    assert.ok(p.rows.every((r) => r.marginWithShipping === undefined));
  }
  const pickup = prepareOperation({ ...order, fulfillment: "pickup" }, lines, []);
  assert.ok(pickup.review && !pickup.shipping.length);
});

test("prepayment, evidence and final rental reconciliation never tax the deposit or collect twice", () => {
  const item = { id: 8, type: "rental", status: "reserved", total: 32300, deposit: 20000,
    qty: 2, days: 3, duration: 3, daily: 2050 };
  const order = { ...pt, total: 32300, paid: 32300 };
  const preview = (entries = [], changes = {}, changeOrder = {}) =>
    prepareOperation({ ...order, ...changeOrder }, [{ ...item, ...changes }], entries).rows[0].account;
  const before = preview();
  assert.equal(before.open, 20000);
  assert.deepEqual([before.documents.net, before.documents.pendingAdvance, before.documents.pendingVat],
    [10000, 12300, 2300]);
  const first = { itemId: 8, kind: "advance", reference: "FT A/1", amount: 6150 };
  const returned = { status: "returned", collectedAt: 300, returnedAt: 400 };
  const partial = preview([first], returned);
  assert.equal(partial.documents.finalReady, false);
  assert.equal(partial.documents.pendingAdvance, 6150);
  assert.equal(partial.advanceVat + partial.finalVat, 2300);
  assert.equal(preview([first, first], returned).documents, null);
  const full = [first, { ...first, reference: "FT A/2" }];
  assert.equal(preview(full).documents.finalReady, false);
  const final = preview(full, returned);
  assert.deepEqual(final.documents.references, ["FT A/1", "FT A/2"]);
  assert.equal(final.documents.finalReady, true);
  assert.deepEqual([final.final, final.finalVat, final.documents.finalNet, final.open], [0, 0, 0, 20000]);
  for (const change of [{ country: "AO" }, { postalCode: "9000-001" }, { refunded: 500 }, { paid: 12300 }])
    assert.ok(!preview(full, returned, change).documents);
  assert.ok(!preview([], { daily: 2000 }).documents);
  assert.ok(!preview([], { status: "lost" }).documents);
});

test("a handover alone does not close a rental and a delayed settlement needs review", () => {
  const item = { status: "returned", collectedAt: 100, returnedAt: 300, paidAt: 300 };
  assert.equal(rentalTiming(item), "direct");
  assert.equal(rentalTiming({ ...item, paidAt: 299 }), "prepaid");
  assert.equal(rentalTiming({ ...item, status: "active", returnedAt: null }), "prepaid");
  for (const change of [{ returnedAt: null }, { paidAt: 86400300 }, { returnedAt: 99 }, { status: "damaged" }])
    assert.equal(rentalTiming({ ...item, ...change }), "review");
});

test("a paid guarantee stays open until documented and is never part of the rent", () => {
  const item = { id: 8, type: "rental", status: "returned", total: 32300, deposit: 20000,
    collectedAt: 300, returnedAt: 400, days: 1, duration: 1, daily: 12300, qty: 1 };
  const order = { ...pt, paid: 32300, total: 32300, refunded: 0 };
  const read = (updates, events = [], overrides = {}) =>
    prepareOperation({ ...order, ...overrides }, [{ ...item, ...updates }], events).rows[0];
  const active = read({ status: "active", returnedAt: null });
  assert.equal(active.account.ledger.state, "depositWaiting");
  assert.deepEqual(active.account.ledger.actions, []);
  assert.deepEqual([active.vat, active.account.open], [2300, 20000]);
  for (const change of [{ returnedAt: null }, { daily: 12000 }, { gift: true }])
    assert.deepEqual(read(change).account.ledger.actions, []);
  for (const change of [{ paid: 15000 }, { country: "AO" }, { postalCode: "9000-020" }])
    assert.deepEqual(read({}, [], change).account.ledger.actions, []);
  assert.deepEqual(read({status: "cancelled", collectedAt: null, returnedAt: null}).account.ledger.actions, ["refund"]);
  const movements = [{ itemId: 8, kind: "refund", amount: 15000 }];
  assert.equal(read({}, movements).account.ledger.state, "depositPartial");
  movements.push({ itemId: 8, kind: "compensation", amount: 2540 });
  movements.push({ itemId: 8, kind: "supplement", amount: 2460 });
  const done = read({ status: "damaged" }, movements).account;
  assert.equal(done.ledger.state, "closed");
  assert.deepEqual(done.ledger.actions, []);
  assert.deepEqual([done.supplementVat, done.open, done.final], [460, 0, 12300]);
});

test("evidence, positive amount, explicit qualification and traceable refund are required", () => {
  const entry = { itemId: 3, version: 0, kind: "compensation", reason: "damage",
    amount: 200, reference: "CS-15", confirmed: true };
  assert.ok(validEntry(entry));
  for (const patch of [{confirmed:false},{reason:" "},{reference:" "},{amount:0},
    {refundId:1},{reference:"Stripe #1"},{kind:"refund",refundId:-1}])
    assert.equal(validEntry({...entry,...patch}), false);
  const item = {status:"lost",settled:true,consistent:true,paidAt:1,collectedAt:2,
    returnedAt:3,paymentStatus:"partially_refunded",deposit:20000,refunded:5000};
  const account = rentalAccount({...item,gross:12300},[],true);
  assert.deepEqual(depositLedger(item, account).actions, []);
  const state = {total:5000,assigned:0,options:[{id:5,available:5000}]};
  assert.deepEqual(depositLedger(item, account, state).actions, ["refund"]);
  assert.deepEqual(depositLedger(item, account, {...state,invalid:true}).actions, []);
});

test("financial report does not charge a returned deposit against rental income", () => {
  const state = { total: 20000, assigned: 20000 };
  const net = (s) => incomeRefund("partially_refunded",12300,20000,s,true);
  assert.equal(net(state), 0);
  assert.equal(net({...state, assigned:10000}), null);
  assert.equal(net({...state,invalid:true}), null);
  assert.equal(net(undefined), null);
  assert.equal(incomeRefund("partially_refunded",12300,2300,undefined,false),2300);
  assert.equal(incomeRefund("refunded",12300,32300,state,true),12300);
});

test("advance VAT comes off only once; compensation, service and deposit refund stay separate", () => {
  const item = { gross: 12300, deposit: 20000, paidAt: 1, collectedAt: 2 };
  const events = [
    { kind: "advance", amount: 6150 },
    { kind: "refund", amount: 10000 },
    { kind: "compensation", amount: 3850 },
    { kind: "supplement", amount: 6150 },
  ];
  const a = rentalAccount(item, events, true);
  assert.deepEqual(
    [a.prepaid, a.final, a.finalVat, a.advanceVat, a.open, a.supplementVat],
    [true, 6150, 1150, 1150, 0, 1150],
  );
  assert.equal(rentalAccount(item, events, false).finalVat, null);
  assert.equal(
    rentalAccount(item, [...events, { kind: "refund", amount: 1 }], true),
    null,
  );
  assert.equal(
    rentalAccount(item, [{ kind: "advance", amount: 12301 }], true),
    null,
  );
  assert.equal(
    rentalAccount(item, [{ kind: "advance", amount: 12300 }], true).finalVat,
    0,
  );
});

test("gift cards: split payment, purpose, partial use, expiry, reservations and refunds", () => {
  const card = {
    status: "active",
    current_balance_eur: 10,
    reserved_balance_eur: 2,
  };
  assert.ok(canUseGiftCard(card, 8));
  assert.ok(!canUseGiftCard(card, 9));
  assert.ok(!canUseGiftCard({ ...card, expired: 1 }, 1));
  assert.ok(!canUseGiftCard({ ...card, expires_at: "2020-01-01" }, 1));
  const expired = {
    initial: 5000,
    amount: 5000,
    balance: 2300,
    expired: 1,
    cardStatus: "active",
  };
  assert.equal(cardState(expired), "cardReview");
  assert.equal(
    cardState({ ...expired, review: { treatment: "VFU" } }),
    "cardReview",
  );
  const vfm = { ...expired, review: { treatment: "VFM" } };
  assert.equal(cardState(vfm), "cardExpiry");
  assert.equal(cardState({ ...vfm, reserved: 100 }), "cardReview");
  assert.equal(cardState({ ...vfm, refunded: 1 }), "cardRefund");
  for (const treatment of ["VFM", "VFU", "review"]) {
    const order = {
      ...pt,
      giftCard: 5000,
      stripePaid: 7300,
      cards: [{ amount: 5000, treatment }],
    };
    assert.equal(
      prepareOperation(order, [sale], []).rows[0].vat,
      treatment === "VFM" ? 2300 : null,
    );
    assert.equal(prepareOperation({ ...order, stripePaid: 7299 }, [sale], []).rows[0].vat, null);
  }
});

const port = Number(process.env.AKF_TEST_DB_PORT);
test("operation evidence on isolated MariaDB", { skip: !port }, async (t) => {
  const database = "akf_ops_test_" + randomBytes(8).toString("hex");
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
    decimalNumbers: true,
  });
  t.after(async () => {
    await pool.end();
    await root.query("DROP DATABASE " + database);
    await root.end();
  });
  t.mock.method(db, "getConnection", () => pool.getConnection());
  t.mock.method(db, "execute", (...args) => pool.execute(...args));
  await pool.query(`
    CREATE TABLE users (id BIGINT UNSIGNED PRIMARY KEY);
    INSERT INTO users VALUES (1);
    CREATE TABLE categories(id INT PRIMARY KEY,name_pt TEXT);
    CREATE TABLE delivery_countries(country_code CHAR(2));
    INSERT INTO delivery_countries VALUES ('PT'),('AO'),('ES');
    INSERT INTO categories VALUES (1,'Calçado');
    CREATE TABLE products(id INT PRIMARY KEY,category_id INT);
    INSERT INTO products VALUES(1,1);
    CREATE TABLE orders(id INT PRIMARY KEY,order_number TEXT,status TEXT,payment_status TEXT,
      fulfillment_type TEXT,branch_id INT, shipping_country_code CHAR(2),shipping_postal_code TEXT,
      paid_at DATETIME,shipping_total_eur DECIMAL(12,2),discount_total_eur INT,refunded_total_eur INT,paid_total_eur INT,total_eur INT);
    INSERT INTO orders VALUES (1,'PT1','paid','paid','delivery',NULL,'PT','1000-001','2027-01-02',0,0,0,323,323),
      (2,'AO2','paid','paid','delivery',NULL,'AO',NULL,'2027-01-02',0,0,0,123,123);
    ALTER TABLE orders ADD is_gift BOOLEAN DEFAULT FALSE, ADD user_id INT DEFAULT 1;
    CREATE TABLE branches(id INT,postal_code TEXT,country_code CHAR(2));
    CREATE TABLE order_gifts(order_item_id INT PRIMARY KEY,branch_id INT);
    INSERT INTO branches VALUES (11,NULL,'AO');
    CREATE TABLE order_billing(order_id INT,vat TEXT);
    CREATE TABLE moloni_order_invoices(company_id INT,order_id INT,phase TEXT);
    CREATE TABLE order_items(id BIGINT UNSIGNED PRIMARY KEY,order_id INT,product_id INT,product_name TEXT,
      item_type TEXT,condition_type TEXT,is_gift INT,line_total_eur INT,rental_deposit_eur INT,
      rental_status TEXT,rental_days INT,rental_start_date DATE,rental_end_date DATE,
      rental_price_per_day_eur INT,quantity INT,rental_picked_up_at DATETIME);
    INSERT INTO order_items VALUES (1,1,1,'Rental','rental','new',0,323,200,'returned',1,'2027-01-03','2027-01-04',123,1,'2027-01-03'),
      (2,2,1,'Article','purchase','new',0,123,0,NULL,NULL,NULL,NULL,NULL,1,NULL);
    ALTER TABLE order_items ADD rental_returned_at DATETIME;
    UPDATE order_items SET rental_returned_at='2027-01-04' WHERE id=1;
    CREATE TABLE payments(id INT PRIMARY KEY,purpose TEXT,method TEXT,order_id INT,status TEXT,amount_eur INT,gift_card_id INT);
    INSERT INTO payments VALUES (1,'gift_card_purchase','stripe',NULL,'succeeded',50,7),
      (2,'order','gift_card',2,'succeeded',25,7),(8,'order','stripe',2,'succeeded',98,NULL);
    ALTER TABLE payments ADD payment_reference VARCHAR(100), ADD succeeded_at DATETIME;
    UPDATE payments SET payment_reference='PAY-CARD',succeeded_at='2027-01-01' WHERE id=1;
    CREATE TABLE gift_cards(id INT PRIMARY KEY,source TEXT,status TEXT,initial_balance_eur INT,
      current_balance_eur INT,reserved_balance_eur INT,expires_at DATETIME,serial_number TEXT);
    INSERT INTO gift_cards VALUES (7,'customer_purchase','active',50,25,0,NULL,'PRIVATE-CARD');
    CREATE TABLE gift_card_transactions(id INT PRIMARY KEY,gift_card_id INT,payment_id INT,order_id INT,
      type TEXT,created_at DATETIME,amount_eur INT,balance_before_eur INT,balance_after_eur INT,
      reserved_before_eur INT,reserved_after_eur INT);
    INSERT INTO gift_card_transactions VALUES
      (1,7,1,NULL,'created','2027-01-01',50,0,50,0,0),
      (2,7,2,2,'payment_reserved','2027-01-02',25,50,50,0,25),
      (3,7,2,2,'payment_completed','2027-01-02',25,50,25,25,0);
    CREATE TABLE stripe_payment_refunds(id BIGINT UNSIGNED PRIMARY KEY,payment_id INT,failed_at DATETIME,amount_eur DECIMAL(12,2));
    CREATE TABLE moloni_fiscal_settings(company_id INT PRIMARY KEY,revision INT,catalog JSON,draft JSON,saved_at DATETIME);
    INSERT INTO moloni_fiscal_settings VALUES(1,2,'{"zone":"PT","vat":[{"id":1,"value":23}],"exemptions":[{"code":"M13"}]}','{}',NOW());
    CREATE TABLE schema_migrations(version VARCHAR(60) PRIMARY KEY);
  `);
  const sql = await readFile(
    new URL("../migrations/commercial_020.sql", import.meta.url),
    "utf8",
  );
  await pool.query(sql);
  await pool.query(sql);
  const deposits = await readFile(new URL("../migrations/commercial_022.sql", import.meta.url), "utf8");
  await pool.query(deposits);
  await pool.query(deposits);
  const docs = await readFile(new URL("../migrations/commercial_023.sql", import.meta.url), "utf8");
  await pool.query(docs);
  await pool.query(docs);
  const advances = await readFile(new URL("../migrations/commercial_024.sql", import.meta.url), "utf8");
  await pool.query(advances);
  await pool.query(advances);
  await t.test(
    "draft is scoped to the current revision, does not overwrite approvals, flags absent codes",
    async () => {
      const draft = await readOperationRules(1);
      assert.equal(draft.controls.length, 4);
      assert.ok(draft.controls.every((c) => !c.enabled && c.issues.includes("revision")));
      assert.equal(draft.reasons.length, Object.keys(reasons).length);
      assert.deepEqual(
        draft.reasons.filter((r) => r.available).map((r) => r.code),
        ["M13"],
      );
      draft.rules.rental = {
        document: "FT",
        moloni: "vat:1",
        saft: "",
        reason: "example",
      };
      draft.categoryRates = [
        {
          country: "ES",
          categoryId: 1,
          kind: "sale",
          bps: 2100,
          evidence: "simulated",
        },
      ];
      assert.ok((await saveOperationRules(1, 1, draft)).version > 0);
      assert.deepEqual(
        (await readOperationRules(1)).categoryRates,
        draft.categoryRates,
      );
      assert.equal(await saveOperationRules(1, 1, draft), false);
      assert.equal((await readOperationRules(1)).revision, 2);
    },
  );
  await t.test(
    "concurrent refunds, duplicate evidence and excessive retention cannot overdraw a deposit",
    async () => {
      const save = (data) =>
        registerEntry(1, 1, {
          itemId: 1,
          version: 0,
          kind: "refund",
          amount: 15000,
          reason: "test refund",
          reference: "R1",
          confirmed: true,
          ...data,
        });
      assert.deepEqual(
        (await Promise.all([save({}), save({ reference: "R2" })])).sort(),
        [false, true],
      );
      const rental = async () =>
        (await listOperations(1, 1, "PT1")).items[0].rows[0].account;
      const a = await rental();
      assert.equal(a.open, 5000);
      assert.equal(a.ledger.state, "depositPartial");
      assert.equal(await save({version:1,kind:"compensation",amount:5000,reference:"C1",confirmed:false}),false);
      assert.equal(
        await save({
          version: 1,
          reference: a.entries[0].reference,
          amount: 5000,
        }),
        false,
      );
      assert.equal(
        await save({
          version: 1,
          kind: "compensation",
          reference: "C1",
          amount: 5001,
        }),
        false,
      );
      assert.ok(
        await save({
          version: 1,
          kind: "compensation",
          reference: "C1",
          amount: 5000,
        }),
      );
      assert.ok(
        await save({
          version: 2,
          kind: "advance",
          reference: "A1",
          amount: 6150,
        }),
      );
      const b = await rental();
      assert.equal(b.ledger.state, "closed");
      assert.deepEqual([b.finalVat, b.final, b.open], [1150, 6150, 0]);
      assert.equal(b.documents.pendingAdvance, 6150);
      assert.equal(await save({ version: 3, kind: "advance", reference: "A1", amount: 6150 }), false);
      assert.ok(await save({ version: 3, kind: "advance", reference: "A2", amount: 6150 }));
      const final = await rental();
      assert.deepEqual(final.documents.references, ["A1", "A2"]);
      assert.deepEqual([final.final, final.finalVat, final.documents.finalReady], [0, 0, true]);
    },
  );
  await t.test("confirmed Stripe refund is shared once, only on the correct order; failure freezes the ledger", async () => {
    await pool.query(`
      INSERT INTO orders VALUES (3,'PT3','paid','partially_refunded','delivery',NULL,'PT','1000-001','2027-01-02',0,0,250,646,646,0,1);
      INSERT INTO order_items SELECT 3,3,product_id,product_name,item_type,condition_type,is_gift,line_total_eur,
        rental_deposit_eur,rental_status,rental_days,rental_start_date,rental_end_date,rental_price_per_day_eur,
        quantity,rental_picked_up_at,rental_returned_at FROM order_items WHERE id=1;
      INSERT INTO order_items SELECT 4,3,product_id,product_name,item_type,condition_type,is_gift,line_total_eur,
        rental_deposit_eur,rental_status,rental_days,rental_start_date,rental_end_date,rental_price_per_day_eur,
        quantity,rental_picked_up_at,rental_returned_at FROM order_items WHERE id=1;
      INSERT INTO payments (id,purpose,method,order_id,status,amount_eur,gift_card_id)
        VALUES (3,'order','stripe',3,'succeeded',646,NULL),(4,'order','stripe',1,'succeeded',123,NULL);
      INSERT INTO stripe_payment_refunds VALUES (5,3,NULL,250),(6,3,NOW(),100),(7,4,NULL,100);`);
    const read = async () => (await listOperations(1,1,"PT3",true)).items[0].rows;
    assert.equal((await listOperations(1,1,"AO2",true)).items.length,0);
    assert.deepEqual((await read())[0].account.ledger.refunds,[{id:5,available:25000}]);
    const save = (itemId,amount,refundId) => registerEntry(1,1,{itemId,amount,refundId,
      version:0,reason:"documented",confirmed:true,kind:"refund",reference:"proof"});
    for (const id of [undefined,6,7]) assert.equal(await save(3,10000,id),false);
    const result = await Promise.all([save(3,20000,5),save(4,20000,5)]);
    assert.equal(result.filter(Boolean).length,1);
    const other = result[0] ? 4 : 3;
    assert.equal(await save(other,5001,5),false);
    assert.ok(await save(other,5000,5));
    const state = (await depositRefunds(pool,[3])).get(3);
    assert.deepEqual([state.total,state.assigned,state.invalid],[25000,25000,false]);
    assert.equal(incomeRefund("partially_refunded",24600,25000,state,true),0);
    const rows = await read();
    assert.deepEqual(rows.map((r)=>r.account.open).sort(),[0,15000]);
    assert.ok(rows.every((r)=>r.account.entries[0].reference==="Stripe #5"));
    await pool.query("UPDATE stripe_payment_refunds SET failed_at=NOW() WHERE id=5; UPDATE orders SET payment_status='paid',refunded_total_eur=0 WHERE id=3");
    assert.ok((await read()).every((r)=>r.account.ledger.state==="depositReview" && !r.account.ledger.actions.length));
  });
  await t.test("gift destination is the actual counter, never inferred from payment or checkout defaults", async () => {
    await pool.query(`
      UPDATE orders SET is_gift=1, shipping_country_code='PT' WHERE id=2;
      UPDATE order_items SET is_gift=1 WHERE id=2;
      INSERT INTO order_gifts VALUES (2,11)`);
    const readGift = async () => (await listOperations(1,1,"AO2")).items[0];
    const gift = await readGift();
    assert.equal(gift.country, "AO");
    assert.equal(gift.rows[0].kind, "sale");
    assert.equal(gift.rows[0].gift, true);
    assert.ok(gift.rows[0].choices.includes("M05"));
    assert.equal(gift.review, true);
    await pool.query("DELETE FROM order_gifts WHERE order_item_id=2");
    const unknown = await readGift();
    assert.equal(unknown.market, "unknown");
    assert.deepEqual(unknown.rows[0].choices, []);
    await pool.query("UPDATE orders SET is_gift=0,shipping_country_code='AO' WHERE id=2; UPDATE order_items SET is_gift=0 WHERE id=2");
  });
  await t.test(
    "proposals check actual country and evidence, link redemptions, and expire on revision change",
    async () => {
      const offer = (data) =>
        proposeTreatment(1, 1, {
          subject: "item",
          target: 2,
          treatment: "M05",
          destination: "AO",
          reason: "test export",
          exportConfirmed: true,
          evidence: "Doc 1",
          revision: 2,
          version: 0,
          ...data,
        });
      const read = async () => (await listOperations(1, 1, "AO2")).items[0];
      assert.equal((await read()).cards[0].treatment, "review");
      for (const invalid of [
        { destination: "PT" },
        { treatment: "M13" },
        { treatment: "M16" },
        { evidence: "  " },
        { exportConfirmed: false },
        { revision: 3 },
        { subject: "voucher", target: 1 },
      ]) {
        assert.equal(await offer(invalid), false);
      }
      assert.ok(await offer({}));
      assert.equal(await offer({}), false);
      assert.ok(
        await offer({ subject: "voucher", target: 1, treatment: "VFM" }),
      );
      const order = await read();
      assert.equal(order.rows[0].review.treatment, "M05");
      assert.equal(order.rows[0].category, "Calçado");
      assert.deepEqual(order.cards, [{ amount: 2500, treatment: "VFM" }]);
      assert.equal(order.stripePaid,9800);
      const register = (search) => listSpecial(1,"cards",1,null,search);
      const rows = await register("AO2");
      assert.equal(rows.items.length,1);
      assert.equal(JSON.stringify(rows).includes("PRIVATE-CARD"),false);
      const ledger = rows.items[0].ledger;
      assert.deepEqual(ledger.issues,[]);
      assert.deepEqual([ledger.used,ledger.available,ledger.treatment],[2500,2500,"VFM"]);
      assert.deepEqual(ledger.history.map((e)=>e.stripe),[null,9800]);
      assert.equal((await register("PAY-CARD")).items.length,1);
      assert.equal((await register("PRIVATE-CARD")).items.length,0);
      assert.equal((await register("PT3")).items.length,0);
      assert.equal(await register("f".repeat(81)),null);
      await pool.query(
        "INSERT INTO moloni_order_invoices VALUES (1,2,'creating')",
      );
      assert.equal(await offer({ version: order.rows[0].review.id }), false);
      assert.deepEqual((await read()).rows[0].choices, []);
      await pool.query("UPDATE moloni_fiscal_settings SET revision=3");
      assert.equal((await read()).cards[0].treatment, "review");
      assert.equal((await readOperationRules(1)).stale, true);
      assert.deepEqual((await register("")).items[0].ledger.issues,["voucherStale"]);
      await pool.query("UPDATE moloni_fiscal_settings SET revision=2; INSERT INTO stripe_payment_refunds VALUES (20,1,NULL,5)");
      assert.equal((await read()).cards[0].treatment, "review");
      const pending = (await register("")).items[0];
      assert.equal(pending.ledger.refunded,500);
      assert.equal(pending.ledger.canPropose,false);
      assert.equal(pending.state,"cardRefund");
      await pool.query("UPDATE stripe_payment_refunds SET failed_at=NOW() WHERE id=20");
      assert.equal((await read()).cards[0].treatment,"VFM");
      await pool.query("UPDATE gift_cards SET current_balance_eur=40 WHERE id=7");
      assert.equal((await read()).cards[0].treatment,"review");
      assert.equal(await offer({subject:"voucher",target:1,version:pending.review.id,treatment:"VFM"}),false);
    },
  );
  await t.test("one advance per item survives migration replay; only returned items become due", async () => {
    await pool.query(`
      INSERT INTO orders SELECT 5,'PT5',status,payment_status,fulfillment_type,branch_id,shipping_country_code,
        shipping_postal_code,paid_at,shipping_total_eur,discount_total_eur,refunded_total_eur,
        paid_total_eur,total_eur,is_gift,user_id FROM orders WHERE id=1;
      INSERT INTO order_items SELECT 5,5,product_id,product_name,item_type,condition_type,is_gift,line_total_eur,
        rental_deposit_eur,'reserved',rental_days,rental_start_date,rental_end_date,rental_price_per_day_eur,
        quantity,NULL,NULL FROM order_items WHERE id=1;`);
    const save = () => saveAdvances(pool,{company_id:1,fiscal_revision:2},
      {advances:[{itemId:5,amount:12300,ordering:1,proposalId:5,paidAt:1000}],
        rentalService:{taxId:1,productId:40}},
      {documentId:42,status:1,products:[{ordering:1}]}, "FR TEST/1");
    await save();
    await pool.query(advances);
    await assert.rejects(save(), {code:"ER_DUP_ENTRY"});
    assert.equal((await dueSettlements(pool,1,2,1)).length,0);
    const item = (await listOperations(1,1,"PT5")).items[0].rows[0];
    assert.equal(item.settlement.reference,"FR TEST/1");
    assert.equal(item.account.final,0);
    assert.equal(item.account.entries.length,0);
    await pool.query("UPDATE order_items SET rental_status='returned',rental_returned_at=NOW() WHERE id=5");
    assert.equal((await dueSettlements(pool,1,2,1)).length,1);
    assert.equal((await dueSettlements(pool,1,2,1001)).length,0);
    assert.equal((await dueSettlements(pool,1,3,1)).length,0);
  });
});
