import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/config/database.js";
import { voucherAccounts } from "../src/models/moloniVouchers.model.js";
import { operations } from "../src/services/moloniOperations.service.js";
import { receiptPlan } from "../src/services/moloniReceipt.service.js";
import { processDueInvoices } from "../src/services/moloniInvoices.service.js";
import { decideDocument, operationPlan } from "../src/services/moloniOperationDocuments.service.js";

const start = Date.parse("2027-01-01T00:00:00Z");
const paidAt = start + 2 * 86400000;
const job = { company_id:57, fiscal_revision:3, cutoff:start, mode:"issue", order_id:40, reference:"AK-40" };

function fixture(t) {
  const previous = process.env;
  process.env = { ...previous, MOLONI_COMPANY_ID:"57", MOLONI_API_KEY:"apik:test:fixture",
    MOLONI_INVOICE_FISCAL_REVISION:"3", MOLONI_INVOICE_MODE:"issue", MOLONI_ISSUE_APPROVAL:"57:3",
    MOLONI_CONSUMER_CUSTOMER_ID:"9", MOLONI_RENTAL_PRODUCT_ID:"11",
    MOLONI_VFU_SERVICE:"57:3:5:21:1:FR", MOLONI_SUPPLEMENT_SERVICE:"57:3:5:22:1:FT",
    MOLONI_EXPIRY_SERVICE:"57:3:5:23:1:FT" };
  for (const key of ["DEPOSIT","GIFT_CARD","RENTAL"]) {
    process.env["MOLONI_"+key+"_START_DATE"] = "2027-01-01";
    process.env["MOLONI_"+key+"_APPROVAL"] = "57:3:5";
  }
  t.after(() => { process.env = previous; });
  t.mock.timers.enable({apis:["Date"],now:paidAt+5000});
  const network = t.mock.method(globalThis,"fetch",async () => assert.fail("unexpected network call"));
  const settings = { revision:3, savedAt:start, catalog:{ zone:"PT",vat:[{id:1,value:23}], exemptions:[],
    payments:[{id:2},{id:3}],series:{FR:[{id:7,active:true}],FT:[{id:8,active:true}]} },
    draft:{ "series.FR":"7", "series.FT":"8", "PT.sale":"vat:1", "PT.rental":"vat:1",
      "payments.stripe":"2", "payments.gift_card":"3", priceBasis:"inclusive" } };
  const proposal = {id:5,revision:3,rules:Object.fromEntries(Object.keys(operations).map(k =>
    [k,{document:"test",reason:"test",moloni:"",saft:""}]))};
  const order = {payment_status:"paid",user_id:2,status:"paid",total_eur:123,paid_total_eur:123,
    subtotal_eur:123,shipping_total_eur:0,shipping_country_code:"PT",postalCode:"1000-001",
    fulfillment_type:"delivery",paidAt};
  const sale = {id:1,item_type:"purchase",condition_type:"new",product_name:"AK",total:123,
    qty:1,price:123,remoteId:15,variantId:12};
  const rental = {id:2,item_type:"rental",rental_status:"returned",rental_days:1,qty:1,duration:1,
    price:100,rental_price_per_day_eur:100,total:123,rental_deposit_eur:23,
    collectedAt:paidAt-86400000,returnedAt:paidAt,startDate:"2027-01-02",endDate:"2027-01-03"};
  const item = {orderId:40,userId:2,paidAt,postalCode:"1000-001",status:"returned",
    collectedAt:rental.collectedAt,returnedAt:paidAt,consistent:1,settled:1,refunded:0,paymentStatus:"paid",
    gross:10000,deposit:2300};
  const review = {target:71,id:60,revision:3,treatment:"VFM"};
  const card = {id:70,source:"customer_purchase",cardStatus:"active",initial:100000,balance:96000,reserved:0};
  const purchase = {id:71,cardId:70,status:"succeeded",purpose:"gift_card_purchase",method:"stripe",
    amount:100000,paidAt:start,refunded:0};
  const use = {id:72,cardId:70,orderId:40,reference:"AK-40",method:"gift_card",status:"succeeded",
    purpose:"order",orderPaidAt:paidAt,paymentStatus:"paid",cards:4000,stripe:8300,amount:4000,
    orderPaid:12300,orderTotal:12300};
  const data = {network,order,rental,item,proposal,review,card,purchase,lines:[sale],entries:[],docs:[],advances:[],
    payments:[purchase,use],movements:[
      {cardId:70,type:"created",paymentId:71,before:0,after:100000,amount:100000},
      {cardId:70,type:"payment_completed",paymentId:72,orderId:40,amount:4000,before:100000,after:96000,
        reservedBefore:0,reservedAfter:0}],
    paid:[{method:"gift_card",amount:40},{method:"stripe",amount:83}]};
  function rows(sql,params) {
    if (sql.includes("GET_LOCK")) return [{acquired:1}];
    if (sql.includes("RELEASE_LOCK")) return [];
    if (sql.includes("FROM moloni_connections")) return [{enabled:1,selection:"scheduled",starts_at_ms:start,fiscal_revision:3}];
    if (sql.includes("FROM moloni_fiscal_settings")) return [settings];
    if (sql.includes("FROM moloni_operation_drafts")) return [proposal];
    if (sql.includes("INSERT INTO moloni_activity")) return {affectedRows:1};
    if (sql.includes("SELECT j.* FROM moloni_order_invoices"))
      return data.queue && !data.queue.last_error && data.queue.phase!=="issued" ? [{...data.queue}] : [];
    if (sql.includes("SELECT reference FROM moloni_order_invoices"))
      return data.queue?.phase==="issued" ? [data.queue] : [];
    if (sql.includes("INSERT INTO moloni_rental_advances")) {
      const keys=["company_id","order_item_id","fiscal_revision","proposal_id","paid_ms","amount_cents",
        "tax_id","product_id","advance_id","advance_number","advance_hash","line_order","reference"];
      data.advances.push({id:1,attempts:0,phase:"pending",...Object.fromEntries(keys.map((k,i)=>[k,params[i]]))});
      return {affectedRows:1};
    }
    if (sql.includes("FROM moloni_rental_advances a JOIN"))
      return data.advances.filter(a => item.returnedAt && a.phase!=="issued" && !a.last_error);
    if (sql.includes("UPDATE moloni_order_invoices SET next_attempt_at")) {
      data.wake=params;
      if (data.queue?.last_error==="operationsReview") data.queue.last_error=null;
      return {affectedRows:1};
    }
    if (/UPDATE moloni_(order_invoices|rental_advances)/.test(sql)) {
      const row=sql.includes("rental_advances") ? data.advances[0] : data.queue;
      if (sql.includes("phase='creating'")) { row.phase="creating"; row.request_hash=params[0]; }
      else if (sql.includes("phase='finalizing'")) { row.phase="finalizing";row.document_id=params[0];row.last_error=null; }
      else if (sql.includes("SET last_error")) row.last_error=params[0];
      else [row.phase,row.document_id,row.document_number]=params;
      return {affectedRows:1};
    }
    if (/FROM (categories|delivery_countries|order_billing|moloni_order_invoices)/.test(sql)) return [];
    if (sql.includes("FROM orders o LEFT")) return [order];
    if (sql.includes("FROM order_items i LEFT")) return data.lines;
    if (sql.includes("FROM order_items i JOIN orders")) return [item];
    if (sql.includes("SELECT order_item_id AS itemId")) return data.entries.filter(e => e.id===params[1] && e.kind==="supplement");
    if (sql.includes("FROM moloni_rental_entries WHERE company_id")) return data.entries;
    if (sql.includes("FROM payments p JOIN stripe_payment_refunds")) return [];
    if (sql.includes("SUM(p.amount_eur)=o.total_eur")) return [{verified:data.funding ?? 1}];
    if (sql.includes("GROUP BY method")) return data.paid;
    if (sql.includes("SELECT gift_card_id AS cardId,ROUND")) return [use];
    if (sql.includes("SELECT gift_card_id AS cardId FROM")) return [{cardId:70}];
    if (sql.includes("FROM gift_cards WHERE")) return [card];
    if (sql.includes("FROM payments p LEFT JOIN orders")) return data.payments;
    if (sql.includes("FROM gift_card_transactions")) return data.movements;
    if (sql.includes("FROM moloni_tax_reviews")) return [review];
    if (sql.includes("INSERT INTO moloni_operation_documents")) {
      if (data.docs.some(d=>d.source_kind===params[1] && d.source_id===params[2]))
        throw Object.assign(new Error(),{code:"ER_DUP_ENTRY"});
      const keys = ["company_id","source_kind","source_id","treatment","document_type","reference","fiscal_revision",
        "proposal_id","review_id","amount_cents","event_ms","request_hash","evidence","actor","phase"];
      data.docs.push({id:data.docs.length+1,attempts:0,...Object.fromEntries(keys.map((k,i)=>[k,params[i]]))});
      return {affectedRows:1};
    }
    if (sql.includes("FROM moloni_operation_documents WHERE company_id=? AND source_kind"))
      return data.docs.filter(d=>d.source_kind===params[1] && d.source_id===params[2] && d.treatment===params[3]
        && d.fiscal_revision===params[4] && d.proposal_id===params[5] && d.phase==="recorded")
        .map(d=>({id:d.id,amount:d.amount_cents,eventAt:d.event_ms,reviewId:d.review_id}));
    if (sql.includes("SELECT * FROM moloni_operation_documents"))
      return data.docs.filter(d=>!["issued","recorded"].includes(d.phase));
    if (sql.includes("UPDATE moloni_operation_documents")) {
      const d = data.docs.find(r=>r.id===params.at(-1));
      if (sql.includes("phase='creating'")) d.phase="creating";
      else if (sql.includes("phase='finalizing'")) { d.phase="finalizing"; d.document_id=params[0]; }
      else if (sql.includes("SET last_error")) d.last_error=params[0];
      else {d.phase=params[0]; d.document_number=params[2];}
      return {affectedRows:1};
    }
    assert.fail(sql);
  }
  const run = async (sql,params) => [rows(sql,params)];
  data.c = {query:run,execute:run,release(){},beginTransaction(){data.transaction=true;},
    commit(){data.transaction=false;},rollback(){data.transaction=false;}};
  t.mock.method(db,"getConnection",async () => data.c);
  data.preview = (kind,id) => decideDocument(57,1,{kind,id,action:"preview"});
  data.confirm = async (kind,id,preview,extra={}) => decideDocument(57,1,{kind,id,
    action:"confirm",hash:(preview ?? await data.preview(kind,id))?.hash,confirmed:true,evidence:"TEST-1",...extra});
  return data;
}

