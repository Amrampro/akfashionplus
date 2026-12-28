import test from "node:test";
import assert from "node:assert/strict";
import { operationControls, operationsAllowed } from "../src/services/moloniOperationControls.service.js";
import { operations } from "../src/services/moloniOperations.service.js";
import { rentalVatId } from "../src/services/moloniFiscal.service.js";

const settings = {
  companyId: 57, revision: 3, savedAt: 1,
  catalog: { zone: "PT", vat: [{ id: 1, value: 23 }], payments: [{ id: 2 }, { id: 3 }] },
  draft: {
    "PT.sale": "vat:1", "PT.rental": "vat:1",
    "payments.stripe": "2", "payments.gift_card": "3",
  },
};
const proposal = {
  companyId: 57, revision: 3, version: 5, stale: false,
  rules: Object.fromEntries(Object.keys(operations).map((kind) =>
    [kind, { document: "example", reason: "draft", moloni: "", saft: "" }])),
};
const env = {
  MOLONI_SHIPPING_PRODUCT_ID: "11", MOLONI_RENTAL_PRODUCT_ID: "12",
  MOLONI_ISSUE_APPROVAL: "57:3", MOLONI_INVOICE_MODE: "issue",
};
const approvals = {
  shipping: "MOLONI_SHIPPING_APPROVAL", rental: "MOLONI_RENTAL_APPROVAL",
  deposit: "MOLONI_DEPOSIT_APPROVAL", giftCard: "MOLONI_GIFT_CARD_APPROVAL",
};

test("the ordinary schedule never authorises any of the four operations", async () => {
  const states = operationControls(settings, proposal, env);
  assert.deepEqual(states.map((x) => x.kind), Object.keys(approvals));
  assert.ok(states.every((x) => !x.enabled && !x.missing.length));
  for (const state of states)
    assert.deepEqual(state.issues, ["approval", "startDate"]);
  const load = () => assert.fail("unreleased operations must not load a proposal");
  assert.equal(await operationsAllowed([], settings, load), true);
  for (const kind of [...Object.keys(approvals), "gift", "unknown"])
    assert.equal(await operationsAllowed([kind], settings, load), false);
  assert.equal(await operationsAllowed(["rental", "deposit"], settings, load), false);
});

test("all four approvals switch at Lisbon midnight; a mixed order needs every approval", async t => {
  const previous = process.env;
  process.env = {...previous,...env};
  t.after(() => {process.env=previous;});
  const start = Date.parse("2027-01-01T00:00:00Z");
  t.mock.timers.enable({apis:["Date"],now:start-1});
  for (const key of Object.values(approvals)) {
    process.env[key] = "57:3:5";
    process.env[key.replace("_APPROVAL","_START_DATE")] = "2027-01-01";
  }
  const read = async () => ({...proposal, controls:operationControls(settings,proposal)});
  const allowed = (kind,time) => operationsAllowed([kind],settings,read,time);
  assert.ok((await read()).controls.every(c => c.scheduled && c.startDate==="2027-01-01"));
  for (const kind of Object.keys(approvals)) assert.equal(await allowed(kind,start),false);
  t.mock.timers.tick(1);
  assert.ok((await read()).controls.every(c => c.enabled && !c.scheduled));
  for (const kind of Object.keys(approvals)) {
    assert.equal(await allowed(kind,start-1),false);
    assert.equal(await allowed(kind,start),true);
  }
  delete process.env.MOLONI_DEPOSIT_APPROVAL;
  assert.equal(await operationsAllowed(["deposit","rental"],settings,read,start),false);
});

test("approvals are isolated and bound to the exact company, revision and proposal", () => {
  for (const [kind, key] of Object.entries(approvals)) {
    const states = operationControls(settings, proposal, { ...env, [key]: "57:3:5" });
    for (const state of states) {
      assert.equal(state.issues.includes("approval"), state.kind !== kind);
      assert.ok(state.issues.includes("startDate") && !state.enabled);
    }
    for (const value of ["true", "57:3", "58:3:5", "57:2:5", "57:3:4"]) {
      const state = operationControls(settings, proposal, { ...env, [key]: value })
        .find((x) => x.kind === kind);
      assert.ok(state.issues.includes("mismatch") && !state.enabled);
    }
  }
});

test("delivery needs a valid independent Lisbon date, saved rules and matching approval", () => {
  const ready = { ...env, MOLONI_SHIPPING_START_DATE: "2027-01-02", MOLONI_SHIPPING_APPROVAL: "57:3:5" };
  const shipping = (overrides = {}, p = proposal) =>
    operationControls(settings, p, { ...ready, ...overrides }).find((s) => s.kind === "shipping");
  assert.equal(shipping().enabled, true);
  for (const date of ["", "2026-12-31", "2027-02-29", "2027-01-01T00:00:00Z"])
    assert.equal(shipping({ MOLONI_SHIPPING_START_DATE: date }).enabled, false);
  for (const value of ["", "true", "57:3", "58:3:5", "57:2:5", "57:3:4"])
    assert.equal(shipping({ MOLONI_SHIPPING_APPROVAL: value }).enabled, false);
  for (const key of ["shippingSale", "shippingUsed"]) {
    const rules = { ...proposal.rules, [key]: undefined };
    assert.equal(shipping({}, { ...proposal, rules }).enabled, false);
  }
  assert.equal(shipping({ MOLONI_SHIPPING_PRODUCT_ID: "12" }).enabled, false);
  assert.equal(shipping({}, { ...proposal, stale: true }).enabled, false);
});

