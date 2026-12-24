import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import mysql from "mysql2/promise";
import { db } from "../src/config/database.js";
import { directCheckout } from "../src/controllers/order.controller.js";
import { listGifts, updateGiftStatus, collectGift } from "../src/controllers/gift.controller.js";
import { downloadReceipt } from "../src/controllers/receipt.controller.js";
import { findOrderById, listOrderItems } from "../src/models/order.model.js";
import { isGiftRequest, orderWithGiftAliases } from "../src/utils/giftCompatibility.js";

function response() {
  return {
    status(code) { this.code = code; return this; },
    json(payload) { return payload.data; },
    setHeader() {},
    end(buffer) { return buffer; },
  };
}

test("installed mobile and new API requests select identical gift behaviour", () => {
  assert.equal(isGiftRequest({ resell_to_company: true }), true);
  assert.equal(isGiftRequest({ is_gift: true }), true);
  assert.equal(isGiftRequest({ is_gift: false, resell_to_company: true }), false);
  assert.equal(isGiftRequest({ gift_card_ids: [1] }), false);
  assert.equal(orderWithGiftAliases({ gift_statuses: "processed, ready_for_pickup" }).resale_statuses, "paid, ready_for_payout");
});

test("internal purchase record: admin only, paid proposals only, no bank information", async t => {
  const request = role => ({ params: {type:"second_hand", id:"1"}, user: {role} });
  const sql = t.mock.method(db, "execute", async statement => {
    assert.match(statement, /p.status IN \('paid','completed'\)/);
    assert.match(statement, /p.paid_at IS NOT NULL AND p.final_price_eur > 0/);
    assert.doesNotMatch(statement, /bank|p\.\*/);
    return [[]];
  });
  for (const role of ["cashier", "user"]) {
    const res = response();
    await downloadReceipt(request(role), res);
    assert.equal(res.code,403);
  }
  assert.equal(sql.mock.callCount(),0);
  const missing = response();
  await downloadReceipt(request("admin"), missing);
  assert.equal(missing.code,404);
  sql.mock.mockImplementation(async () => [[{
    user_id: 1, first_name:"Ana", last_name:"Teste", item_type:"Casaco",
    paid_at:"2027-01-05", final_price_eur:12.50, proposal_number:"P-1",
    payment_reference:"REF-1",
  }]]);
  for (const lang of ["pt","fr","en"]) {
    const pdf = await downloadReceipt({...request("admin"), query:{lang}}, response());
    assert.equal(pdf.subarray(0,5).toString(), "%PDF-");
  }
});

