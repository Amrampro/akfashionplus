import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import mysql from "mysql2/promise";
import { db } from "../src/config/database.js";
import { processDueProduct } from "../src/services/moloniProductSync.service.js";
import { listStock } from "../src/models/inventory.model.js";
import {
  entityOperation,
  listEntities,
} from "../src/services/moloniEntities.service.js";
import {
  acquisition,
  coveredByOpeningReview,
  openingReviewChecks,
  saleMarginEvidence,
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
  const previousEnv = process.env;
  process.env = { ...previousEnv, MOLONI_COMPANY_ID: "1" };
  t.after(() => { process.env = previousEnv; });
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
    CREATE TABLE branches (id BIGINT UNSIGNED PRIMARY KEY, name TEXT);
    INSERT INTO branches VALUES (2, 'Luanda');
    CREATE TABLE orders(id BIGINT UNSIGNED PRIMARY KEY,status TEXT,resell_to_company BOOLEAN NOT NULL DEFAULT FALSE);
    INSERT INTO orders VALUES (12,'confirmed',TRUE);
    CREATE TABLE order_items(id BIGINT UNSIGNED PRIMARY KEY,order_id BIGINT UNSIGNED,resell_to_company BOOLEAN NOT NULL DEFAULT FALSE);
    INSERT INTO order_items VALUES (21,12,TRUE),(22,12,TRUE);
    CREATE TABLE company_resales(id BIGINT UNSIGNED PRIMARY KEY,order_item_id BIGINT UNSIGNED,user_id INT,
      branch_id INT,beneficiary_name TEXT,beneficiary_phone TEXT,amount_eur INT,exchange_rate_eur_to_aoa INT,
      payout_amount_aoa INT,status TEXT,cashier_id INT,notes TEXT,requested_at DATETIME,approved_at DATETIME,
      approved_by INT,created_at DATETIME,paid_at DATETIME,updated_at DATETIME);
    INSERT INTO company_resales (id,order_item_id,user_id,branch_id,payout_amount_aoa,status,paid_at,updated_at)
      VALUES (8,21,1,2,5200,'ready_for_payout',NULL,'2026-01-03'),
             (9,22,1,2,6000,'paid','2026-01-02','2026-01-03');
    CREATE VIEW v_company_resale_liability AS SELECT payout_amount_aoa FROM company_resales;
    CREATE TABLE products (id INT PRIMARY KEY, name_fr TEXT, name_pt TEXT, name_en TEXT,
      sku TEXT, status TEXT, sale_enabled INT, condition_type TEXT);
    CREATE TABLE product_variants (id BIGINT UNSIGNED PRIMARY KEY,product_id INT,
      stock_quantity INT UNSIGNED,reserved_quantity INT UNSIGNED,sku TEXT,size TEXT,color_name TEXT,status TEXT);
    INSERT INTO products VALUES (1,'test','test','test','A','active',1,'second_hand');
    INSERT INTO product_variants VALUES (1,1,12,1,'A-1',NULL,NULL,'active');
    CREATE TABLE purchase_invoice_items (id BIGINT UNSIGNED, product_variant_id BIGINT UNSIGNED,
      PRIMARY KEY (id,product_variant_id));
    CREATE TABLE purchase_invoices ${ref};
    CREATE TABLE stripe_payment_refunds ${ref};
    CREATE TABLE expenses ${ref}; CREATE TABLE stock_adjustments ${ref};
    CREATE TABLE inventory_movements(id BIGINT UNSIGNED PRIMARY KEY, movement_type ENUM('sale','company_resale','adjustment') NOT NULL);
    INSERT INTO inventory_movements VALUES (30,'company_resale'),(31,'sale'),(32,'adjustment');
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
    "deployment refuses missing baseline, backs up, applies 015 through 021 and skips replay",
    async () => {
      assert.throws(migration, /Missing commercial_014/);
      await pool.query(
        "INSERT INTO schema_migrations VALUES ('commercial_014')",
      );
      assert.match(migration(), /Backup:.*\s+Applied: commercial_015\s+Applied: commercial_016\s+Applied: commercial_017\s+Applied: commercial_018\s+Applied: commercial_019\s+Applied: commercial_020\s+Applied: commercial_021\s+Applied: commercial_022\s+Applied: commercial_023/);
      assert.match(migration(), /Already applied: commercial_024/);
      assert.deepEqual((await pool.query("SELECT * FROM moloni_rental_advances"))[0], []);
      assert.deepEqual((await pool.query("SELECT * FROM moloni_operation_documents"))[0], []);
      assert.deepEqual((await pool.query("SELECT * FROM moloni_rental_entries"))[0], []);
      assert.deepEqual((await pool.query("SELECT * FROM moloni_operation_drafts"))[0], []);
      assert.deepEqual((await pool.query("SELECT * FROM moloni_saft_deliveries"))[0], []);
      assert.deepEqual((await pool.query("SELECT * FROM moloni_saft_exports"))[0], []);
      assert.deepEqual((await pool.query("SELECT * FROM moloni_product_queue"))[0], []);
    },
  );
  await t.test("gift migration preserves order flags, history, timestamps and inventory", async () => {
    const [rows] = await pool.query(`
      SELECT o.is_gift, i.is_gift itemGift, g.id, g.status, CAST(g.value_aoa AS UNSIGNED) amount,
             DATE_FORMAT(g.processed_at,'%Y-%m-%d') processed, DATE_FORMAT(g.updated_at,'%Y-%m-%d') updated
      FROM order_gifts g JOIN order_items i ON i.id=g.order_item_id JOIN orders o ON o.id=i.order_id ORDER BY g.id`);
    assert.deepEqual(rows.map(r => Object.values(r)), [
      [1,1,8,"ready_for_pickup",5200,null,"2026-01-03"],
      [1,1,9,"processed",6000,"2026-01-02","2026-01-03"],
    ]);
    const [[pending]] = await pool.query("SELECT * FROM v_pending_order_gifts");
    assert.equal(Number(pending.total_aoa),5200);
    const [movements] = await pool.query("SELECT movement_type FROM inventory_movements ORDER BY id");
    assert.deepEqual(movements.map(m => m.movement_type),["order_gift","sale","adjustment"]);
    const [[stock]] = await pool.query("SELECT stock_quantity, reserved_quantity FROM product_variants WHERE id=1");
    assert.deepEqual([stock.stock_quantity,stock.reserved_quantity],[12,1]);
  });
  const submit = (data) =>
    submitEvidence(1, { ...input, ...data }, file, actor);
  const issues = async (id = 1) =>
    (await openingReviewChecks(pool, [id])).get(id)?.blockers;
  await t.test(
    "M13 reports missing evidence without exposing seller or price",
    async () => {
      assert.deepEqual((await openingReviewChecks(pool)).get(1), {
        lotId: 1,
        blockers: ["undocumented"],
      });
      assert.equal((await openingReviewChecks(pool, [])).size, 0);
      assert.equal(await coveredByOpeningReview(pool, 99), false);
    },
  );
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
      assert.deepEqual(await issues(), ["pending", "scope"]);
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
      assert.deepEqual(await issues(), ["pending", "proof"]);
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
      assert.deepEqual((await pool.query("SELECT variant_id FROM moloni_product_queue"))[0],
        [{ variant_id: 1 }]);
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
        3,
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
    "M13 requires documented consumed lots matching cost, quantity and variant, without returns",
    async () => {
      await pool.query(`
        ALTER TABLE order_items ADD product_variant_id INT, ADD quantity INT, ADD item_type TEXT, ADD condition_type TEXT;
        INSERT INTO order_items VALUES (1,NULL,FALSE,1,2,'purchase','second_hand');
        ${table("sale_cost_allocations")}
        INSERT INTO sale_cost_allocations (order_item_id,lot_id,quantity,unit_cost_eur) VALUES (1,1,2,10.1234);
      `);
      const evidence = () => saleMarginEvidence(pool,[1]);
      assert.equal((await evidence()).get(1),2025);
      await pool.query("UPDATE sale_cost_allocations SET returned_quantity=1");
      assert.equal((await evidence()).size,0);
      await pool.query("UPDATE sale_cost_allocations SET returned_quantity=0,unit_cost_eur=10");
      assert.equal((await evidence()).size,0);
      await pool.query("UPDATE sale_cost_allocations SET unit_cost_eur=10.1234,quantity=1");
      assert.equal((await evidence()).size,0);
      await pool.query("UPDATE sale_cost_allocations SET quantity=2");
      await pool.query("UPDATE commercial_document_files SET content='other' WHERE document_id=?",[document_id]);
      assert.equal((await evidence()).size,0);
      await pool.query("UPDATE commercial_document_files SET content=? WHERE document_id=?",[file.buffer,document_id]);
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
      assert.deepEqual(await issues(2), ["emptyStock", "excluded"]);
    },
  );
  await t.test(
    "M13 catches changes to validated lots, costs, files, balances and reservations",
    async () => {
      assert.deepEqual(await issues(), []);
      await pool.query("UPDATE stock_lots SET unit_cost_eur=20 WHERE id=1");
      assert.deepEqual(await issues(), ["cost"]);
      await pool.query(
        "UPDATE stock_lots SET unit_cost_eur=10.1234,remaining_quantity=11 WHERE id=1",
      );
      assert.deepEqual(await issues(), ["quantityMismatch"]);
      await pool.query(
        "UPDATE product_variants SET reserved_quantity=13 WHERE id=1",
      );
      assert.deepEqual(await issues(), ["overReserved", "quantityMismatch"]);
      await pool.query(
        "UPDATE product_variants SET reserved_quantity=1 WHERE id=1",
      );
      await pool.query(
        "UPDATE stock_lots SET remaining_quantity=12 WHERE id=1",
      );
      await pool.execute(
        "UPDATE commercial_document_files SET content='bad' WHERE document_id=?",
        [document_id],
      );
      assert.deepEqual(await issues(), ["proof"]);
      await pool.execute(
        "UPDATE commercial_document_files SET content=? WHERE document_id=?",
        [file.buffer, document_id],
      );
      assert.deepEqual(await issues(), []);
      await pool.query(`
      INSERT INTO inventory_movements VALUES (1,'sale');
      INSERT INTO stock_adjustments VALUES (1);
      INSERT INTO stock_lots(id,product_variant_id,source,received_at,initial_quantity,remaining_quantity,adjustment_id,movement_id)
        VALUES(3,1,'adjustment','2020-03-01',1,1,1,1);
      UPDATE product_variants SET stock_quantity=13 WHERE id=1;
    `);
      assert.deepEqual(await issues(), ["otherLots"]);
      assert.equal(await coveredByOpeningReview(pool, 1), false);
    },
  );
  await t.test(
    "M13 search excludes new and rental-only variants; general list retains them",
    async () => {
      await pool.query(`
      ALTER TABLE products ADD rental_enabled INT DEFAULT 0, ADD sale_price_eur DECIMAL(12,2),
        ADD rental_price_per_day_eur DECIMAL(12,2);
      INSERT INTO products (id,name_pt,status,sale_enabled,condition_type,rental_enabled)
        VALUES (2,'new','active',1,'new',0),(3,'rental','active',0,'second_hand',1);
      INSERT INTO product_variants VALUES (3,1,0,0,'A-3',NULL,NULL,'active'),
        (4,2,2,0,'B-4',NULL,NULL,'active'),(5,3,4,0,'B-5',NULL,NULL,'active');
      ALTER TABLE product_variants ADD sale_price_eur DECIMAL(12,2),
        ADD rental_price_per_day_eur DECIMAL(12,2);
      CREATE TABLE moloni_entity_links (company_id INT,kind VARCHAR(20),local_id INT,remote_id INT,synced_at DATETIME);
    `);
      const all = await listEntities(1, "variant", "", 1);
      assert.deepEqual(
        all.items.map((r) => r.id),
        [5, 4, 3, 2, 1],
      );
      assert.equal(all.items[0].m13, undefined);
      assert.equal(all.items[1].m13, undefined);
      const only = await listEntities(1, "variant", "", 1, true);
      assert.deepEqual(
        only.items.map((r) => r.id),
        [3, 2, 1],
      );
      assert.deepEqual(only.items[0].m13, {
        lotId: null,
        blockers: ["emptyStock", "noOpening"],
      });
      assert.deepEqual(
        (await listEntities(1, "variant", "A-2", 1, true)).items.map(
          (r) => r.id,
        ),
        [2],
      );
      assert.equal(
        (await listEntities(1, "variant", "", 2, true)).items.length,
        0,
      );
    },
  );
  await t.test(
    "a blocked lot stops preview and sync before any Moloni request or link",
    async (t) => {
      const previous = process.env;
      process.env = { ...previous, MOLONI_ENTITY_WRITES_ENABLED: "true" };
      t.after(() => {
        process.env = previous;
      });
      const network = t.mock.method(globalThis, "fetch", () => {
        throw Error("Unexpected request");
      });
      for (const action of ["preview", "sync"]) {
        const result = await entityOperation(
          1,
          1,
          { kind: "variant", id: 1, categoryId: 1, unitId: 1 },
          action,
        );
        assert.equal(result.result, "sync.m13Review");
      }
      assert.equal(network.mock.callCount(), 0);
      await pool.query(`
        CREATE TABLE moloni_connections (company_id INT PRIMARY KEY,enabled INT);
        INSERT INTO moloni_connections VALUES (1,1);
        CREATE TABLE moloni_activity (company_id INT,kind TEXT,local_id INT,action TEXT,
          actor_id INT,remote_id INT,document_state TEXT,document_number TEXT,error_code TEXT);
        ALTER TABLE users ADD role TEXT, ADD status TEXT, ADD preferred_language TEXT;
        CREATE TABLE notifications (user_id INT,type TEXT,title TEXT,message TEXT,data JSON);
      `);
      process.env.MOLONI_API_KEY = "apik:test:key";
      assert.equal((await processDueProduct()).result, "sync.m13Review");
      assert.equal(network.mock.callCount(), 0);
      assert.equal(
        (await pool.query("SELECT * FROM moloni_entity_links"))[0].length,
        0,
      );
    },
  );
});
