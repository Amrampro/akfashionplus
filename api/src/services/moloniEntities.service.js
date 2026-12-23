import { createHmac } from "node:crypto";
import { db } from "../config/database.js";
import { coveredByOpeningReview, openingReviewChecks } from "../models/openingLot.model.js";
import { checkCompany, moloniRequest, readList } from "./moloni.service.js";
import { fiscalSettings } from "./moloniFiscal.service.js";

export const canWriteEntities = () =>
  process.env.MOLONI_ENTITY_WRITES_ENABLED === "true";
const validId = (n) => Number.isSafeInteger(n) && n > 0;
const error = (result) => ({ result });
const conflict = () => error("sync.conflict");
const sources = {
  supplier: {
    from: "suppliers s",
    id: "s.id",
    name: "s.name",
    description: "CONCAT_WS(' · ',s.country_code,s.city)",
    active: "s.archived_at IS NULL",
    detail:
      "s.country_code AS country,s.tax_number AS vat,s.address,s.city,s.postal_code AS zip_code,s.email,s.phone",
  },
  customer: {
    from: "users u JOIN customer_billing b ON b.user_id=u.id",
    id: "u.id",
    name: "b.name",
    description: "b.country",
    active: "u.status='active' AND u.role='user'",
    detail: "b.country,b.vat,b.address,b.city,b.zip_code,u.email",
  },
  variant: {
    from: "product_variants v JOIN products p ON p.id=v.product_id",
    id: "v.id",
    name: "p.name_pt",
    description: "CONCAT_WS(' · ',v.sku,v.size,v.color_name)",
    active:
      "p.status='active' AND v.status='active' AND (p.sale_enabled=1 OR p.rental_enabled=1)",
    detail: `p.sku AS parentSku,v.sku,v.size,v.color_name,p.condition_type,p.sale_enabled,
      COALESCE(v.sale_price_eur,p.sale_price_eur) AS salePrice,
      COALESCE(v.rental_price_per_day_eur,p.rental_price_per_day_eur) AS rentalPrice`,
  },
};

export async function listEntities(companyId, kind, search, page, m13Only = false) {
  const s = sources[kind];
  const secondHand = "p.sale_enabled=1 AND p.condition_type='second_hand'";
  const [rows] = await db.execute(
    `SELECT ${s.id} AS id,${s.name} AS name,${s.description} AS description,
     ${kind === "variant" ? "(" + secondHand + ") AS usedSale," : ""}
     l.remote_id AS remoteId, UNIX_TIMESTAMP(l.synced_at)*1000 AS syncedAt
     FROM ${s.from} LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind=? AND l.local_id=${s.id}
     WHERE ${s.active} AND (LOCATE(?,${s.name}) OR LOCATE(?,${s.description}) OR ?='')
     ${m13Only && kind === "variant" ? "AND " + secondHand : ""}
     ORDER BY ${s.id} DESC LIMIT 13 OFFSET ${(page - 1) * 12}`,
    [companyId, kind, search, search, search],
  );
  const items = rows.slice(0, 12);
  const checks = await openingReviewChecks(db, items.filter(r => r.usedSale).map(r => r.id));
  for (const row of items) {
    if (row.usedSale) row.m13 = checks.get(row.id) ?? { lotId: null, blockers: ["stale"] };
    delete row.usedSale;
  }
  return {
    companyId,
    writeEnabled: canWriteEntities(),
    items,
    more: rows.length > 12,
  };
}

async function options(companyId, signal) {
  const [categories, units] = await Promise.all(
    ["productCategories", "measurementUnits"].map((k) =>
      readList(k, companyId, signal),
    ),
  );
  if (categories.result || units.result)
    return error(categories.result || units.result);
  const choices = (rows, key) =>
    rows
      .filter(
        (r) =>
          r?.visible === 1 &&
          validId(r[key]) &&
          typeof r.name === "string" &&
          !r.name.includes("apik:"),
      )
      .map((r) => ({ id: r[key], name: r.name }));
  return {
    data: {
      categories: choices(categories.data, "productCategoryId"),
      units: choices(units.data, "measurementUnitId"),
    },
  };
}

