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

// Midnight in Lisbon on 1 January 2027 is 00:00 UTC, regardless of the host TZ.
// The earlier date registered for AKF2027 is not permission to issue documents.
export const firstIssueDate = "2027-01-01";
export const firstIssueTime = Date.parse(firstIssueDate + "T00:00:00Z");

export function issuanceOpen() {
  return Date.now() >= firstIssueTime;
}

export function issueApproved(companyId, revision) {
  return issuanceOpen() && approvalMatches(companyId, revision);
}

export function approvalMatches(companyId, revision) {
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
  // Last line of defence for fiscal writes. Reads, entities and explicit drafts
  // are not fiscal issuance. A missing status must never bypass the date gate.
  if (
    /^(invoice|invoiceReceipt|receipt|creditNote)(Create|Update)$/.test(operation) &&
    variables?.data?.status !== 0 &&
    (process.env.MOLONI_INVOICE_MODE !== "issue" || !issuanceOpen())
  )
    return { result: "paused" };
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
    // The general list can say "add one" even when per-type lists have rows.
    if (
      operation === "documentSets" &&
      variables?.page === 1 &&
      !body.errors?.length &&
      errors.length === 1 &&
      /not found|no (document sets|series|results)|not configured|add one\b/i.test(errors[0]?.msg) &&
      !/subscription|licen[cs]|permission|access|denied|forbidden|not allowed|trial|upgrade|token|unauthori[sz]ed|api key/i.test(errors[0].msg)
    )
      return { result: "rejected", checkSeriesByType: true };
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

// A set can appear under multiple types. Only its detailed record provides
// the registered AT states; membership in a list is not proof of activation.
async function readSeriesByType(companyId, signal) {
  const types = await moloniRequest(
    "documentTypes",
    "query TypesAK { documentTypes { data { documentTypeId apiCode } } }",
    {},
    signal,
  );
  if (types.result) return types;
  const codes = [
    "invoice", "invoiceReceipt", "receipt", "creditNote", "supplierInvoice",
  ];
  if (!Array.isArray(types.data)) return { result: "unavailable" };
  const ids = codes.map((code) => {
    const matches = types.data.filter((t) => t?.apiCode === code);
    return matches.length === 1 ? matches[0].documentTypeId : null;
  });
  if (
    ids.some((id) => !Number.isInteger(id) || id < 1) ||
    new Set(ids).size !== codes.length
  )
    return { result: "unavailable" };
  const query = `query SeriesTypeAK($id:Int!, $typeId:Int!) {
    documentSetsForDocument(companyId:$id, documentTypeId:$typeId) {
      errors { field msg } data { documentSetId }
    }
  }`;
  const setIds = new Set();
  for (const typeId of ids) {
    const part = await moloniRequest(
      "documentSetsForDocument",
      query,
      { id: companyId, typeId },
      signal,
    );
    if (part.result) return part;
    if (!Array.isArray(part.data)) return { result: "rejected" };
    for (const row of part.data) {
      if (!Number.isSafeInteger(row?.documentSetId) || row.documentSetId < 1)
        return { result: "rejected" };
      setIds.add(row.documentSetId);
    }
  }
  if (!setIds.size) return { data: [], confirmedEmpty: true };
  const detail = `query SeriesDetailAK($id:Int!, $setId:Int!) {
    documentSet(companyId:$id, documentSetId:$setId) {
      errors { field msg } data { ${fiscalLists.documentSets} }
    }
  }`;
  const data = [];
  for (const setId of setIds) {
    const part = await moloniRequest("documentSet", detail, { id: companyId, setId }, signal);
    if (part.result) return part;
    const set = part.data;
    if (set.companyId !== companyId || set.documentSetId !== setId)
      return { result: "mismatch" };
    if (!Array.isArray(set.documentTypes) || !set.documentTypes.length)
      return { result: "unavailable" };
    const keys = set.documentTypes.map((row) => row?.documentType?.apiCode);
    if (keys.some((key) => !key) || new Set(keys).size !== keys.length)
      return { result: "unavailable" };
    data.push(set);
  }
  return { data };
}

// Moloni returns "PT" for the company and "pt" for its taxes.
// Preserve the complete zone code, including regional suffixes.
const zoneCode = (value) =>
  typeof value === "string" ? value.trim().toUpperCase() : "";

export async function readMoloniFiscalData() {
  const signal = AbortSignal.timeout(15000);
  try {
    const company = await checkCompany(signal, true);
    if (company.result) return company;
    const { companyId, name, fiscalZone } = company.data;
    if (
      !zoneCode(fiscalZone?.fiscalZone) ||
      !Array.isArray(fiscalZone.fiscalZoneFinanceTypes)
    )
      return { result: "noFiscalZone" };
    const [listed, payments, taxes] = await Promise.all(
      Object.keys(fiscalLists).map((key) => readList(key, companyId, signal)),
    );
    if (payments.result) return payments;
    if (taxes.result) return taxes;
    const sets = listed.checkSeriesByType
      ? await readSeriesByType(companyId, signal)
      : listed;
    if (sets.result) return sets;
    return {
      data: {
        companyId,
        name,
        fiscalZone: { ...fiscalZone, fiscalZone: zoneCode(fiscalZone.fiscalZone) },
        sets: sets.data,
        seriesConfirmedEmpty: sets.confirmedEmpty === true,
        payments: payments.data,
        taxes: taxes.data.map((tax) => ({
          ...tax,
          fiscalZone: zoneCode(tax?.fiscalZone),
        })),
      },
    };
  } catch {
    return { result: signal.aborted ? "timeout" : "unavailable" };
  }
}
