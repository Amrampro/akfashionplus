// Standalone diagnostic. No database, worker, email, invoicing or AT submission.
// --read=YYYY-MM checks an existing notification. --latest selects the most
// recent company export and verifies its dates. Only --generate requests one.
import { config } from "dotenv";
import { pathToFileURL } from "node:url";
import { moloniConfig } from "../src/services/moloni.service.js";
import {
  monthRange,
  retrieveSaft,
  SaftError,
} from "../src/services/moloniSaft.service.js";
export { inspectFile, monthRange } from "../src/services/moloniSaft.service.js";

export async function diagnostic(args) {
  let stage = "mode off obligatoire";
  try {
    if (process.env.MOLONI_INVOICE_MODE !== "off") throw new Error();
    console.log("[OK] Emission off");
    stage = "utiliser --read=AAAA-MM, --latest=AAAA-MM ou --generate=AAAA-MM";
    const arg = args[0]?.match(/^--(generate|read|latest)=(\d{4}-\d{2})$/);
    if (!arg || args.length !== 1) throw new Error();
    stage = "mois complet requis";
    const range = monthRange(arg[2]);
    console.log("[INFO] Lisbonne", range.start, range.end);
    stage = "configuration";
    const { companyId, keyStatus } = moloniConfig();
    if (!companyId || keyStatus !== "configured") throw new Error();
    await retrieveSaft(companyId, range, arg[1], null, console.log);
    console.log("[OK] Periode conforme, fin sans emission");
    return true;
  } catch (e) {
    console.log("[BLOQUE]", e instanceof SaftError ? e.message : stage);
    if (e instanceof SaftError && e.message === "saft.notFound")
      console.log("[INFO] Relire avec --read sans regenerer");
    return false;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  config({ quiet: true });
  if (!(await diagnostic(process.argv.slice(2)))) process.exitCode = 1;
}
