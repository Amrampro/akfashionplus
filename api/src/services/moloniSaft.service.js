import { createHash } from "node:crypto";
import { SaxesParser } from "saxes";
import { setTimeout as delay } from "node:timers/promises";
import { moloniRequest } from "./moloni.service.js";

export function lastClosedMonth() {
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Lisbon",
    year: "numeric",
    month: "numeric",
  }).formatToParts(new Date());
  const part = (key) => Number(local.find((p) => p.type === key).value);
  return new Date(Date.UTC(part("year"), part("month") - 2, 1))
    .toISOString()
    .slice(0, 7);
}

function ensure(condition, reason) {
  if (!condition) throw new Error(reason);
}

export function monthRange(month) {
  ensure(
    typeof month === "string" && /^20\d\d-(0[1-9]|1[012])$/.test(month),
    "mois invalide",
  );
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
  ensure(
    fields.StartDate === range.start && fields.EndDate === range.end,
    "periode",
  );
  return invoices;
}

async function download({ token, path }, signal) {
  ensure(
    token && path?.startsWith("/privateassets/") && !/[?#]|\.\./.test(path),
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
  "query ExportTokenAK($id:Int!, $path:String!){getSAFTXMLToken(companyId:$id,path:$path){errors{field msg} data{token path}}}";

// Moloni ON publishes the actual XML location in extraParams.fullPath, not
// necessarily in path. The token query expects its base64 representation.
function reference(note) {
  const paths = new Set();
  function visit(value, depth = 0) {
    if (!value || depth > 4) return;
    if (typeof value === "string" && /^[{[]/.test(value.trim())) {
      try {
        value = JSON.parse(value);
      } catch {
        return;
      }
    }
    if (typeof value === "object") {
      for (const nested of Object.values(value)) visit(nested, depth + 1);
    } else if (
      typeof value === "string" &&
      value.startsWith("/privateassets/") &&
      value.endsWith(".xml") &&
      !/[?#]|:\/\/|\.\./.test(value)
    ) {
      paths.add(value);
    }
  }
  visit(note.path);
  visit(note.extraParams);
  ensure(paths.size === 1);
  return Buffer.from([...paths][0]).toString("base64");
}

// Never propagate a provider response, signed URL or XML parser text.
export class SaftError extends Error {}

export async function retrieveSaft(id, range, mode, stored, log = () => {}) {
  const signal = AbortSignal.timeout(45000);
  async function request(op, query, variables) {
    const r = await moloniRequest(op, query, variables, signal);
    if (r.result || !r.data) throw new SaftError(r.result || "unavailable");
    return r.data;
  }
  try {
    const company = await request("company", companyQuery, { id });
    if (company.companyId !== id || !company.vat)
      throw new SaftError("mismatch");
    log("[OK] Entreprise et acces API");
    const path =
      mode === "download"
        ? stored.reference
        : await findExport(id, range, mode, request, signal, log);
    const ref = await request("getSAFTXMLToken", tokenQuery, { id, path });
    log("[OK] Jeton XML temporaire");
    const file = await download(ref, signal);
    const digest = createHash("sha256").update(file).digest("hex");
    if (stored && digest !== stored.digest)
      throw new SaftError("saft.invalidFile");
    let invoices;
    try {
      invoices = inspectFile(file, range, company.vat);
    } catch {
      throw new SaftError("saft.invalidFile");
    }
    log(
      "[OK] XML SAF-T PT 1.04_01, entreprise conforme, octets",
      file.length,
      "factures",
      invoices,
    );
    return { file, invoices, digest, reference: path };
  } catch (e) {
    if (e instanceof SaftError) throw e;
    throw new SaftError(signal.aborted ? "timeout" : "unavailable");
  }
}

async function findExport(id, range, mode, request, signal, log) {
  const notes = () => request("notifications", notificationsQuery, {});
  let list = await notes();
  log("[OK] Lecture notifications", list.length);
  let baseline = 0;
  if (mode === "generate") {
    baseline = Math.max(0, ...list.map((n) => n.notificationId));
    const accepted = await request("generateSAFTXML", generate, {
      id,
      options: range.options,
    });
    ensure(accepted === true);
    log("[OK] Demande acceptee, sans e-mail");
  }
  for (const ms of mode === "generate" ? [1000, 2000, 4000, 6000, 8000] : [0]) {
    if (ms) {
      await delay(ms, undefined, { signal });
      list = await notes();
    }
    const candidates = list.filter(
      (n) =>
        n.notificationId > baseline &&
        n.company?.companyId === id &&
        /saf[-_ ]?t/i.test(
          [n.title, n.path, n.titleParams, n.extraParams].join(" "),
        ),
    );
    if (!candidates.length) continue;
    const matches = candidates.filter((n) =>
      [n.path, n.titleParams, n.extraParams].some(
        (v) =>
          typeof v === "string" &&
          v.includes(range.start) &&
          v.includes(range.end),
      ),
    );
    if (mode === "latest") return reference(candidates[0]);
    if (matches.length === 1) return reference(matches[0]);
    if (!matches.length && candidates.length === 1)
      return reference(candidates[0]);
    throw new SaftError("saft.ambiguous");
  }
  throw new SaftError("saft.notFound");
}
