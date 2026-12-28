import { useContext, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  RefreshCw,
  LockKeyhole,
  Clock,
  CheckCircle2,
  Save,
  Search,
  Plus,
  Trash2,
} from "lucide-react";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { post, put } from "../../services/api";

type Props = { companyId: number | null; setLocked: (locked: boolean) => void };
type Mapping = {
  document: string;
  reason: string;
  moloni: string;
  saft: string;
};
type Rules = Record<string, Mapping>;
type Rate = {
  country: string;
  categoryId: number;
  kind: string;
  bps: number;
  evidence: string;
};
export type Draft = {
  companyId: number;
  revision: number;
  version: number;
  stale: boolean;
  categories: { id: number; name: string }[];
  countries: string[];
  categoryRates: Rate[];
  reasons: { code: string; law: string; group: string; available: boolean }[];
  operations: Record<string, string>;
  rates: { name: string; id: number }[];
  rules: Rules;
  controls: {
    kind: "shipping" | "rental" | "deposit" | "giftCard";
    enabled: boolean;
    scheduled: boolean;
    startDate: string | null;
    issues: string[];
    missing: string[];
    services?: { key: string; type: "FT" | "FR"; reference: string; productId: number | null }[];
  }[];
};
type Decision = { reference: string; phase: string; number?: string; amount: number; error?: string };
type Preview = { reference: string; total: number; eventAt: number; hash: string; type: "record" | "FT" | "FR"; treatment: string };
type Entry = {
  id: number;
  document?: Decision;
  actor: number;
  kind: string;
  amount: number;
  reason: string;
  reference: string;
  recordedAt: number;
};
type Account = {
  open: number;
  refund: number;
  compensation: number;
  supplement: number;
  ledger?: {
    state: string;
    actions: string[];
    refunds: { id: number; available: number }[];
  };
  advance: number;
  final: number;
  advanceVat: number | null;
  finalVat: number | null;
  supplementVat: number | null;
  prepaid: boolean;
  entries: Entry[];
  documents?: {
    paidAt: number;
    returnedAt: number | null;
    net: number;
    pendingAdvance: number;
    pendingVat: number;
    references: string[];
    finalReady: boolean;
    finalNet: number;
  } | null;
};
type Line = {
  kind: string;
  gross: number;
  marginPreview?: boolean;
  vat: number | null;
  rate: number | null;
};
export type Review = {
  id: number;
  treatment: string;
  reason: string;
  evidence: string;
  revision: number;
  destination?: string;
};
type Item = Line & {
  guarantee?: Decision;
  settlement?: Decision;
  gift: boolean;
  id: number;
  name: string;
  deposit: number;
  account?: Account;
  category?: string;
  choices: string[];
  m13: boolean;
  review?: Review;
  margin?: number;
  marginWithShipping?: number;
};
type Order = {
  id: number;
  reference: string;
  paidAt: number;
  total: number;
  continental: boolean;
  review: boolean;
  country: string;
  market: string;
  cards: { amount: number; treatment: string }[];
  giftCard: number;
  stripePaid: number;
  rows: Item[];
  shipping: Line[];
  shippingTotal: number;
};
type List = { companyId: number; items: Order[]; more: boolean };
type Voucher = {
  purchase?: Decision;
  expiry?: Decision;
  id: number;
  amount: number;
  reference: string;
  review?: Review;
  ledger?: {
    paidAt: number | null;
    expiresAt: number | null;
    used: number;
    balance: number;
    reserved: number;
    available: number;
    refunded: number;
    expiryReview: number | null;
    canPropose: boolean;
    treatment: string;
    issues: string[];
    history: { type: string; at: number; reference: string; amount: number; after: number; stripe: number | null }[];
  };
};
const base = "/moloni/operations";
const fields = ["document", "reason", "moloni", "saft"] as const;
const empty = { document: "", reason: "", moloni: "", saft: "" };

function useLabels() {
  const { t, language } = useContext(LanguageContext);
  const locale = language === "pt" ? "pt-PT" : language;
  const formatter = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "EUR",
  });
  const dates = new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "Europe/Lisbon",
  });
  return {
    t,
    label: (key: string) => t["moloni.ops." + key],
    percent: (bps: number) => (bps / 100).toLocaleString(locale) + " %",
    money: (n: number) => formatter.format(n / 100),
    date: (n: number) => dates.format(n),
  };
}

