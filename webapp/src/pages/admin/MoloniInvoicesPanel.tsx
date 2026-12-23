import { useContext, useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  CalendarClock,
  Power,
  Pause,
  CircleCheck,
  Download,
  FileText,
  History,
  ListRestart,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { downloadDocument, post } from "../../services/api";

type Entry = {
  id: number;
  kind: string;
  label: string;
  referenceCode: string | null;
  timeMs: number;
  remoteId: number | null;
  number: string | null;
  state: string;
  phase: string | null;
  reason: string | null;
  mode?: string;
  amount?: number;
  checkedAt?: number;
  retryAt?: number;
  attempts?: number;
  actorId?: number;
  action?: string;
};
type Selection = "off" | "scheduled" | "issue";
type Overview = {
  policy: {
    version: number;
    status: Selection | "blocked";
    selection: Selection;
    startsAt: number | null;
    firstDate: string;
    series: string | null;
    serverReady: boolean;
    canEnable: boolean;
    canStartNow: boolean;
  };
  companyId: number | null;
  purchases: boolean;
  mode: string;
  revision: number;
  counts: Record<string, number>;
  items: Entry[];
  page: number;
  pages: number;
};
type Props = {
  ready: boolean;
  companyId: number | null;
  setLocked: (locked: boolean) => void;
  onRecover: (kind: string, id: number) => void;
};
const initial = {
  view: "documents",
  kind: "",
  state: "",
  search: "",
  month: "",
  page: "1",
};

export default function MoloniInvoicesPanel({
  ready,
  companyId,
  setLocked,
  onRecover,
}: Props) {
  const { t, language } = useContext(LanguageContext);
  const label = (key: string) => t["moloni.admin." + key];
  const explain = (key: string) =>
    t["moloni.invoice." + key] ||
    t["moloni." + key] ||
    t[key] ||
    t["moloni.unavailable"];
  const [version, setVersion] = useState(0);
  const [filters, setFilters] = useState(initial);
  const [term, setTerm] = useState("");
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [choice, setChoice] = useState<Selection | null>(null);
  const [date, setDate] = useState("");
  const { data, error } = useAdminData<Overview>(
    "/moloni/documents?" + new URLSearchParams(filters),
    version,
  );
  const history = filters.view === "history";
  const locale = language === "pt" ? "pt-PT" : language;
  const policy = data?.policy;
  const fiscal = (key: string) => t["moloni.issuance." + key];
  const start = policy?.startsAt;
  useEffect(() => {
    if (!start || policy?.status !== "scheduled" || choice) return;
    const timer = window.setTimeout(
      () => setVersion((v) => v + 1),
      Math.max(10000, Math.min(86400000, start - Date.now() + 1000)),
    );
    return () => window.clearTimeout(timer);
  }, [start, policy?.status, choice, version]);
  const launch =
    start &&
    new Intl.DateTimeFormat(locale, {
      timeZone: "Europe/Lisbon",
      dateStyle: "medium",
      timeStyle: "short",
      hourCycle: "h23",
    }).format(start);
  const dates = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const money = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "EUR",
  });
  const disabled = !!busy || !ready || !data || companyId !== data.companyId;
  const kinds = [
    "FR",
    ...(data?.purchases ? ["FF"] : []),
    "NC",
    ...(history
      ? ["customer", "variant", ...(data?.purchases ? ["supplier"] : [])]
      : []),
  ];
  const states = history
    ? ["all", "ok", "blocked"]
    : ["all", "issued", "draft", "pending", "blocked", "void"];

  function change(patch: Partial<typeof initial>) {
    setChoice(null);
    setFailure("");
    setNotice("");
    setFilters((prev) => ({ ...prev, page: "1", ...patch }));
    if (patch.search !== undefined) setTerm(patch.search);
  }
  async function saveMode() {
    if (
      !data ||
      !policy ||
      !choice ||
      busy ||
      !companyId ||
      companyId !== data.companyId
    )
      return;
    setBusy("issuance");
    setLocked(true);
    setFailure("");
    setNotice("");
    try {
      await post("/moloni/issuance", {
        companyId,
        selection: choice,
        confirmed: true,
        revision: data.revision,
        version: policy.version,
        series: policy.series,
        date: choice === "scheduled" ? date : null,
      });
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "moloni.unavailable");
    } finally {
      setChoice(null);
      setBusy("");
      setLocked(false);
      setVersion((v) => v + 1);
    }
  }
  async function run(row: Entry, action: "pdf" | "check" | "retry") {
    if (disabled) return;
    const path = "/moloni/documents/" + row.kind + "/" + row.id;
    setBusy(row.kind + row.id);
    setLocked(true);
    setFailure("");
    setNotice("");
    try {
      if (action === "pdf")
        await downloadDocument(
          path + "/pdf?companyId=" + companyId,
          row.kind + "-" + row.id + ".pdf",
        );
      else if (action === "retry") {
        await post("/moloni/invoices/" + row.id + "/retry", { companyId });
        setNotice("queued");
      } else {
        const result = await post<{ state: string }>(path + "/check", {
          companyId,
        });
        setNotice(result.state);
      }
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "moloni.unavailable");
    } finally {
      setBusy("");
      setLocked(false);
      setVersion((v) => v + 1);
    }
  }

  return (
    <section
      className="ak-sync ak-register"
      data-history={history}
      aria-busy={!!busy}
    >
      <div className="ak-invoice-heading">
        <div
          className="finance-switch"
          role="group"
          aria-label={label("title")}
        >
          {["documents", "history"].map((view) => (
            <button
              type="button"
              key={view}
              disabled={!!busy}
              aria-pressed={filters.view === view}
              onClick={() => change({ ...initial, view })}
            >
              {view === "documents" ? (
                <FileText size={16} />
              ) : (
                <History size={16} />
              )}
              {label(view)}
            </button>
          ))}
        </div>
        {data && (
          <div className="ak-register-mode">
            <strong>
              {data.mode === "draft"
                ? t["moloni.invoice.mode.draft"]
                : fiscal("title") + " : " + fiscal(data.policy.status)}
            </strong>
            <small>
              {t["moloni.invoice.revision"]}{" "}
              {data.revision || t["moloni.fiscal.unset"]}
            </small>
          </div>
        )}
        <button
          type="button"
          disabled={!!busy}
          title={t["inventory.refresh"]}
          aria-label={t["inventory.refresh"]}
          onClick={() => {
            setChoice(null);
            setFailure("");
            setNotice("");
            setVersion((v) => v + 1);
          }}
        >
          <RefreshCw size={17} />
        </button>
      </div>
      {!ready && (
        <div role="status" className="moloni-message">
          {t[companyId ? "moloni.paused" : "moloni.notConfigured"]}
        </div>
      )}
      {policy && companyId && companyId === data?.companyId && (
        <div className="ak-issuance">
          <div
            className="finance-switch"
            role="group"
            aria-label={fiscal("title")}
          >
            {(["off", "scheduled", "issue"] as const).map((mode) => {
              const Icon =
                mode === "off"
                  ? Pause
                  : mode === "scheduled"
                    ? CalendarClock
                    : Power;
              return (
                <button
                  type="button"
                  key={mode}
                  aria-pressed={(choice ?? policy.status) === mode}
                  disabled={
                    !!busy ||
                    (mode !== "off" && (!ready || !policy.canEnable)) ||
                    (mode === "issue" && !policy.canStartNow)
                  }
                  onClick={() => {
                    setFailure("");
                    setChoice(
                      mode === policy.status && mode !== "scheduled"
                        ? null
                        : mode,
                    );
                    setDate(
                      start
                        ? new Intl.DateTimeFormat("sv-SE", {
                            timeZone: "Europe/Lisbon",
                          }).format(start)
                        : policy.firstDate,
                    );
                  }}
                >
                  <Icon size={16} aria-hidden />
                  {fiscal(mode)}
                </button>
              );
            })}
          </div>
          <div className="ak-issuance-info" role="status">
            <strong>FR · {policy.series || t["moloni.fiscal.unset"]}</strong>
            {launch && (
              <span>
                {fiscal("from")} {launch} ({fiscal("lisbon")})
              </span>
            )}
            {!policy.canEnable && (
              <span>
                {policy.serverReady
                  ? fiscal("review")
                  : t["moloni.invoice.approval"]}
              </span>
            )}
          </div>
          {choice && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void saveMode();
              }}
            >
              {choice === "scheduled" && (
                <label>
                  {fiscal("date")}
                  <input
                    type="date"
                    min={policy.firstDate}
                    required
                    value={date}
                    disabled={!!busy}
                    onChange={(e) => setDate(e.target.value)}
                  />
                </label>
              )}
              <p>{fiscal("confirm." + choice)}</p>
              <div className="finance-switch">
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => setChoice(null)}
                >
                  {fiscal("cancel")}
                </button>
                <button
                  type="submit"
                  className="ak-issuance-save"
                  disabled={!!busy}
                >
                  <CircleCheck size={16} aria-hidden />
                  {fiscal("save." + choice)}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
      {(error || failure) && (
        <div className="moloni-message" role="alert">
          {explain(error || failure)}
        </div>
      )}
      {notice && (
        <div className="moloni-message" role="status">
          <CircleCheck size={17} />
          {notice === "queued"
            ? label(notice)
            : label("checked") + " " + label("state." + notice)}
        </div>
      )}
      <div role="group" className="ak-counts" aria-label={label("status")}>
        {states.map((s) => (
          <button
            key={s}
            type="button"
            disabled={!!busy}
            aria-pressed={(filters.state || "all") === s}
            onClick={() => change({ state: s === "all" ? "" : s })}
          >
            <span>{label(s)}</span>
            <strong>{data ? data.counts[s] || 0 : "..."}</strong>
          </button>
        ))}
      </div>
      <div className="ak-sync-controls ak-register-filters">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            change({ search: term.trim() });
          }}
        >
          <input
            type="search"
            maxLength={100}
            disabled={!!busy}
            value={term}
            placeholder={label("search")}
            aria-label={label("search")}
            onChange={(e) => setTerm(e.target.value)}
          />
          <button
            type="submit"
            disabled={!!busy}
            aria-label={t["moloni.sync.search"]}
            title={t["moloni.sync.search"]}
          >
            <Search size={16} />
          </button>
        </form>
        <select
          aria-label={label("types")}
          disabled={!!busy}
          value={filters.kind}
          onChange={(e) => change({ kind: e.target.value })}
        >
          <option value="">{label("types")}</option>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {label(k)}
            </option>
          ))}
        </select>
        <input
          type="month"
          aria-label={label("month")}
          title={label("month")}
          disabled={!!busy}
          value={filters.month}
          onChange={(e) => change({ month: e.target.value })}
        />
        <button
          type="button"
          disabled={!!busy}
          title={label("reset")}
          aria-label={label("reset")}
          onClick={() => change({ ...initial, view: filters.view })}
        >
          <ListRestart size={17} />
        </button>
      </div>
      {!data && !error && <p role="status">{t["moloni.loading"]}</p>}
      {!!data?.items.length && (
        <div className="ak-register-row ak-register-heading" aria-hidden>
          <span>{label("reference")}</span>
          <span>{label("date")}</span>
          <span>{label(history ? "action" : "amount")}</span>
          <span>{label("status")}</span>
          {!history && <span>{label("actions")}</span>}
        </div>
      )}
      {data && !data.items.length && <p>{label("empty")}</p>}
      {data?.items.map((row) => {
        const linked =
          !!row.remoteId && ["draft", "issued"].includes(row.phase || "");
        const retry = row.state === "blocked" && row.kind === "FR" && !linked;
        const working = busy === row.kind + row.id;
        return (
          <article key={row.kind + row.id} className="ak-register-row">
            <div>
              <strong>
                {["customer", "supplier", "variant"].includes(row.kind)
                  ? row.referenceCode || row.label
                  : row.label}
              </strong>
              <small>
                {label(row.kind)}
                {row.remoteId ? " #" + row.remoteId : ""}
              </small>
              {row.number && <small>{row.number}</small>}
              {row.kind === "NC" && row.referenceCode && (
                <small>{row.referenceCode}</small>
              )}
            </div>
            <div>
              <time dateTime={new Date(row.timeMs).toISOString()}>
                {dates.format(row.timeMs)}
              </time>
              {row.checkedAt && (
                <small>
                  {label("checked")} {dates.format(row.checkedAt)}
                </small>
              )}
            </div>
            <div>
              {history ? (
                <>
                  <strong>{label("event." + row.action)}</strong>
                  <small>
                    {row.actorId
                      ? "Admin #" + row.actorId
                      : label(
                          row.kind === "FR" && row.action === "sync"
                            ? "auto"
                            : "formerAdmin",
                        )}
                  </small>
                </>
              ) : (
                <strong>{money.format(row.amount!)}</strong>
              )}
            </div>
            <div>
              <span className="ak-doc-state" data-state={row.state}>
                {label("state." + row.state)}
              </span>
              {row.reason && (
                <small className="ak-invoice-error">
                  {explain(row.reason)}
                </small>
              )}
              {!!row.attempts && (
                <small>
                  {label("attempts")} : {row.attempts}
                </small>
              )}
              {row.retryAt && row.reason && (
                <small>
                  {label("next")} {dates.format(row.retryAt)}
                </small>
              )}
              {history && row.phase && (
                <small>{label("state." + row.phase)}</small>
              )}
            </div>
            {!history && (
              <div className="ak-doc-actions">
                {working ? (
                  <RefreshCw size={16} aria-label={t["moloni.loading"]} />
                ) : (
                  <>
                    {row.state === "issued" && (
                      <button
                        type="button"
                        className="ak-doc-download"
                        disabled={disabled}
                        title={label("download")}
                        aria-label={label("download") + " " + row.label}
                        onClick={() => run(row, "pdf")}
                      >
                        <Download size={17} />
                      </button>
                    )}
                    {linked && (
                      <button
                        type="button"
                        disabled={disabled}
                        title={label("check")}
                        aria-label={label("check") + " " + row.label}
                        onClick={() => run(row, "check")}
                      >
                        <RefreshCw size={16} />
                      </button>
                    )}
                    {retry && (
                      <button
                        type="button"
                        disabled={
                          disabled || data.mode !== row.mode || !data.revision
                        }
                        title={label("retry")}
                        aria-label={label("retry") + " " + row.label}
                        onClick={() => run(row, "retry")}
                      >
                        <RotateCcw size={17} />
                      </button>
                    )}
                    {row.phase === "unconfirmed" && (
                      <button
                        type="button"
                        disabled={disabled}
                        title={t["moloni.purchase.recover"]}
                        aria-label={
                          t["moloni.purchase.recover"] + " " + row.label
                        }
                        onClick={() => onRecover(row.kind, row.id)}
                      >
                        <ArrowUpRight size={17} />
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </article>
        );
      })}
      {data && data.pages > 1 && (
        <div className="supplier-actions">
          <button
            type="button"
            disabled={!!busy || data.page < 2}
            title={t["moloni.sync.previous"]}
            aria-label={t["moloni.sync.previous"]}
            onClick={() => change({ page: String(data.page - 1) })}
          >
            <ArrowLeft size={16} />
          </button>
          {data.page} / {data.pages}
          <button
            type="button"
            disabled={!!busy || data.page >= data.pages}
            title={t["moloni.sync.next"]}
            aria-label={t["moloni.sync.next"]}
            onClick={() => change({ page: String(data.page + 1) })}
          >
            <ArrowRight size={16} />
          </button>
        </div>
      )}
    </section>
  );
}
