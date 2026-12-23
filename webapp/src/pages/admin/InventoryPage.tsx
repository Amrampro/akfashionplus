import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  FileCheck2,
  RefreshCw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import AdminLayout from "../../components/layout/AdminLayout";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { put } from "../../services/api";
import OpeningLotReview from "./OpeningLotReview";

type Row = {
  id: number;
  sku: string;
  product_sku: string;
  name_pt: string;
  name_fr: string;
  name_en: string;
  size: string | null;
  color_name: string | null;
  stock_quantity: number;
  reserved_quantity: number;
  available: number;
  threshold: number;
  customized: number;
  status: "inactive" | "low" | "out" | "ok";
  lot_quantity: number;
  known_value: number | null;
  unknown: number;
  costed: number;
  discrepancy: boolean;
  condition_type: string;
  sale_enabled: number;
  opening_review: "missing" | "pending" | "m13" | "excluded" | "legacy" | null;
};
type Stock = { rows: Row[]; defaultThreshold: number };
type Lot = {
  id: number;
  source: string;
  received_date: string;
  initial_quantity: number;
  remaining_quantity: number;
  unit_cost_eur: number | null;
  remaining_value: number | null;
  invoice_number: string | null;
  supplier_name: string | null;
};

function useLabels() {
  const { t, language } = useContext(LanguageContext);
  const locale = { fr: "fr-FR", pt: "pt-PT", en: "en-GB" }[language];
  const label = (key: string) =>
    t["inventory." + key] ||
    t["supplier." + key] ||
    t[key] ||
    t["supplier.error"];
  const eur = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "EUR",
  });
  const unit = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "EUR",
    maximumFractionDigits: 4,
  });
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "UTC" });
  return {
    label,
    t,
    name: (row: Row) => row[`name_${language}`] || row.name_pt,
    money: (value: number | null) =>
      value === null ? label("unknown") : eur.format(value),
    unitPrice: (value: number | null) =>
      value === null ? label("unknown") : unit.format(value),
    date: (day: string) => dates.format(new Date(day)),
  };
}

function VariantDialog({
  row,
  defaultThreshold,
  close,
  saved,
}: {
  row: Row;
  defaultThreshold: number;
  close: () => void;
  saved: (message?: string) => void;
}) {
  const { name, label, money, unitPrice, date } = useLabels();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const dismiss = () => (submitted ? saved("review_pending") : close());
  const [version, setVersion] = useState(0);
  const { data: lots, error } = useAdminData<Lot[]>(
    "/inventory/" + row.id + "/lots",
    version,
  );
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function save(threshold: number | null) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      await put("/inventory/" + row.id + "/threshold", { threshold });
      saved();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "error");
      setBusy(false);
    }
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void save(Number(new FormData(e.currentTarget).get("threshold")));
  }

  return (
    <dialog
      ref={dialog}
      className="supplier-dialog stock-dialog"
      aria-labelledby="stock-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) dismiss();
      }}
    >
      <div className="supplier-line">
        <h2 id="stock-title">{name(row)}</h2>
        <button
          type="button"
          className="supplier-icon"
          aria-label={label("close")}
          onClick={dismiss}
          disabled={busy}
        >
          <X size={18} />
        </button>
      </div>
      <p>{[row.sku, row.size, row.color_name].filter(Boolean).join(" · ")}</p>
      <dl className="supplier-facts">
        <div>
          <dt>{label("physical")}</dt>
          <dd>{row.stock_quantity}</dd>
        </div>
        <div>
          <dt>{label("reserved")}</dt>
          <dd>{row.reserved_quantity}</dd>
        </div>
        <div>
          <dt>{label("available")}</dt>
          <dd>{row.available}</dd>
        </div>
        <div>
          <dt>{label("costed")}</dt>
          <dd>{row.costed}</dd>
        </div>
        <div>
          <dt>{label("unpriced")}</dt>
          <dd>{row.unknown}</dd>
        </div>
        <div>
          <dt>{label("value")}</dt>
          <dd>
            {row.known_value === null && row.discrepancy
              ? "—"
              : money(row.known_value)}
          </dd>
        </div>
      </dl>
      {row.discrepancy && (
        <p role="alert">
          {label("mismatch")} · {label("lotTotal")}: {row.lot_quantity}
        </p>
      )}
      <form className="admin-product-form-grid" onSubmit={submit}>
        <label>
          {label("threshold")}
          <input
            name="threshold"
            type="number"
            step="1"
            min="0"
            max="4294967295"
            required
            defaultValue={row.threshold}
          />
        </label>
        <div className="table-actions">
          <button type="submit" disabled={busy}>
            {label("save")}
          </button>
        </div>
      </form>
      <div className="supplier-line">
        <small>
          {label("default")}: {defaultThreshold}
        </small>
        {!!row.customized && (
          <button
            type="button"
            className="stock-reset"
            disabled={busy}
            onClick={() => save(null)}
          >
            {label("reset")}
          </button>
        )}
      </div>
      {problem && <p role="alert">{label(problem)}</p>}
      <h3>{label("lots")}</h3>
      {error ? (
        <div className="table-actions" role="alert">
          {label(error)}
          <button type="button" onClick={() => setVersion(version + 1)}>
            {label("retry")}
          </button>
        </div>
      ) : !lots ? (
        <p>{label("loading")}</p>
      ) : !lots.length ? (
        <p>{label("empty")}</p>
      ) : (
        lots.map((lot) => (
          <div className="stock-lot" key={lot.id}>
            <strong>
              {[
                date(lot.received_date),
                label(lot.source),
                lot.invoice_number,
                lot.supplier_name,
              ]
                .filter(Boolean)
                .join(" · ")}
            </strong>
            <dl className="supplier-facts">
              <div>
                <dt>{label("remaining")}</dt>
                <dd>
                  {lot.remaining_quantity} / {lot.initial_quantity}
                </dd>
              </div>
              <div>
                <dt>{label("cost")}</dt>
                <dd>{unitPrice(lot.unit_cost_eur)}</dd>
              </div>
              <div>
                <dt>{label("value")}</dt>
                <dd>{money(lot.remaining_value)}</dd>
              </div>
            </dl>
            {isSecondHand(row) &&
              lot.source === "opening" &&
              row.opening_review !== "legacy" && (
                <OpeningLotReview
                  lot={lot}
                  variantId={row.id}
                  discrepancy={row.discrepancy}
                  busy={busy}
                  setBusy={setBusy}
                  saved={saved}
                  onPending={() => setSubmitted(true)}
                  label={label}
                  date={date}
                  price={unitPrice}
                />
              )}
          </div>
        ))
      )}
    </dialog>
  );
}

