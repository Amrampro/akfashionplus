import test from "node:test";
import assert from "node:assert/strict";
import {
  diagnostic,
  inspectFile,
  monthRange,
} from "../scripts/check-moloni-saft.mjs";

const range = monthRange("2025-11");
const xml = Buffer.from(
  '<AuditFile xmlns="urn:OECD:StandardAuditFile-Tax:PT_1.04_01"><Header>' +
    "<AuditFileVersion>1.04_01</AuditFileVersion><TaxAccountingBasis>F</TaxAccountingBasis>" +
    "<TaxRegistrationNumber>123456789</TaxRegistrationNumber><StartDate>2025-11-01</StartDate>" +
    "<EndDate>2025-11-30</EndDate></Header><MasterFiles/></AuditFile>",
);

test("SAF-T: Lisbon boundaries include the DST transitions", () => {
  assert.deepEqual(monthRange("2025-03").options, {
    dateStart: "2025-03-01T00:00:00.000Z",
    dateEnd: "2025-03-31T22:59:59.000Z",
  });
  assert.deepEqual(monthRange("2025-10").options, {
    dateStart: "2025-09-30T23:00:00.000Z",
    dateEnd: "2025-10-31T23:59:59.000Z",
  });
  assert.throws(() => monthRange("2025-13"));
  assert.throws(() => monthRange("2099-12"));
});

test("SAF-T: rejects a shifted month, wrong company, invalid file or DTD", () => {
  inspectFile(xml, range, "PT123456789");
  assert.throws(
    () => inspectFile(xml, { ...range, start: "2025-10-31" }, "123456789"),
    /periode/,
  );
  assert.throws(() => inspectFile(xml, range, "123456780"), /entreprise/);
  assert.throws(() => inspectFile(Buffer.from("<html/>"), range, "123456789"));
  assert.throws(() =>
    inspectFile(
      Buffer.concat([Buffer.from("<!DOCTYPE AuditFile>"), xml]),
      range,
      "123456789",
    ),
  );
});

test("SAF-T: no issuance, no email, wait for the new export, download once without forwarding the key", async (t) => {
  const calls = [];
  const env = process.env;
  process.env = {
    ...env,
    MOLONI_COMPANY_ID: "2",
    MOLONI_API_KEY: "apik:test:fake",
    MOLONI_INVOICE_MODE: "issue",
  };
  t.after(() => {
    process.env = env;
  });
  let generated = false;
  let nested = false;
  const note = {
    notificationId: 7,
    company: { companyId: 2 },
    title: "SAF-T",
    path: "/old.xml",
  };
  const path = "/privateassets/file/saft_2025-11-01_2025-11-30.xml";
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url instanceof URL) {
      calls.push([
        "media",
        url.origin,
        url.pathname,
        opts.redirect,
        !!opts.headers,
      ]);
      return new Response(xml);
    }
    const { query, variables } = JSON.parse(opts.body);
    const op = query.match(/\{\s*(\w+)/)[1];
    calls.push([op, variables]);
    let data;
    if (op === "company") data = { companyId: 2, vat: "123456789" };
    if (op === "notifications")
      data = generated
        ? [
            { ...note, notificationId: 9, company: { companyId: 3 } },
            {
              ...note,
              notificationId: 8,
              path: nested ? null : path,
              extraParams: nested
                ? JSON.stringify({
                    file: { fullPath: path, filename: "display.xml" },
                  })
                : null,
            },
            note,
          ]
        : [note];
    if (op === "generateSAFTXML") data = generated = true;
    if (op === "getSAFTXMLToken") data = { token: "temporary", path };
    return Response.json({ data: { [op]: { data } } });
  });
  assert.equal(await diagnostic(["--generate=2025-11"]), false);
  process.env.MOLONI_INVOICE_MODE = "off";
  assert.equal(await diagnostic([]), false);
  assert.deepEqual(calls, []);
  assert.equal(await diagnostic(["--generate=2025-11"]), true);
  assert.deepEqual(calls, [
    ["company", { id: 2 }],
    ["notifications", {}],
    ["generateSAFTXML", { id: 2, options: range.options }],
    ["notifications", {}],
    ["getSAFTXMLToken", { id: 2, path }],
    ["media", "https://mediaapi.moloni.org", path, "error", false],
  ]);
  calls.length = 0;
  assert.equal(await diagnostic(["--read=2025-11"]), true);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["company", "notifications", "getSAFTXMLToken", "media"],
  );
  nested = true;
  calls.length = 0;
  assert.equal(await diagnostic(["--latest=2025-11"]), true);
  assert.deepEqual(calls[2], ["getSAFTXMLToken", { id: 2, path }]);
  assert.equal(calls.length, 4);
  calls.length = 0;
  assert.equal(await diagnostic(["--generate=2025-11", "--link-path"]), false);
  assert.equal(calls.length, 0);
  assert.equal(await diagnostic(["--latest=2025-11", "--link-path"]), true);
  assert.deepEqual(calls[2], [
    "getSAFTXMLToken",
    { id: 2, path: Buffer.from(path).toString("base64") },
  ]);
  assert.equal(calls.length, 4);
});
