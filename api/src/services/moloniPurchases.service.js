import { createHash, createHmac } from "node:crypto";
import { db } from "../config/database.js";
import { calculate } from "./purchase.service.js";
import { moloniRequest, readMoloniFiscalData } from "./moloni.service.js";
import { fiscalCatalog } from "./moloniFiscal.service.js";
import { withMoloniConnection } from "./moloniEntities.service.js";

const writable = () => process.env.MOLONI_PURCHASE_WRITES_ENABLED === "true";
const cents = (n) => Math.round(n * 100);
function ensure(condition, result = "purchase.conflict") {
  if (!condition)
    throw Object.assign(new Error(result), { moloniResult: result });
}

const joins = `FROM purchase_invoices i
  JOIN suppliers s ON s.id=i.supplier_id
  LEFT JOIN moloni_purchase_links l ON l.company_id=? AND l.invoice_id=i.id
  LEFT JOIN moloni_entity_links e ON e.company_id=? AND e.kind='supplier' AND e.local_id=s.id`;
const returned =
  "EXISTS (SELECT 1 FROM purchase_returns r WHERE r.invoice_id=i.id)";

export async function listPurchases(companyId, search, page, target = null) {
  const [rows] = await db.execute(
    `SELECT i.id, i.invoice_number AS number, i.supplier_name AS supplier,
      DATE_FORMAT(i.invoice_date,'%Y-%m-%d') AS date, i.total_eur AS total,
      (EXISTS (SELECT 1 FROM purchase_invoice_items p WHERE p.invoice_id=i.id AND p.tax_rate=0)
        OR (i.shipping_eur>0 AND i.tax_eur=(SELECT SUM(p.tax_eur) FROM purchase_invoice_items p WHERE p.invoice_id=i.id))) AS needsExemption,
      l.document_id AS documentId, l.document_set_id AS seriesId,
      DATE_FORMAT(l.expiration_date,'%Y-%m-%d') AS expirationDate, l.exemption_code AS exemption,
      CASE WHEN i.status<>'received' OR ${returned} THEN 'returned'
        WHEN l.document_id IS NOT NULL THEN 'sent'
        WHEN l.invoice_id IS NOT NULL THEN 'pending'
        WHEN e.remote_id IS NULL OR s.archived_at IS NOT NULL THEN 'supplier'
        WHEN EXISTS (SELECT 1 FROM purchase_invoice_items p
          LEFT JOIN moloni_entity_links v ON v.company_id=? AND v.kind='variant' AND v.local_id=p.product_variant_id
          WHERE p.invoice_id=i.id AND v.remote_id IS NULL) THEN 'variants'
        ELSE 'ready' END AS state
      ${joins}
      WHERE (i.status='received' OR l.invoice_id IS NOT NULL)
        AND (? IS NULL OR i.id=?)
        AND (?='' OR LOCATE(?,i.invoice_number) OR LOCATE(?,i.supplier_name))
      ORDER BY i.invoice_date DESC,i.id DESC LIMIT 13 OFFSET ${(page - 1) * 12}`,
    [companyId, companyId, companyId, target, target, search, search, search],
  );
  return {
    companyId,
    writeEnabled: writable(),
    items: rows.slice(0, 12),
    more: rows.length > 12,
  };
}

async function source(connection, companyId, id) {
  const [[invoice]] = await connection.execute(
    `SELECT i.*, DATE_FORMAT(i.invoice_date,'%Y-%m-%d') AS dateOnly, s.country_code,
       e.remote_id AS remoteId,l.document_id,l.request_hash
       ${joins} WHERE i.id=? AND i.status='received' AND NOT ${returned}
       AND s.archived_at IS NULL AND s.name=i.supplier_name AND s.tax_number <=> i.supplier_tax_number`,
    [companyId, companyId, id],
  );
  ensure(invoice && !invoice.document_id, "fiscal.stale");
  ensure(invoice.remoteId, "purchase.supplier");
  const [items] = await connection.execute(
    `SELECT p.*,v.remote_id AS remoteId FROM purchase_invoice_items p
      LEFT JOIN moloni_entity_links v ON v.company_id=? AND v.kind='variant' AND v.local_id=p.product_variant_id
      WHERE p.invoice_id=? ORDER BY p.line_number`,
    [companyId, id],
  );
  ensure(items.length && items.every((i) => i.remoteId), "purchase.variants");
  return { invoice, items };
}