const normalize = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const isSecondHand = (row: Row) =>
  row.condition_type === "second_hand" &&
  !!row.sale_enabled &&
  row.status !== "inactive";

function matches(row: Row, key: string) {
  if (key === "used") return isSecondHand(row);
  if (key === "toReview")
    return (
      isSecondHand(row) &&
      (row.opening_review === "missing" || row.opening_review === "pending")
    );
  if (key === "unpriced") return row.unknown > 0;
  if (key === "mismatch") return row.discrepancy;
  return !key || row.status === key;
}

export default function InventoryPage(
  props: Omit<ComponentProps<typeof AdminLayout>, "children">,
) {
  const { name, label, t, money } = useLabels();
  const [filter, setFilter] = useState("");
  const [search, setSearch] = useState("");
  const [current, setCurrent] = useState(1);
  const [selected, setSelected] = useState<Row | null>(null);
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useState("");
  const { data, error } = useAdminData<Stock>("/inventory", version);
  const term = normalize(search.trim());
  const rows = (data?.rows ?? []).filter((row) => {
    if (!matches(row, filter)) return false;
    return (
      !term ||
      normalize(
        [name(row), row.sku, row.product_sku, row.size, row.color_name].join(
          " ",
        ),
      ).includes(term)
    );
  });
  const sum = (
    field: "stock_quantity" | "reserved_quantity" | "available" | "unknown",
  ) => rows.reduce((s, r) => s + r[field], 0);
  const valued = rows.filter((row) => row.costed > 0);
  const cents = valued.reduce(
    (n, row) => n + Math.round((row.known_value ?? 0) * 100),
    0,
  );
  const pages = Math.max(1, Math.ceil(rows.length / 15));
  const page = Math.min(current, pages);
  function refresh(msg = "") {
    setMessage(msg);
    setSelected(null);
    setVersion(version + 1);
  }

  return (
    <AdminLayout {...props}>
      <section className="supplier-page stock-page" data-no-translate>
        <div className="admin-hero">
          <div>
            <p>{t["admin.module.inventory"]}</p>
            <h2>{t["admin.nav.inventory"]}</h2>
          </div>
          <div className="table-actions">
            <button
              type="button"
              title={label("refresh")}
              aria-label={label("refresh")}
              onClick={() => refresh()}
            >
              <RefreshCw size={17} />
            </button>
            <button type="button" onClick={() => props.go("admin-purchases")}>
              {t["admin.nav.purchases"]}
            </button>
          </div>
        </div>
        {message && <strong role="status">{message}</strong>}
        {error ? (
          <div role="alert" className="table-actions">
            {label(error)}
            <button type="button" onClick={() => refresh()}>
              {label("retry")}
            </button>
          </div>
        ) : !data ? (
          <p>{label("loading")}</p>
        ) : (
          <>
            <div className="admin-product-filters">
              <label>
                {t["supplier.search"]}
                <input
                  type="search"
                  value={search}
                  placeholder={label("search")}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setCurrent(1);
                  }}
                />
              </label>
              <label>
                {label("filter")}
                <select
                  value={filter}
                  onChange={(event) => {
                    setFilter(event.target.value);
                    setCurrent(1);
                  }}
                >
                  <option value="">
                    {label("all")} ({data.rows.length})
                  </option>
                  {[
                    "used",
                    "toReview",
                    "out",
                    "low",
                    "ok",
                    "inactive",
                    "unpriced",
                    "mismatch",
                  ].map((key) => (
                    <option key={key} value={key}>
                      {label(key)} (
                      {data.rows.filter((row) => matches(row, key)).length})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <dl className="stock-summary">
              <div>
                <dt>{label("physical")}</dt>
                <dd>{sum("stock_quantity")}</dd>
              </div>
              <div>
                <dt>{label("reserved")}</dt>
                <dd>{sum("reserved_quantity")}</dd>
              </div>
              <div>
                <dt>{label("available")}</dt>
                <dd>{sum("available")}</dd>
              </div>
              <div>
                <dt>{label("value")}</dt>
                <dd>
                  {!valued.length && sum("unknown") ? "—" : money(cents / 100)}
                </dd>
              </div>
              <div>
                <dt>{label("unpriced")}</dt>
                <dd>{sum("unknown")}</dd>
              </div>
            </dl>
            <div className="admin-panel">
              {!rows.length ? (
                <p>{label("none")}</p>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        {[
                          "variant",
                          "filter",
                          "physical",
                          "available",
                          "value",
                          "actions",
                        ].map((key) => (
                          <th key={key}>{label(key)}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.slice((page - 1) * 15, page * 15).map((row) => (
                        <tr key={row.id}>
                          <td>
                            <strong>{name(row)}</strong>
                            <small>
                              {[row.sku, row.size, row.color_name]
                                .filter(Boolean)
                                .join(" · ")}
                            </small>
                          </td>
                          <td>
                            <span className={"stock-state is-" + row.status}>
                              {label(row.status)}
                            </span>
                            <small>
                              {label("threshold")}: {row.threshold}
                            </small>
                            {row.discrepancy && (
                              <small className="stock-warning">
                                {label("mismatch")}
                              </small>
                            )}
                          </td>
                          <td data-label={label("physical")}>
                            {row.stock_quantity}
                            <small>
                              {label("reserved")}: {row.reserved_quantity}
                            </small>
                          </td>
                          <td data-label={label("available")}>
                            <strong>{row.available}</strong>
                          </td>
                          <td data-label={label("value")}>
                            {row.known_value === null
                              ? "—"
                              : money(row.known_value)}
                            {row.unknown > 0 && (
                              <small>
                                {label("unpriced")}: {row.unknown}
                              </small>
                            )}
                            {isSecondHand(row) && (
                              <small>
                                {label(
                                  "review_" + (row.opening_review || "none"),
                                )}
                              </small>
                            )}
                          </td>
                          <td>
                            <div className="supplier-actions">
                              <button
                                className="supplier-icon"
                                type="button"
                                title={label(
                                  matches(row, "toReview")
                                    ? "regularize"
                                    : "open",
                                )}
                                aria-label={
                                  label(
                                    matches(row, "toReview")
                                      ? "regularize"
                                      : "open",
                                  ) +
                                  " : " +
                                  row.sku
                                }
                                onClick={() => {
                                  setSelected(row);
                                  setMessage("");
                                }}
                              >
                                {matches(row, "toReview") ? (
                                  <FileCheck2 size={17} />
                                ) : (
                                  <SlidersHorizontal size={17} />
                                )}
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {pages > 1 && (
                <div className="admin-pagination">
                  <button
                    type="button"
                    aria-label={label("previous")}
                    disabled={page === 1}
                    onClick={() => setCurrent(page - 1)}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <strong>
                    {page} / {pages}
                  </strong>
                  <button
                    type="button"
                    aria-label={label("next")}
                    disabled={page === pages}
                    onClick={() => setCurrent(page + 1)}
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>
              )}
            </div>
            {selected && (
              <VariantDialog
                row={selected}
                defaultThreshold={data.defaultThreshold}
                close={() => setSelected(null)}
                saved={(msg = "saved") =>
                  refresh(selected.sku + " · " + label(msg))
                }
              />
            )}
          </>
        )}
      </section>
    </AdminLayout>
  );
}
