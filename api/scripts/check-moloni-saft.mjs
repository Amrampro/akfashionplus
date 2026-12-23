// Standalone diagnostic. No database, worker, email, invoicing or AT submission.
// --read=YYYY-MM checks an existing notification; only --generate requests an export.
import { config } from "dotenv";
import { SaxesParser } from "saxes";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { moloniConfig, moloniRequest } from "../src/services/moloni.service.js";

function ensure(condition, reason) {
  if (!condition) throw new Error(reason);
}

export function monthRange(month) {
  ensure(/^20\d\d-(0[1-9]|1[012])$/.test(month), "mois invalide");
  const [year, m] = month.split("-").map(Number);
  const first = Date.UTC(year, m - 1, 1);
  const next = Date.UTC(year, m, 1);
  // Lisbon is UTC in winter and UTC+1 in summer. Resolve the two boundaries
  // separately so months containing a clock change are not truncated.
  const hour = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Lisbon",
    hourCycle: "h23",
    hour: "2-digit",
  });
  const midnight = (ms) => ms - Number(hour.format(ms)) * 3600000;
  ensure(midnight(next) <= Date.now(), "mois non termine");
  return {
    start: month + "-01",
    end: new Date(next - 1).toISOString().slice(0, 10),
    options: {
      dateStart: new Date(midnight(first)).toISOString(),
      dateEnd: new Date(midnight(next) - 1000).toISOString(),
    },
  };
}

export function inspectFile(buffer, range, vat) {
  const prologue = buffer.subarray(0, 160).toString("ascii");
  const encoding = /windows-1252/i.test(prologue) ? "windows-1252" : "utf-8";
  const xml = new TextDecoder(encoding, { fatal: true }).decode(buffer);
  const parser = new SaxesParser({ xmlns: true });
  const fields = Object.create(null);
  const stack = [];
  let invoices = 0;
  parser.on("doctype", () => {
    throw new Error("DTD interdite");
  });
  parser.on("opentag", ({ local, uri }) => {
    if (!stack.length)
      ensure(
        local === "AuditFile" &&
          uri === "urn:OECD:StandardAuditFile-Tax:PT_1.04_01",
        "format",
      );
    stack.push(local);
    if (local === "Invoice" && stack.at(-2) === "SalesInvoices") invoices++;
  });
  parser.on("text", (value) => {
    if (stack.length === 3 && stack[1] === "Header")
      fields[stack[2]] = value.trim();
  });
  parser.on("closetag", () => stack.pop());
  parser.write(xml).close();
  ensure(
    fields.AuditFileVersion === "1.04_01" && fields.TaxAccountingBasis === "F",
    "type",
  );
  ensure(
    /^(PT)?\d{9}$/.test(vat) &&
      fields.TaxRegistrationNumber === vat.replace(/^PT/, ""),
    "entreprise",
  );
  for (const date of [fields.StartDate, fields.EndDate])
    ensure(/^\d{4}-\d{2}-\d{2}$/.test(date), "dates");
  console.log(
    "[OK] XML SAF-T PT 1.04_01, entreprise conforme, octets",
    buffer.length,
    "factures",
    invoices,
  );
  console.log("[INFO] Periode XML", fields.StartDate, fields.EndDate);
  ensure(
    fields.StartDate === range.start && fields.EndDate === range.end,
    "periode",
  );
}

