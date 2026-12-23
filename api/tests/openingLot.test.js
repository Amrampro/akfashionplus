import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import mysql from "mysql2/promise";
import { db } from "../src/config/database.js";
import { listStock } from "../src/models/inventory.model.js";
import {
  acquisition,
  coveredByOpeningReview,
  reviewForLot,
  submitEvidence,
  validateEvidence,
} from "../src/models/openingLot.model.js";
import { readDocuments } from "../src/services/commercialDocuments.service.js";

const actor = { userId: 1 };
const input = {
  variant_id: 1,
  initial: 20,
  remaining: 12,
  document_id: null,
  seller_name: " Test seller ",
  seller_status: "private",
  acquisition_country: "PT",
  acquired_on: "2020-01-08",
  unit_price_eur: "10,1234",
  same_terms: true,
};
const file = {
  originalname: "proof.pdf",
  mimetype: "application/pdf",
  buffer: Buffer.from("%PDF-1.4\n%fixture"),
};

test("opening evidence uses the paid unit price, not a supplied quantity, cost or tax decision", () => {
  const data = acquisition(
    { ...input, quantity: 300, unit_cost_eur: 1, decision: "m13" },
    "2020-02-01",
  );
  assert.equal(data.unit_price_eur, 10.1234);
  assert.equal(data.seller_name, "Test seller");
  assert.equal(data.decision, undefined);
  assert.equal(data.quantity, undefined);
});

test("invalid or mixed acquisitions cannot be documented as a homogeneous opening lot", () => {
  for (const bad of [
    { same_terms: false },
    { acquired_on: "2020-02-31" },
    { acquired_on: "2020-02-02" },
    { unit_price_eur: 0 },
    { unit_price_eur: "-1" },
    { unit_price_eur: "10.00001" },
    { seller_name: " " },
    { seller_status: "auto" },
    { acquisition_country: "" },
  ])
    assert.throws(() => acquisition({ ...input, ...bad }, "2020-02-01"));
});

test("invalid or missing evidence and automatic decisions are refused", async () => {
  assert.throws(
    () =>
      readDocuments(
        {
          body: { payload: "{}" },
          files: { evidence: [{ ...file, buffer: Buffer.from("invalid") }] },
        },
        ["evidence"],
      ),
    /purchase.file/,
  );
  assert.throws(() => submitEvidence(1, input, undefined, actor), /lotProof/);
  assert.throws(
    () => validateEvidence(1, { decision: "m13" }, actor),
    /lotInvalid/,
  );
});

