import "dotenv/config";
import { db } from "../src/config/database.js";
import { listOperations, readOperationRules } from "../src/models/moloniOperations.model.js";
import { listVouchers } from "../src/models/moloniVouchers.model.js";
import { documentServices, operationControls, serviceBinding } from "../src/services/moloniOperationControls.service.js";
import { openingReviewChecks } from "../src/models/openingLot.model.js";
import {
  checkCompany,
  firstIssueDate,
  issuanceOpen,
  moloniConfig,
  moloniRequest,
  readList,
  readMoloniFiscalData,
} from "../src/services/moloni.service.js";
import {
  fiscalCatalog,
  fiscalSettings,
  rentalVatId,
  reconcile,
} from "../src/services/moloniFiscal.service.js";
import { invoiceConfig, invoicePolicy } from "../src/services/moloniIssuance.service.js";
import { previewAutomaticProduct } from "../src/services/moloniEntities.service.js";
import {
  checkService,
  isPortugueseConsumer,
  portugueseSaleRule,
} from "../src/services/moloniReceipt.service.js";

// Diagnostic only: SELECTs and Moloni queries, never a worker or a mutation.
function check(ok, message) {
  console.log(ok ? "[OK]" : "[BLOQUE]", message);
  if (!ok) process.exitCode = 1;
  return !!ok;
}

// Report only fixed labels, not provider messages or server credentials.
function seriesError(message) {
  const normalized = message.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  if (/^expired subscription\.?$/i.test(normalized))
    return "abonnement expire selon API";
  const causes = [
    [/expir|caduc/i, "mention d'une expiration"],
    [
      /no active|not active|inactive|not have (?:an? )?(?:active )?subscription|sem subscricao|inativ/i,
      "mention d'une absence ou inactivite",
    ],
    [
      /not (?:available|included|supported)|does not (?:include|support|allow)|upgrade|higher plan|nao (?:inclui|permite|disponivel)/i,
      "mention d'une restriction de fonctionnalite",
    ],
    [/\btrial\b|periodo de teste/i, "mention de la periode d'essai"],
    [/\badd[-_ ]?ons?\b/i, "mention d'un module complementaire"],
    [/\bsubscriptions?\b|subscri/i, "mention de l'abonnement"],
    [/\blicen[cs]/i, "mention de la licence"],
    [/\bplans?\b|\bplanos?\b/i, "mention du forfait"],
    [
      /permission|permiss|forbidden|access denied|not allowed|sem acesso|not authorized/i,
      "droits insuffisants",
    ],
    [
      /authentication|authenticated|logged in|token|API key/i,
      "authentification",
    ],
    [
      /cannot query|unknown (field|argument)|validation|type mismatch|syntax error/i,
      "schema GraphQL",
    ],
    [/pagination|page size|quantity|\bqty\b/i, "pagination"],
    [/required|mandatory|missing|obrigat/i, "parametre obligatoire"],
    [
      /internal server|internal error|unexpected error/i,
      "erreur interne Moloni",
    ],
    [
      /not found|no (document sets|series|results)|not configured|add one\b/i,
      "element absent ou non configure",
    ],
  ];
  const matches = causes.filter(([pattern]) => pattern.test(normalized));
  return matches.map(([, label]) => label).join(", ") || "motif non classe";
}

async function probeSeries(companyId, signal, code, typeId) {
  const label = code ? "Series " + code : "Series sans options";
  const key = code ? "documentSetsForDocument" : "documentSets";
  const query = code
    ? `query SeriesTypeAK($id:Int!, $typeId:Int!) {
        documentSetsForDocument(companyId:$id, documentTypeId:$typeId) {
          errors { field msg } data { documentSetId }
        }
      }`
    : `query SeriesAK($id:Int!) {
        documentSets(companyId:$id) { errors { field msg } data { documentSetId } }
      }`;
  const response = await fetch("https://api.molonion.pt/v1", {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + process.env.MOLONI_API_KEY.trim(),
    },
    body: JSON.stringify({ query, variables: { id: companyId, typeId } }),
    signal,
  });
  if (!check(response.ok, label + " HTTP " + response.status)) return false;
  const body = await response.json();
  const result = body?.data?.[key];
  const errors = [...(body?.errors || []), ...(result?.errors || [])];
  if (errors.length || body?.status >= 400) {
    const source = body?.errors?.length ? "GraphQL" : "Moloni";
    const reasons = errors.map((e) => seriesError(e?.msg || e?.message || ""));
    const detail = [...new Set(reasons)].join("; ") || "motif non classe";
    check(false, label + " : " + source + " / " + detail);
    return !(body?.status >= 400 || body?.errors?.length);
  }
  if (!Array.isArray(result?.data))
    return check(false, label + " : format inattendu");
  check(true, label + " : lecture acceptee, nombre recu = " + result.data.length);
  return true;
}