const port = Number(process.env.AKF_TEST_DB_PORT);
test("physical gift: checkout, old/new endpoints and a single stock withdrawal", {skip:!port}, async t => {
  const cfg = {host:"127.0.0.1", port, user:"root", password:process.env.AKF_TEST_DB_PASSWORD};
  const database = "akf_gift_test_" + randomBytes(8).toString("hex");
  const root = await mysql.createConnection(cfg);
  await root.query("CREATE DATABASE " + database);
  const pool = mysql.createPool({...cfg,database,multipleStatements:true,namedPlaceholders:true,decimalNumbers:true});
  t.after(async () => {
    await pool.end();
    await root.query("DROP DATABASE " + database);
    await root.end();
  });
  t.mock.method(db,"getConnection", () => pool.getConnection());
  t.mock.method(db,"execute", (...args) => pool.execute(...args));
  const schema = await readFile(new URL("../database.sql",import.meta.url), "utf8");
  function table(name) {
    const start = schema.indexOf("CREATE TABLE " + name + " (");
    assert.ok(start >= 0);
    return schema.slice(start,schema.indexOf(";",schema.indexOf(") ENGINE",start))+1);
  }
  await pool.query(`
    CREATE TABLE users(id BIGINT UNSIGNED PRIMARY KEY, first_name TEXT, last_name TEXT,email TEXT,phone TEXT);
    INSERT INTO users VALUES (1,'Ana','Teste',NULL,NULL);
    CREATE TABLE branches(id BIGINT UNSIGNED PRIMARY KEY, name TEXT,city TEXT,status TEXT);
    INSERT INTO branches VALUES (2,'Loja','Luanda','active');
    CREATE TABLE products(id BIGINT UNSIGNED PRIMARY KEY, sku TEXT, name_fr TEXT, condition_type TEXT, sale_price_eur INT,
      rental_price_per_day_eur INT,rental_deposit_eur INT,sale_enabled INT,rental_enabled INT,status TEXT);
    INSERT INTO products VALUES (3,'P','Sac','new',20,NULL,NULL,1,0,'active');
    CREATE TABLE product_variants(id BIGINT UNSIGNED PRIMARY KEY, product_id INT, sku TEXT, size TEXT,color_name TEXT,
      sale_price_eur INT,rental_price_per_day_eur INT,rental_deposit_eur INT,stock_quantity INT,reserved_quantity INT,status TEXT);
    INSERT INTO product_variants VALUES (4,3,'V',NULL,NULL,NULL,NULL,NULL,5,0,'active');
    CREATE TABLE product_images(id INT,product_id INT,image_url TEXT,alt_text TEXT,is_primary INT,sort_order INT);
    CREATE VIEW v_current_exchange_rate AS SELECT 1200 rate;
    CREATE TABLE customer_billing(user_id INT,name TEXT,country TEXT,vat TEXT,address TEXT,city TEXT,zip_code TEXT);
    CREATE TABLE order_billing(order_id INT,name TEXT,country TEXT,vat TEXT,address TEXT,city TEXT,zip_code TEXT);
    CREATE TABLE stock_reservations(order_item_id INT PRIMARY KEY,quantity INT,expires_at DATETIME,status VARCHAR(20) DEFAULT 'reserved',closed_at DATETIME,movement_id INT);
    CREATE TABLE stock_lots(id INT,product_variant_id INT,remaining_quantity INT,unit_cost_eur INT,received_at DATETIME);
    INSERT INTO stock_lots VALUES(1,4,5,7,NOW());
    CREATE TABLE sale_cost_allocations(order_item_id INT,lot_id INT,quantity INT,unit_cost_eur INT,returned_quantity INT DEFAULT 0);
    ${table("orders")}
    ${table("order_items")}
    ${table("order_gifts")}
    ${table("inventory_movements")}
    CREATE TABLE schema_migrations(version VARCHAR(50) PRIMARY KEY);
  `);
  const migration = await readFile(new URL("../migrations/commercial_021.sql",import.meta.url), "utf8");
  await pool.query(migration);
  const user = {id:1,role:"user"};
  const checkout = await directCheckout({ user, body:{
    resell_to_company:true, beneficiary_name:"Eva", fulfillment_type:"delivery",
    items:[{product_id:3,product_variant_id:4,quantity:1}],
  }},response());
  assert.equal(checkout.total_eur,20);
  assert.equal(checkout.shipping_eur,0);
  const order = orderWithGiftAliases(await findOrderById(checkout.id,user));
  assert.equal(order.fulfillment_type,"delivery");
  assert.equal(order.resell_to_company,1);
  assert.equal(order.resale_payout_amount_aoa,24000);
  assert.equal(order.gift_value_aoa,24000);
  const [line] = await listOrderItems(order.id);
  assert.equal(line.is_gift,1);
  const req = {baseUrl:"/api/resales",user:{id:1,role:"admin"},params:{id:line.gift_id},query:{},body:{status:"ready_for_payout"}};
  await pool.execute("UPDATE orders SET status='confirmed', payment_status='paid' WHERE id=?",[order.id]);
  await updateGiftStatus(req,response());
  const [legacy] = await listGifts(req,response());
  assert.equal(legacy.status,"ready_for_payout");
  assert.equal(legacy.payout_amount_aoa,24000);
  const [gift] = await listGifts({...req,baseUrl:"/api/gifts"},response());
  assert.equal(gift.status,"ready_for_pickup");
  assert.equal(gift.value_aoa,24000);
  await collectGift(req,response());
  await assert.rejects(collectGift(req,response()), /already closed/);
  const [processed] = await listGifts(req,response());
  assert.equal(processed.status,"paid");
  assert.ok(processed.paid_at);
  const [moves] = await pool.query("SELECT movement_type,quantity_change FROM inventory_movements");
  assert.deepEqual(moves,[{movement_type:"sale",quantity_change:-1}]);
  const [[stock]] = await pool.query("SELECT stock_quantity,reserved_quantity FROM product_variants");
  assert.deepEqual(stock,{stock_quantity:4,reserved_quantity:0});
  await pool.query(migration);
  assert.equal((await listGifts(req,response())).length,1);
});
