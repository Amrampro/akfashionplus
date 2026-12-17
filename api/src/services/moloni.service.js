// Operations are defined on the server. Never accept a URL or query from the browser.
const membershipQuery = `query TestAccesAK {
  me { errors { field msg } data { userCompanies { companyId } } }
}`;
const companyQuery = `query SocieteAK($id: Int!) {
  company(companyId: $id) { errors { field msg } data { companyId name slug } }
}`;
const fiscalCompanyQuery = `query FiscalCompanyAK($id: Int!) {
  company(companyId: $id) {
    errors { field msg }
    data {
      companyId name
      fiscalZone {
        fiscalZone
        fiscalZoneFinanceTypes { id isVAT }
        exemption { reasons(includeLegacy: false) { code name legacy } }
      }
    }
  }
}`;
const fiscalLists = {
  documentSets: `documentSetId companyId name visible
    documentTypes { documentType { apiCode } at { state } }`,
  paymentMethods: "paymentMethodId name visible",
  taxes:
    "taxId name value fiscalZone fiscalZoneFinanceType visible exemptionReason",
};
const companyLists = {
  ...fiscalLists,
  productCategories: "productCategoryId name visible",
  measurementUnits: "measurementUnitId name visible",
};

export function moloniConfig() {
  const rawId = process.env.MOLONI_COMPANY_ID?.trim() || "";
  const companyId =
    /^[1-9]\d{0,9}$/.test(rawId) && Number(rawId) <= 2147483647
      ? Number(rawId)
      : null;
  const key = process.env.MOLONI_API_KEY?.trim() || "";
  const keyStatus = !key
    ? "missing"
    : /^apik:[^\s:]+:[^\s:]+$/.test(key)
      ? "configured"
      : "invalid";
  return { companyId, keyStatus };
}

export function issueApproved(companyId, revision) {
  return (
    !!companyId &&
    revision > 0 &&
    process.env.MOLONI_ISSUE_APPROVAL === companyId + ":" + revision
  );
}

function failure(status) {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 429) return "limited";
  return "unavailable";
}

export async function moloniRequest(operation, query, variables, signal) {
  const response = await fetch("https://api.molonion.pt/v1", {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + process.env.MOLONI_API_KEY.trim(),
    },
    body: JSON.stringify({ query, variables }),
    signal,
  });
  if (!response.ok) return { result: failure(response.status) };
  const body = await response.json();
  // Moloni can reject access inside a successful HTTP response.
  if (body?.status >= 400) return { result: failure(Number(body.status)) };
  const payload = body?.data?.[operation];
  if (
    [
      "invoiceReceiptGetPDF",
      "supplierInvoiceGetPDF",
      "creditNoteGetPDF",
    ].includes(operation) &&
    payload === true &&
    !body.errors?.length
  )
    return { data: true };
  if (body?.errors?.length || payload?.errors?.length) {
    const errors = [...(body.errors || []), ...(payload?.errors || [])];
    if (
      errors.some((e) =>
        /must be logged in|unauthorized/i.test(e.msg || e.message),
      )
    )
      return { result: "unauthorized" };
    return { result: "rejected" };
  }
  if (!payload?.data) return { result: "unavailable" };
  return { data: payload.data, pagination: payload.options?.pagination };
}

export async function checkCompany(signal, withFiscalZone) {
  const { companyId, keyStatus } = moloniConfig();
  if (!companyId || keyStatus !== "configured")
    return { result: "notConfigured" };
  const account = await moloniRequest("me", membershipQuery, {}, signal);
  if (account.result) return account;
  const companies = account.data.userCompanies;
  if (!Array.isArray(companies)) return { result: "unavailable" };
  if (!companies.some((c) => c.companyId === companyId))
    return { result: "mismatch" };

  const company = await moloniRequest(
    "company",
    withFiscalZone ? fiscalCompanyQuery : companyQuery,
    { id: companyId },
    signal,
  );
  if (company.result) return company;
  if (company.data.companyId !== companyId) return { result: "mismatch" };
  const name = company.data.name;
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 255 ||
    name.includes("apik:")
  )
    return { result: "unavailable" };
  return { data: company.data };
}

export async function testMoloniConnection() {
  const signal = AbortSignal.timeout(10000);
  try {
    const company = await checkCompany(signal, false);
    if (company.result) return company;
    return { result: "verified", companyName: company.data.name.trim() };
  } catch {
    // Do not log request headers, upstream errors or raw response bodies.
    return { result: signal.aborted ? "timeout" : "unavailable" };
  }
}

export async function readList(operation, companyId, signal) {
  const query = `query FiscalListAK($id: Int!, $page: Int!) {
    ${operation}(companyId: $id, options: { pagination: { page: $page, qty: 500 } }) {
      errors { field msg }
      data { ${companyLists[operation]} }
      options { pagination { count page } }
    }
  }`;
  const rows = [];
  // Never replace a complete catalog with a partial one after a pagination failure.
  for (let page = 1; page <= 10; page++) {
    const part = await moloniRequest(
      operation,
      query,
      { id: companyId, page },
      signal,
    );
    if (part.result) return part;
    const { count, page: received } = part.pagination || {};
    if (
      received !== page ||
      !Number.isInteger(count) ||
      !Array.isArray(part.data)
    )
      return { result: "unavailable" };
    rows.push(...part.data);
    if (rows.length === count) return { data: rows };
    if (!part.data.length || rows.length > count) break;
  }
  return { result: "unavailable" };
}

export async function readMoloniFiscalData() {
  const signal = AbortSignal.timeout(15000);
  try {
    const company = await checkCompany(signal, true);
    if (company.result) return company;
    const { companyId, name, fiscalZone } = company.data;
    if (
      !fiscalZone?.fiscalZone ||
      !Array.isArray(fiscalZone.fiscalZoneFinanceTypes)
    )
      return { result: "noFiscalZone" };
    const [sets, payments, taxes] = await Promise.all(
      Object.keys(fiscalLists).map((key) => readList(key, companyId, signal)),
    );
    const error = [sets, payments, taxes].find((part) => part.result);
    if (error) return error;
    return {
      data: {
        companyId,
        name,
        fiscalZone,
        sets: sets.data,
        payments: payments.data,
        taxes: taxes.data,
      },
    };
  } catch {
    return { result: signal.aborted ? "timeout" : "unavailable" };
  }
}
