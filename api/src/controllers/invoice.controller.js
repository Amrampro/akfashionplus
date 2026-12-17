import { setTimeout as delay } from "node:timers/promises";
import { rateLimit } from "express-rate-limit";
import { query } from "../config/database.js";
import { issuedInvoice } from "../services/moloniInvoices.service.js";
import { findReceipt } from "../services/moloniReceipt.service.js";
import { moloniConfig, moloniRequest } from "../services/moloni.service.js";
import { fail, ok } from "../utils/apiResponse.js";
import {
  adminDocument,
  documentType,
  inspectDocument,
  purchaseAccess,
  recordActivity,
} from "../services/moloniAdmin.service.js";

export const limitInvoiceDownloads = rateLimit({
  windowMs: 60000,
  limit: 10,
  keyGenerator: (req) => String(req.user.id),
  handler: (_req, res) => fail(res, 429, "moloni.limited"),
});

async function fetchPdf(invoice, signal) {
  const doc = await findReceipt(invoice, signal);
  if (
    doc.status !== 1 ||
    doc.nullified !== false ||
    doc.totalValue !== invoice.total_eur ||
    "FR " + doc.documentSetName + "/" + doc.number !==
      invoice.document_number ||
    doc.companyId !== invoice.company_id ||
    doc.documentId !== invoice.document_id ||
    doc.ourReference !== invoice.reference
  )
    return;
  return generatePdf("invoiceReceipt", doc.companyId, doc.documentId, signal);
}

async function generatePdf(type, companyId, documentId, signal) {
  const generated = await moloniRequest(
    type + "GetPDF",
    `mutation PDFDocumentAK($companyId:Int!,$documentId:Int!){
       ${type}GetPDF(companyId:$companyId, documentId:$documentId)
     }`,
    { companyId, documentId },
    signal,
  );
  if (!generated.data) return;
  // PDF generation is asynchronous. Never persist or redirect to a tokenized URL.
  for (const ms of [0, 500, 1000, 2000, 3000]) {
    await delay(ms, undefined, { signal });
    const result = await moloniRequest(
      type + "GetPDFToken",
      `query PDFDocumentTokenAK($documentId:Int!){
        ${type}GetPDFToken(documentId:$documentId){errors {field msg} data {token path}}
      }`,
      { documentId },
      signal,
    );
    if (result.result === "rejected" || result.result === "unavailable")
      continue;
    const { token, path } = result.data ?? {};
    if (
      !token ||
      typeof path !== "string" ||
      !path.startsWith("/privateassets/") ||
      path.includes("..")
    )
      return;
    const url = new URL("https://mediaapi.moloni.org");
    url.pathname = path;
    url.searchParams.set("jwt", token);
    const response = await fetch(url, { signal, redirect: "error" });
    if (!response.ok) return;
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) return;
      chunks.push(chunk);
    }
    const pdf = Buffer.concat(chunks);
    if (pdf.subarray(0, 5).toString() === "%PDF-") return pdf;
    return;
  }
}

// Admin endpoints receive an AK identifier only. Never accept a remote ID or a media URL.
export async function administerDocument(req, res) {
  res.set("Cache-Control", "private, no-store");
  const { companyId, keyStatus } = moloniConfig();
  const id = Number(req.params.id),
    kind = req.params.kind;
  const type = documentType(kind);
  const pdf = req.method === "GET";
  if (!type || !Number.isSafeInteger(id) || id < 1)
    return fail(res, 422, "moloni.invalid");
  if (!companyId || keyStatus !== "configured")
    return fail(res, 409, "moloni.notConfigured");
  if ((pdf ? Number(req.query.companyId) : req.body?.companyId) !== companyId)
    return fail(res, 409, "moloni.mismatch");
  if (kind === "FF" && !(await purchaseAccess(req.user.role)))
    return fail(res, 403, "moloni.denied");
  const [state] = await query(
    "SELECT enabled FROM moloni_connections WHERE company_id=:companyId",
    { companyId },
  );
  if (!state?.enabled) return fail(res, 409, "moloni.paused");
  const local = await adminDocument(companyId, kind, id);
  if (!local?.remoteId || !["draft", "issued"].includes(local.phase))
    return fail(res, 404, "moloni.invoice.noPdf");
  const signal = AbortSignal.timeout(18000);
  let observed, buffer;
  try {
    observed = await inspectDocument(companyId, local, signal);
    if (pdf && observed.state === "issued") {
      buffer = await generatePdf(type, companyId, local.remoteId, signal);
      if (!buffer) observed.error = "invoice.noPdf";
    }
  } catch {
    observed = { error: signal.aborted ? "timeout" : "unavailable" };
  }
  await recordActivity({
    companyId,
    kind,
    id,
    remoteId: local.remoteId,
    actor: req.user.id,
    action: pdf ? "pdf" : "check",
    ...observed,
    error: observed.error || (pdf && !buffer ? "invoice.noPdf" : null),
  });
  if (observed.error) return fail(res, 502, "moloni." + observed.error);
  if (!pdf) return ok(res, observed);
  if (!buffer) return fail(res, 409, "moloni.invoice.noPdf");
  return res
    .attachment(kind + "-" + id + ".pdf")
    .type("application/pdf")
    .send(buffer);
}

export async function downloadInvoice(req, res) {
  res.set("Cache-Control", "private, no-store");
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId < 1)
    return fail(res, 404, "moloni.invoice.noPdf");
  const invoice = await issuedInvoice(
    orderId,
    req.user.role === "admin" ? null : req.user.id,
  );
  if (!invoice) return fail(res, 404, "moloni.invoice.noPdf");
  const [state] = await query(
    "SELECT enabled FROM moloni_connections WHERE company_id=:companyId",
    { companyId: invoice.company_id },
  );
  if (!state?.enabled || moloniConfig().keyStatus !== "configured")
    return fail(res, 503, "moloni.paused");
  try {
    const pdf = await fetchPdf(invoice, AbortSignal.timeout(18000));
    if (pdf)
      return res
        .attachment("FR-" + orderId + ".pdf")
        .type("application/pdf")
        .send(pdf);
  } catch {
    // Network errors may contain the one-time token.
  }
  return fail(res, 503, "moloni.invoice.noPdf");
}
