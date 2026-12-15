import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import ExcelJS from "exceljs";
import yazl from "yazl";
import PDFDocument from "pdfkit";
import { query } from "../config/database.js";
import { financeText } from "../utils/financeLocale.js";
import { writeAudit } from "./audit.service.js";

const company = "Alfredo kavula Fashion Plus Unip Lda";
const navy = "0B1845",
  gold = "D7A51B";
const metrics = [
  "sales",
  "rentals",
  "shipping",
  "discount",
  "refunds",
  "revenue",
  "sold",
  "returned",
  "knownCost",
  "margin",
  "rate",
  "expenses",
  "loss",
  "result",
  "purchases",
  "purchaseTax",
  "credits",
  "netPurchases",
  "expenseTax",
];
const metricKey = (key) => (key === "rate" ? "percent" : "finance." + key);
const csvTypes = [
  "monthly",
  "sales",
  "lots",
  "invoices",
  "items",
  "credits",
  "expenses",
  "movements",
];
export const exportFormats = ["pdf", "xlsx", "zip", ...csvTypes];
const documentTypes = {
  invoice: "purchase.invoice",
  payment: "purchase.proofPayment",
  credit_note: "purchase.credit_note",
  evidence: "expense.evidence",
};

function filePath(d) {
  const ext = {
    "application/pdf": "pdf",
    "image/jpeg": "jpg",
    "image/png": "png",
  }[d.mime_type];
  if (!ext || !d.bytes) return null;
  const folder = d.expense_id ? "expenses" : "invoices";
  return (
    folder +
    "/" +
    (d.expense_id ?? d.invoice_id) +
    "/" +
    d.document_type +
    "-" +
    d.id +
    "." +
    ext
  );
}

// One column definition per register, shared by Excel and CSV.
function registers(data, t, format) {
  const all = format === "xlsx" || format === "zip";
  const sheets = [];
  const add = (id, name, keys, rows) => {
    if (!all && id !== format) return;
    sheets.push({
      id,
      name: t(name),
      keys,
      headers: keys.map(t),
      rows: rows(),
    });
  };
  const translated = (domain, key) => (key ? t(domain + "." + key) : null);
  add(
    "monthly",
    "monthly",
    [
      "finance.period",
      ...metrics.map(metricKey),
      "unknowns",
      "finance.unavailable",
    ],
    () =>
      data.months.map((m) => [
        m.month,
        ...metrics.map((k) => m[k]),
        m.unknown,
        m.result === null ? t("finance.unavailable") : null,
      ]),
  );
  add(
    "sales",
    "rows",
    [
      "date",
      "finance.order",
      "type",
      "SKU",
      "finance.product",
      "purchase.qty",
      "finance.days",
      "finance.unitPrice",
      "finance.gross",
      "finance.shipping",
      "finance.discount",
      "finance.refunds",
      "finance.net",
      "finance.returned",
      "finance.monthlyCost",
      "finance.margin",
      "unknowns",
    ],
    () =>
      data.sales.map((s) => [
        s.day,
        s.order,
        t("finance." + s.type),
        s.sku,
        s.name,
        s.quantity,
        s.days,
        s.unitPrice,
        s.gross,
        s.shipping,
        s.discount,
        s.refunds,
        s.net,
        s.returned,
        s.type === "rental" ? null : s.cost,
        s.margin,
        s.unknown,
      ]),
  );
  add(
    "lots",
    "trace",
    [
      "date",
      "finance.order",
      "SKU",
      "finance.product",
      "finance.lot",
      "invoiceId",
      "purchase.number",
      "purchase.supplier",
      "purchase.qty",
      "finance.returned",
      "purchase.cost",
    ],
    () =>
      data.sales.flatMap((s) =>
        s.lots.map((l) => [
          s.day,
          s.order,
          s.sku,
          s.name,
          l.id,
          l.invoiceId,
          l.invoice,
          l.supplier,
          l.quantity,
          l.returned,
          l.unitCost,
        ]),
      ),
  );
  add(
    "invoices",
    "finance.invoices",
    [
      "date",
      "invoiceId",
      "purchase.number",
      "purchase.supplier",
      "taxNo",
      "purchase.payment",
      "purchase.method",
      "subtotal",
      "purchase.discount",
      "purchase.shipping",
      "expense.amount",
      "finance.tax",
      "total",
    ],
    () =>
      data.invoices.map((i) => [
        i.day,
        i.id,
        i.invoice_number,
        i.supplier_name,
        i.supplier_tax_number,
        t(i.payment_status),
        translated("purchase", i.payment_method),
        i.subtotal_eur,
        i.discount_eur,
        i.shipping_eur,
        i.net,
        i.tax_eur,
        i.total_eur,
      ]),
  );
  add(
    "items",
    "purchase.items",
    [
      "date",
      "invoiceId",
      "purchase.number",
      "purchase.supplier",
      "SKU",
      "finance.product",
      "purchase.qty",
      "purchase.price",
      "taxRate",
      "finance.tax",
      "finance.lot",
      "purchase.cost",
    ],
    () =>
      data.items.map((i) => [
        i.day,
        i.id,
        i.invoice_number,
        i.supplier_name,
        i.sku,
        i.product_name,
        i.quantity,
        i.unit_price_eur,
        i.tax_rate,
        i.tax_eur,
        i.lot,
        i.unit_cost_eur,
      ]),
  );
  add(
    "credits",
    "supplierCredits",
    [
      "date",
      "creditId",
      "invoiceId",
      "purchase.number",
      "purchase.supplier",
      "taxNo",
      "purchase.reason",
      "purchase.credit",
    ],
    () =>
      data.credits.map((i) => [
        i.day,
        i.id,
        i.invoice_id,
        i.invoice_number,
        i.supplier_name,
        i.supplier_tax_number,
        i.reason,
        i.credit_eur,
      ]),
  );
  add(
    "expenses",
    "expenseList",
    [
      "date",
      "expenseId",
      "reference",
      "expense.category",
      "expense.description",
      "purchase.supplier",
      "taxNo",
      "purchase.method",
      "expense.amount",
      "finance.tax",
      "total",
    ],
    () =>
      data.expenses.map((e) => [
        e.day,
        e.id,
        e.reference,
        translated("expense", e.category),
        e.description,
        e.supplier_name,
        e.supplier_tax_number,
        translated("purchase", e.payment_method),
        e.amount_excl_tax_eur,
        e.tax_eur,
        e.total_eur,
      ]),
  );
  add(
    "movements",
    "movements",
    [
      "date",
      "ID",
      "reference",
      "creditId",
      "SKU",
      "activity.type",
      "activity.before",
      "activity.delta",
      "activity.after",
      "purchase.reason",
    ],
    () =>
      data.movements.map((m) => [
        m.day,
        m.id,
        m.reference,
        m.credit_id,
        m.sku,
        translated("activity", m.movement_type),
        m.quantity_before,
        m.quantity_change,
        m.quantity_after,
        translated("activity", m.reason),
      ]),
  );
  add(
    "documents",
    "documents",
    [
      "invoiceId",
      "creditId",
      "expenseId",
      "reference",
      "type",
      "name",
      "path",
      "fileSize",
      "hash",
    ],
    () =>
      data.documents.map((d) => [
        d.invoice_id,
        d.credit_id,
        d.expense_id,
        d.reference,
        t(documentTypes[d.document_type]),
        d.original_name,
        filePath(d),
        d.bytes,
        d.sha256,
      ]),
  );
  return sheets;
}