test("guarantee needs evidence, is never a taxable line, and is deducted from the tender too", async t => {
  const f = fixture(t);
  f.lines=[f.rental];
  f.paid=[{method:"stripe",amount:123}];
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  const before = await f.preview("guarantee",2);
  assert.equal(before.total,2300);
  f.funding=0;
  assert.equal(await f.confirm("guarantee",2,before),null);
  f.funding=1;
  assert.equal(await f.confirm("guarantee",2,before,{confirmed:false}),null);
  assert.equal(await f.confirm("guarantee",2,before,{evidence:" "}),null);
  assert.equal((await f.confirm("guarantee",2,before)).phase,"recorded");
  assert.deepEqual(f.wake,[57,40,3]);
  assert.equal(await f.confirm("guarantee",2,before),null);
  const plan=await receiptPlan(f.c,job);
  assert.deepEqual([plan.total,plan.data.products.length,plan.data.payments[0].value],[10000,1,100]);
  f.paid=[{method:"gift_card",amount:123}];
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  assert.equal(f.network.mock.callCount(),0);
});

function prepaid(t) {
  const f=fixture(t);
  Object.assign(f.rental,{rental_status:"reserved",collectedAt:null,returnedAt:null,product_name:"Fato"});
  Object.assign(f.item,{status:"reserved",collectedAt:null,returnedAt:null});
  f.lines=[f.rental];
  f.paid=[{method:"stripe",amount:123}];
  f.queue={...job,phase:"pending",attempts:0};
  return f;
}

