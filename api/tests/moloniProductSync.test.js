import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { db } from "../src/config/database.js";
import * as products from "../src/controllers/product.controller.js";
import { processDueProduct } from "../src/services/moloniProductSync.service.js";
import {
  entityOperation,
  previewAutomaticProduct,
} from "../src/services/moloniEntities.service.js";

const port = Number(process.env.AKF_TEST_DB_PORT);
const sql = (name) => readFile(new URL("../" + name, import.meta.url), "utf8");
function table(source, name) {
  const start = source.search(
    new RegExp("CREATE TABLE (IF NOT EXISTS )?" + name + " \\("),
  );
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf(";", start) + 1);
}

test("automatic Moloni product sync", { skip: !port }, async (t) => {
  const database = "akf_sync_test_" + randomBytes(8).toString("hex");
  const cfg = {
    host: "127.0.0.1",
    port,
    user: "root",
    password: process.env.AKF_TEST_DB_PASSWORD,
  };
  const root = await mysql.createConnection(cfg);
  await root.query("CREATE DATABASE " + database + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
  const pool = mysql.createPool({
    ...cfg,
    database,
    multipleStatements: true,
    decimalNumbers: true,
    namedPlaceholders: true,
  });
  const env = process.env;
  t.after(async () => {
    process.env = env;
    await pool.end();
    await root.query("DROP DATABASE " + database);
    await root.end();
  });
  process.env = {
    ...env,
    MOLONI_COMPANY_ID: "7",
    MOLONI_API_KEY: "apik:test:key",
    MOLONI_ENTITY_WRITES_ENABLED: "true",
    MOLONI_INVOICE_MODE: "off",
    MOLONI_INVOICE_FISCAL_REVISION: "2",
    JWT_SECRET: "fixture",
  };
  t.mock.method(db, "getConnection", () => pool.getConnection());
  t.mock.method(db, "execute", (...args) => pool.execute(...args));
  const base = await sql("database.sql");
  const commerce = await sql("migrations/gestion-commerciale.sql");
  await pool.query(`
    CREATE TABLE users (id BIGINT UNSIGNED PRIMARY KEY, role TEXT, status TEXT, preferred_language TEXT);
    INSERT INTO users VALUES (1,'admin','active','fr'),(2,'user','active','en');
    CREATE TABLE categories (id BIGINT UNSIGNED PRIMARY KEY);
    INSERT INTO categories VALUES (1);
    CREATE TABLE notifications (user_id INT,type TEXT,title TEXT,message TEXT,data JSON);
    CREATE TABLE schema_migrations (version VARCHAR(50) PRIMARY KEY);
    ${table(base, "products")}
    ${table(base, "product_variants")}
    ${[
      "moloni_connections",
      "moloni_fiscal_settings",
      "moloni_entity_links",
      "moloni_activity",
    ]
      .map((name) => table(commerce, name))
      .join("\n")}
    ${await sql("migrations/commercial_016.sql")}
    INSERT INTO moloni_connections(company_id,enabled) VALUES (7,1);
    INSERT INTO moloni_fiscal_settings(company_id,revision,catalog,draft,synced_at,saved_at)
      VALUES(7,2,'{"zone":"PT","vat":[{"id":10,"value":23}],"exemptions":[{"code":"M13"}]}',
        '{"PT.sale":"vat:10","PT.second_hand":"exempt:M13","priceBasis":"inclusive"}',NOW(),NOW());
  `);
  const rows = async (q) => (await pool.query(q))[0];
  const queue = () =>
    rows("SELECT * FROM moloni_product_queue ORDER BY variant_id");
  const local = (fn, body, params = {}) =>
    fn(
      { body, params, user: { id: 1 } },
      {
        status() {
          return this;
        },
        json(response) {
          assert.ok(response.success);
          return response.data;
        },
      },
    );
  const create = (sku, extra) =>
    local(products.createProduct, {
      sku,
      slug: sku,
      category_id: 1,
      name_pt: sku,
      name_en: sku,
      name_fr: sku,
      sale_price_eur: 123,
      ...extra,
    });
  const edit = (body) => local(products.updateProduct, body, { id: 1 });
  const change = (variantId, body) =>
    local(products.updateVariant, body, { variantId });
  const remote = new Map(),
    writes = [],
    unexpected = [];
  let lostResponse = false,
    onLookup,
    limited = false,
    ambiguous = false;
  const network = t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const { query, variables: v } = JSON.parse(body);
    const op = query.match(/\{\s*(\w+)/)[1];
    const reply = (data) => ({
      ok: true,
      json: async () => ({
        data: {
          [op]: {
            data,
            options: { pagination: { count: data.length, page: 1 } },
          },
        },
      }),
    });
    if (op === "me")
      return limited
        ? { ok: false, status: 429 }
        : reply({ userCompanies: [{ companyId: 7 }] });
    if (op === "company") return reply({ companyId: 7, name: "Test" });
    if (op === "productCategories")
      return reply([
        { productCategoryId: 21, name: "Outro", visible: 1 },
        {
          productCategoryId: 22,
          name: "Categoria de produto predefinida",
          visible: 1,
        },
      ]);
    if (op === "measurementUnits")
      return reply([
        {
          measurementUnitId: 31,
          name: ambiguous ? "Unidade" : "Horas",
          visible: 1,
        },
        { measurementUnitId: 32, name: "Unidade", visible: 1 },
      ]);
    if (op === "products") {
      if (onLookup) await onLookup();
      return reply(remote.has(v.value) ? [remote.get(v.value)] : []);
    }
    if (op === "productCreate" || op === "productUpdate") {
      const reference = v.data.reference ?? [...remote.values()].find(
        (r) => r.productId === v.data.productId,
      )?.reference;
      writes.push(op);
      const productId = v.data.productId ?? 100 + remote.size;
      remote.set(reference, {
        ...remote.get(reference),
        ...v.data,
        productId,
        visible: 1,
        taxes: v.data.taxes?.map(({ taxId, value }) => ({
          tax: { taxId, value },
          value,
        })) ?? remote.get(reference)?.taxes ?? [],
      });
      if (lostResponse) throw Error("offline after commit");
      return reply({ productId, reference });
    }
    unexpected.push(op);
    throw Error("Unexpected request");
  });
  const key = "AK-V-1";
  await t.test(
    "only active sales enqueue and rollback leaves no job",
    async () => {
      await create("A");
      await create("B", { status: "draft" });
      await create("C", { sale_enabled: false, rental_enabled: true });
      await assert.rejects(
        create("D", { variants: [{ sku: "Dupe" }, { sku: "Dupe" }] }),
      );
      assert.deepEqual(
        (await queue()).map((r) => r.variant_id),
        [1],
      );
      assert.equal(network.mock.callCount(), 0);
    },
  );
  await t.test(
    "pause and disabled writes retain the latest change without a request",
    async () => {
      await edit({ sale_price_eur: 246, name_pt: "Camisa" });
      process.env.MOLONI_ENTITY_WRITES_ENABLED = "false";
      await processDueProduct();
      process.env.MOLONI_ENTITY_WRITES_ENABLED = "true";
      await rows("UPDATE moloni_connections SET enabled=0");
      await processDueProduct();
      assert.equal((await queue()).length, 1);
      assert.equal(network.mock.callCount(), 0);
      await rows("UPDATE moloni_connections SET enabled=1");
    },
  );
  await t.test(
    "read-only preview, then creation with current TTC, PT VAT, unit and no stock",
    async () => {
      assert.equal((await previewAutomaticProduct(7, 1)).data.action, "create");
      assert.equal(writes.length, 0);
      assert.equal((await processDueProduct()).data.action, "create");
      const r = remote.get(key);
      assert.deepEqual(
        [r.price, r.name, r.measurementUnitId, r.productCategoryId, r.hasStock],
        [200, "Camisa · Unique", 32, 22, false],
      );
      assert.deepEqual(r.taxes, [{ tax: { taxId: 10, value: 23 }, value: 23 }]);
      assert.deepEqual(await queue(), []);
    },
  );
  await t.test(
    "variant override, remote classification, no duplicate write on unchanged data",
    async () => {
      remote.get(key).productCategoryId = 21;
      await change(1, { sale_price_eur: 61.5 });
      await edit({ sale_price_eur: 123 });
      assert.equal((await processDueProduct()).data.action, "update");
      assert.equal(remote.get(key).price, 50);
      assert.equal(remote.get(key).productCategoryId, 21);
      await edit({ sale_price_eur: 55 });
      assert.equal((await processDueProduct()).data.action, "unchanged");
      assert.deepEqual(writes, ["productCreate", "productUpdate"]);
    },
  );
  await t.test(
    "edits during lookup supersede the stale price and survive concurrent workers",
    async () => {
      await change(1, { sale_price_eur: null });
      onLookup = () => edit({ sale_price_eur: 36.9 });
      assert.equal((await processDueProduct()).result, "fiscal.stale");
      onLookup = null;
      assert.equal((await queue())[0].attempts, 0);
      await Promise.all([processDueProduct(), processDueProduct()]);
      assert.equal(remote.get(key).price, 30);
      assert.equal(writes.length, 3);
    },
  );
  await t.test(
    "zero price remains blocked and notifies only admins until corrected",
    async () => {
      await change(1, { sale_price_eur: 0 });
      const count = network.mock.callCount();
      assert.equal((await processDueProduct()).result, "sync.zeroPrice");
      assert.equal((await queue())[0].next_attempt_at, null);
      assert.deepEqual(await rows("SELECT user_id,title FROM notifications"), [
        { user_id: 1, title: "Moloni ON · AK-V-1" },
      ]);
      await processDueProduct();
      assert.equal(network.mock.callCount(), count);
      await change(1, { sale_price_eur: 12.3 });
      await processDueProduct();
      assert.equal(remote.get(key).price, 10);
    },
  );
  await t.test(
    "rate limits back off; lost create response resolves by exact reference",
    async () => {
      const { id } = await local(
        products.createVariant,
        { sku: "Extra" },
        { productId: 1 },
      );
      limited = true;
      assert.equal((await processDueProduct()).result, "limited");
      limited = false;
      assert.equal(
        (
          await rows(
            "SELECT next_attempt_at>NOW() AS deferredRetry FROM moloni_product_queue",
          )
        )[0].deferredRetry,
        1,
      );
      lostResponse = true;
      await rows("UPDATE moloni_product_queue SET next_attempt_at=NOW()");
      assert.equal((await processDueProduct()).result, "unavailable");
      lostResponse = false;
      await rows("UPDATE moloni_product_queue SET next_attempt_at=NOW()");
      assert.equal((await processDueProduct()).data.action, "link");
      assert.ok(remote.has("AK-V-" + id));
      assert.equal(writes.filter((w) => w === "productCreate").length, 2);
    },
  );
  await t.test(
    "unapproved tax settings, ambiguous defaults and conflicting remote IDs fail closed",
    async () => {
      const { id } = await local(
        products.createVariant,
        { sku: "Other" },
        { productId: 1 },
      );
      process.env.MOLONI_INVOICE_FISCAL_REVISION = "3";
      assert.equal((await processDueProduct()).result, "sync.pricing");
      process.env.MOLONI_INVOICE_FISCAL_REVISION = "2";
      ambiguous = true;
      await change(id, { size: "L" });
      assert.equal((await processDueProduct()).result, "sync.options");
      ambiguous = false;
      const productId = remote.get(key).productId;
      remote.get(key).productId = 1010;
      await change(1, { sale_price_eur: 123 });
      assert.equal((await processDueProduct()).result, "sync.conflict");
      remote.get(key).productId = productId;
      assert.equal(writes.length, 5);
    },
  );
  await t.test(
    "manual signed sync clears the corresponding job only; no fiscal or stock writes",
    async () => {
      const input = { id: 1, kind: "variant", categoryId: 21, unitId: 32 };
      const { data } = await entityOperation(7, 1, input, "preview");
      assert.equal(
        (
          await entityOperation(
            7,
            1,
            { ...input, signature: data.signature },
            "sync",
          )
        ).data.action,
        "update",
      );
      assert.equal((await queue()).length, 1);
      assert.equal(remote.get(key).price, 100);
      assert.deepEqual(unexpected, []);
      assert.deepEqual(
        await rows(
          "SELECT id FROM product_variants WHERE stock_quantity<>0 OR reserved_quantity<>0",
        ),
        [],
      );
      assert.equal(process.env.MOLONI_INVOICE_MODE, "off");
    },
  );
  await t.test(
    "a fully reviewed second-hand lot sends only the product with M13",
    async () => {
      await create("Used", {
        condition_type: "second_hand",
        sale_price_eur: 17,
      });
      const [{ id }] = await rows(
        "SELECT id FROM product_variants WHERE sku='Used-STD'",
      );
      await pool.query(
        `
      CREATE TABLE stock_lots (id INT,product_variant_id INT,source TEXT,remaining_quantity INT,
        unit_cost_eur DECIMAL(12,2),received_at DATE);
      CREATE TABLE opening_lot_reviews (lot_id INT,review_status TEXT,reviewed_by INT,
        reviewed_at DATE,acquisition_country TEXT,seller_status TEXT,acquired_on DATE,
        unit_price_eur DECIMAL(12,2),document_id INT);
      CREATE TABLE commercial_documents (id INT,lot_id INT,document_type TEXT,sha256 TEXT);
      CREATE TABLE commercial_document_files (document_id INT,content BLOB);
      UPDATE product_variants SET stock_quantity=2 WHERE id=?;
      INSERT INTO stock_lots VALUES(1,?,'opening',2,5,CURRENT_DATE);
      INSERT INTO opening_lot_reviews VALUES(1,'m13',1,CURRENT_DATE,'PT','private',CURRENT_DATE,5,1);
      INSERT INTO commercial_documents VALUES(1,1,'evidence',SHA2('test',256));
      INSERT INTO commercial_document_files VALUES(1,'test');
    `,
        [id, id],
      );
      assert.equal((await processDueProduct()).data.action, "create");
      const r = remote.get("AK-V-" + id);
      assert.deepEqual(
        [r.price, r.exemptionReason, r.taxes, r.hasStock],
        [17, "M13", [], false],
      );
      assert.deepEqual(
        await rows(
          "SELECT stock_quantity FROM product_variants WHERE sku='Used-STD'",
        ),
        [{ stock_quantity: 2 }],
      );
      assert.deepEqual(unexpected, []);
    },
  );
  await t.test(
    "no remote changes for deactivated variants or after the retry limit",
    async () => {
      await change(1, { sale_price_eur: 22 });
      await change(1, { status: "inactive" });
      const count = network.mock.callCount();
      assert.equal((await processDueProduct()).result, "sync.missing");
      assert.equal(network.mock.callCount(), count);
      await change(1, { status: "active" });
      limited = true;
      for (let n = 0; n < 6; n++) {
        await rows(
          "UPDATE moloni_product_queue SET next_attempt_at=NOW() WHERE variant_id=1",
        );
        assert.equal((await processDueProduct()).result, "limited");
      }
      limited = false;
      const [job] = await queue();
      assert.deepEqual(
        [job.attempts, job.next_attempt_at, job.last_error],
        [6, null, "limited"],
      );
      assert.equal(await processDueProduct(), undefined);
      assert.equal(remote.get(key).price, 100);
      assert.deepEqual(unexpected, []);
    },
  );
  await t.test("five-decimal HT and optional tax association do not mask a one-cent change", async () => {
    const r = remote.get(key);
    r.taxes[0].value = null;
    for (const [price, net] of [[15, 12.19512], [40, 32.52033]]) {
      r.price = net;
      r.priceWithTaxes = price;
      await change(1, { sale_price_eur: price });
      assert.equal((await processDueProduct()).data.action, "unchanged");
    }
    await change(1, { sale_price_eur: 40.01 });
    r.taxes[0].tax.value = 6;
    assert.equal((await previewAutomaticProduct(7, 1)).result, "sync.conflict");
    r.taxes[0].tax.value = 23;
    r.priceWithTaxes = 38;
    assert.equal((await previewAutomaticProduct(7, 1)).result, "sync.conflict");
    r.priceWithTaxes = 40;
    r.taxes[0].value = 0;
    assert.equal((await processDueProduct()).data.action, "update");
    const sent = JSON.parse(network.mock.calls.at(-1).arguments[1].body).variables.data;
    assert.deepEqual(Object.keys(sent).sort(), ["name", "price", "productId", "summary"]);
    assert.equal(Math.round(sent.price * 123), 4001);
    assert.deepEqual(unexpected, []);
  });
});