export function TaxReview({
  companyId,
  setLocked,
  target,
  subject,
  draft,
  choices,
  previous,
  country,
  disabled,
  refresh,
}: Props & {
  refresh: () => void;
  target: number;
  subject: "item" | "voucher";
  draft?: Draft;
  choices: string[];
  previous?: Review;
  country?: string;
  disabled: boolean;
}) {
  const { label, t } = useLabels();
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const current = previous;
  const [treatment, setTreatment] = useState(subject === "voucher" ? previous?.treatment ?? "VFM" : "");
  function toggle(value: boolean) {
    setLocked(value);
    setOpen(value);
    setFailure("");
  }
  async function submit(form: HTMLFormElement) {
    if (busy || !draft || companyId !== draft.companyId) return;
    const body = Object.fromEntries(new FormData(form));
    if (!window.confirm(label("confirmReview"))) return;
    setBusy(true);
    try {
      await post<Review>(base + "/reviews", {
        ...body,
        companyId,
        target,
        subject,
        version: current?.id ?? 0,
        revision: draft.revision,
        destination: country,
        exportConfirmed: body.exportConfirmed === "on",
      });
      toggle(false);
      refresh();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "moloni.unavailable");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="op-review">
      {current && (
        <small>
          {label("proposed")} · {current.treatment} · {current.evidence} ·{" "}
          {current.reason}
          {(current.revision !== draft?.revision ||
            (country && country !== current.destination)) &&
            " · " + label("check")}
          {subject === "voucher" && current.revision === draft?.revision &&
            " · " + label(current.treatment === "VFU" ? "atIssue" : "deferred")}
        </small>
      )}
      {!open &&
        draft &&
        draft.companyId === companyId &&
        choices.length > 0 && (
          <button
            type="button"
            className="op-propose"
            disabled={disabled}
            onClick={() => toggle(true)}
          >
            {label("proposal")}
          </button>
        )}
      {open && draft && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit(e.currentTarget);
          }}
        >
          <div className="moloni-fields">
            <label>
              {label("treatment")}
              <select required disabled={busy} name="treatment" value={treatment} onChange={(e) => setTreatment(e.target.value)}>
                <option value="">{t["moloni.fiscal.unset"]}</option>
                {subject === "voucher"
                  ? choices.map((k) => (
                      <option key={k} value={k}>
                        {label(k)}
                      </option>
                    ))
                  : draft.reasons
                      .filter((r) => choices.includes(r.code))
                      .map((r) => (
                        <option key={r.code} value={r.code}>
                          {r.code} · {label(r.group)} · {r.law}
                          {!r.available ? " · " + label("missing") : ""}
                        </option>
                      ))}
              </select>
            </label>
            <label>
              {label("evidence")}
              <input
                name="evidence"
                required
                minLength={2}
                maxLength={160}
                disabled={busy}
              />
            </label>
            <label>
              {label("reason")}
              <input
                name="reason"
                required
                minLength={3}
                maxLength={treatment === "M05" ? 470 : 500}
                disabled={busy}
              />
            </label>
          </div>
          {treatment === "M05" && (
            <label>
              <input type="checkbox" required disabled={busy} name="exportConfirmed" /> {label("exportConfirmed")}
            </label>
          )}
          <p>{label(subject === "voucher" ? "vfm" : "conditions")}</p>
          {failure && (
            <p role="alert">{t[failure] || t["moloni.unavailable"]}</p>
          )}
          <div className="supplier-actions">
            <button type="button" onClick={() => toggle(false)} disabled={busy}>
              {t["moloni.purchase.close"]}
            </button>
            <button disabled={busy} type="submit">
              <Save size={16} />
              {t["moloni.fiscal.save"]}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function RateGrid({
  data,
  rows,
  update,
  busy,
}: {
  data: Draft;
  rows: Rate[];
  update: (rows: Rate[]) => void;
  busy: boolean;
}) {
  const { label, percent } = useLabels();
  const [invalid, setInvalid] = useState(false);
  return (
    <details>
      <summary>
        {label("grid")} ({rows.length})
      </summary>
      <p>{label("scope")}</p>
      {rows.map((r, index) => (
        <div className="op-row" key={index}>
          <b>
            {r.country} ·{" "}
            {data.categories.find((c) => c.id === r.categoryId)?.name ??
              r.categoryId}{" "}
            · {label(r.kind)}
          </b>
          <span>
            {percent(r.bps)} · {r.evidence}
          </span>
          <button
            type="button"
            disabled={busy}
            title={label("remove")}
            aria-label={label("remove")}
            onClick={() => update(rows.filter((_, i) => i !== index))}
          >
            <Trash2 size={16} />
          </button>
        </div>
      ))}
      <form
        className="moloni-fields"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const f = new FormData(form);
          const row = {
            country: String(f.get("country")),
            categoryId: Number(f.get("category")),
            kind: String(f.get("kind")),
            evidence: String(f.get("evidence")).trim(),
            bps: Math.round(Number(f.get("rate")) * 100),
          };
          if (
            row.evidence.length < 2 ||
            (row.country === "PT" && row.bps !== 2300) ||
            rows.some(
              (r) =>
                r.country === row.country &&
                r.categoryId === row.categoryId &&
                r.kind === row.kind,
            )
          ) {
            setInvalid(true);
            return;
          }
          update([...rows, row]);
          setInvalid(false);
          form.reset();
        }}
      >
        <label>
          {label("country")}
          <select name="country" required defaultValue="">
            <option value="" disabled />
            {data.countries.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label>
          {label("category")}
          <select name="category" required defaultValue="">
            <option value="" disabled />
            {data.categories.map((c) => (
              <option value={c.id} key={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {label("operation")}
          <select name="kind">
            {["sale", "rental"].map((k) => (
              <option key={k} value={k}>
                {label(k)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {label("rate")} (%)
          <input
            type="number"
            step="0.01"
            min="0.01"
            max="100"
            required
            name="rate"
          />
        </label>
        <label>
          {label("evidence")}
          <input name="evidence" required minLength={2} maxLength={160} />
        </label>
        <button disabled={busy} title={label("add")} aria-label={label("add")}>
          <Plus size={16} />
        </button>
        {invalid && <p role="alert">{label("duplicate")}</p>}
      </form>
    </details>
  );
}

function DraftRules({ companyId, setLocked }: Props) {
  const { t, label } = useLabels();
  const [version, setVersion] = useState(0);
  const { data, error } = useAdminData<Draft>(base + "/rules", version);
  const [changes, setChanges] = useState<Rules>();
  const [rates, setRates] = useState<Rate[]>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const draft = changes ?? data?.rules ?? {};
  function reset() {
    setLocked(false);
    setChanges(undefined);
    setRates(undefined);
    setVersion((v) => v + 1);
  }
  async function save() {
    if (!data || busy || !changes || companyId !== data.companyId) return;
    setBusy(true);
    try {
      await put(base + "/rules", {
        companyId,
        revision: data.revision,
        version: data.version,
        rules: changes,
        categoryRates: rates ?? data.categoryRates,
      });
      setNotice("moloni.ops.saved");
      reset();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "moloni.unavailable");
    } finally {
      setBusy(false);
    }
  }
  if (error || (data && companyId !== data.companyId))
    return <p role="alert">{t[error || "moloni.mismatch"]}</p>;
  if (!data) return <p>{t["moloni.loading"]}</p>;
  return (
    <section className="admin-panel op-review">
      <h3>{label("control.title")}</h3>
      <dl className="op-controls">
        {data.controls?.map(({ kind, enabled, scheduled, startDate, issues, missing, services }) => (
          <div key={kind}>
            <dt>{label("control." + kind)}</dt>
            <dd className="op-state">
              {scheduled ? <Clock size={16} /> : enabled ? <CheckCircle2 size={16} /> : <LockKeyhole size={16} />}
              {scheduled ? t["moloni.issuance.scheduled"] : label(enabled ? "control.on" : "control.off")}
            </dd>
            {enabled && startDate && <dd>
              <time dateTime={startDate}>{startDate.split("-").reverse().join("/")} · 00:00 ({t["moloni.issuance.lisbon"]})</time>
            </dd>}
            <dd>
              {kind === "shipping" && !issues.includes("service") && !issues.includes("sharedService") && (
                <strong>{label("control.shippingLinked")}{issues.length > 0 && " · "}</strong>
              )}
              {kind === "giftCard" && !issues.includes("payment") && !issues.includes("sharedPayment") && (
                <strong>{label("control.linked")}{issues.length > 0 && " · "}</strong>
              )}
              {kind === "rental" && !issues.includes("service") && !issues.includes("sharedService") && (
                <strong>{label("control.rentalLinked")}{!issues.includes("vat") && " · 23 %"}{issues.length > 0 && " · "}</strong>
              )}
              {issues.map((code) => label("control." + code)).join(" · ")}
              {services?.map(service => (
                <p key={service.key}>
                  <strong>{label("doc." + service.key)}</strong><br />
                  {service.reference} · {service.type} · {service.productId
                    ? "Moloni #" + service.productId + " · 23 %"
                    : label("control.service")}
                </p>
              ))}
              {kind === "rental" && <p>{label("control.rentalScope")}</p>}
              {!!missing.length && (
                <p>{label("control.missing")}: {missing.map(label).join(", ")}</p>
              )}
            </dd>
          </div>
        ))}
      </dl>
      <h3>{label("rules")}</h3>
      <p>{label("pending")}</p>
      <p>
        {label("rates")} :{" "}
        {data.rates.map((r) => r.name + " #" + r.id).join(", ") ||
          label("review")}
      </p>
      <details>
        <summary>
          {label("catalogue")} ({data.reasons.length})
        </summary>
        <p>{label("conditions")}</p>
        {data.reasons.map((r) => (
          <div key={r.code} className="op-row">
            <b>
              {r.code} · {label(r.group)}
            </b>
            <span>{r.law}</span>
            <span>{label(r.available ? "present" : "missing")}</span>
          </div>
        ))}
      </details>
      {data.stale && <p role="alert">{t["moloni.fiscal.stale"]}</p>}
      <RateGrid
        data={data}
        busy={busy}
        rows={rates ?? data.categoryRates}
        update={(rows) => {
          setRates(rows);
          setChanges(draft);
          setLocked(true);
          setNotice("");
        }}
      />
      {Object.entries(data.operations).map(([key, treatment]) => {
        const row = draft[key] ?? empty;
        return (
          <details key={key}>
            <summary>
              {label(key)} · {label(treatment)}
            </summary>
            <div className="moloni-fields">
              {fields.map((field) => (
                <label key={field}>
                  {label(field)}
                  <input
                    maxLength={
                      { document: 90, reason: 300, moloni: 60, saft: 30 }[field]
                    }
                    disabled={busy}
                    value={row[field]}
                    onChange={(event) => {
                      setChanges({
                        ...draft,
                        [key]: { ...row, [field]: event.target.value },
                      });
                      setLocked(true);
                      setNotice("");
                    }}
                  />
                </label>
              ))}
            </div>
          </details>
        );
      })}
      {notice && <p role="status">{t[notice] || t["moloni.unavailable"]}</p>}
      <div className="supplier-actions">
        <button
          disabled={busy || !changes}
          onClick={() => {
            setNotice("");
            reset();
          }}
        >
          {t["moloni.fiscal.discard"]}
        </button>
        <button disabled={busy || !changes} onClick={save}>
          <Save size={16} />
          {t["moloni.fiscal.save"]}
        </button>
      </div>
    </section>
  );
}

function FiscalAction({ companyId, setLocked, refresh, kind, id, enabled, editable, decision }: Props & {
  kind: "guarantee" | "supplement" | "voucher" | "expiry";
  id: number;
  enabled: boolean;
  editable: boolean;
  refresh: () => void;
  decision?: Decision;
}) {
  const { t, label, date, money } = useLabels();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  function close() {
    setLocked(false);
    setPreview(undefined);
    setFailed(false);
  }
  async function submit(form?: HTMLFormElement) {
    if (busy || !enabled) return;
    setBusy(true);
    setFailed(false);
    setLocked(true);
    try {
      const input = form && new FormData(form);
      const result = await post<Preview>(base + "/document", {
        companyId, kind, id, action: input ? "confirm" : "preview",
        hash: preview?.hash, evidence: input?.get("evidence"), confirmed: input?.has("confirmed"),
      });
      if (input) {
        close();
        refresh();
      } else setPreview(result);
    } catch {
      setFailed(true);
      if (!preview) setLocked(false);
    } finally { setBusy(false); }
  }
  const title = label("doc." + kind);
  if (decision) return (
    <p className={decision.error ? "ak-invoice-error" : "moloni-message"}>
      {title} · {decision.number || decision.reference} · {money(decision.amount)} ·{" "}
      {decision.error ? label("check") : decision.phase === "recorded"
        ? label("doc.recorded") : t["moloni.invoice." + decision.phase]}
    </p>
  );
  if (!enabled) return <p>{title} · {label("control.off")}</p>;
  return <div className="op-rental">
    {!preview ? (
      <button type="button" disabled={busy || !editable} onClick={() => void submit()}>
        {label("doc.preview")} · {title}
      </button>
    ) : (
      <form onSubmit={e => { e.preventDefault(); void submit(e.currentTarget); }}>
        <p><strong>{preview.reference} · {money(preview.total)}</strong> · {date(preview.eventAt)}</p>
        <p>{preview.type === "record" ? label("doc.noVat") : preview.type + " · 23 %"} · {label("doc." + preview.treatment)}</p>
        <div className="moloni-fields">
          <label>{label("evidence")}<input name="evidence" required minLength={3} maxLength={160} disabled={busy} /></label>
        </div>
        <label><input type="checkbox" name="confirmed" required disabled={busy} /> {label("doc.confirm")}</label>
        <div className="moloni-actions">
          <button type="button" disabled={busy} onClick={close}>{t["moloni.issuance.cancel"]}</button>
          <button type="submit" disabled={busy}>{label(preview.type === "record" ? "doc.record" : "doc.issue")}</button>
        </div>
      </form>
    )}
    {failed && <p role="alert" className="ak-invoice-error">{label("documentBlocked")}</p>}
  </div>;
}

function Rental({
  item,
  account,
  companyId,
  setLocked,
  refresh,
  editable,
  enabled,
  depositsOnly = false,
}: Props & {
  item: Item;
  account: Account;
  refresh: () => void;
  editable: boolean;
  enabled: boolean;
  depositsOnly?: boolean;
}) {
  const { t, money, label, date } = useLabels();
  const [kind, setKind] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const docs = depositsOnly ? null : account.documents;
  const ledger = account.ledger;
  const refunds = kind === "refund" ? ledger?.refunds ?? [] : [];
  const options = [
    ...(docs && docs.pendingAdvance > 0 ? ["advance"] : []),
    ...(ledger?.actions ?? []),
  ];
  async function submit(form: HTMLFormElement) {
    if (busy || !kind) return;
    const input = new FormData(form);
    const raw = String(input.get("amount")).trim();
    const [units, fraction = ""] = raw.split(/[.,]/);
    const amount = Number(units) * 100 + Number(fraction.padEnd(2, "0"));
    const refund = refunds.find((r) => r.id === Number(input.get("refundId")));
    if (
      !/^\d{1,10}([.,]\d{1,2})?$/.test(raw) ||
      amount <= 0 ||
      amount > (kind === "advance" ? account.final : account.open) ||
      (refunds.length > 0 && (!refund || amount > refund.available))
    ) {
      setError("moloni.ops.conflict");
      return;
    }
    const reference = refund ? "Stripe #" + refund.id : String(input.get("reference") ?? "").trim();
    if (
      !window.confirm(
        [
          item.name,
          label(kind),
          money(amount),
          reference,
          label("confirm"),
        ].join("\n"),
      )
    )
      return;
    setBusy(true);
    try {
      await post(base + "/entries", {
        companyId,
        itemId: item.id,
        refundId: refund?.id,
        confirmed: input.has("confirmed"),
        kind,
        amount,
        reference,
        reason: input.get("reason"),
        version: account.entries.length,
      });
      setLocked(false);
      setKind("");
      setBusy(false);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "moloni.unavailable");
      setBusy(false);
    }
  }
  return (
    <div className="op-rental">
      {docs ? (
        <div>
          <strong>{label("rentNet")} : {money(docs.net)}</strong>
          {account.prepaid && (
            <p>{label("advanceDate")} : {date(docs.paidAt)} · {money(item.gross)}</p>
          )}
          {docs.pendingAdvance > 0 && (
            <p>
              <b>{label("advancePending")} : {money(docs.pendingAdvance)}</b>
              {" · "}{label("vat")} {money(docs.pendingVat)}
            </p>
          )}
          {docs.references.length > 0 && account.advanceVat != null && (
            <p>
              {label("advanceDeduction")} : {money(account.advance)}
              {" · "}{label("vat")} {money(account.advanceVat)}
              {" · "}{docs.references.join(", ")}
            </p>
          )}
          {docs.finalReady && docs.returnedAt && account.finalVat != null ? (
            <p>
              <b>{label(item.settlement ? "finalDocument" : "rentalFinal")} · {date(docs.returnedAt)}</b>
              {" · "}{label("rentNet")} {money(docs.finalNet)}
              {" · "}{label("vat")} {money(account.finalVat)}
              {" · "}{label("final")} : {money(account.final)}
            </p>
          ) : (
            <p>{label(docs.pendingAdvance ? "needsAdvance" : "awaitReturn")}</p>
          )}
        </div>
      ) : !depositsOnly && <p>{label("review")}</p>}
      {!depositsOnly && item.settlement && (
        <p className={item.settlement.error ? "ak-invoice-error" : "moloni-message"}>
          {item.settlement.reference} · {money(item.settlement.amount)} · {label("finalDocument")} :{" "}
          {item.settlement.number || (item.settlement.error ? label("check") : t["moloni.invoice." + item.settlement.phase])}
        </p>
      )}
      {item.deposit > 0 && ledger && (
        <div>
          <strong>{label(ledger.state)}</strong>
          <dl className="op-deposit">
            {(["deposit", "refund", "compensation", "supplement", "open"] as const).map((field) => (
              <div key={field}>
                <dt>{label(field === "open" ? "depositBalance" : field)}</dt>
                <dd>{field === "open" && ledger.state === "depositReview"
                  ? label("review")
                  : money(field === "deposit" ? item.deposit : account[field])}</dd>
              </div>
            ))}
          </dl>
          {account.supplement > 0 && (
            <p>{label("supplementVat")} : {account.supplementVat == null
              ? label("review") : money(account.supplementVat)}</p>
          )}
        </div>
      )}
      {depositsOnly && ledger && ledger.state !== "depositReview" && (
        <FiscalAction kind="guarantee" id={item.id} decision={item.guarantee}
          {...{companyId, setLocked, refresh, editable, enabled}} />
      )}
      {account.entries.filter((e) => !depositsOnly || e.kind !== "advance").map((e) => (
        <div key={e.id}><p>
          {date(e.recordedAt)} · {label(e.kind)} · {money(e.amount)} ·{" "}
          {e.reference} · {e.reason} · {label("depositActor")} #{e.actor}
        </p>
        {depositsOnly && e.kind === "supplement" && item.guarantee && (
          <FiscalAction kind="supplement" id={e.id} decision={e.document}
            {...{companyId, setLocked, refresh, editable, enabled}} />
        )}
        </div>
      ))}
      {options.length > 0 && !kind && (
        <button
          disabled={!editable}
          onClick={() => {
            setKind(options[0]);
            setLocked(true);
            setError("");
          }}
        >
          {label("record")}
        </button>
      )}
      {kind && (
        <form
          key={kind}
          onSubmit={(e) => {
            e.preventDefault();
            void submit(e.currentTarget);
          }}
        >
          <div className="moloni-fields">
            <label>
              {label("operation")}
              <select
                value={kind}
                disabled={busy}
                onChange={(e) => { setKind(e.target.value); setError(""); }}
              >
                {options.map((k) => (
                  <option key={k} value={k}>
                    {label(k)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {label("amount")} (€)
              <input
                required
                inputMode="decimal"
                name="amount"
                disabled={busy}
              />
            </label>
            {refunds.length ? (
              <label>
                {label("depositStripe")}
                <select required disabled={busy} name="refundId" defaultValue="">
                  <option value="" disabled>{label("depositStripe")}</option>
                  {refunds.map((r) => (
                    <option key={r.id} value={r.id}>Stripe #{r.id} · {money(r.available)}</option>
                  ))}
                </select>
              </label>
            ) : <label>
              {label("reference")}
              <input
                name="reference"
                required
                minLength={2}
                maxLength={100}
                disabled={busy}
              />
            </label>}
            <label>
              {label("justification")}
              <input
                name="reason"
                required
                minLength={3}
                maxLength={500}
                disabled={busy}
              />
            </label>
          </div>
          {kind !== "advance" && (
            <label className="op-deposit-confirm">
              <input name="confirmed" type="checkbox" required disabled={busy} />
              {label(refunds.length ? "confirmStripe" : "confirm_" + kind)}
            </label>
          )}
          {error && <p role="alert">{t[error] || t["moloni.unavailable"]}</p>}
          <div className="supplier-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setKind("");
                setLocked(false);
              }}
            >
              {t["moloni.purchase.close"]}
            </button>
            <button disabled={busy}>
              <Save size={16} />
              {label("record")}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function VoucherRow({ card, companyId, draft, setLocked, refresh, editing }: Props & {
  card: Voucher; draft?: Draft; refresh: () => void; editing: boolean;
}) {
  const { t, label, date, money } = useLabels();
  const ledger = card.ledger;
  const actions = { companyId, setLocked, refresh, id: card.id, editable: !editing,
    enabled: !!draft?.controls.some(c => c.kind === "giftCard" && c.enabled && !c.scheduled) };
  return (
    <article className="admin-panel op-voucher">
      <div className="moloni-meta">
        <strong>{card.reference} · {money(Math.round(card.amount * 100))}</strong>
        {ledger?.paidAt && <span>{date(ledger.paidAt)}</span>}
        {ledger?.expiresAt && <span>{label("expires")} : {date(ledger.expiresAt)}</span>}
      </div>
      {!ledger ? <p>{label("voucherOrigin")}</p> : <>
        <dl className="op-deposit">
          {(["used", "balance", "reserved", "available", "refunded"] as const).map((field) => (
            <div key={field}>
              <dt>{label("voucher_" + field)}</dt>
              <dd>{!ledger.canPropose && field === "available" ? label("review") : money(ledger[field])}</dd>
            </div>
          ))}
        </dl>
        {ledger.issues.map((key) => (
          <p key={key} className="ak-invoice-error">{key === "cardRefund" ? t["moloni.special.cardRefund"] : label(key)}</p>
        ))}
        {ledger.treatment !== "review" && <p>{t["moloni.special." + ledger.treatment]}</p>}
        {ledger.expiryReview != null && (
          <p className="moloni-message"><b>{money(ledger.expiryReview)}</b> · {t["moloni.special.cardExpiry"]}</p>
        )}
        {ledger.history.length > 0 && (
          <details>
            <summary>{label("voucherHistory")} ({ledger.history.length})</summary>
            {ledger.history.map((event, index) => (
              <div key={index} className="op-row">
                <b>{event.reference} · {date(event.at)}</b>
                <span>{label("voucher_" + event.type)} : {money(event.amount)}</span>
                <span>{label("balance")} : {money(event.after)}</span>
                {!!event.stripe && <small>{label("voucherStripe")} : {money(event.stripe)}</small>}
              </div>
            ))}
          </details>
        )}
        <TaxReview companyId={companyId} setLocked={setLocked} refresh={refresh} subject="voucher"
          draft={draft} target={card.id} previous={card.review} disabled={editing}
          choices={ledger.canPropose && !card.purchase ? ["VFU", "VFM"] : []} />
        {(card.purchase || ledger.treatment !== "review") &&
          <FiscalAction {...actions} kind="voucher" decision={card.purchase} />}
        {(card.expiry || (card.purchase && !!ledger.expiryReview)) &&
          <FiscalAction {...actions} kind="expiry" decision={card.expiry} />}
      </>}
    </article>
  );
}

export default function MoloniOperationsPanel({ companyId, setLocked, onlyCards = false }: Props & { onlyCards?: boolean }) {
  const { t, label, money, date, percent } = useLabels();
  const [tab, setTab] = useState(onlyCards ? "vouchers" : "orders");
  const depositsOnly = tab === "deposits";
  const vouchers = tab === "vouchers";
  const [editing, setEditing] = useState(false);
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const lock = (value: boolean) => {
    setEditing(value);
    setLocked(value);
  };
  const query = "&page=" + page + "&search=" + encodeURIComponent(search);
  const orders = useAdminData<List>(
    tab !== "rules" && !vouchers
      ? base + "?scope=" + tab + query
      : "",
    version,
  );
  const cards = useAdminData<{ companyId: number; items: Voucher[]; more: boolean }>(
    vouchers ? "/moloni/special?kind=cards" + query : "", version);
  const { data, error } = vouchers ? cards : orders;
  const catalog = useAdminData<Draft>(
    tab !== "rules" ? base + "/rules" : "",
    version,
  );
  function refresh() {
    setVersion((v) => v + 1);
  }
  const fiscal = (line: Line) =>
    line.vat != null && line.rate
      ? label("rate") + " " + percent(line.rate) + " · " + money(line.vat)
      : label("review");
  return (
    <section className="op-review">
      {!onlyCards && <div className="finance-switch">
        {["orders", "deposits", "vouchers", "rules"].map((k) => (
          <button
            key={k}
            disabled={editing}
            aria-pressed={tab === k}
            onClick={() => { setTab(k); setPage(1); setSearch(""); }}
          >
            {label(k)}
          </button>
        ))}
      </div>}
      {tab === "rules" ? (
        <DraftRules companyId={companyId} setLocked={lock} />
      ) : (
        <>
          <p className="moloni-message">{label(vouchers ? "vfm" : depositsOnly ? "depositNote" : "preview")}</p>
          {catalog.error && (
            <p role="alert">{t[catalog.error] || t["moloni.unavailable"]}</p>
          )}
          <form
            key={tab}
            className="supplier-actions"
            onSubmit={(e) => {
              e.preventDefault();
              if (editing) return;
              setSearch(
                String(new FormData(e.currentTarget).get("search")).trim(),
              );
              setPage(1);
              refresh();
            }}
          >
            <input
              aria-label={label(vouchers ? "voucherSearch" : "search")}
              name="search"
              maxLength={80}
              placeholder={label(vouchers ? "voucherSearch" : "search")}
              disabled={editing}
            />
            <button
              disabled={editing}
              title={label("search")}
              aria-label={label("search")}
            >
              <Search size={16} />
            </button>
            <button
              disabled={editing}
              type="button"
              onClick={refresh}
              title={t["inventory.refresh"]}
              aria-label={t["inventory.refresh"]}
            >
              <RefreshCw size={16} />
            </button>
          </form>
          {error || (data && data.companyId !== companyId) ? (
            <p role="alert">{t[error || "moloni.mismatch"]}</p>
          ) : !data ? (
            <p>{t["moloni.loading"]}</p>
          ) : data.items.length === 0 ? (
            <p>{depositsOnly ? label("depositEmpty") : t["moloni.special.empty"]}</p>
          ) : vouchers ? (
            cards.data?.items.map((card) => <VoucherRow key={card.id} card={card} companyId={companyId}
              draft={catalog.data} setLocked={lock} refresh={refresh} editing={editing} />)
          ) : (
            orders.data?.items.map((order) => (
              <article key={order.id} className="admin-panel">
                <div className="moloni-meta">
                  <strong>
                    {order.reference}{order.country && " · " + order.country}
                    {!depositsOnly && " · " + label(order.market) + " · " + money(order.total)}
                  </strong>
                  {!!order.paidAt && <span>{date(order.paidAt)}</span>}
                </div>
                {!order.continental && (
                  <p>
                    {label(
                      depositsOnly
                        ? !order.country ? "depositCountry" : order.country === "PT" ? "depositPostal" : "depositOutside"
                        : order.market === "domestic" ? "territory" : "conditions",
                    )}
                  </p>
                )}
                {order.review && !depositsOnly && <p>{label("check")}</p>}
                {order.rows.filter((item) => !depositsOnly || item.deposit > 0).map((item) => (
                  <div key={item.id}>
                    <div className="op-row">
                      <b>
                        {item.gift && label("gift") + " · "}{label(item.kind)} · {item.name}
                        {item.category && " · " + item.category}
                      </b>
                      {depositsOnly ? <span>#{item.id}</span> : <>
                        <span>{money(item.gross)}</span>
                        <span>{fiscal(item)}</span>
                      </>}
                    </div>
                    {item.kind === "second_hand" && (
                      <small>
                        {label(item.m13 ? "evidenceOk" : "evidenceMissing")}
                      </small>
                    )}
                    {item.margin != null && (
                      <p>
                        {label(item.marginWithShipping != null ? "marginWithShipping" : "grossMargin")} :{" "}
                        {money(item.marginWithShipping ?? item.margin)}
                      </p>
                    )}
                    {!depositsOnly && <TaxReview
                      companyId={companyId}
                      draft={catalog.data}
                      setLocked={lock}
                      refresh={refresh}
                      subject="item"
                      target={item.id}
                      choices={item.choices}
                      country={order.country}
                      previous={item.review}
                      disabled={editing || order.review}
                    />}
                    {depositsOnly && !item.account && (
                      <p>
                        <strong>{label("deposit")} : {money(item.deposit)}</strong>
                        {" · "}{label("depositHistory")}
                      </p>
                    )}
                    {item.account && (
                      <Rental
                        enabled={!!catalog.data?.controls.some(c => c.kind === "deposit" && c.enabled && !c.scheduled)}
                        depositsOnly={depositsOnly}
                        companyId={companyId}
                        setLocked={lock}
                        item={item}
                        account={item.account}
                        editable={
                          !editing &&
                          order.continental &&
                          (!order.review || item.deposit > 0)
                        }
                        refresh={refresh}
                      />
                    )}
                  </div>
                ))}
                {!depositsOnly && order.shipping.map((line) => (
                  <div className="op-row" key={line.kind + ":" + line.rate}>
                    <b>
                      {t["moloni.fiscal.shipping"]} · {label(line.kind)}
                    </b>
                    <span>{money(line.gross)}</span>
                    <span>{line.marginPreview ? label("shippingMargin") : fiscal(line)}</span>
                  </div>
                ))}
                {!depositsOnly && order.shippingTotal > 0 && !order.shipping.length && (
                  <p>
                    {t["moloni.fiscal.shipping"]} : {money(order.shippingTotal)}{" "}
                    · {label("review")}
                  </p>
                )}
                {!depositsOnly && order.cards.map((card, index) => (
                  <p key={index}>
                    {label("cardUse")} : {money(card.amount)} ·{" "}
                    {label(card.treatment)}
                    {card.treatment !== "review" &&
                      " · " +
                        label(
                          card.treatment === "VFM" ? "underlying" : "atIssue",
                        )}
                  </p>
                ))}
                {!depositsOnly && order.cards.length > 0 && order.stripePaid > 0 && (
                  <p>{label("voucherStripe")} : {money(order.stripePaid)}</p>
                )}
              </article>
            ))
          )}
          <div className="supplier-actions">
            <button
              disabled={editing || page === 1}
              onClick={() => setPage(page - 1)}
              title={t["moloni.sync.previous"]}
              aria-label={t["moloni.sync.previous"]}
            >
              <ArrowLeft size={16} />
            </button>
            {page}
            <button
              disabled={editing || !data?.more}
              onClick={() => setPage(page + 1)}
              title={t["moloni.sync.next"]}
              aria-label={t["moloni.sync.next"]}
            >
              <ArrowRight size={16} />
            </button>
          </div>
        </>
      )}
    </section>
  );
}