function prepare({ invoice: i, items }, input, catalog) {
  const { seriesId, expirationDate, exemption } = input;
  ensure(expirationDate >= i.dateOnly, "purchase.date");
  const shippingTax =
    cents(i.tax_eur) - items.reduce((s, item) => s + cents(item.tax_eur), 0);
  let calculation;
  try {
    calculation = calculate({
      ...i,
      invoice_date: i.dateOnly,
      items,
      shipping_tax_eur: shippingTax / 100,
    });
  } catch {
    ensure(false, "purchase.amount");
  }
  const { header, items: lines } = calculation;
  ensure(
    header.subtotal_eur === i.subtotal_eur &&
      header.tax_eur === i.tax_eur &&
      cents(i.total_eur) ===
        cents(i.subtotal_eur) -
          cents(i.discount_eur) +
          cents(i.shipping_eur) +
          cents(i.tax_eur),
    "purchase.amount",
  );
  function tax(rate) {
    if (rate === 0) {
      ensure(
        catalog.exemptions.some((t) => t.code === exemption),
        "purchase.exempt",
      );
      return { taxes: [], exemptionReason: exemption };
    }
    const matches = catalog.vat.filter((t) => t.value === rate);
    ensure(matches.length === 1, "purchase.rate");
    return {
      taxes: [
        { taxId: matches[0].id, value: rate, ordering: 1, cumulative: false },
      ],
    };
  }
  const products = items.map((item, k) => {
    const line = lines[k];
    ensure(line.tax === cents(item.tax_eur), "purchase.amount");
    // Match the exact discount allocated to this line by AK, not a second global discount.
    const discount = line.base
      ? Number(((100 * (line.base - line.net)) / line.base).toFixed(6))
      : 0;
    ensure(
      Math.round(line.base * (1 - discount / 100)) === line.net,
      "purchase.amount",
    );
    return {
      productId: item.remoteId,
      ordering: k + 1,
      name: item.product_name,
      qty: item.quantity,
      price: item.unit_price_eur,
      discount,
      movedStock: false,
      ...tax(item.tax_rate),
    };
  });
  if (i.shipping_eur > 0) {
    const productId = Number(process.env.MOLONI_PURCHASE_SHIPPING_PRODUCT_ID);
    ensure(
      Number.isInteger(productId) &&
        productId > 0 &&
        productId <= 2147483647 &&
        !items.some((item) => item.remoteId === productId),
      "purchase.shipping",
    );
    // AK records shipping tax in cents, not its rate. Never guess between matching rates.
    const rates = [0, ...catalog.vat.map((v) => v.value)].filter(
      (rate) =>
        Math.round((cents(i.shipping_eur) * cents(rate)) / 10000) ===
        shippingTax,
    );
    ensure(rates.length === 1, "purchase.rate");
    products.push({
      productId,
      ordering: items.length + 1,
      name: "Portes",
      qty: 1,
      price: i.shipping_eur,
      discount: 0,
      movedStock: false,
      ...tax(rates[0]),
    });
  }
  ensure(
    !exemption || products.some((p) => p.exemptionReason),
    "purchase.exempt",
  );
  return {
    supplierId: i.remoteId,
    documentSetId: seriesId,
    ourReference: "AK-P-" + i.id,
    yourReference: i.invoice_number,
    date: i.dateOnly + "T12:00:00.000Z",
    expirationDate,
    status: 0,
    products,
  };
}

async function request(op, query, variables, signal) {
  const result = await moloniRequest(op, query, variables, signal);
  ensure(!result.result, result.result);
  return result;
}