// Compare the general list with the document-specific query used by Moloni.
// A successful probe never substitutes for the full fiscal catalogue.
async function diagnoseSeries(companyId, signal) {
  if (!(await probeSeries(companyId, signal))) return;
  const types = await moloniRequest(
    "documentTypes",
    "query TypesAK { documentTypes { data { documentTypeId apiCode } } }",
    {},
    signal,
  );
  if (!check(Array.isArray(types.data), "Lecture des types de documents"))
    return;
  for (const [code, apiCode] of [
    ["FT", "invoice"],
    ["FR", "invoiceReceipt"],
    ["RE", "receipt"],
    ["NC", "creditNote"],
    ["FF", "supplierInvoice"],
  ]) {
    const typeId = types.data.find((t) => t.apiCode === apiCode)?.documentTypeId;
    if (!Number.isInteger(typeId) || typeId < 1) {
      check(false, "Type " + code + " indisponible");
      continue;
    }
    if (!(await probeSeries(companyId, signal, code, typeId))) return;
    if (code === "FT" && process.argv.includes("--series"))
      await probeSeriesDetails(companyId, typeId, signal);
  }
}

// Only probe a rejected catalogue. Never print remote messages, values or headers.
async function diagnoseRejection(companyId) {
  const signal = AbortSignal.timeout(20000);
  const report = (label, part) =>
    check(part.data, label + (part.result ? " : " + part.result : ""));
  if (!report("Identite seule", await checkCompany(signal, false))) return;
  const zone = await checkCompany(signal, true);
  report("Zone fiscale et motifs d'exoneration", zone);
  if (zone.result && zone.result !== "rejected") return;
  const lists = ["documentSets", "paymentMethods", "taxes"];
  const parts = await Promise.all(
    lists.map((key) => readList(key, companyId, signal)),
  );
  parts.forEach((part, i) => report(lists[i], part));
  if (parts[0].checkSeriesByType)
    console.log("[INFO] Liste generale indisponible, verification par type requise");
  if (parts.some((p) => p.result && p.result !== "rejected")) return;

  // Compare smaller selections to distinguish a rejected field from a rejected list.
  const probe = async (label, key, fields) => {
    const options =
      key === "company" ? "" : ", options:{pagination:{page:1,qty:1}}";
    const query = `query DiagnosticAK($id:Int!) {
      ${key}(companyId:$id${options}) { errors { field msg } data { ${fields} } }
    }`;
    const part = await moloniRequest(key, query, { id: companyId }, signal);
    return report(label, part);
  };
  if (zone.result === "rejected") {
    await probe(
      "Zone et types de TVA",
      "company",
      "fiscalZone { fiscalZone fiscalZoneFinanceTypes { id isVAT } }",
    );
    await probe(
      "Motifs sans filtre",
      "company",
      "fiscalZone { exemption { reasons { code name } } }",
    );
    await probe(
      "Motifs avec filtre",
      "company",
      "fiscalZone { exemption { reasons(includeLegacy:false) { code name } } }",
    );
  }
  if (parts[0].result === "rejected") {
    if (
      await probe("Series seules", "documentSets", "documentSetId name visible")
    ) {
      await probe(
        "Types des series",
        "documentSets",
        "documentTypes { documentType { apiCode } }",
      );
      await probe(
        "Etat AT des series",
        "documentSets",
        "documentTypes { at { state } }",
      );
    } else await diagnoseSeries(companyId, signal);
  }
  if (parts[1].result === "rejected")
    await probe(
      "Paiements seuls",
      "paymentMethods",
      "paymentMethodId name visible",
    );
  if (parts[2].result === "rejected")
    await probe("Taxes seules", "taxes", "taxId name value visible");
}

// Compare the documented read paths without treating a failed catalogue as valid.
const seriesFields = `documentSetId companyId name visible
          documentTypes { initialNumber documentType { apiCode } at { date state code } }`;