test("advance requires same-day full payment, explicit approval, evidence and no earlier advance",async t=>{
  const f=prepaid(t);
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  assert.ok(await f.confirm("guarantee",2));
  const plan=await receiptPlan(f.c,job);
  assert.deepEqual(plan.advances,[{itemId:2,ordering:1,amount:10000,proposalId:5,paidAt}]);
  assert.equal(plan.data.payments[0].value,100);
  assert.equal(plan.data.products[0].taxes[0].value,23);
  f.rental.hasAdvance=1;
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  f.rental.hasAdvance=0;
  f.order.paid_total_eur=100;
  await assert.rejects(receiptPlan(f.c,job),/payment/);
  f.order.paid_total_eur=123;
  t.mock.timers.tick(86400000);
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  assert.equal(f.network.mock.callCount(),0);
});

test("prepaid rental: one FR excluding the guarantee, then one FT deducting the full advance after return",async t=>{
  const f=prepaid(t);
  const writes=[];
  let fr,ft;
  f.network.mock.mockImplementation(async (_,init)=>{
    const {query,variables:v}=JSON.parse(init.body);
    const result=(op,data,extra={})=>({ok:true,json:async()=>({data:{[op]:{data,...extra}}})});
    if (query.includes("userCompanies")) return result("me",{userCompanies:[{companyId:57}]});
    if (query.includes("company(")) return result("company",{companyId:57,name:"Fixture"});
    if (query.includes("documentSet(")) return result("documentSet",{companyId:57,documentSetId:v.documentSetId,visible:1,
      documentTypes:[{documentType:{apiCode:v.documentSetId===7?"invoiceReceipt":"invoice"},at:{state:"active"}}]});
    if (query.includes("customer(")) return result("customer",{customerId:9,isDefault:true,visible:1,vat:null,country:{iso3166_1:"PT"}});
    if (query.includes("product(")) return result("product",{productId:11,reference:"AK-S-ALUGUER-PT",type:2,visible:1,hasStock:false,
      taxes:[{tax:{taxId:1,value:23}}]});
    if (query.includes("invoiceReceipts(")) return result("invoiceReceipts",[],{options:{pagination:{count:0}}});
    if (query.includes("invoiceReceipt(")) return result("invoiceReceipt",fr);
    if (query.includes("invoiceReceiptCreate(")) {
      writes.push("create FR");
      fr={...v.data,companyId:57,documentId:41,totalValue:100};
      return result("invoiceReceiptCreate",fr);
    }
    if (query.includes("invoiceReceiptUpdate(")) {
      writes.push("close FR");
      Object.assign(fr,{status:1,number:8,documentSetName:"TEST"});
      return result("invoiceReceiptUpdate",fr);
    }
    if (query.includes("invoices(")) return result("invoices",ft?[ft]:[],{options:{pagination:{count:ft?1:0}}});
    if (query.includes("invoice(")) return result("invoice",ft);
    if (query.includes("invoiceCreate(")) {
      writes.push("create FT");
      ft={...v.data,companyId:57,documentId:51,totalValue:0};
      throw new Error("response lost");
    }
    if (query.includes("invoiceUpdate(")) {
      writes.push("close FT");
      return result("invoiceUpdate",{...ft,status:1,number:9,documentSetName:"TEST"});
    }
    assert.fail(query);
  });
  await processDueInvoices();
  assert.equal(f.queue.last_error,"operationsReview");
  assert.ok(await f.confirm("guarantee",2));
  await processDueInvoices();
  assert.equal(f.queue.phase,"issued",f.queue.last_error);
  assert.equal(f.transaction,false);
  assert.match(fr.products[0].name,/Adiantamento de aluguer #2/);
  assert.equal(fr.payments[0].value,100);
  assert.equal(f.advances.length,1);
  const a=f.advances[0];
  assert.equal(a.advance_number,"FR TEST/8");
  await processDueInvoices();
  assert.deepEqual(writes,["create FR","close FR"]);
  Object.assign(f.item,{status:"returned",collectedAt:paidAt+1000,returnedAt:paidAt+4000});
  fr.nullified=true;
  await processDueInvoices();
  assert.equal(a.last_error,"documentMismatch");
  fr.nullified=false;
  a.last_error=null;
  await processDueInvoices();
  assert.equal(a.phase,"creating",a.last_error);
  assert.equal(ft.products[0].price,0);
  assert.match(ft.products[0].name,/81,30 EUR - adiantamento FR TEST\/8 81,30 EUR/);
  assert.equal(ft.payments,undefined);
  a.last_error=null;
  await processDueInvoices();
  assert.equal(a.phase,"finalizing",a.last_error);
  ft.totalValue=100;
  await processDueInvoices();
  assert.equal(a.last_error,"totalMismatch");
  assert.deepEqual(writes,["create FR","close FR","create FT"]);
  ft.totalValue=0;
  a.last_error=null;
  await processDueInvoices();
  await processDueInvoices();
  assert.equal(a.document_number,"FT TEST/9");
  assert.deepEqual(writes,["create FR","close FR","create FT","close FT"]);
});

test("VFM 1000 EUR, redemption of 40 + Stripe 83: full 123 sale taxed once, evidence cannot drift", async t => {
  const f=fixture(t);
  const card=(await voucherAccounts(f.c,57,[70])).get(70);
  assert.equal(card.treatment,"VFM");
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  assert.equal((await f.confirm("voucher",71)).type,"record");
  const plan=await receiptPlan(f.c,job);
  assert.deepEqual(plan.data.payments.map(p=>[p.paymentMethodId,p.value]),[[3,40],[2,83]]);
  assert.deepEqual([plan.total,plan.data.products[0].price,plan.data.products[0].taxes[0].value],[12300,100,23]);
  f.review.id++;
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  f.review.id--;
  f.purchase.refunded=1;
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  assert.equal(f.network.mock.callCount(),0);
});

test("no catch-up, no activation from the ordinary schedule, no reclassification after preview",async t=>{
  const f=fixture(t);
  const before=await f.preview("voucher",71);
  assert.equal(before.type,"record");
  f.review.id++;
  assert.equal(await f.confirm("voucher",71,before),null);
  process.env.MOLONI_GIFT_CARD_START_DATE="2027-01-02";
  assert.equal(await f.preview("voucher",71),null);
  process.env.MOLONI_GIFT_CARD_START_DATE="2027-01-01";
  delete process.env.MOLONI_GIFT_CARD_APPROVAL;
  delete process.env.MOLONI_DEPOSIT_APPROVAL;
  assert.equal(await f.preview("voucher",71),null);
  assert.equal(await f.preview("guarantee",2),null);
  assert.equal(f.docs.length,0);
});

test("only justified supplements can use the dedicated FT; compensation and refund never do",async t=>{
  const f=fixture(t);
  const entry={id:12,itemId:2,amount:1230,reference:"E1",reason:"service",recordedAt:paidAt+1};
  assert.ok(await f.confirm("guarantee",2));
  for(const kind of ["refund","compensation"]) {
    f.entries=[{...entry,kind}];
    assert.equal(await f.preview("supplement",12),null);
  }
  f.entries=[{...entry,kind:"supplement"}];
  const plan=await operationPlan(f.c,{...job,source_kind:"supplement",source_id:12});
  assert.deepEqual([plan.type,plan.total,plan.data.products[0].price,plan.data.payments],["FT",1230,10,undefined]);
  process.env.MOLONI_SUPPLEMENT_SERVICE="57:3:4:22:1:FT";
  assert.equal(await f.preview("supplement",12),null);
});

test("VFU needs a dedicated approved mapping; no second VAT at redemption",async t=>{
  const f=fixture(t);
  f.review.treatment="VFU";
  await assert.rejects(receiptPlan(f.c,job),/operationsReview/);
  assert.equal(await f.preview("voucher",71),null);
  f.card.balance=f.card.initial;
  f.movements.pop(); f.payments.pop();
  const plan=await operationPlan(f.c,{...job,source_kind:"voucher",source_id:71});
  assert.deepEqual([plan.type,plan.total,plan.data.payments[0].value],["FR",100000,1000]);
  delete process.env.MOLONI_VFU_SERVICE;
  assert.equal(await f.preview("voucher",71),null);
});

test("expiry only on an evidenced unreturned VFM balance; a lost response never duplicates a draft",async t=>{
  const f=fixture(t);
  assert.ok(await f.confirm("voucher",71));
  assert.equal(await f.preview("expiry",71),null);
  Object.assign(f.card,{expiresAt:paidAt+1000,expired:1,matured:1});
  const expiry=await f.confirm("expiry",71);
  assert.deepEqual([expiry.total,expiry.type,expiry.phase],[96000,"FT","pending"]);
  const writes=[];
  let doc;
  f.network.mock.mockImplementation(async (_,init)=>{
    const {query,variables}=JSON.parse(init.body);
    const result=(op,data,extra={})=>({ok:true,json:async()=>({data:{[op]:{data,...extra}}})});
    if (query.includes("userCompanies")) return result("me",{userCompanies:[{companyId:57}]});
    if (query.includes("company(")) return result("company",{companyId:57,name:"Fixture"});
    if (query.includes("documentSet(")) return result("documentSet",{companyId:57,documentSetId:8,visible:1,
      documentTypes:[{documentType:{apiCode:"invoice"},at:{state:"active"}}]});
    if (query.includes("customer(")) return result("customer",{customerId:9,isDefault:true,visible:1,vat:null,country:{iso3166_1:"PT"}});
    if (query.includes("product(")) return result("product",{productId:23,reference:"AK-S-VALIDADE-PT",type:2,visible:1,hasStock:false,
      taxes:[{tax:{taxId:1,value:23}}]});
    if (query.includes("invoices(")) return result("invoices",doc?[doc]:[],{options:{pagination:{count:doc?1:0}}});
    if (query.includes("invoice(")) return result("invoice",doc);
    if (query.includes("invoiceCreate(")) {
      writes.push("create");
      doc={...variables.data,companyId:57,documentId:51,totalValue:960};
      throw new Error("response lost");
    }
    if (query.includes("invoiceUpdate(")) {
      writes.push("close");
      return result("invoiceUpdate",{...doc,status:1,number:1,documentSetName:"TEST"});
    }
    assert.fail(query);
  });
  await processDueInvoices();
  assert.equal(f.docs[1].phase,"creating");
  await processDueInvoices();
  assert.equal(f.docs[1].phase,"finalizing");
  assert.equal(doc.payments,undefined);
  doc.totalValue=1000;
  await processDueInvoices();
  assert.equal(f.docs[1].last_error,"totalMismatch");
  assert.deepEqual(writes,["create"]);
  doc.totalValue=960;
  await processDueInvoices();
  assert.deepEqual(writes,["create","close"]);
  assert.equal(f.docs[1].document_number,"FT TEST/1");
});