async function productData(connection, companyId, row, input, signal) {
  const settings = await fiscalSettings(companyId, connection);
  const { catalog, draft } = settings;
  const item = !row.sale_enabled
    ? "rental"
    : row.condition_type === "new"
      ? "sale"
      : "second_hand";
  const rule = draft["PT." + item];
  if (item === "second_hand" && (catalog?.zone !== "PT" || rule !== "exempt:M13"))
    return error("sync.pricing");
  const vat = catalog?.vat.find((t) => "vat:" + t.id === rule);
  const exempt = catalog?.exemptions.find((t) => "exempt:" + t.code === rule);
  const price = row.sale_enabled ? row.salePrice : row.rentalPrice;
  if (
    !draft.priceBasis ||
    (!vat && !exempt) ||
    !Number.isFinite(price) ||
    price < 0
  )
    return error("sync.pricing");
  const opts = await options(companyId, signal);
  if (opts.result) return opts;
  const { categoryId, unitId } = input;
  if (
    !opts.data.categories.some((c) => c.id === categoryId) ||
    !opts.data.units.some((c) => c.id === unitId)
  )
    return error("sync.options");
  const net =
    draft.priceBasis === "inclusive" && vat
      ? price / (1 + vat.value / 100)
      : price;
  // Each AK SKU is independently addressable. Stock is managed exclusively in AK.
  return {
    data: {
      reference: "AK-V-" + row.id,
      name: [row.name, row.size, row.color_name]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 150),
      summary: row.parentSku + " / " + row.sku,
      type: row.sale_enabled ? 1 : 2,
      measurementUnitId: unitId,
      productCategoryId: categoryId,
      price: Number(net.toFixed(6)),
      ...(vat
        ? {
            taxes: [
              {
                taxId: vat.id,
                value: vat.value,
                ordering: 1,
                cumulative: false,
              },
            ],
          }
        : { exemptionReason: exempt.code }),
    },
  };
}

async function partyData(row, kind, signal) {
  const country = await moloniRequest(
    "countries",
    `query CountryAK($iso:String!){
    countries(options:{filter:[{field:iso3166_1,comparison:eq,value:$iso}]}){
      errors {field msg} data {countryId iso3166_1 languageId visible}
    }}`,
    { iso: row.country },
    signal,
  );
  if (country.result) return country;
  const c = country.data[0];
  if (
    country.data.length !== 1 ||
    c?.iso3166_1?.toUpperCase() !== row.country ||
    c.visible !== 1 ||
    !validId(c.countryId) ||
    (kind === "customer" && !validId(c.languageId))
  )
    return error("sync.country");
  return {
    data: {
      number: (kind === "supplier" ? "AK-S-" : "AK-C-") + row.id,
      name: row.name,
      ...(row.email ? { email: row.email } : {}),
      ...(row.phone ? { phone: row.phone } : {}),
      countryId: c.countryId,
      ...(kind === "customer" ? { languageId: c.languageId } : {}),
      ...(row.address ? { address: row.address } : {}),
      ...(row.city ? { city: row.city } : {}),
      ...(row.zip_code ? { zipCode: row.zip_code } : {}),
      ...(row.vat ? { vat: row.vat } : {}),
    },
  };
}

const specs = {
  supplier: {
    entity: "supplier",
    key: "number",
    fields:
      "supplierId number visible vat countryId name email city zipCode address phone",
  },
  customer: {
    entity: "customer",
    key: "number",
    fields:
      "customerId number visible vat countryId name email city zipCode address",
  },
  variant: {
    entity: "product",
    key: "reference",
    fields:
      "productId reference visible type hasStock name summary price productCategoryId measurementUnitId exemptionReason taxes {tax {taxId} value}",
  },
};