async function probeSeriesDetails(companyId, typeId, signal) {
  const byType = (fields) => moloniRequest(
    "documentSetsForDocument",
    `query DetailTypeAK($id:Int!, $typeId:Int!) {
      documentSetsForDocument(companyId:$id, documentTypeId:$typeId) {
        errors { field msg } data { ${fields} }
      }
    }`, { id: companyId, typeId }, signal,
  );
  const list = await byType("documentSetId name");
  const found = list.data?.filter((s) => s.name === "AKF2027");
  if (!check(found?.length === 1, "AKF2027 dans la liste FT")) return;
  const id = found[0].documentSetId;
  await checkSeriesDetail(companyId, id);
  const full = await byType(seriesFields);
  const match = full.data?.find((s) => s.documentSetId === id);
  console.log("[INFO] Detail par type :", full.result || (match ? "recu" : "absent"));
  if (match) return verifySeries(companyId, id, match);
  const history = await moloniRequest(
    "documentSetATStatuses",
    `query SeriesHistoryAK($id:Int!) {
      documentSetATStatuses(companyId:$id) {
        errors { field msg } data { documentSetId documentSet { ${seriesFields} } }
      }
    }`, { id: companyId }, signal,
  );
  const entry = history.data?.find((s) => s.documentSetId === id);
  console.log("[INFO] Detail via historique AT :", history.result || (entry ? "recu" : "absent"));
  if (entry) verifySeries(companyId, id, entry.documentSet);
}

// The date registered with AT is distinct from the application's issuance gate.
const seriesStartDate = "2026-12-31";

// Read the agreed 2027 series without requesting AT codes or logging them.
async function checkSeries2027(companyId, sets) {
  const found = sets.filter((s) => s.name === "AKF2027" && s.companyId === companyId);
  if (!check(found.length === 1 && found[0].visible === 1, "Serie AKF2027 unique et visible"))
    return;
  await checkSeriesDetail(companyId, found[0].documentSetId);
}

async function checkSeriesDetail(companyId, documentSetId) {
  const { data, result } = await moloniRequest(
    "documentSet",
    `query VerifySeriesAK($companyId:Int!, $documentSetId:Int!) {
      documentSet(companyId:$companyId, documentSetId:$documentSetId) {
        errors { field msg }
        data { ${seriesFields} }
      }
    }`,
    { companyId, documentSetId },
    AbortSignal.timeout(10000),
  );
  verifySeries(companyId, documentSetId, data, result);
}

function verifySeries(companyId, documentSetId, data, result) {
  if (!check(
    data?.companyId === companyId && data.documentSetId === documentSetId &&
      data.name === "AKF2027" && data.visible === 1 && Array.isArray(data.documentTypes),
    "Verification de la serie AKF2027" + (result ? " : " + result : ""),
  )) return;
  for (const [label, type] of [
    ["FT", "invoice"],
    ["FR", "invoiceReceipt"],
    ["NC", "creditNote"],
  ]) {
    const matches = data.documentTypes.filter((d) => d?.documentType?.apiCode === type);
    if (!check(matches.length === 1, label + " : type unique dans AKF2027")) continue;
    const { initialNumber, at } = matches[0];
    check(initialNumber === 1, label + " : premier numero 1");
    check(at?.date === seriesStartDate, label + " : debut de serie " + seriesStartDate);
    if (at?.date !== seriesStartDate)
      console.log("[REVUE]", label, "date API :", /^\d{4}-\d{2}-\d{2}$/.test(at?.date) ? at.date : "format inattendu");
    check(at?.state === "active" && typeof at.code === "string" && at.code.trim(),
      label + " : actif avec code AT");
  }
}

// Read only flags and internal IDs. Never fetch the customer directory's
// names, addresses or tax numbers to find the company's anonymous customer.
async function checkConsumer(companyId) {
  const signal = AbortSignal.timeout(15000);
  const configured = process.env.MOLONI_CONSUMER_CUSTOMER_ID;
  let id = Number(configured);
  if (!configured) {
    let seen = 0;
    for (let page = 1; page <= 10; page++) {
      const part = await moloniRequest(
        "customers",
        `query ConsumerListAK($companyId:Int!,$page:Int!){
          customers(companyId:$companyId,options:{pagination:{page:$page,qty:500}}){
            errors {field msg} data {customerId isDefault}
            options {pagination {count page}}
          }
        }`,
        { companyId, page }, signal,
      );
      const { count, page: current } = part.pagination || {};
      if (!Array.isArray(part.data) || current !== page || !Number.isInteger(count))
        return check(false, "Lecture des indicateurs de client par defaut");
      for (const row of part.data) {
        if (row.isDefault !== true) continue;
        if (id || !Number.isSafeInteger(row.customerId) || row.customerId < 1)
          return check(false, "Client par defaut ambigu");
        id = row.customerId;
      }
      seen += part.data.length;
      if (seen === count) break;
      if (!part.data.length || seen > count || page === 10)
        return check(false, "Liste des clients incomplete");
    }
  }
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647)
    return check(false, "Identifiant du client par defaut introuvable ou invalide");
  const { data } = await moloniRequest(
    "customer",
    `query ConsumerAK($companyId:Int!,$id:Int!){
      customer(companyId:$companyId,customerId:$id){
        errors {field msg} data {customerId visible isDefault vat country {iso3166_1}}
      }
    }`,
    { companyId, id }, signal,
  );
  if (check(data?.customerId === id && isPortugueseConsumer(data),
    "Client par defaut Moloni actif, Portugal, sans numero fiscal")) {
    if (!configured)
      console.log("[REVUE] Client generique verifie, non associe ; identifiant interne :", id);
    else console.log("[OK] Client par defaut associe");
  }
}

