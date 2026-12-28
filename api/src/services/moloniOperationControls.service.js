import { validDraft } from "./moloniOperations.service.js";
import { lisbonMidnight } from "./moloniIssuance.service.js";
import { rentalVatId } from "./moloniFiscal.service.js";

// Each release needs its own document workflow. Neither the ordinary FR
// approval nor a complete proposal releases any of these workflows.
const controls = {
  shipping: {
    released: true,
    start: "MOLONI_SHIPPING_START_DATE",
    approval: "MOLONI_SHIPPING_APPROVAL",
    rules: ["shippingSale", "shippingUsed"],
  },
  rental: {
    // Direct rent only. The guarantee itself is never an FR line.
    released: true,
    start: "MOLONI_RENTAL_START_DATE",
    approval: "MOLONI_RENTAL_APPROVAL",
    rules: ["rental", "advance"],
  },
  deposit: {
    released: true,
    start: "MOLONI_DEPOSIT_START_DATE",
    approval: "MOLONI_DEPOSIT_APPROVAL",
    rules: ["deposit", "refund", "compensation", "supplement"],
  },
  giftCard: {
    released: true,
    start: "MOLONI_GIFT_CARD_START_DATE",
    approval: "MOLONI_GIFT_CARD_APPROVAL",
    rules: ["VFM", "cardUse", "cardExpiry"],
  },
};

function validId(value) {
  return typeof value === "string" && /^[1-9]\d{0,9}$/.test(value) &&
    Number(value) <= 2147483647;
}

export const documentServices = {
  supplement: { control: "deposit", type: "FT", reference: "AK-S-SUPLEMENTO-PT" },
  expiry: { control: "giftCard", type: "FT", reference: "AK-S-VALIDADE-PT" },
  VFU: { control: "giftCard", type: "FR", reference: "AK-S-VFU-PT" },
};

// Keep service identification separate from permission to issue. The panel,
// deployment probe and worker must all interpret the very same binding.
export function serviceBinding(settings, proposal, kind, env = process.env) {
  if (!Object.hasOwn(documentServices, kind) || !settings.savedAt ||
      settings.catalog?.zone !== "PT" || proposal.companyId !== settings.companyId ||
      proposal.revision !== settings.revision || proposal.stale !== false ||
      ![settings.companyId, settings.revision, proposal.version].every(n => Number.isSafeInteger(n) && n > 0))
    return null;
  const configured = k => env["MOLONI_" + k.toUpperCase() + "_SERVICE"] ?? "";
  const value = configured(kind);
  const [, , , product, tax] = value.split(":");
  if (!validId(product) || !validId(tax) ||
      value !== [settings.companyId, settings.revision, proposal.version, product, tax, documentServices[kind].type].join(":") ||
      [env.MOLONI_RENTAL_PRODUCT_ID, env.MOLONI_SHIPPING_PRODUCT_ID].includes(product) ||
      Object.keys(documentServices).some(k => k !== kind && configured(k).split(":")[3] === product) ||
      !settings.catalog.vat?.some(v => v.id === Number(tax) && v.value === 23)) return null;
  return { kind, productId: Number(product), taxId: Number(tax) };
}

// These are checks on saved settings, not a validation of a remote product,
// a tax opinion, or permission to issue outside the ordinary schedule.
export function operationControls(settings, proposal, env = process.env) {
  const { companyId, revision, savedAt, catalog, draft = {} } = settings;
  const current = Number.isSafeInteger(revision) && revision > 0 &&
    Number.isSafeInteger(companyId) && companyId > 0 && !!savedAt &&
    catalog?.zone === "PT" && proposal.companyId === companyId &&
    proposal.revision === revision && proposal.stale === false &&
    Number.isSafeInteger(proposal.version) && proposal.version > 0;
  const token = [companyId, revision, proposal.version].join(":");
  const shipping = env.MOLONI_SHIPPING_PRODUCT_ID;
  const rental = env.MOLONI_RENTAL_PRODUCT_ID;
  const card = draft["payments.gift_card"];
  const vat23 = (key) => catalog?.vat?.some(
    (tax) => tax.value === 23 && draft[key] === "vat:" + tax.id,
  );
  return Object.entries(controls).map(([kind, control]) => {
    const issues = [];
    if (!current) issues.push("revision");
    const missing = control.rules.filter((key) => {
      const rule = proposal.rules?.[key];
      return !rule || !validDraft({ [key]: rule }) ||
        !rule.document.trim() || !rule.reason.trim();
    });
    if (kind === "shipping" || kind === "rental") {
      const id = kind === "shipping" ? shipping : rental;
      if (!validId(id)) issues.push("service");
      else if (shipping === rental) issues.push("sharedService");
      if (!(kind === "shipping" ? vat23("PT.sale") : rentalVatId(settings, env)))
        issues.push("vat");
    }
    if (kind === "giftCard") {
      if (!validId(card) || !catalog?.payments?.some((p) => p.id === Number(card)) ||
          !validId(draft["payments.stripe"]) ||
          !catalog?.payments?.some((p) => p.id === Number(draft["payments.stripe"])))
        issues.push("payment");
      else if (card === draft["payments.stripe"]) issues.push("sharedPayment");
    }
    if (!env[control.approval]) issues.push("approval");
    else if (!current || env[control.approval] !== token) issues.push("mismatch");
    const startsAt = lisbonMidnight(env[control.start]);
    if (startsAt === null) issues.push("startDate");
    if (!control.released) issues.push("workflow");
    const services = Object.entries(documentServices)
      .filter(([, service]) => service.control === kind)
      .map(([key, {type, reference}]) => ({
        key, type, reference, productId: serviceBinding(settings, proposal, key, env)?.productId ?? null,
      }));
    const enabled = !issues.length && !missing.length;
    return { kind, missing, issues, services, enabled,
      startDate: startsAt === null ? null : env[control.start],
      scheduled: enabled && Date.now() < startsAt };
  });
}

export async function operationsAllowed(kinds, settings, loadProposal, paidAt) {
  if (!kinds.length) return true;
  if (!kinds.every((kind) => controls[kind]?.released === true)) return false;
  // Mixed orders must clear every independent cutoff.
  for (const kind of kinds) {
    const control = controls[kind];
    const start = lisbonMidnight(process.env[control.start]);
    if (!process.env[control.approval] || start === null ||
        !Number.isSafeInteger(paidAt) || paidAt < start || paidAt > Date.now()) return false;
  }
  const proposal = await loadProposal();
  return proposal.companyId === settings.companyId && proposal.revision === settings.revision &&
    kinds.every((kind) => proposal.controls.some((s) => s.kind === kind && s.enabled));
}