function csv({ headers, rows }, language) {
  const separator = language === "en" ? "," : ";";
  const cell = (value) => {
    if (value == null) return "";
    if (typeof value === "number")
      return language === "en"
        ? String(value)
        : String(value).replace(".", ",");
    // Spreadsheet apps may execute quoted strings beginning with formula markers.
    const text = String(value);
    const prefix = /^[\s\u0000-\u001f]*[=+@-]|^[\t\r\n]/.test(text) ? "'" : "";
    return '"' + prefix + text.replaceAll('"', '""') + '"';
  };
  return Buffer.from(
    "\ufeff" +
      [headers, ...rows]
        .map((row) => row.map(cell).join(separator))
        .join("\r\n") +
      "\r\n",
  );
}

const moneyFormat = '#,##0.00 "€";[Red](#,##0.00 "€");0.00 "€"';
const integers = new Set([
  "ID",
  "invoiceId",
  "creditId",
  "expenseId",
  "fileSize",
  "finance.lot",
  "finance.sold",
  "finance.returned",
  "finance.days",
  "unknowns",
  "purchase.qty",
  "activity.before",
  "activity.delta",
  "activity.after",
]);
function numberFormat(key) {
  if (integers.has(key)) return "0";
  if (key === "percent" || key === "taxRate") return '0.00"%"';
  if (key === "purchase.cost" || key === "purchase.price")
    return '#,##0.00## "€"';
  return moneyFormat;
}
function paint(row, color = navy) {
  row.height = 24;
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF" + color },
    };
    cell.alignment = { vertical: "middle", indent: 1 };
  });
}