async function checkLinks(companyId, { invoice: i, items }, data, signal) {
  const { data: s } = await request(
    "supplier",
    `query PurchaseSupplierAK($id:Int!,$supplier:Int!){
    supplier(companyId:$id,supplierId:$supplier){errors{field msg} data{supplierId visible number name vat country{iso3166_1}}}
  }`,
    { id: companyId, supplier: i.remoteId },
    signal,
  );
  ensure(
    s.supplierId === i.remoteId &&
      s.visible === 1 &&
      s.number === "AK-S-" + i.supplier_id &&
      s.name === i.supplier_name &&
      (s.vat || null) === i.supplier_tax_number &&
      s.country?.iso3166_1 === i.country_code,
    "purchase.supplier",
  );
  const references = new Map(
    items.map((item) => [item.remoteId, "AK-V-" + item.product_variant_id]),
  );
  const ids = [...new Set(data.products.map((p) => p.productId))];
  for (let k = 0; k < ids.length; k += 5) {
    await Promise.all(
      ids.slice(k, k + 5).map(async (product) => {
        const { data: p } = await request(
          "product",
          `query PurchaseProductAK($id:Int!,$product:Int!){
        product(companyId:$id,productId:$product){errors{field msg} data{productId reference visible type hasStock}}
      }`,
          { id: companyId, product },
          signal,
        );
        ensure(
          p.productId === product &&
            p.visible === 1 &&
            p.hasStock === false &&
            (references.has(product)
              ? p.reference === references.get(product)
              : p.type === 2),
          "purchase.stock",
        );
      }),
    );
  }
}

const fields = `documentId companyId documentSetId ourReference yourReference date expirationDate status nullified
  supplier { supplierId } totalValue taxesValue
  products { productId ordering qty price discount exemptionReason movedStock taxes{taxId value} }`;

async function findDocument(companyId, data, signal) {
  // Search may also match a substring. Only exact references identify a document.
  const search = async (field, filter) => {
    const value = data[field];
    const { data: rows, pagination } = await request(
      "supplierInvoices",
      `query PurchaseSearchAK($id:Int!,$options:SupplierInvoiceOptions!){
      supplierInvoices(companyId:$id,options:$options){
        errors{field msg} data{documentId ourReference yourReference} options{pagination{count page}}
      }}`,
      {
        id: companyId,
        options: {
          search: { field, value },
          filter,
          pagination: { page: 1, qty: 50 },
        },
      },
      signal,
    );
    ensure(Array.isArray(rows) && rows.length === pagination?.count);
    const matches = rows.filter(
      (d) => d[field]?.trim().toUpperCase() === value.trim().toUpperCase(),
    );
    ensure(matches.length <= 1);
    return matches[0];
  };
  const own = await search("ourReference");
  const other = await search("yourReference", [
    { field: "supplierId", comparison: "eq", value: String(data.supplierId) },
  ]);
  if (!own && !other) return null;
  ensure(own?.documentId > 0 && own.documentId === other?.documentId);
  const found = await request(
    "supplierInvoice",
    `query PurchaseDraftAK($id:Int!,$documentId:Int!){
      supplierInvoice(companyId:$id,documentId:$documentId){
        errors{field msg} data{${fields}}
      }}`,
    { id: companyId, documentId: own.documentId },
    signal,
  );
  ensure(found.data.documentId === own.documentId);
  return found.data;
}

function verify(doc, companyId, data, invoice) {
  ensure(
    doc?.documentId > 0 &&
      doc.companyId === companyId &&
      doc.status === 0 &&
      doc.nullified === false &&
      doc.documentSetId === data.documentSetId &&
      doc.supplier?.supplierId === data.supplierId &&
      doc.ourReference === data.ourReference &&
      doc.yourReference === data.yourReference &&
      doc.date?.slice(0, 10) === invoice.dateOnly &&
      doc.expirationDate === data.expirationDate &&
      doc.totalValue === invoice.total_eur &&
      doc.taxesValue === invoice.tax_eur &&
      doc.products?.length === data.products.length,
  );
  for (const item of data.products) {
    const p = doc.products.find((line) => line.ordering === item.ordering);
    ensure(
      p?.productId === item.productId &&
        p.qty === item.qty &&
        p.price === item.price &&
        p.discount === item.discount &&
        p.movedStock === false &&
        (p.exemptionReason || null) === (item.exemptionReason || null) &&
        (item.taxes.length
          ? p.taxes?.length === 1 &&
            p.taxes[0].taxId === item.taxes[0].taxId &&
            p.taxes[0].value === item.taxes[0].value
          : !p.taxes?.length),
    );
  }
}