test("rental tax staging is scoped, expires on revision changes and does not change approvals", () => {
  const saved = { ...settings, draft: { "PT.sale": "vat:1" } };
  const bound = { ...env, MOLONI_RENTAL_VAT: "57:3:1" };
  assert.equal(rentalVatId(saved, bound), 1);
  for (const change of [{ revision: 4 }, { companyId: 58 }, { savedAt: null },
    { draft: { "PT.rental": "vat:99" } }, { catalog: { ...settings.catalog, zone: "AO" } },
    { catalog: { ...settings.catalog, vat: [{ id: 1, value: 6 }] } }])
    assert.equal(rentalVatId({ ...saved, ...change }, bound), null);
  assert.equal(rentalVatId(saved, env), null);
  assert.deepEqual(saved.draft, { "PT.sale": "vat:1" });
  const states = (extra) => operationControls(saved, proposal, { ...bound, ...extra });
  assert.deepEqual(states().find(s => s.kind === "rental").issues, ["approval", "startDate"]);
  const approved = { MOLONI_RENTAL_START_DATE: "2027-01-01", MOLONI_RENTAL_APPROVAL: "57:3:5" };
  assert.deepEqual(states(approved).filter(s => s.enabled).map(s => s.kind), ["rental"]);
  for (const change of [{ MOLONI_RENTAL_PRODUCT_ID: "11" }, { MOLONI_RENTAL_VAT: "57:2:1" },
    { MOLONI_RENTAL_APPROVAL: "57:3:6" }, { MOLONI_RENTAL_START_DATE: "2027-02-29" }])
    assert.ok(states({ ...approved, ...change }).every(s => !s.enabled));
});

test("missing, stale and cross-company proposals cannot qualify", () => {
  for (const change of [{ version: 0 }, { stale: true }, { revision: 4 }, { companyId: 58 }]) {
    const states = operationControls(settings, { ...proposal, ...change }, env);
    assert.ok(states.every((s) => !s.enabled && s.issues.includes("revision")));
  }
  const rules = { ...proposal.rules, cardExpiry: undefined, gift: undefined };
  const states = operationControls(settings, { ...proposal, rules }, env);
  assert.deepEqual(states.map((s) => s.missing), [[], [], [], ["cardExpiry"]]);
  assert.equal(JSON.stringify(states).includes("draft"), false);
});

test("service checks are distinct from deposits, physical gifts and card payments", () => {
  const states = operationControls(settings, proposal, {
    MOLONI_DEPOSIT_PRODUCT_ID: "1", MOLONI_GIFT_PRODUCT_ID: "2", MOLONI_RENTAL_PRODUCT_ID: "0",
  });
  assert.deepEqual(states.filter((s) => s.issues.includes("service")).map((s) => s.kind),
    ["shipping", "rental"]);
  const same = operationControls(settings, proposal, { ...env, MOLONI_SHIPPING_PRODUCT_ID: "12" });
  assert.equal(same.filter((s) => s.issues.includes("sharedService")).length, 2);
  const draft = { ...settings.draft, "PT.rental": "vat:9", "PT.shipping": "vat:9" };
  const changed = operationControls({ ...settings, draft }, proposal, env);
  assert.deepEqual(changed.filter((s) => s.issues.includes("vat")).map((s) => s.kind), ["rental"]);
});

test("a missing, removed or shared gift card mapping is never reported as linked", () => {
  for (const card of [undefined, "9", "2"]) {
    const draft = { ...settings.draft, "payments.gift_card": card };
    const states = operationControls({ ...settings, draft }, proposal, env);
    const state = states.find((s) => s.kind === "giftCard");
    assert.ok(state.issues.includes(card === "2" ? "sharedPayment" : "payment"));
  }
});

test("three service links are visible without enabling fiscal writes or returning approval values", () => {
  const bound = { ...env, MOLONI_SUPPLEMENT_SERVICE:"57:3:5:21:1:FT",
    MOLONI_EXPIRY_SERVICE:"57:3:5:22:1:FT", MOLONI_VFU_SERVICE:"57:3:5:23:1:FR" };
  const result = operationControls(settings, proposal, bound);
  assert.ok(result.every(c => !c.enabled));
  assert.deepEqual(result.flatMap(c => c.services.map(s => [c.kind,s.key,s.type,s.productId])), [
    ["deposit","supplement","FT",21], ["giftCard","expiry","FT",22], ["giftCard","VFU","FR",23],
  ]);
  assert.equal(JSON.stringify(result).includes("57:3:5"), false);
  for (const value of ["57:3:5:22:1:FR","57:3:5:11:1:FR","57:3:5:23:2:FR",
    "57:3:5:23:1:FT","57:3:4:23:1:FR","57:4:5:23:1:FR","58:3:5:23:1:FR"]) {
    const cards = operationControls(settings,proposal,{...bound,MOLONI_VFU_SERVICE:value})
      .find(c => c.kind === "giftCard");
    assert.equal(cards.services.find(s => s.key === "VFU").productId, null);
    assert.equal(cards.enabled,false);
  }
});