async function checkEntities(companyId) {
  const [rows] = await db.execute(
    `SELECT CASE
       WHEN v.status<>'active' THEN 'inactive_variant'
       WHEN p.sale_enabled=1 THEN p.condition_type
       WHEN p.rental_enabled=1 THEN 'rental'
       ELSE 'unavailable'
     END AS entity_group,
      COUNT(*) AS total, COUNT(l.remote_id) AS linked
     FROM product_variants v JOIN products p ON p.id=v.product_id
     LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind='variant' AND l.local_id=v.id
     WHERE p.status='active'
     GROUP BY entity_group
     UNION ALL SELECT 'customer', COUNT(*), COUNT(l.remote_id)
     FROM customer_billing b JOIN users u ON u.id=b.user_id
     LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind='customer' AND l.local_id=u.id
     WHERE b.country='PT' AND u.status='active' AND u.role='user'
     UNION ALL SELECT 'supplier', COUNT(*), COUNT(l.remote_id)
     FROM suppliers s LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind='supplier' AND l.local_id=s.id
     WHERE s.country_code='PT' AND s.archived_at IS NULL`,
    [companyId, companyId, companyId],
  );
  for (const { entity_group: group, total, linked } of rows) {
    if (group === "inactive_variant" || group === "unavailable") {
      console.log("[INFO]", group, ": variantes hors synchronisation", total);
      continue;
    }
    console.log(Number(total) > Number(linked) ? "[REVUE]" : "[INFO]",
      group, ": fiches liees", linked, "/", total);
  }
  console.log("[INFO] M13 : controle individuel des achats requis avant emission");
  const [[stock]] = await db.execute(
    `SELECT COUNT(*) AS variants, COUNT(l.id) AS opening, COUNT(r.lot_id) AS documented,
       COALESCE(SUM(r.review_status='m13'),0) AS approved,
       COALESCE(SUM(v.stock_quantity),0) AS physical, COALESCE(SUM(v.reserved_quantity),0) AS reserved
     FROM product_variants v JOIN products p ON p.id=v.product_id
     LEFT JOIN stock_lots l ON l.product_variant_id=v.id AND l.source='opening'
     LEFT JOIN opening_lot_reviews r ON r.lot_id=l.id
     WHERE p.status='active' AND v.status='active' AND p.sale_enabled=1 AND p.condition_type='second_hand'`,
  );
  console.log("[INFO] Occasion : variantes", stock.variants, "stock", stock.physical,
    "reserve", stock.reserved, "lots initiaux", stock.opening, "documentes", stock.documented,
    "valides M13", stock.approved);
  const checks = await openingReviewChecks(db);
  const reasons = new Map();
  let blocked = 0;
  for (const [id, { blockers }] of checks) {
    if (blockers.length) blocked++;
    for (const key of blockers) {
      if (!reasons.has(key)) reasons.set(key, []);
      reasons.get(key).push(id);
    }
  }
  console.log("[INFO] M13 lots : controles", checks.size, "bloques", blocked,
    "sans blocage de lot", checks.size - blocked);
  for (const [key, ids] of reasons) {
    console.log("[REVUE] M13", key, ":", ids.length,
      process.argv.includes("--m13") ? "variantes " + ids.join(",") : "");
  }
  await checkConsumer(companyId);
}

