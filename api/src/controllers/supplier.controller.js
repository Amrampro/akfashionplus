import { created, fail, ok } from "../utils/apiResponse.js";
import * as Supplier from "../models/supplier.model.js";

const limits = {
  name: 190,
  country_code: 2,
  tax_number: 50,
  address: 255,
  city: 100,
  postal_code: 24,
  email: 190,
  phone: 50,
};

function parseFields(body) {
  const fields = {};
  for (const [key, max] of Object.entries(limits)) {
    const value = body?.[key] ?? "";
    if (typeof value !== "string" || value.trim().length > max) return null;
    fields[key] = value.trim() || null;
  }
  if (!fields.name || !/^[a-z]{2}$/i.test(fields.country_code ?? ""))
    return null;
  fields.country_code = fields.country_code.toUpperCase();
  if (fields.tax_number) {
    fields.tax_number = fields.tax_number.replace(/\s+/g, "").toUpperCase();
    if (fields.tax_number.length > limits.tax_number) return null;
  }
  if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email))
    return null;
  return fields;
}

export async function listSuppliers(_req, res) {
  return ok(res, await Supplier.listSuppliers());
}

export async function supplierInvoices(req, res) {
  const page = Number(req.query.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1)
    return fail(res, 422, "supplierInvalid");
  const history = await Supplier.supplierInvoices(req.params.id, page);
  return history ? ok(res, history) : fail(res, 404, "supplierMissing");
}

async function persist(req, res, changes) {
  try {
    const row = await Supplier.saveSupplier({
      id: req.params.id,
      userId: req.user.id,
      ip: req.ip,
      ...changes,
    });
    if (!row) return fail(res, 404, "supplierMissing");
    if (row.conflict) return fail(res, 409, row.conflict);
    return req.params.id ? ok(res, row) : created(res, row);
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY")
      return fail(res, 409, "supplierDuplicate");
    throw error;
  }
}

export function saveSupplier(req, res) {
  const fields = parseFields(req.body);
  if (!fields) return fail(res, 422, "supplierInvalid");
  return persist(req, res, { fields });
}

export function setArchived(req, res) {
  const archived = req.body?.archived;
  if (typeof archived !== "boolean") return fail(res, 422, "supplierInvalid");
  return persist(req, res, { archived });
}