async function spreadsheet(data, sheets, t) {
  const book = new ExcelJS.Workbook();
  book.creator = company;
  const cover = book.addWorksheet(t("finance.summary"));
  cover.columns = [{ width: 55 }, { width: 30 }];
  const merged = (text, height = 28) => {
    const row = cover.addRow([text]);
    cover.mergeCells(row.number, 1, row.number, 2);
    row.height = height;
    row.getCell(1).alignment = {
      vertical: "middle",
      wrapText: true,
      indent: 1,
    };
    return row;
  };
  paint(merged(company));
  paint(
    cover.addRow([t("title") + " · EUR", data.from + " / " + data.to]),
    "815C08",
  );
  if (data.totals.result === null)
    merged(t("warning"), 36).font = { bold: true, color: { argb: "FF962D2B" } };
  for (const key of metrics) {
    const row = cover.addRow([t(metricKey(key)), data.totals[key]]);
    row.height = 20;
    row.getCell(2).numFmt = numberFormat(metricKey(key));
    if (["revenue", "margin", "result"].includes(key)) paint(row);
  }
  cover.addRow([t("unknowns"), data.totals.unknown]);
  merged(t("finance.basis"), 62);
  merged(t("sources"), 38);
  for (const sheet of sheets) {
    const ws = book.addWorksheet(sheet.name, {
      views: [{ state: "frozen", ySplit: 1 }],
      pageSetup: {
        orientation: "landscape",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
      },
    });
    paint(ws.addRow(sheet.headers));
    ws.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: sheet.rows.length + 1, column: sheet.headers.length },
    };
    const widths = sheet.headers.map((s) => Math.max(18, s.length + 7));
    for (const values of sheet.rows) {
      const row = ws.addRow(values);
      row.eachCell((cell, n) => {
        const value = cell.value;
        if (typeof value === "number")
          cell.numFmt = numberFormat(sheet.keys[n - 1]);
        else if (typeof value === "string") {
          widths[n - 1] = Math.max(
            widths[n - 1],
            Math.min(value.length + 3, 64),
          );
          if (value.length > 60) cell.alignment = { wrapText: true };
        }
        if (row.number % 2 === 0)
          cell.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: { argb: "FFF2F5FB" },
          };
      });
    }
    widths.forEach((width, i) => {
      ws.getColumn(i + 1).width = width;
    });
  }
  return book.xlsx.writeBuffer();
}

function summaryPdf(data, t, language) {
  const locale = { pt: "pt-PT", en: "en-GB", fr: "fr-FR" }[language];
  const number = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const amount = (key, r) =>
    r[key] === null
      ? "–"
      : ["sold", "returned"].includes(key)
        ? String(r[key])
        : number.format(r[key]) + (key === "rate" ? " %" : " €");
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      layout: "landscape",
      margin: 0,
      info: { Title: t("title"), Author: company },
    });
    const parts = [];
    doc
      .on("data", (part) => parts.push(part))
      .on("error", reject)
      .on("end", () => resolve(Buffer.concat(parts)));
    const box = (x, y, w, h, color) => doc.rect(x, y, w, h).fill("#" + color);
    function text(
      value,
      x,
      y,
      width,
      size = 9,
      bold = false,
      color = navy,
      align = "left",
    ) {
      const label = value.replace(/[\u202f\u00a0]/g, " ");
      doc
        .fillColor("#" + color)
        .font(bold ? "Helvetica-Bold" : "Helvetica")
        .fontSize(size);
      if (doc.widthOfString(label) > width)
        doc.fontSize((size * width) / doc.widthOfString(label));
      doc.text(label, x, y, { width: width + 0.3, lineBreak: false, align });
    }
    box(0, 0, 842, 70, navy);
    box(0, 70, 842, 3, gold);
    text(company, 28, 12, 510, 12, true, "FFD36B");
    text(t("title") + "  /  EUR", 28, 32, 510, 21, true, "FFFFFF");
    text(
      data.from + "   /   " + data.to,
      548,
      30,
      265,
      14,
      true,
      "FFFFFF",
      "right",
    );
    const b = data.totals;
    const groups = [
      ["sales", "rentals", "shipping", "discount", "refunds", "revenue"],
      ["knownCost", "margin", "rate", "expenses", "loss", "result"],
      [
        "purchases",
        "purchaseTax",
        "credits",
        "netPurchases",
        "sold",
        "returned",
      ],
    ];
    groups.forEach((keys, i) => {
      const x = 28 + i * 266;
      keys.forEach((key, j) => {
        const y = 86 + j * 22;
        const emphasis = [
          "revenue",
          "margin",
          "result",
          "netPurchases",
        ].includes(key);
        box(x, y, 254, 21, emphasis ? "FBEBC4" : j % 2 ? "F1F4F9" : "FAFAFC");
        text(t(metricKey(key)), x + 7, y + 6, 133, 9, emphasis);
        text(
          amount(key, b),
          x + 144,
          y + 6,
          103,
          10,
          true,
          b[key] < 0 ? "952B26" : navy,
          "right",
        );
      });
    });
    const incomplete = b.result === null;
    text(
      t("unknowns") +
        ": " +
        b.unknown +
        "    |    " +
        t("finance.expenseTax") +
        ": " +
        amount("expenseTax", b),
      28,
      228,
      360,
      9,
      true,
    );
    if (incomplete || data.months.some((m) => m.result === null))
      text(t("warning"), 395, 228, 418, 9, true, "952B26", "right");
    const columns = [
      "revenue",
      "knownCost",
      "margin",
      "expenses",
      "loss",
      "result",
    ];
    box(28, 251, 786, 21, navy);
    text(t("finance.period"), 36, 257, 80, 9, true, "FFFFFF");
    columns.forEach((k, i) =>
      text(
        t(metricKey(k)),
        122 + 115 * i,
        257,
        109,
        9,
        true,
        "FFFFFF",
        "right",
      ),
    );
    data.months.forEach((row, n) => {
      const y = 272 + n * 17;
      if (n % 2 === 0) box(28, y, 786, 17, "F1F4F9");
      text(row.month, 36, y + 4, 80, 9, true);
      columns.forEach((k, i) =>
        text(
          amount(k, row),
          122 + i * 115,
          y + 4,
          109,
          9,
          k === "result",
          row[k] < 0 ? "952B26" : navy,
          "right",
        ),
      );
    });
    doc
      .fillColor("#49516A")
      .font("Helvetica")
      .fontSize(9)
      .text(t("finance.basis"), 28, 507, { width: 786, lineGap: 3 });
    box(28, 550, 786, 1, gold);
    text(
      "AK Fashion Plus   |   support@akfashionplus.com",
      28,
      561,
      430,
      9,
      true,
    );
    text(
      t("title") + "   /   " + data.from + "   /   " + data.to,
      465,
      561,
      349,
      9,
      false,
      navy,
      "right",
    );
    doc.end();
  });
}