async function lookup(spec, companyId, field, value, signal) {
  const op = spec.entity + "s";
  const result = await moloniRequest(
    op,
    `query LookupAK($id:Int!,$value:String!){
    ${op}(companyId:$id,options:{pagination:{page:1,qty:2},filter:[{field:${field},comparison:eq,value:$value}]}){
      errors {field msg} data {${spec.fields}} options {pagination {count page}}
    }}`,
    { id: companyId, value },
    signal,
  );
  if (result.result) return result;
  if (
    !Array.isArray(result.data) ||
    result.data.length !== result.pagination?.count ||
    result.data.length > 1 ||
    result.data.some(
      (r) =>
        r?.[field] !== value ||
        r.visible !== 1 ||
        !validId(r[spec.entity + "Id"]),
    )
  )
    return conflict();
  return { data: result.data[0] ?? null };
}

function equivalent(existing, data) {
  return Object.entries(data).every(([k, v]) => {
    if (k === "languageId") return true; // Keep the customer's current Moloni display language.
    if (k === "taxes")
      return (
        existing.taxes?.length === 1 &&
        existing.taxes[0]?.tax?.taxId === v[0].taxId &&
        existing.taxes[0].value === v[0].value
      );
    return existing[k] === v;
  });
}

async function synchronize(connection, companyId, actor, input, write, signal) {
  const { kind, id } = input;
  const spec = specs[kind],
    s = sources[kind];
  const [[row]] = await connection.execute(
    `SELECT ${s.id} AS id,${s.name} AS name,${s.detail},l.remote_id AS remoteId
     FROM ${s.from} LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind=? AND l.local_id=${s.id}
     WHERE ${s.active} AND ${s.id}=?`,
    [companyId, kind, id],
  );
  if (!row) return error("sync.missing");
  const usedSale = kind === "variant" && row.sale_enabled && row.condition_type === "second_hand";
  if (usedSale && !(await coveredByOpeningReview(connection, id)))
    return error("sync.m13Review");
  const company = await checkCompany(signal, false);
  if (company.result) return company;
  if (company.data.companyId !== companyId) return error("mismatch");
  const prepared =
    kind !== "variant"
      ? await partyData(row, kind, signal)
      : await productData(connection, companyId, row, input, signal);
  if (prepared.result) return prepared;
  const data = prepared.data;
  const found = await lookup(spec, companyId, spec.key, data[spec.key], signal);
  if (found.result) return found;
  const remote = found.data;
  const idKey = spec.entity + "Id";
  let remoteId = remote?.[idKey];
  if (row.remoteId && row.remoteId !== remoteId) return conflict();
  if (kind !== "variant") {
    if (remote?.vat && remote.vat !== data.vat) return conflict();
  } else if (
    remote &&
    (remote.hasStock !== false ||
      remote.type !== data.type ||
      !!remote.exemptionReason !== !!data.exemptionReason)
  )
    return conflict();
  const same = remote && equivalent(remote, data);
  // An unrelated record may already own the reference. Never overwrite it.
  if (remote && !row.remoteId && !same) return conflict();
  const action = !remote
    ? "create"
    : same
      ? row.remoteId
        ? "unchanged"
        : "link"
      : "update";
  const signature = createHmac("sha256", process.env.JWT_SECRET)
    .update(
      JSON.stringify([
        "moloni-entity",
        companyId,
        actor,
        kind,
        id,
        action,
        data,
        remote,
      ]),
    )
    .digest("hex");
  if (!write)
    return {
      data: {
        action,
        signature,
        reference: data[spec.key],
        name: data.name,
        price: data.price,
        tax: data.taxes?.[0].value,
        exemption: data.exemptionReason,
      },
    };
  if (input.signature !== signature) return error("fiscal.stale");
  // Never transmit a tax ID or email for preview. Check for records outside
  // the AK reference namespace only after the administrator has confirmed.
  if (kind !== "variant" && (action === "create" || action === "update")) {
    for (const field of ["vat", "email"]) {
      if (!data[field]) continue;
      const match = await lookup(spec, companyId, field, data[field], signal);
      if (match.result) return match;
      if (match.data && match.data[idKey] !== remoteId) return conflict();
    }
  }
  const [[state]] = await connection.execute(
    "SELECT enabled FROM moloni_connections WHERE company_id=?",
    [companyId],
  );
  if (!state?.enabled || !canWriteEntities()) return error("paused");
  // Stock may have changed while awaiting the remote catalogue and product.
  if (usedSale && !(await coveredByOpeningReview(connection, id)))
    return error("sync.m13Review");
  if (action === "create" || action === "update") {
    const creating = action === "create";
    const op = spec.entity + (creating ? "Create" : "Update");
    const type =
      spec.entity[0].toUpperCase() +
      spec.entity.slice(1) +
      (creating ? "Insert" : "Update");
    const payload = { ...data };
    if (creating && kind === "variant") payload.hasStock = false;
    if (!creating) {
      payload[idKey] = remoteId;
      delete payload.languageId;
      delete payload.type;
    }
    const result = await moloniRequest(
      op,
      `mutation SyncAK($id:Int!,$data:${type}!){
      ${op}(companyId:$id,data:$data){errors {field msg} data {${idKey} ${spec.key}}}
    }`,
      { id: companyId, data: payload },
      signal,
    );
    if (result.result) return result;
    if (
      !validId(result.data[idKey]) ||
      result.data[spec.key] !== data[spec.key] ||
      (!creating && remoteId !== result.data[idKey])
    )
      return conflict();
    remoteId = result.data[idKey];
  }
  if (row.remoteId) {
    await connection.execute(
      "UPDATE moloni_entity_links SET synced_at=NOW(),synced_by=? WHERE company_id=? AND kind=? AND local_id=? AND remote_id=?",
      [actor, companyId, kind, id, remoteId],
    );
  } else {
    await connection.execute(
      "INSERT INTO moloni_entity_links (company_id,kind,local_id,remote_id,synced_at,synced_by) VALUES (?,?,?,?,NOW(),?)",
      [companyId, kind, id, remoteId, actor],
    );
  }
  return { data: { action, remoteId } };
}