async function download({ token, path, filename }, signal) {
  ensure(
    token &&
      filename?.toLowerCase().endsWith(".xml") &&
      path?.startsWith("/privateassets/") &&
      !path.includes(".."),
    "reference XML",
  );
  const url = new URL("https://mediaapi.moloni.org");
  url.pathname = path;
  url.searchParams.set("jwt", token);
  const response = await fetch(url, { signal, redirect: "error" });
  ensure(response.ok, "media HTTP " + response.status);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    ensure(bytes <= 32 * 1024 * 1024, "taille limite");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const notificationsQuery =
  "query ExportNotesAK { notifications(options:{order:[{field:notificationId,sort:DESC}],pagination:{page:1,qty:20}}) { errors {field msg} data {notificationId company { companyId } title path titleParams extraParams} } }";
const companyQuery =
  "query ExportCompanyAK($id:Int!) { company(companyId:$id){errors{field msg} data{companyId vat}} }";
const generate =
  "mutation ExportAK($id:Int!, $options:SAFTOptions!){generateSAFTXML(companyId:$id,options:$options){errors{field msg} data}}";
const tokenQuery =
  "query ExportTokenAK($id:Int!, $path:String!){getSAFTXMLToken(companyId:$id,path:$path){errors{field msg} data{filename token path}}}";

// Some notification fields are JSON encoded. Never print their values or
// follow a notification URL: only the company-scoped token query may use it.
function exportPath(note) {
  const paths = new Set();
  for (const raw of [note.path, note.extraParams, note.titleParams]) {
    if (!raw) continue;
    let values = [raw];
    if (raw.startsWith("{") || raw.startsWith("[")) {
      try {
        values = Object.values(JSON.parse(raw));
      } catch {
        continue;
      }
    }
    for (const v of values) {
      if (
        typeof v === "string" &&
        /\.xml$/i.test(v) &&
        !/[?#]|:\/\/|\.\./.test(v)
      )
        paths.add(v);
    }
  }
  console.log(
    "[INFO] References XML",
    paths.size,
    "parametres",
    !!note.extraParams,
  );
  if (note.path && paths.has(note.path)) return note.path;
  const files = [...paths].filter((v) => v.includes("/"));
  if (files.length === 1) return files[0];
  if (paths.size === 1) return [...paths][0];
  return note.path;
}

export async function diagnostic(args) {
  let stage = "mode off obligatoire";
  try {
    ensure(process.env.MOLONI_INVOICE_MODE === "off");
    console.log("[OK] Emission off");
    stage = "utiliser --read=AAAA-MM ou --generate=AAAA-MM";
    const arg = args[0]?.match(/^--(generate|read)=(\d{4}-\d{2})$/);
    ensure(args.length === 1 && arg);
    stage = "mois complet requis";
    const range = monthRange(arg[2]);
    console.log("[INFO] Lisbonne", range.start, range.end);
    const signal = AbortSignal.timeout(45000);
    const { companyId: id, keyStatus } = moloniConfig();
    stage = "configuration";
    ensure(id && keyStatus === "configured");
    async function request(op, query, variables) {
      stage = op;
      const r = await moloniRequest(op, query, variables, signal);
      if (r.result) stage += " " + r.result;
      ensure(!r.result && r.data);
      return r.data;
    }
    const company = await request("company", companyQuery, { id });
    ensure(company.companyId === id && company.vat);
    console.log("[OK] Entreprise et acces API");
    const notes = () => request("notifications", notificationsQuery, {});
    let list = await notes();
    console.log("[OK] Lecture notifications", list.length);
    let baseline = 0;
    if (arg[1] === "generate") {
      baseline = Math.max(0, ...list.map((n) => n.notificationId));
      ensure(
        (await request("generateSAFTXML", generate, {
          id,
          options: range.options,
        })) === true,
      );
      console.log("[OK] Demande acceptee, sans e-mail");
      list = [];
    }
    for (const ms of [0, 1000, 2000, 4000, 6000, 8000]) {
      if (ms) {
        if (arg[1] === "read") break;
        await delay(ms, undefined, { signal });
        list = await notes();
      }
      const candidates = list.filter(
        (n) =>
          n.notificationId > baseline &&
          (!n.company || n.company.companyId === id) &&
          /saf[-_ ]?t/i.test(
            [n.title, n.path, n.titleParams, n.extraParams].join(" "),
          ),
      );
      stage = "notification SAF-T introuvable";
      if (!candidates.length) {
        if (ms === 8000 || arg[1] === "read")
          console.log(
            "[INFO] Notifications nouvelles",
            list.filter((n) => n.notificationId > baseline).length,
          );
        continue;
      }
      const matches = candidates.filter((n) =>
        [n.path, n.titleParams, n.extraParams].some(
          (v) => v?.includes(range.start) && v.includes(range.end),
        ),
      );
      stage = "notification ambigue";
      ensure(
        matches.length === 1 || (!matches.length && candidates.length === 1),
      );
      const note = matches[0] ?? candidates[0];
      console.log(
        "[OK] Notification SAF-T, entreprise identifiee",
        !!note.company,
        "chemin",
        !!note.path,
        "dates",
        !!matches.length,
      );
      stage = "chemin absent";
      const path = exportPath(note);
      ensure(path && !/[?#]|:\/\/|\.\./.test(path));
      const ref = await request("getSAFTXMLToken", tokenQuery, {
        id,
        path,
      });
      console.log("[OK] Jeton XML temporaire");
      stage = "telechargement";
      const file = await download(ref, signal);
      console.log("[OK] Transfert XML en memoire");
      stage = "controle XML, societe ou periode";
      inspectFile(file, range, company.vat);
      console.log("[OK] Periode conforme, fin sans emission");
      return true;
    }
    throw new Error("export indisponible");
  } catch {
    // Do not log provider messages, paths, credentials, XML or the signed URL.
    console.log("[BLOQUE]", stage);
    if (stage === "notification SAF-T introuvable")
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