async function archive(res, data, title, book, pdf, sheets, language) {
  const zip = new yazl.ZipFile();
  zip.on("error", (err) => zip.outputStream.destroy(err));
  zip.addBuffer(book, title + ".xlsx", { compress: false });
  zip.addBuffer(pdf, title + ".pdf");
  for (const sheet of sheets)
    zip.addBuffer(csv(sheet, language), "csv/" + sheet.id + ".csv");
  // One original at a time: never materialize a month of invoice blobs in RAM.
  for (const d of data.documents) {
    zip.addReadStreamLazy(
      filePath(d),
      { size: d.bytes, compress: false },
      (done) => {
        if (res.destroyed) return done(new Error("Download interrupted"));
        query(
          "SELECT content FROM commercial_document_files WHERE document_id=:id",
          { id: d.id },
        )
          .then(([row]) => {
            if (
              !row ||
              createHash("sha256").update(row.content).digest("hex") !==
                d.sha256
            )
              throw new Error("Document integrity check failed");
            return Readable.from([row.content]);
          })
          .then((stream) => done(null, stream), done);
      },
    );
  }
  const sent = pipeline(zip.outputStream, res);
  zip.end();
  await sent;
}

export async function sendFinanceExport(req, res, data, format, language) {
  const t = financeText(language);
  const isCsv = csvTypes.includes(format);
  const name =
    "AK-" +
    (isCsv ? format : "finance") +
    "-" +
    data.from +
    "-" +
    data.to +
    "-" +
    language;
  if (format === "zip") {
    if (data.documents.some((d) => !filePath(d)))
      throw Object.assign(new Error("finance.missingFile"), { status: 409 });
    if (data.documents.reduce((n, d) => n + d.bytes, 0) > 200 * 1024 * 1024)
      throw Object.assign(new Error("finance.tooLarge"), { status: 413 });
  }
  const sheets = format === "pdf" ? [] : registers(data, t, format);
  const pdf =
    format === "pdf" || format === "zip"
      ? await summaryPdf(data, t, language)
      : null;
  const book =
    format === "xlsx" || format === "zip"
      ? await spreadsheet(data, sheets, t)
      : null;
  await writeAudit({
    userId: req.user.id,
    ip: req.ip,
    action: "finance.export",
    entityType: "finance",
    newData: {
      from: data.from,
      to: data.to,
      format,
      language,
      documents: format === "zip" ? data.documents.length : 0,
    },
  });
  res.set("X-Content-Type-Options", "nosniff");
  res.attachment(name + "." + (isCsv ? "csv" : format));
  if (format === "zip")
    return archive(res, data, name, book, pdf, sheets, language);
  return res.send(isCsv ? csv(sheets[0], language) : (book ?? pdf));
}