// Explicit opt-in; use only a new, random schema on the local test instance.
const port = Number(process.env.AKF_TEST_DB_PORT);
test("opening stock integration", { skip: !port }, async (t) => {
  const database = "akf_lot_test_" + randomBytes(8).toString("hex");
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
    decimalNumbers: true,
  });
  t.after(async () => {
    await pool.end();
    await root.query("DROP DATABASE " + database);
    await root.end();
  });
  t.mock.method(db, "getConnection", () => pool.getConnection());
  t.mock.method(db, "execute", (...args) => pool.execute(...args));
  const sql = await readFile(
    new URL("../migrations/gestion-commerciale.sql", import.meta.url),
    "utf8",
  );
  const table = (name) => {
    const start = sql.indexOf("CREATE TABLE IF NOT EXISTS " + name + " (");
    assert.ok(start >= 0);
    return sql.slice(start, sql.indexOf(";", start) + 1);
  };
  const ref = "(id BIGINT UNSIGNED PRIMARY KEY)";
  await pool.query(`
    CREATE TABLE users ${ref}; INSERT INTO users VALUES (1);
    CREATE TABLE products (id INT PRIMARY KEY, name_fr TEXT, name_pt TEXT, name_en TEXT,
      sku TEXT, status TEXT, sale_enabled INT, condition_type TEXT);
    CREATE TABLE product_variants (id BIGINT UNSIGNED PRIMARY KEY,product_id INT,
      stock_quantity INT UNSIGNED,reserved_quantity INT UNSIGNED,sku TEXT,size TEXT,color_name TEXT,status TEXT);
    INSERT INTO products VALUES (1,'test','test','test','A','active',1,'second_hand');
    INSERT INTO product_variants VALUES (1,1,12,1,'A-1',NULL,NULL,'active');
    CREATE TABLE purchase_invoice_items (id BIGINT UNSIGNED, product_variant_id BIGINT UNSIGNED,
      PRIMARY KEY (id,product_variant_id));
    CREATE TABLE purchase_invoices ${ref};
    CREATE TABLE expenses ${ref}; CREATE TABLE stock_adjustments ${ref};
    CREATE TABLE inventory_movements ${ref};
    CREATE TABLE audit_logs (user_id INT, action TEXT, entity_type TEXT, entity_id INT,
        old_data TEXT,new_data TEXT,ip_address TEXT);
    CREATE TABLE schema_migrations (version VARCHAR(50) PRIMARY KEY);
    ${table("stock_lots")}
    ${table("commercial_documents")}
    ${table("commercial_document_files")}
    ${table("inventory_thresholds")}
    INSERT INTO stock_lots(id,product_variant_id,source,received_at,initial_quantity,remaining_quantity)
      VALUES(1,1,'opening','2020-02-01',20,12);
  `);
  const migration = () =>
    execFileSync(process.execPath, ["scripts/migrate.mjs", "--existing-only"], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        DB_HOST: cfg.host,
        DB_PORT: String(port),
        DB_USER: cfg.user,
        DB_PASSWORD: cfg.password,
        DB_NAME: database,
        DB_DUMP_BIN: process.env.AKF_TEST_DUMP || "mysqldump",
      },
    });
  await t.test(
    "deployment refuses missing baseline, backs up, applies only 015 and skips replay",
    async () => {
      assert.throws(migration, /Missing commercial_014/);
      await pool.query(
        "INSERT INTO schema_migrations VALUES ('commercial_014')",
      );
      assert.match(migration(), /Backup:.*\s+Applied: commercial_015/);
      assert.match(migration(), /Already applied: commercial_015/);
    },
  );
  const submit = (data) =>
    submitEvidence(1, { ...input, ...data }, file, actor);
  await t.test(
    "new product, stale numbers and incorrect lot cannot be changed",
    async () => {
      await pool.query("UPDATE products SET condition_type='new'");
      await assert.rejects(submit(), /lotInvalid/);
      await pool.query("UPDATE products SET condition_type='second_hand'");
      await assert.rejects(submit({ remaining: 14 }), /lotConflict/);
      await assert.rejects(submitEvidence(99, input, file, actor), /missing/);
    },
  );
  const decide = (doc, decision = "m13") =>
    validateEvidence(
      1,
      {
        ...input,
        confirmed: true,
        document_id: doc,
        decision,
      },
      actor,
    );
  await t.test(
    "pending, foreign, replaced and unverified evidence cannot authorize M13",
    async () => {
      const first = await submit({ acquisition_country: "AO" });
      await assert.rejects(decide(first.document_id), /lotScope/);
      const second = await submit({
        document_id: first.document_id,
        seller_status: "other",
      });
      await assert.rejects(decide(first.document_id), /lotConflict/);
      await assert.rejects(decide(second.document_id), /lotScope/);
      assert.equal(await coveredByOpeningReview(pool, 1), false);
      assert.equal((await listStock())[0].unknown, 12);
    },
  );
  const { document_id } = await submit({
    document_id: (await reviewForLot(1)).document_id,
  });
  await t.test(
    "missing proof or audit failure rolls back the entire review",
    async () => {
      await pool.execute(
        "UPDATE commercial_document_files SET content='broken' WHERE document_id=?",
        [document_id],
      );
      await assert.rejects(decide(document_id), /lotProof/);
      await pool.execute(
        "UPDATE commercial_document_files SET content=? WHERE document_id=?",
        [file.buffer, document_id],
      );
      await pool.query("RENAME TABLE audit_logs TO unavailable_audit");
      await assert.rejects(decide(document_id), { code: "ER_NO_SUCH_TABLE" });
      await pool.query("RENAME TABLE unavailable_audit TO audit_logs");
      assert.equal((await reviewForLot(1)).review_status, "pending");
      assert.equal((await listStock())[0].known_value, null);
    },
  );
  await t.test(
    "two simultaneous decisions produce a single validation with no quantity changes",
    async () => {
      const results = await Promise.allSettled([
        decide(document_id),
        decide(document_id),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal(await coveredByOpeningReview(pool, 1), true);
      const [row] = await listStock();
      assert.deepEqual(
        [
          row.stock_quantity,
          row.reserved_quantity,
          row.available,
          row.lot_quantity,
          row.unknown,
          row.known_value,
          row.opening_review,
        ],
        [12, 1, 11, 12, 0, 121.48, "m13"],
      );
      assert.equal(
        (await pool.query("SELECT initial_quantity FROM stock_lots"))[0][0]
          .initial_quantity,
        20,
      );
      assert.equal(
        (await pool.query("SELECT * FROM inventory_movements"))[0].length,
        0,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT * FROM audit_logs WHERE action='opening.review'",
          )
        )[0].length,
        1,
      );
      await assert.rejects(submit({ document_id }), /lotConflict/);
    },
  );
  await t.test(
    "an exhausted lot is documented without restocking; exclusion never permits M13",
    async () => {
      await pool.query(`
      INSERT INTO product_variants VALUES (2,1,0,0,'A-2',NULL,NULL,'active');
      INSERT INTO stock_lots(id,product_variant_id,source,received_at,initial_quantity,remaining_quantity)
        VALUES(2,2,'opening','2020-02-01',1,0);
    `);
      const empty = { ...input, variant_id: 2, initial: 1, remaining: 0 };
      const receipt = await submitEvidence(2, empty, file, actor);
      await validateEvidence(
        2,
        {
          ...empty,
          document_id: receipt.document_id,
          confirmed: true,
          decision: "excluded",
        },
        actor,
      );
      const row = (await listStock()).find((r) => r.id === 2);
      assert.deepEqual(
        [
          row.stock_quantity,
          row.available,
          row.lot_quantity,
          row.opening_review,
        ],
        [0, 0, 0, "excluded"],
      );
      assert.equal(await coveredByOpeningReview(pool, 2), false);
    },
  );
});