async function reportControls(settings, proposal, catalog) {
  const { draft } = reconcile(settings, catalog);
  const controls = operationControls({ ...settings, catalog, draft }, proposal);
  if (Number.isSafeInteger(settings.revision) && Number.isSafeInteger(proposal.version))
    console.log("[AKF-OPS] Revision fiscale :", settings.revision, "| version des regles :", proposal.version);
  const labels = {
    shipping: "Livraison", rental: "Location", deposit: "Caution", giftCard: "Carte cadeau",
    revision: "brouillon absent ou version a revoir", service: "identifiant de service absent ou invalide",
    sharedService: "services non distincts", vat: "taux de 23 % non associe",
    payment: "moyen de paiement absent du catalogue ou non associe",
    sharedPayment: "meme moyen que Stripe", approval: "sans autorisation",
    mismatch: "autorisation non concordante", workflow: "emission non disponible",
    startDate: "date de debut absente ou invalide",
  };
  for (const control of controls) {
    const details = control.issues.map((code) => labels[code]);
    if (control.missing.length) details.push("regles a completer : " + control.missing.join(", "));
    if (control.startDate) details.unshift(control.startDate + " 00:00 Europe/Lisbon");
    console.log("[AKF-OPS]", labels[control.kind], control.scheduled ? "PROGRAMME" :
      control.enabled ? "ON" : "OFF", details.join(" ; "));
  }
  for (const [kind, key, reference] of [
    ["shipping", "MOLONI_SHIPPING_PRODUCT_ID", "AK-S-PORTES-PT"],
    ["rental", "MOLONI_RENTAL_PRODUCT_ID", "AK-S-ALUGUER-PT"],
  ]) {
    if (!process.env[key]) continue;
    const control = controls.find((c) => c.kind === kind);
    const taxId = kind === "rental" ? rentalVatId({ ...settings, catalog, draft })
      : Number(draft["PT.sale"]?.slice(4));
    const configured = taxId && !control.issues.some((i) => ["service", "sharedService", "vat"].includes(i));
    if (check(configured, "[AKF-OPS] " + labels[kind] + " : service distinct et TVA associee")) {
      const label = "[AKF-OPS] " + reference + " : service visible, sans stock, TVA 23 %";
      try {
        await checkService(settings.companyId, Number(process.env[key]), taxId,
          AbortSignal.timeout(15000), kind);
        check(true, label);
      } catch {
        check(false, label);
      }
    }
  }
  for (const [kind, { reference, type }] of Object.entries(documentServices)) {
    const label = "[AKF-OPS] " + reference + " " + type;
    if (!process.env["MOLONI_" + kind.toUpperCase() + "_SERVICE"]) {
      console.log(label, ": non associe");
      continue;
    }
    const binding = serviceBinding(settings, proposal, kind);
    if (!check(binding && serviceBinding({ ...settings, catalog }, proposal, kind),
      label + " : liaison et TVA concordantes")) continue;
    try {
      await checkService(settings.companyId, binding.productId, binding.taxId,
        AbortSignal.timeout(15000), kind);
      check(true, label + " : service visible, sans stock, TVA 23 %");
    } catch {
      check(false, label + " : service ou identifiant a verifier");
    }
    const set = Number(draft["series." + type]);
    console.log(label, ": serie active associee :", catalog.series[type]?.some(s => s.id === set && s.active) === true);
  }
  const card = controls.find((c) => c.kind === "giftCard");
  const method = catalog.payments.find((m) => m.id === Number(draft["payments.gift_card"]));
  console.log("[AKF-OPS] Cartao Oferta KAVULA visible et associe :",
    method?.name?.normalize("NFC").trim().toLowerCase() === "cartão oferta kavula");
  console.log("[AKF-OPS] Carte cadeau associee dans le catalogue et distincte de Stripe :",
    !!draft["payments.stripe"] && !card.issues.includes("payment") && !card.issues.includes("sharedPayment"));
}

