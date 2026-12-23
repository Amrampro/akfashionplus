import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import express from "express";
import mysql from "mysql2/promise";
import { db } from "../src/config/database.js";
import router from "../src/routes/moloni.routes.js";
import { signToken } from "../src/utils/jwt.js";
import {
  lastClosedMonth,
  monthRange,
} from "../src/services/moloniSaft.service.js";

test("SAF-T: only closed Lisbon calendar months are accepted", (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2025-03-31T22:59:59Z"),
  });
  assert.equal(lastClosedMonth(), "2025-02");
  assert.throws(() => monthRange("2025-03"));
  t.mock.timers.tick(1000);
  assert.equal(lastClosedMonth(), "2025-03");
  assert.equal(monthRange("2025-03").end, "2025-03-31");
  t.mock.timers.setTime(Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(lastClosedMonth(), "2025-12");
});

const port = Number(process.env.AKF_TEST_DB_PORT);
test(
  "SAF-T: administration via HTTP and isolated MariaDB",
  { skip: !port },
  async (t) => {
    const env = process.env;
    process.env = {
      ...env,
      MOLONI_COMPANY_ID: "2",
      MOLONI_API_KEY: "apik:fake:secret",
      MOLONI_INVOICE_MODE: "off",
    };
    t.after(() => {
      process.env = env;
    });
    const database = "akf_saft_test_" + randomBytes(8).toString("hex");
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
      new URL("../migrations/commercial_017.sql", import.meta.url),
      "utf8",
    );
    await pool.query(`
    CREATE TABLE users (id BIGINT UNSIGNED PRIMARY KEY, first_name TEXT, last_name TEXT,
      role TEXT, status TEXT, branch_id INT, preferred_language TEXT);
    INSERT INTO users VALUES (1,'Admin','Test','admin','active',NULL,'pt'),(2,'Test','Client','customer','active',NULL,'pt');
    CREATE TABLE commercial_role_permissions (role TEXT, permission TEXT);
    CREATE TABLE moloni_connections (company_id INT PRIMARY KEY, enabled TINYINT);
    INSERT INTO moloni_connections VALUES (2,1);
    CREATE TABLE schema_migrations (version VARCHAR(50) PRIMARY KEY);
    ${migration}
  `);
    const app = express();
    app.use(express.json(), router);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const localFetch = globalThis.fetch;
    function call(path = "", body, id = 1) {
      return localFetch(
        "http://127.0.0.1:" + server.address().port + "/saft" + path,
        {
          method: body ? "POST" : "GET",
          headers: {
            "Content-Type": "application/json",
            ...(id ? { Authorization: "Bearer " + signToken({ id }) } : {}),
          },
          body: JSON.stringify(body),
        },
      );
    }

    const calls = [];
    const path = "/privateassets/file/saft.xml";
    const xml =
      Buffer.from(`<AuditFile xmlns="urn:OECD:StandardAuditFile-Tax:PT_1.04_01"><Header>
    <AuditFileVersion>1.04_01</AuditFileVersion><TaxAccountingBasis>F</TaxAccountingBasis>
    <TaxRegistrationNumber>123456789</TaxRegistrationNumber><StartDate>2025-11-01</StartDate>
    <EndDate>2025-11-30</EndDate></Header><SourceDocuments><SalesInvoices><Invoice/>
    </SalesInvoices></SourceDocuments></AuditFile>`);
    let media = xml;
    let number = 0;
    let started;
    const accepted = new Promise((resolve) => {
      started = resolve;
    });
    t.mock.method(globalThis, "fetch", async (url, opts) => {
      if (url instanceof URL) {
        calls.push("media");
        return new Response(media);
      }
      const { query } = JSON.parse(opts.body);
      const op = query.match(/\{\s*(\w+)/)[1];
      calls.push(op);
      let data;
      if (op === "company") data = { companyId: 2, vat: "123456789" };
      if (op === "notifications")
        data = number
          ? [
              {
                notificationId: number,
                company: { companyId: 2 },
                title: "SAF-T",
                extraParams: JSON.stringify({ fullPath: path }),
              },
            ]
          : [];
      if (op === "generateSAFTXML") {
        number++;
        data = true;
        started();
      }
      if (op === "getSAFTXMLToken") data = { token: "temporary", path };
      return Response.json({ data: { [op]: { data } } });
    });
    const body = { companyId: 2, month: "2025-11" };
    await t.test(
      "authentication, administrator, explicit grant, input and disabled connection",
      async () => {
        assert.equal((await call("", undefined, 0)).status, 401);
        assert.equal((await call("", body, 2)).status, 403);
        assert.equal((await call("/1/download")).status, 403);
        await pool.query(
          "INSERT INTO commercial_role_permissions VALUES ('admin','moloni.manage')",
        );
        assert.equal((await call("", { ...body, companyId: 3 })).status, 409);
        assert.equal(
          (await call("", { ...body, month: "2099-01" })).status,
          422,
        );
        assert.equal(
          (await call("", { ...body, email: "unexpected" })).status,
          422,
        );
        await pool.query("UPDATE moloni_connections SET enabled=0");
        assert.equal((await call("", body)).status, 409);
        await pool.query("UPDATE moloni_connections SET enabled=1");
        assert.deepEqual(calls, []);
      },
    );
    await t.test(
      "one generation per company, verified metadata, no sensitive data in history",
      async () => {
        const first = call("", body);
        await Promise.race([accepted, first]);
        assert.equal((await call("", body)).status, 409);
        const result = await first;
        assert.equal(result.status, 200);
        assert.equal((await result.json()).data.invoices, 1);
        const history = await (await call()).json();
        assert.equal(history.data.rows.length, 1);
        const row = history.data.rows[0];
        assert.equal(row.requester, "Admin Test");
        assert.equal(row.status, "ready");
        assert.equal(row.bytes, xml.length);
        assert.equal(row.downloadedAt, null);
        assert.doesNotMatch(
          JSON.stringify(history),
          /privateassets|reference|temporary|digest|secret|AuditFile|123456789/,
        );
      },
    );
    await t.test(
      "same XML as attachment, fresh access without generating again; no issuance or email",
      async () => {
        const file = await call("/1/download");
        assert.equal(file.status, 200);
        assert.match(
          file.headers.get("content-disposition"),
          /attachment; filename="SAF-T_PT_2025-11.xml"/,
        );
        assert.match(file.headers.get("content-type"), /application\/xml/);
        assert.match(file.headers.get("cache-control"), /no-store/);
        assert.deepEqual(Buffer.from(await file.arrayBuffer()), xml);
        assert.ok((await (await call()).json()).data.rows[0].downloadedAt);
        assert.deepEqual(calls, [
          "company",
          "notifications",
          "generateSAFTXML",
          "notifications",
          "getSAFTXMLToken",
          "media",
          "company",
          "getSAFTXMLToken",
          "media",
        ]);
        assert.equal(process.env.MOLONI_INVOICE_MODE, "off");
      },
    );
    await t.test(
      "cross-company access and changes to a validated XML are blocked",
      async () => {
        await pool.query("UPDATE moloni_saft_exports SET company_id=3");
        assert.equal((await call("/1/download")).status, 404);
        assert.equal((await (await call()).json()).data.rows.length, 0);
        await pool.query("UPDATE moloni_saft_exports SET company_id=2");
        media = Buffer.concat([xml, Buffer.from(" ")]);
        const changed = await call("/1/download");
        assert.equal(changed.status, 502);
        assert.equal((await changed.json()).message, "moloni.saft.invalidFile");
      },
    );
    await t.test(
      "wrong period cannot be downloaded and leaves a safe failure history",
      async () => {
        const res = await call("", { ...body, month: "2025-10" });
        assert.equal(res.status, 502);
        assert.equal(
          (await (await call()).json()).data.rows[0].status,
          "failed",
        );
        assert.equal((await call("/2/download")).status, 404);
        const [[failed]] = await pool.query(
          "SELECT provider_reference FROM moloni_saft_exports WHERE id=2",
        );
        assert.equal(failed.provider_reference, null);
      },
    );
  },
);
