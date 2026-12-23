import test from "node:test";
import assert from "node:assert/strict";
import { readMoloniFiscalData } from "../src/services/moloni.service.js";
import { fiscalCatalog } from "../src/services/moloniFiscal.service.js";

const companyId = 57;
const types = ["invoice", "invoiceReceipt", "receipt", "creditNote", "supplierInvoice"]
  .map((apiCode, i) => ({ apiCode, documentTypeId: 101 + i }));
const emptyHint = { errors: [{ msg: "No document sets. Please add one." }] };
const page = (data, count = data.length) => ({
  data, options: { pagination: { page: 1, count } },
});

async function read(t, overrides = {}) {
  const previous = process.env;
  process.env = { ...previous, MOLONI_COMPANY_ID: String(companyId), MOLONI_API_KEY: "apik:test:fixture" };
  t.after(() => { process.env = previous; });
  const probes = [];
  const replies = {
    me: () => ({ data: { userCompanies: [{ companyId }] } }),
    company: () => ({ data: {
      companyId, name: "Test", fiscalZone: {
        fiscalZone: "PT", fiscalZoneFinanceTypes: [{ id: 1, isVAT: true }],
        exemption: { reasons: [] },
      },
    } }),
    taxes: () => page([{ taxId: 1, fiscalZone: "pt" }]),
    paymentMethods: () => page([{ paymentMethodId: 2 }]),
    documentSets: () => emptyHint,
    documentTypes: () => ({ data: types }),
    documentSetsForDocument: () => ({ data: [] }),
    ...overrides,
  };
  const mock = t.mock.method(globalThis, "fetch", async (_url, options) => {
    const { query, variables } = JSON.parse(options.body);
    const key = query.match(/\{\s*(\w+)/)[1];
    if (key === "documentSetsForDocument") probes.push(variables.typeId);
    const payload = replies[key](variables);
    return { ok: true, json: async () => ({ data: { [key]: payload } }) };
  });
  const result = await readMoloniFiscalData();
  for (const { arguments: [, request], error } of mock.mock.calls) {
    assert.ifError(error);
    const { query, variables } = JSON.parse(request.body);
    assert.match(query, /^query /);
    if (variables.id !== undefined) assert.equal(variables.id, companyId);
  }
  return { ...result, probes };
}

test("confirmed empty series preserve taxes and payments without inventing a series", async (t) => {
  const { data, probes } = await read(t);
  assert.deepEqual(probes, types.map((type) => type.documentTypeId));
  assert.deepEqual(data.sets, []);
  assert.deepEqual(data.taxes, [{ taxId: 1, fiscalZone: "PT" }]);
  assert.deepEqual(data.payments, [{ paymentMethodId: 2 }]);
  assert.equal(data.seriesConfirmedEmpty, true);
});

test("PT matches pt taxes, not other territories, non-VAT or exempt taxes", async (t) => {
  const tax = {
    name: "Test", fiscalZone: "pt", visible: 1, fiscalZoneFinanceType: 1,
  };
  const { data } = await read(t, {
    paymentMethods: () => page([]),
    taxes: () => page([
      ...[6, 13, 23].map((value) => ({ ...tax, taxId: value, value })),
      { ...tax, taxId: 90, value: 5, fiscalZone: "pt-ma" },
      { ...tax, taxId: 91, value: 5, fiscalZone: "AO" },
      { ...tax, taxId: 92, value: 5, fiscalZoneFinanceType: 2 },
      { ...tax, taxId: 93, value: 5, exemptionReason: "test" },
      { ...tax, taxId: 94, value: 5, visible: 0 },
    ]),
  });
  const catalog = fiscalCatalog(data);
  assert.deepEqual(catalog.vat.map((row) => row.value), [6, 13, 23]);
  assert.deepEqual(catalog.series.FR, []);
});

test("successful series list needs no additional queries", async (t) => {
  const item = { documentSetId: 88 };
  const { data, probes } = await read(t, { documentSets: () => page([item]) });
  assert.deepEqual(data.sets, [item]);
  assert.deepEqual(probes, []);
});

const byType = () => ({ data: [{ documentSetId: 88 }] });
const oneSet = {
  documentSetId: 88, companyId, name: "AKF2027", visible: 1,
  documentTypes: types.map(({ apiCode }) => ({
    documentType: { apiCode },
    at: apiCode === "receipt" ? null : { state: "active" },
  })),
};

test("one shared set is read once and only actual AT states are active", async (t) => {
  const details = [];
  const { data, probes } = await read(t, {
    paymentMethods: () => page([]),
    taxes: () => page([]),
    documentSetsForDocument: byType,
    documentSet: ({ setId }) => {
      details.push(setId);
      return { data: oneSet };
    },
  });
  assert.deepEqual(probes, types.map((type) => type.documentTypeId));
  assert.deepEqual(details, [88]);
  assert.equal(data.seriesConfirmedEmpty, false);
  const { series } = fiscalCatalog(data);
  for (const code of ["FT", "FR", "NC", "RE"])
    assert.deepEqual(series[code], [{ id: 88, name: "AKF2027", active: code !== "RE" }]);
});

test("a missing general list uses only independently verified series", async (t) => {
  const { data } = await read(t, {
    documentSets: () => ({ errors: [{ msg: "No results found" }], data: [] }),
    documentSetsForDocument: byType,
    documentSet: () => ({ data: oneSet }),
  });
  assert.deepEqual(data.sets, [oneSet]);
});

test("a later rejected series prevents returning a partial catalogue", async (t) => {
  const result = await read(t, {
    documentSetsForDocument: ({ typeId }) => ({
      data: [{ documentSetId: typeId === 105 ? 99 : 88 }],
    }),
    documentSet: ({ setId }) => setId === 88 ? { data: oneSet } : emptyHint,
  });
  assert.equal(result.result, "rejected");
  assert.equal(result.data, undefined);
});

for (const [label, fields, reason] of [
  ["wrong company", { companyId: 99 }, "mismatch"],
  ["wrong set", { documentSetId: 99 }, "mismatch"],
  ["missing details", { documentTypes: [] }, "unavailable"],
  ["repeated type", { documentTypes: [...oneSet.documentTypes, oneSet.documentTypes[0]] }, "unavailable"],
]) {
  test("invalid series detail: " + label, async (t) => {
    const result = await read(t, {
      documentSetsForDocument: byType,
      documentSet: () => ({ data: { ...oneSet, ...fields } }),
    });
    assert.equal(result.result, reason);
    assert.equal(result.data, undefined);
  });
}

for (const [label, overrides, reason] of [
  ["permission denied", { documentSets: () => ({ errors: [{ msg: "Access denied" }] }) }, "rejected"],
  ["missing token", { documentSets: () => ({ errors: [{ msg: "Token not found" }] }) }, "rejected"],
  ["subscription error", { documentSets: () => ({ errors: [{ msg: "Missing subscription. Add one." }] }) }, "rejected"],
  ["second page failed", { documentSets: ({ page: n }) => n === 1 ? page([{}], 2) : emptyHint }, "rejected"],
  ["missing type", { documentTypes: () => ({ data: types.slice(1) }) }, "unavailable"],
  ["duplicate type ID", { documentTypes: () => ({ data: types.map(t => ({ ...t, documentTypeId: 1 })) }) }, "unavailable"],
  ["tax query failed", { taxes: () => emptyHint }, "rejected"],
  ["unexpected series", { documentSetsForDocument: ({ typeId }) => ({ data: typeId === 105 ? [{}] : [] }) }, "rejected"],
  ["type query denied", { documentSetsForDocument: () => ({ errors: [{ msg: "Forbidden" }] }) }, "rejected"],
  ["malformed response", { documentSetsForDocument: () => ({ data: {} }) }, "rejected"],
]) {
  test("does not accept an empty catalogue: " + label, async (t) => {
    const result = await read(t, overrides);
    assert.equal(result.result, reason);
    assert.equal(result.data, undefined);
  });
}