export function purchaseOperation(companyId, actor, input, operation) {
  const write = operation === "sync";
  return withMoloniConnection(companyId, write, async (connection, signal) => {
    ensure(!write || writable(), "sync.readOnly");
    const fiscal = await readMoloniFiscalData();
    if (fiscal.result) return fiscal;
    ensure(fiscal.data.companyId === companyId, "mismatch");
    const catalog = fiscalCatalog(fiscal.data);
    ensure(catalog, "unavailable");
    const series = fiscal.data.sets
      .filter(
        (s) =>
          s.visible === 1 &&
          s.documentTypes.some(
            (d) => d.documentType.apiCode === "supplierInvoice",
          ),
      )
      .map((s) => ({ id: s.documentSetId, name: s.name }));
    ensure(series.length, "purchase.seriesMissing");
    if (operation === "options")
      return { data: { series, exemptions: catalog.exemptions } };
    const { id, seriesId, expirationDate, exemption } = input;
    ensure(
      series.some((s) => s.id === seriesId),
      "purchase.seriesMissing",
    );
    const local = await source(connection, companyId, id);
    const { invoice } = local;
    const data = prepare(local, input, catalog);
    const hash = createHash("sha256")
      .update(
        JSON.stringify([
          companyId,
          data,
          invoice.supplier_name,
          invoice.supplier_tax_number,
          invoice.total_eur,
          invoice.tax_eur,
        ]),
      )
      .digest("hex");
    const pending = !!invoice.request_hash;
    ensure(!pending || invoice.request_hash === hash, "fiscal.stale");
    await checkLinks(companyId, local, data, signal);
    let doc = await findDocument(companyId, data, signal);
    if (pending && !doc) return { result: "purchase.uncertain" };
    ensure(pending === !!doc);
    if (doc) verify(doc, companyId, data, invoice);
    const signature = createHmac("sha256", process.env.JWT_SECRET)
      .update(
        JSON.stringify(["moloni-purchase", actor, id, hash, doc?.documentId]),
      )
      .digest("hex");
    if (!write)
      return {
        data: {
          signature,
          reference: data.ourReference,
          recover: pending,
          supplier: invoice.supplier_name,
          number: invoice.invoice_number,
          total: invoice.total_eur,
          tax: invoice.tax_eur,
          discount: invoice.discount_eur,
          lines: data.products.map((p) => ({
            name: p.name,
            quantity: p.qty,
            price: p.price,
            rate: p.taxes[0]?.value ?? 0,
          })),
        },
      };
    ensure(input.signature === signature, "fiscal.stale");
    const [[state]] = await connection.execute(
      "SELECT enabled FROM moloni_connections WHERE company_id=?",
      [companyId],
    );
    ensure(writable() && state?.enabled, "paused");
    if (!pending) {
      // Autocommit BEFORE the network call. Ambiguous responses are read-only retries.
      const [reserved] = await connection.execute(
        `INSERT INTO moloni_purchase_links
        (company_id,invoice_id,document_set_id,expiration_date,exemption_code,request_hash,requested_by)
         SELECT ?,i.id,?,?,?,?,? FROM purchase_invoices i JOIN suppliers s ON s.id=i.supplier_id
         WHERE i.id=? AND i.status='received' AND NOT ${returned} AND s.archived_at IS NULL
           AND s.name=i.supplier_name AND s.tax_number <=> i.supplier_tax_number`,
        [
          companyId,
          seriesId,
          expirationDate,
          exemption || null,
          hash,
          actor,
          id,
        ],
      );
      ensure(reserved.affectedRows === 1, "fiscal.stale");
      try {
        const created = await request(
          "supplierInvoiceCreate",
          `mutation DraftPurchaseAK($id:Int!,$data:SupplierInvoiceInsert!){
          supplierInvoiceCreate(companyId:$id,data:$data){errors{field msg} data{${fields}}}
        }`,
          { id: companyId, data },
          signal,
        );
        doc = created.data;
      } catch {
        return { result: "purchase.uncertain" };
      }
      verify(doc, companyId, data, invoice);
    }
    const [linked] = await connection.execute(
      `UPDATE moloni_purchase_links SET document_id=?,synced_at=NOW()
       WHERE company_id=? AND invoice_id=? AND document_id IS NULL AND request_hash=?`,
      [doc.documentId, companyId, id, hash],
    );
    ensure(linked.affectedRows === 1);
    return { data: { documentId: doc.documentId } };
  });
}
