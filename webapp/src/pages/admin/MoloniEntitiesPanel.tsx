import { useContext, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CircleCheck,
  CircleAlert,
  Download,
  Eye,
  RefreshCw,
  Search,
  Upload,
} from "lucide-react";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { post } from "../../services/api";

type Choice = { id: number; name: string };
type Entry = Choice & {
  description: string;
  remoteId: number | null;
  syncedAt: number | null;
  needsPrice?: number;
  autoAttempts?: number | null;
  autoError?: string | null;
  autoRetryAt?: number | null;
  m13?: { lotId: number | null; blockers: string[] };
};
type Options = { categories: Choice[]; units: Choice[] };
type List = {
  companyId: number | null;
  items: Entry[];
  more: boolean;
  writeEnabled: boolean;
};
type Preview = {
  action: string;
  signature: string;
  reference: string;
  name: string;
  price?: number;
  tax?: number;
  exemption?: string;
};
type Props = {
  companyId: number | null;
  ready: boolean;
  enabled: boolean;
  setLocked: (value: boolean) => void;
};

export default function MoloniEntitiesPanel({
  companyId,
  ready,
  enabled,
  setLocked,
}: Props) {
  const { t, language } = useContext(LanguageContext);
  const label = (k: string) => t["moloni.sync." + k];
  const [tab, setTab] = useState("variant");
  const kind = tab === "m13" ? "variant" : tab;
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [version, setVersion] = useState(0);
  const [options, setOptions] = useState<Options>();
  const [category, setCategory] = useState("");
  const [unit, setUnit] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [success, setSuccess] = useState(false);
  const [preview, setPreview] = useState<Preview & { id: number }>();
  const { data, error } = useAdminData<List>(
    "/moloni/entities?kind=" +
      kind +
      (tab === "m13" ? "&m13=1" : "") +
      "&page=" +
      page +
      "&search=" +
      encodeURIComponent(search),
    version,
  );
  const variant = kind === "variant";
  const unavailable = !ready
    ? "moloni.notConfigured"
    : !enabled
      ? "moloni.paused"
      : data && data.companyId !== companyId
        ? "moloni.mismatch"
        : "";
  const disabled = busy || !data || !!unavailable;
  const dates = new Intl.DateTimeFormat(
    language === "pt" ? "pt-PT" : language,
    { dateStyle: "medium", timeStyle: "short" },
  );

  function clear() {
    setFailure("");
    setSuccess(false);
    setPreview(undefined);
  }
  async function run(action: "preview" | "sync" | "options", id?: number) {
    if (disabled) return;
    if (id && data?.items.find((row) => row.id === id)?.m13?.blockers.length)
      return;
    const body =
      action === "options"
        ? { companyId }
        : {
            companyId,
            kind,
            id,
            ...(variant
              ? { categoryId: Number(category), unitId: Number(unit) }
              : {}),
            ...(action === "sync" ? { signature: preview?.signature } : {}),
          };
    clear();
    setLocked(true);
    setBusy(true);
    try {
      if (action === "options") {
        setCategory("");
        setUnit("");
        setOptions(undefined);
        const opts = await post<Options>("/moloni/entities/options", body);
        setOptions(opts);
        if (!opts.categories.length || !opts.units.length)
          setFailure("moloni.sync.options");
      } else if (action === "preview" && id) {
        const result = await post<Preview>("/moloni/entities/preview", body);
        setPreview({ ...result, id });
      } else if (action === "sync") {
        await post("/moloni/entities/sync", body);
        setSuccess(true);
        setVersion((v) => v + 1);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "moloni.unavailable";
      if (message === "moloni.sync.m13Review") setVersion((v) => v + 1);
      setFailure(message);
    } finally {
      setLocked(false);
      setBusy(false);
    }
  }
  return (
    <div className="ak-sync">
      <div className="finance-switch" role="group" aria-label={label("title")}>
        {["variant", "m13", "customer", "supplier"].map((key) => (
          <button
            key={key}
            type="button"
            disabled={busy}
            aria-pressed={tab === key}
            onClick={() => {
              setTab(key);
              setPage(1);
              setSearch("");
              setTerm("");
              clear();
            }}
          >
            {label(key)}
          </button>
        ))}
      </div>
      <div className="ak-sync-controls">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(term.trim());
            setPage(1);
            setVersion((v) => v + 1);
            clear();
          }}
        >
          <input
            type="search"
            maxLength={100}
            disabled={busy}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            aria-label={label("search")}
            placeholder={label("search")}
          />
          <button
            disabled={busy}
            aria-label={label("search")}
            title={label("search")}
          >
            <Search size={16} />
          </button>
        </form>
        {variant && (
          <>
            <label>
              {label("category")}
              <select
                disabled={disabled || !options}
                value={category}
                onChange={(e) => {
                  setCategory(e.target.value);
                  clear();
                }}
              >
                <option value="">{t["moloni.fiscal.unset"]}</option>
                {options?.categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {label("unit")}
              <select
                disabled={disabled || !options}
                value={unit}
                onChange={(e) => {
                  setUnit(e.target.value);
                  clear();
                }}
              >
                <option value="">{t["moloni.fiscal.unset"]}</option>
                {options?.units.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={disabled}
              onClick={() => run("options")}
            >
              <Download size={16} />
              {label("load")}
            </button>
          </>
        )}
      </div>
      {(unavailable || (data && !data.writeEnabled)) && (
        <div className="moloni-message" role="status">
          {unavailable ? t[unavailable] : label("readOnly")}
        </div>
      )}
      {(error || failure) && (
        <div className="moloni-message" role="alert">
          {t[error || failure] || t["moloni.unavailable"]}
        </div>
      )}
      {success && (
        <div role="status" className="moloni-message">
          {label("done")}
        </div>
      )}
      {(busy || (!data && !error)) && (
        <div role="status">{t["moloni.loading"]}</div>
      )}
      {data && !data.items.length && <p>{label("empty")}</p>}
      {data?.items.map((row) => (
        <div key={row.id} className="ak-sync-entry">
          <div>
            <strong>{row.name}</strong>
            <small>
              #{row.id} · {row.description}
            </small>
            {(!!row.needsPrice || row.autoAttempts != null) && (
              <div
                className={"ak-m13" + (row.needsPrice || !row.autoRetryAt ? " is-blocked" : "")}
              >
                <strong>
                  {row.needsPrice || !row.autoRetryAt ? (
                    <CircleAlert size={15} />
                  ) : (
                    <RefreshCw size={15} />
                  )}
                  {row.needsPrice
                    ? label("zeroPrice")
                    : !row.autoRetryAt
                      ? label("autoBlocked")
                      : row.autoAttempts
                        ? label("autoRetry") + " " + dates.format(row.autoRetryAt)
                        : label("autoPending")}
                </strong>
                {!row.needsPrice && row.autoError && row.autoError !== "sync.m13Review" && (
                  <small>{t["moloni." + row.autoError] || t["moloni.unavailable"]}</small>
                )}
              </div>
            )}
            {row.m13 && (
              <div
                className={
                  "ak-m13" + (row.m13.blockers.length ? " is-blocked" : "")
                }
                id={"lot-check-" + row.id}
              >
                <strong>
                  {row.m13.blockers.length ? (
                    <CircleAlert size={15} />
                  ) : (
                    <CircleCheck size={15} />
                  )}
                  {label(row.m13.blockers.length ? "m13Blocked" : "m13Ready")}
                  {row.m13.lotId != null &&
                    " · " + label("m13Lot") + " #" + row.m13.lotId}
                </strong>
                {row.m13.blockers.length > 0 && (
                  <ul>
                    {row.m13.blockers.map((reason) => (
                      <li key={reason}>
                        {label("m13." + reason) || label("m13Review")}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
          <div>
            {row.remoteId ? "Moloni #" + row.remoteId : label("unlinked")}
            {row.syncedAt && <small>{dates.format(row.syncedAt)}</small>}
          </div>
          <button
            aria-describedby={row.m13 ? "lot-check-" + row.id : undefined}
            disabled={
              disabled ||
              !!row.m13?.blockers.length ||
              (variant && (!unit || !category))
            }
            onClick={() => run("preview", row.id)}
          >
            <Eye size={16} />
            {label("preview")}
          </button>
          {preview?.id === row.id && !row.m13?.blockers.length && (
            <div className="ak-sync-preview" role="status">
              <div>
                <strong>
                  {label(preview.action)} · {preview.reference}
                </strong>
                <small>{preview.name}</small>
                {preview.price != null && (
                  <small>
                    {label("price")} :{" "}
                    {preview.price.toLocaleString(language, {
                      maximumFractionDigits: 6,
                    })}{" "}
                    EUR · {preview.exemption ?? preview.tax + " %"}
                  </small>
                )}
              </div>
              <button
                disabled={disabled || !data.writeEnabled}
                onClick={() => run("sync", row.id)}
              >
                <Upload size={16} />
                {label("confirm")}
              </button>
            </div>
          )}
        </div>
      ))}
      <div className="supplier-actions">
        <button
          disabled={page === 1 || busy}
          aria-label={label("previous")}
          title={label("previous")}
          onClick={() => {
            setPage(page - 1);
            clear();
          }}
        >
          <ArrowLeft size={16} />
        </button>
        {page}
        <button
          disabled={!data?.more || busy}
          aria-label={label("next")}
          title={label("next")}
          onClick={() => {
            setPage(page + 1);
            clear();
          }}
        >
          <ArrowRight size={16} />
        </button>
        <button
          disabled={busy}
          aria-label={t["inventory.refresh"]}
          title={t["inventory.refresh"]}
          onClick={() => {
            clear();
            setVersion((v) => v + 1);
          }}
        >
          <RefreshCw size={16} />
        </button>
      </div>
    </div>
  );
}
