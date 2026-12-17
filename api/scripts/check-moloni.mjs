import "dotenv/config";
import { db } from "../src/config/database.js";
import {
  moloniConfig,
  readMoloniFiscalData,
} from "../src/services/moloni.service.js";
import {
  fiscalCatalog,
  fiscalSettings,
  reconcile,
} from "../src/services/moloniFiscal.service.js";
import { invoiceConfig } from "../src/services/moloniInvoices.service.js";

// Diagnostic only: SELECTs and Moloni queries, never a worker or a mutation.
function check(ok, message) {
  console.log(ok ? "[OK]" : "[BLOQUE]", message);
  if (!ok) process.exitCode = 1;
  return !!ok;
}

async function inspect() {
  const { companyId, keyStatus } = moloniConfig();
  const { mode, revision, issueApproved } = invoiceConfig();
  const env = process.env;
  console.log("Moloni ON | mode : " + mode + " | controle en lecture seule");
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
  if (mode === "issue")
    check(
      issueApproved,
      "Autorisation pour cette entreprise et cette version fiscale",
    );
  if (!validCompany || !key) return;
  if (!check(env.DB_NAME && env.DB_USER, "Base de donnees explicite")) return;
  const [markers] = await db.execute(
    "SELECT version FROM schema_migrations WHERE version='commercial_014'",
  );
  if (!check(markers.length === 1, "Migration commercial_014")) return;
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
  const required = [
    "series.FR",
    "priceBasis",
    "payments.stripe",
    "PT.sale",
    "AO.sale",
  ];
  if (env.MOLONI_CREDIT_WRITES_ENABLED === "true") required.push("series.NC");
  const missing = required.filter((k) => !draft[k]);
  check(
    !missing.length,
    "Parametres de vente PT/AO" +
      (missing.length ? " manquants : " + missing.join(", ") : ""),
  );
  check(
    !(
      draft.priceBasis === "exclusive" &&
      [draft["PT.sale"], draft["AO.sale"]].some((v) => v?.startsWith("vat:"))
    ),
    "Prix compatibles avec le total encaisse",
  );
  const services = ["shipping", "rental", "deposit", "gift"];
  for (const kind of ["second_hand", ...services]) {
    const id = env["MOLONI_" + kind.toUpperCase() + "_PRODUCT_ID"];
    if (
      !draft["PT." + kind] ||
      !draft["AO." + kind] ||
      (kind !== "second_hand" && !/^[1-9]\d*$/.test(id || ""))
    )
      console.log(
        "[REVUE]",
        kind,
        ": configuration partielle, verifier avant utilisation",
      );
  }
  if (!draft["payments.gift_card"])
    console.log("[REVUE] Paiement par carte cadeau non associe");
  if (!env.MOLONI_CONSUMER_CUSTOMER_ID)
    console.log(
      "[REVUE] Commande sans profil de facturation : client par defaut absent",
    );
  const [[links]] = await db.execute(
    `SELECT COUNT(*) n FROM product_variants v JOIN products p ON p.id=v.product_id
    LEFT JOIN moloni_entity_links l ON l.company_id=? AND l.kind='variant' AND l.local_id=v.id
    WHERE p.status='active' AND l.remote_id IS NULL`,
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
  await inspect();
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
