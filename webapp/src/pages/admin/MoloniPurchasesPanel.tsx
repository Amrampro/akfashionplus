import { useContext, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Eye,
  FileText,
  RefreshCw,
  Search,
  Upload,
  X,
} from "lucide-react";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { post } from "../../services/api";

type Purchase = {
  id: number;
  supplier: string;
  number: string;
  date: string;
  total: number;
  state: "ready" | "pending" | "sent" | "returned" | "supplier" | "variants";
  needsExemption: number;
  documentId: number | null;
  seriesId: number | null;
  expirationDate: string | null;
  exemption: string | null;
};
type List = {
  companyId: number | null;
  items: Purchase[];
  more: boolean;
  writeEnabled: boolean;
};
type Options = {
  series: { id: number; name: string }[];
  exemptions: { code: string; name: string }[];
};
type Preview = {
  signature: string;
  reference: string;
  recover: boolean;
  supplier: string;
  number: string;
  total: number;
  tax: number;
  discount: number;
  lines: { name: string; quantity: number; price: number; rate: number }[];
};
type Props = {
  initialId?: number;
  companyId: number | null;
  ready: boolean;
  enabled: boolean;
  setLocked: (locked: boolean) => void;
};

export default function MoloniPurchasesPanel({
  initialId,
  companyId,
  ready,
  enabled,
  setLocked,
}: Props) {
  const { t, language } = useContext(LanguageContext);
  const label = (key: string) => t["moloni.purchase." + key];
  const sync = (key: string) => t["moloni.sync." + key];
  const [term, setTerm] = useState("");
  const [focus, setFocus] = useState(initialId);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [version, setVersion] = useState(0);
  const [active, setActive] = useState<number>();
  const [options, setOptions] = useState<Options>();
  const [series, setSeries] = useState("");
  const [due, setDue] = useState("");
  const [exemption, setExemption] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [done, setDone] = useState<number>();
  const { data, error } = useAdminData<List>(
    "/moloni/purchases?page=" +
      page +
      "&search=" +
      encodeURIComponent(search) +
      (focus ? "&id=" + focus : ""),
    version,
  );
  const unavailable = !ready
    ? "moloni.notConfigured"
    : !enabled
      ? "moloni.paused"
      : data && data.companyId !== companyId
        ? "moloni.mismatch"
        : "";
  const disabled = busy || !data || !!unavailable;
  const locale = language === "pt" ? "pt-PT" : language;
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  });
  const amount = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "EUR",
    maximumFractionDigits: 4,
  });

  function clear() {
    setFailure("");
    setPreview(undefined);
    setDone(undefined);
  }
  function refresh(next: number) {
    clear();
    setActive(undefined);
    setPage(next);
    setVersion((v) => v + 1);
  }
  async function run(row: Purchase, action: "options" | "preview" | "sync") {
    if (disabled) return;
    const body = {
      companyId,
      id: row.id,
      seriesId: Number(series),
      expirationDate: due,
      exemption,
    };
    clear();
    setBusy(true);
    setLocked(true);
    try {
      if (action === "options") {
        setActive(row.id);
        setSeries(row.seriesId ? String(row.seriesId) : "");
        setDue(row.expirationDate || "");
        setExemption(row.exemption || "");
        setOptions(undefined);
        setOptions(
          await post<Options>("/moloni/purchases/options", { companyId }),
        );
      } else if (action === "preview") {
        setPreview(await post<Preview>("/moloni/purchases/preview", body));
      } else if (preview) {
        const result = await post<{ documentId: number }>(
          "/moloni/purchases/sync",
          { ...body, signature: preview.signature },
        );
        refresh(page);
        setDone(result.documentId);
      }
    } catch (e) {
      if (action === "sync") refresh(page);
      setFailure(e instanceof Error ? e.message : "moloni.unavailable");
    } finally {
      setBusy(false);
      setLocked(false);
    }
  }

  return (
    <div className="ak-sync">
      <div className="ak-sync-controls">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setFocus(undefined);
            setSearch(term.trim());
            refresh(1);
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
            type="submit"
            disabled={busy}
            title={sync("search")}
            aria-label={sync("search")}
          >
            <Search size={16} />
          </button>
        </form>
      </div>
      {focus && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setFocus(undefined);
            setActive(undefined);
            clear();
          }}
        >
          {t["moloni.admin.all"]}
        </button>
      )}
      {(unavailable || (data && !data.writeEnabled)) && (
        <div className="moloni-message" role="status">
          {unavailable ? t[unavailable] : sync("readOnly")}
        </div>
      )}
      {(error || failure) && (
        <div className="moloni-message" role="alert">
          {t[error || failure] || t["moloni.unavailable"]}
        </div>
      )}
      {done && (
        <div className="moloni-message" role="status">
          {label("done")} #{done}
        </div>
      )}
      {(busy || (!data && !error)) && (
        <div role="status">{t["moloni.loading"]}</div>
      )}
      {data && !data.items.length && <p>{label("empty")}</p>}
      {data?.items.map((row) => {
        const open = active === row.id;
        const pending = row.state === "pending";
        return (
          <div key={row.id} className="ak-sync-entry">
            <div>
              <strong>
                {row.number} · {row.supplier}
              </strong>
              <small>{date.format(new Date(row.date))}</small>
            </div>
            <div>
              <strong>{amount.format(row.total)}</strong>
              <small>
                {label(row.state)}
                {row.documentId ? " #" + row.documentId : ""}
              </small>
            </div>
            {(pending || row.state === "ready") && (
              <button
                disabled={disabled}
                aria-expanded={open}
                onClick={() => {
                  if (open) {
                    clear();
                    setActive(undefined);
                  } else run(row, "options");
                }}
              >
                {open ? <X size={16} /> : <FileText size={16} />}
                {label(open ? "close" : pending ? "recover" : "prepare")}
              </button>
            )}
            {open && options && (
              <div className="ak-sync-controls">
                <label>
                  {label("series")}
                  <select
                    disabled={disabled || pending}
                    value={series}
                    onChange={(e) => {
                      clear();
                      setSeries(e.target.value);
                    }}
                  >
                    <option value="">{t["moloni.fiscal.unset"]}</option>
                    {options.series.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {label("due")}
                  <input
                    disabled={disabled || pending}
                    type="date"
                    min={row.date}
                    value={due}
                    onChange={(e) => {
                      clear();
                      setDue(e.target.value);
                    }}
                  />
                </label>
                {!!row.needsExemption && (
                  <label>
                    {label("exemption")}
                    <select
                      disabled={disabled || pending}
                      value={exemption}
                      onChange={(e) => {
                        clear();
                        setExemption(e.target.value);
                      }}
                    >
                      <option value="">{t["moloni.fiscal.unset"]}</option>
                      {options.exemptions.map((e) => (
                        <option key={e.code} value={e.code}>
                          {e.code} · {e.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <button
                  disabled={
                    disabled ||
                    !series ||
                    !due ||
                    due < row.date ||
                    (!!row.needsExemption && !exemption)
                  }
                  onClick={() => run(row, "preview")}
                >
                  <Eye size={16} />
                  {sync("preview")}
                </button>
              </div>
            )}
            {open && preview && (
              <div className="ak-sync-preview" role="status">
                <div>
                  <strong>
                    {preview.reference} · {preview.number} · {preview.supplier}
                  </strong>
                  {preview.lines.map((line, i) => (
                    <small key={i}>
                      {line.name} · {line.quantity} ×{" "}
                      {amount.format(line.price)} · {label("tax")}{" "}
                      {line.rate.toLocaleString(locale)} %
                    </small>
                  ))}
                  <small>
                    {label("discount")} : {amount.format(preview.discount)} ·{" "}
                    {label("tax")} : {amount.format(preview.tax)}
                  </small>
                  <strong>
                    {label("total")} : {amount.format(preview.total)}
                  </strong>
                  <small>{label("draftOnly")}</small>
                </div>
                <button
                  disabled={disabled || !data.writeEnabled}
                  onClick={() => run(row, "sync")}
                >
                  <Upload size={16} />
                  {label(preview.recover ? "link" : "confirm")}
                </button>
              </div>
            )}
          </div>
        );
      })}
      <div className="supplier-actions">
        <button
          disabled={page === 1 || busy}
          title={sync("previous")}
          aria-label={sync("previous")}
          onClick={() => refresh(page - 1)}
        >
          <ArrowLeft size={16} />
        </button>
        {page}
        <button
          disabled={!data?.more || busy}
          title={sync("next")}
          aria-label={sync("next")}
          onClick={() => refresh(page + 1)}
        >
          <ArrowRight size={16} />
        </button>
        <button
          disabled={busy}
          title={t["inventory.refresh"]}
          aria-label={t["inventory.refresh"]}
          onClick={() => refresh(page)}
        >
          <RefreshCw size={16} />
        </button>
      </div>
    </div>
  );
}