export async function entityOperation(companyId, actor, input, operation) {
  const write = operation === "sync";
  if (write && !canWriteEntities()) return error("sync.readOnly");
  return withMoloniConnection(companyId, write, async (connection, signal) => {
    if (operation !== "options")
      return synchronize(connection, companyId, actor, input, write, signal);
    const company = await checkCompany(signal, false);
    if (company.result) return company;
    if (company.data.companyId !== companyId) return error("mismatch");
    return options(companyId, signal);
  });
}

// Supplier and product links must not change during a purchase submission.
export async function withMoloniConnection(companyId, write, operation) {
  const signal = AbortSignal.timeout(20000);
  let connection;
  const lock = "ak:moloni:entities:" + companyId;
  try {
    connection = await db.getConnection();
    // Serialize writes per company across API processes, including checks for duplicate VATs.
    if (write) {
      const [[row]] = await connection.execute(
        "SELECT GET_LOCK(?,0) AS acquired",
        [lock],
      );
      if (row.acquired !== 1) return error("sync.busy");
    }
    return await operation(connection, signal);
  } catch (e) {
    if (e.moloniResult) return error(e.moloniResult);
    if (e.code === "ER_DUP_ENTRY") return conflict();
    if (e.code?.startsWith?.("ER_")) throw e;
    return error(signal.aborted ? "timeout" : "unavailable");
  } finally {
    if (connection) {
      try {
        if (write) await connection.execute("SELECT RELEASE_LOCK(?)", [lock]);
        connection.release();
      } catch {
        connection.destroy();
      }
    }
  }
}