// Opt-in deployment probe. Only application-defined codes and booleans may
// reach the CI log. Do not refresh the stored catalogue or the fiscal revision.
async function checkTaxCodes() {
  const { companyId, keyStatus } = moloniConfig();
  if (!check(companyId && keyStatus === "configured" && process.env.DB_NAME && process.env.DB_USER,
    "Configuration du controle fiscal")) return;
  const [[marker]] = await db.execute(
    "SELECT COUNT(*) AS n FROM schema_migrations WHERE version IN ('commercial_020','commercial_021','commercial_022','commercial_023','commercial_024')",
  );
  if (!check(Number(marker?.n) === 5, "Migrations commercial_020 a commercial_024")) return;
  await db.execute(`SELECT o.is_gift, i.is_gift, g.status, g.value_aoa, g.processed_at
    FROM order_gifts g JOIN order_items i ON i.id=g.order_item_id JOIN orders o ON o.id=i.order_id LIMIT 0`);
  await db.execute("SELECT branch_id,total_operations,total_aoa FROM v_pending_order_gifts LIMIT 0");
  console.log("[AKF-DB] commercial_021 : commandes, cadeaux et vue des retraits OK");
  await db.execute("SELECT kind,amount_cents FROM moloni_rental_entries LIMIT 0");
  await db.execute(`SELECT e.recorded_by,r.amount_eur,r.failed_at FROM moloni_deposit_refunds a
    JOIN moloni_rental_entries e ON e.id=a.entry_id JOIN stripe_payment_refunds r ON r.id=a.refund_id LIMIT 0`);
  console.log("[AKF-DB] commercial_022 : registre des cautions et rapprochement Stripe OK");
  await db.execute("SELECT source_kind,source_id,phase,event_ms,request_hash,document_type FROM moloni_operation_documents LIMIT 0");
  console.log("[AKF-DB] commercial_023 : decisions et file des documents accessibles");
  await db.execute("SELECT advance_id,order_item_id,phase,document_id,advance_hash FROM moloni_rental_advances LIMIT 0");
  console.log("[AKF-DB] commercial_024 : registre des acomptes et factures de solde accessible");
  await db.execute("SELECT rental_picked_up_at,rental_returned_at,rental_price_per_day_eur,rental_deposit_eur FROM order_items LIMIT 0");
  await db.execute("SELECT subject,treatment FROM moloni_tax_reviews LIMIT 0");
  const saved = await readOperationRules(companyId);
  const before = await invoicePolicy(companyId);
  const deposits = await listOperations(companyId, 1, "", true);
  const vouchers = await listVouchers(companyId, 1);
  if (!check(!vouchers.writeEnabled && vouchers.items.every((v) =>
    !v.ledger || (v.ledger.issueId === v.id && Array.isArray(v.ledger.history) &&
      (v.ledger.treatment === "review" || v.review?.revision === saved.revision))),
    "[AKF-DB] Registre KAVULA et revisions en lecture seule")) return;
  if (!check(deposits.items.every((o) => o.rows.some((r) =>
    r.kind === "rental" && r.deposit > 0)), "Lecture du registre des cautions")) return;
  console.log("[AKF-DB] Registre des cautions accessible | programmes :",
    saved.controls.filter(op => op.scheduled).length, "| actifs :",
    saved.controls.filter(op => op.enabled && !op.scheduled).length);
  console.log("[AKF-DB] Lecture des regles OK | emission existante :", before.policy.status);
  const remote = await readMoloniFiscalData();
  if (!remote.data || remote.data.companyId !== companyId) {
    check(false, "Lecture directe Moloni : " + (remote.result || "mismatch"));
    return;
  }
  const catalog = fiscalCatalog(remote.data);
  if (!check(catalog?.zone === "PT", "Catalogue PT complet")) return;
  const active = new Set(catalog.exemptions.map((r) => r.code));
  const codes = saved.reasons.map((r) => r.code);
  const report = (label, items) => console.log("[AKF-CATALOG]", label, items.join(", ") || "-");
  report("presents", codes.filter((code) => active.has(code)));
  report("absents", codes.filter((code) => !active.has(code)));
  report("ecarts avec le site", saved.reasons.filter((r) => r.available !== active.has(r.code)).map((r) => r.code));
  console.log("[AKF-CATALOG] TVA 23 % :", catalog.vat.some((t) => t.value === 23));
  const settings = await fiscalSettings(companyId);
  await reportControls(settings, saved, catalog);
  console.log("[AKF-DB] Version serveur et brouillon alignes :",
    !!settings.savedAt && settings.revision === before.revision && !!saved.version && !saved.stale);
  console.log("[AKF-DB] Programmation au premier jour autorise :",
    before.policy.selection === "scheduled" &&
    before.policy.startsAt === Date.parse(firstIssueDate + "T00:00:00Z"));
  const after = await invoicePolicy(companyId);
  const unchanged = before.policy.version === after.policy.version &&
    before.policy.startsAt === after.policy.startsAt &&
    before.policy.series === after.policy.series &&
    before.revision === after.revision &&
    before.policy.selection === after.policy.selection &&
    (await fiscalSettings(companyId)).revision === saved.revision &&
    (await readOperationRules(companyId)).version === saved.version;
  console.log("[AKF-DB] Politique et revision inchangees pendant le controle :", unchanged);
  check(unchanged, "Stabilite des reglages");
}

async function inspect() {
  const { companyId, keyStatus } = moloniConfig();
  const { mode, revision } = invoiceConfig();
  const env = process.env;
  console.log("Moloni ON | mode : " + mode + " | controle en lecture seule");
  console.log("[INFO] Emission au plus tot le " + firstIssueDate + " a 00:00 (Lisbonne)");
  const validCompany = check(companyId, "Identifiant entreprise");
  const key = check(keyStatus === "configured", "Format de la cle serveur");
  check(
    !env.MOLONI_INVOICE_MODE || env.MOLONI_INVOICE_MODE === mode,
    "Mode de facturation reconnu",
  );
  for (const type of ["ENTITY", "PURCHASE", "CREDIT"]) {
    const name = "MOLONI_" + type + "_WRITES_ENABLED";
    check(
      ["true", "false"].includes(env[name] ?? "false"),
      name + (env[name] === "true" ? " : actif" : " : inactif"),
    );
  }
  if (!validCompany || !key) return;
  if (!check(env.DB_NAME && env.DB_USER, "Base de donnees explicite")) return;
  const [markers] = await db.execute(
    "SELECT version FROM schema_migrations WHERE version IN ('commercial_014','commercial_015','commercial_016','commercial_017','commercial_018','commercial_019','commercial_020','commercial_021','commercial_022','commercial_023')",
  );
  if (!check(markers.length === 10, "Migrations commercial_014 a commercial_023")) return;
  const { policy, issueApproved } = await invoicePolicy(companyId);
  if (mode === "issue")
    check(policy.serverReady, "Autorisation pour cette entreprise et cette version fiscale");
  if (!issuanceOpen())
    check(!issueApproved, "Emission verrouillee avant la date de lancement");
  check(policy.status !== "blocked", "Etat de l'emission : " + policy.status);
  if (policy.startsAt)
    console.log("[INFO] Paiements a partir du " + new Intl.DateTimeFormat("fr-FR", {
      timeZone: "Europe/Lisbon", dateStyle: "short", timeStyle: "medium",
    }).format(policy.startsAt) + " (Lisbonne) uniquement");
  const [roles] = await db.execute(
    "SELECT role FROM commercial_role_permissions WHERE permission='moloni.manage'",
  );
  if (
    !check(
      roles.length === 1 && roles[0].role === "admin",
      "Acces Moloni reserve aux administrateurs",
    )
  )
    return;
  const [[state]] = await db.execute(
    "SELECT enabled FROM moloni_connections WHERE company_id=?",
    [companyId],
  );
  if (!check(state?.enabled === 1, "Connexion active pour cette entreprise"))
    return;
  const [[queue]] = await db.execute(
    `SELECT COUNT(next_attempt_at) pending, COUNT(*)-COUNT(next_attempt_at) blocked
     FROM moloni_product_queue WHERE company_id=?`,
    [companyId],
  );
  console.log("[INFO] File produits : en attente", queue.pending, "bloques", queue.blocked);
  for (const arg of process.argv.filter(a => a.startsWith("--product="))) {
    const id = Number(arg.slice("--product=".length));
    if (!check(Number.isSafeInteger(id) && id > 0, "Identifiant de variante")) return;
    const { data, result, taxCheck } = await previewAutomaticProduct(companyId, id);
    console.log(data ? "[OK]" : "[REVUE]", "Simulation AK-V-" + id, data?.action ?? result);
    if (taxCheck) console.log("[REVUE] Comparaison TVA", JSON.stringify(taxCheck));
  }
  const [jobs] = await db.execute(
    `SELECT mode,COUNT(*) n FROM moloni_order_invoices
    WHERE company_id=? AND phase IN ('pending','creating','finalizing') GROUP BY mode`,
    [companyId],
  );
  for (const job of jobs)
    console.log(
      "[REVUE]",
      job.n,
      "operation(s) non terminee(s) en mode",
      job.mode,
    );
  const remote = await readMoloniFiscalData();
  if (remote.result === "rejected") {
    try {
      await diagnoseRejection(companyId);
    } catch {
      check(false, "Diagnostic des requetes incomplet (delai ou connexion)");
    }
  }
  if (
    !check(
      remote.data,
      "Acces a l'entreprise et lecture du catalogue" +
        (remote.result ? " : " + remote.result : ""),
    )
  )
    return;
  const catalog = fiscalCatalog(remote.data);
  if (
    !check(
      catalog && remote.data.companyId === companyId,
      "Identite et catalogue Moloni",
    )
  )
    return;
  if (remote.data.seriesConfirmedEmpty)
    console.log("[INFO] Absence de series confirmee par type : FT, FR, RE, NC, FF");
  console.log(
    "[INFO] Catalogue : TVA " + catalog.vat.length +
      ", paiements " + catalog.payments.length +
      ", motifs d'exoneration " + catalog.exemptions.length +
      ", series actives FR " + catalog.series.FR.filter((s) => s.active).length,
  );
  if (process.argv.includes("--series")) {
    console.log("[INFO] Verification AKF2027 en lecture seule, sans emission");
    await checkSeries2027(companyId, remote.data.sets);
    return;
  }
  if (process.argv.includes("--catalog")) {
    const rates = catalog.vat.map((t) => t.value).sort((a, b) => a - b);
    if (rates.length) console.log("[INFO] Taux TVA lus (%) :", rates.join(", "));
    else {
      const { fiscalZone: zone, taxes } = remote.data;
      const zoneCode = (v) => typeof v === "string" && /^[a-z]{2}(?:[-_ ][a-z0-9]{1,3})?$/i.test(v.trim())
        ? v.trim() : "?";
      console.log("[REVUE] Zone entreprise :", zoneCode(zone.fiscalZone));
      const number = (v) => Number.isFinite(v) ? v : "?";
      const types = zone.fiscalZoneFinanceTypes.map((t) => {
        const flag = [true, false, 1, 0, "1", "0"].includes(t?.isVAT)
          ? typeof t.isVAT + ":" + t.isVAT : "autre";
        return number(t?.id) + "=" + flag;
      });
      console.log("[REVUE] Types fiscaux (id=indicateur TVA) :", types.join(", "));
      console.log("[REVUE] Taxes recues :", taxes.length);
      for (const t of taxes.slice(0, 10)) {
        console.log("[REVUE] Taxe (%)", number(t.value), "visible", number(t.visible),
          "zone", zoneCode(t.fiscalZone), "type", number(t.fiscalZoneFinanceType),
          "motif d'exoneration", Boolean(t.exemptionReason));
      }
    }
    console.log("[INFO] Lecture du catalogue uniquement, emission non verifiee");
    return;
  }
  const settings = await fiscalSettings(companyId);
  if (
    !check(
      settings.savedAt && settings.catalog,
      "Configuration enregistree apres le dernier import",
    )
  )
    return;
  check(
    settings.revision === revision,
    "Version fiscale serveur = version enregistree (" + settings.revision + ")",
  );
  const { draft, removed } = reconcile(settings, catalog);
  check(!removed, "Choix fiscaux toujours disponibles, taux et zone inchanges");
  console.log("[INFO] Ventes Portugal uniquement ; aucune destination etrangere ou inconnue");
  const required = [
    "series.FR",
    "priceBasis",
    "payments.stripe",
    "PT.sale",
    "PT.second_hand",
  ];
  if (env.MOLONI_CREDIT_WRITES_ENABLED === "true") required.push("series.NC");
  const missing = required.filter((k) => !draft[k]);
  check(
    !missing.length,
    "Parametres de vente PT" +
      (missing.length ? " manquants : " + missing.join(", ") : ""),
  );
  check(portugueseSaleRule(catalog, draft, "sale"), "PT neuf : TVA 23 %");
  check(portugueseSaleRule(catalog, draft, "second_hand"), "PT occasion : motif M13");
  check(draft.priceBasis === "inclusive", "Prix TTC compatibles avec le total encaisse");
  await reportControls(settings, await readOperationRules(companyId), catalog);
  if (process.argv.includes("--entities")) {
    await checkEntities(companyId);
    return;
  }
  if (!env.MOLONI_CONSUMER_CUSTOMER_ID)
    console.log(
      "[REVUE] Commande sans profil de facturation : client par defaut absent",
    );
  const [[links]] = await db.execute(
    `SELECT COUNT(*) n FROM product_variants v JOIN products p ON p.id=v.product_id
    LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind='variant' AND l.local_id=v.id
    WHERE p.status='active' AND v.status='active' AND (p.sale_enabled=1 OR p.rental_enabled=1)
      AND l.remote_id IS NULL`,
    [companyId],
  );
  if (links.n)
    console.log(
      "[REVUE]",
      links.n,
      "variante(s) de produits actifs sans lien Moloni",
    );
}

try {
  if (process.argv.includes("--tax-codes")) await checkTaxCodes();
  else await inspect();
} catch {
  check(
    false,
    "Controle interrompu : verifier la base, les migrations et la connexion",
  );
} finally {
  await db.end();
}
console.log(
  "Aucune modification effectuee. Ce controle ne valide ni les droits d'ecriture ni les choix fiscaux.",
);
