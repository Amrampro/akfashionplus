import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileArchive,
  FileSpreadsheet,
  FileText,
  RefreshCw,
  Table2,
  X,
} from "lucide-react";
import { downloadDocument } from "../../services/api";
import AdminLayout from "../../components/layout/AdminLayout";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";

type Amount = number | null;
type Totals = {
  sales: number;
  rentals: number;
  shipping: number;
  discount: number;
  refunds: Amount;
  revenue: Amount;
  sold: number;
  returned: number;
  knownCost: number;
  margin: Amount;
  rate: Amount;
  purchases: number;
  purchaseTax: number;
  credits: number;
  netPurchases: number;
  expenses: number;
  expenseTax: number;
  loss: Amount;
  result: Amount;
  unknown: number;
  unknownRefunds: number;
  unknownLoss: number;
};
type Sale = {
  id: number;
  day: string;
  order: string;
  sku: string;
  name: string;
  type: "purchase" | "rental";
  quantity: number;
  returned: number;
  unitPrice: number;
  days: Amount;
  gross: number;
  shipping: number;
  discount: number;
  refunds: Amount;
  net: Amount;
  cost: Amount;
  margin: Amount;
  unknown: number;
  lots: {
    id: number;
    invoice: string | null;
    supplier: string | null;
    quantity: number;
    returned: number;
    unitCost: Amount;
  }[];
};
type Report = {
  totals: Totals;
  months: (Totals & { month: string })[];
  sales: Sale[];
  categories: { category: string; records: number; net: number; tax: number }[];
};

function useText() {
  const { t, language } = useContext(LanguageContext);
  const locale = { fr: "fr-FR", pt: "pt-PT", en: "en-GB" }[language];
  const format = (digits: number) =>
    new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "EUR",
      maximumFractionDigits: digits,
    }).format;
  const eur = format(2),
    unit = format(4);
  const rate = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 2,
  }).format;
  const date = new Intl.DateTimeFormat(locale, { timeZone: "UTC" }).format;
  const month = new Intl.DateTimeFormat(locale, {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format;
  return {
    label: (key: string) =>
      t["finance." + key] || t[key] || t["supplier.error"],
    date: (day: string) => date(new Date(day)),
    month: (value: string) => month(new Date(value + "-01")),
    money: (value: Amount, detail = false) =>
      value === null ? "–" : (detail ? unit : eur)(value),
    percent: (value: Amount) => (value === null ? "–" : rate(value / 100)),
  };
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  const { label } = useText();
  return (
    <dl className="finance-facts">
      {rows.map(([key, value]) => (
        <div key={key}>
          <dt>{label(key)}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Summary({ data }: { data: Report }) {
  const { label, money, percent } = useText();
  const b = data.totals;
  return (
    <div className="admin-panel finance-summary">
      <section>
        <h3>{label("activity")}</h3>
        <Facts
          rows={[
            ["sold", b.sold],
            ["returned", b.returned],
            ["sales", money(b.sales)],
            ["rentals", money(b.rentals)],
            ["shipping", money(b.shipping)],
            ["discount", money(-b.discount || 0)],
            ["refunds", money(b.refunds === null ? null : -b.refunds || 0)],
            ["revenue", money(b.revenue)],
          ]}
        />
      </section>
      <section>
        <h3>{label("costs")}</h3>
        <Facts
          rows={[
            ["knownCost", money(b.knownCost)],
            ["margin", money(b.margin)],
            ["rate", percent(b.rate)],
            ["loss", money(b.loss)],
            ["expenses", money(b.expenses)],
            ["expenseTax", money(b.expenseTax)],
            ["result", money(b.result)],
          ]}
        />
      </section>
      <section>
        <h3>{label("invoices")}</h3>
        <Facts
          rows={[
            ["purchases", money(b.purchases)],
            ["purchaseTax", money(b.purchaseTax)],
            ["credits", money(b.credits)],
            ["netPurchases", money(b.netPurchases)],
          ]}
        />
      </section>
      <section>
        <h3>{label("categories")}</h3>
        {data.categories.length === 0 ? (
          <p>{label("none")}</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  {["expense.category", "records", "expenses", "tax"].map(
                    (k) => (
                      <th key={k}>{label(k)}</th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {data.categories.map((row) => (
                  <tr key={row.category}>
                    <td>{label("expense." + row.category)}</td>
                    <td data-label={label("records")}>{row.records}</td>
                    <td data-label={label("expenses")}>{money(row.net)}</td>
                    <td data-label={label("tax")}>{money(row.tax)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Months({ months }: { months: Report["months"] }) {
  const { label, money, month } = useText();
  const columns = [
    "revenue",
    "monthlyCost",
    "margin",
    "expenses",
    "loss",
    "result",
  ] as const;
  const max = Math.max(1, ...months.map((row) => Math.abs(row.result ?? 0)));
  return (
    <div className="admin-panel">
      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>{label("period")}</th>
              {columns.map((k) => (
                <th key={k}>{label(k)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {months.map((row) => (
              <tr key={row.month}>
                <td>
                  <strong>{month(row.month)}</strong>
                </td>
                {columns.map((k) => {
                  const amount =
                    k === "monthlyCost"
                      ? row.unknown
                        ? null
                        : row.knownCost
                      : row[k];
                  return (
                    <td
                      key={k}
                      data-label={label(k)}
                      className={
                        amount !== null && amount < 0 ? "finance-negative" : ""
                      }
                    >
                      {money(amount)}
                      {k === "result" && amount !== null && (
                        <span
                          className="finance-bar"
                          style={{
                            width: (Math.abs(amount) * 100) / max + "%",
                          }}
                        />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SaleDetail({ item, close }: { item: Sale; close: () => void }) {
  const { label, money, date } = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      className="supplier-dialog"
      aria-labelledby="finance-item"
      onClose={close}
      ref={dialog}
    >
      <div className="supplier-line">
        <h2 id="finance-item">{item.name}</h2>
        <button
          className="supplier-icon"
          aria-label={label("supplier.close")}
          title={label("supplier.close")}
          onClick={() => dialog.current?.close()}
        >
          <X size={18} />
        </button>
      </div>
      <p>
        {item.sku} · {item.order} · {date(item.day)}
      </p>
      <dl className="supplier-facts">
        <div>
          <dt>{label("purchase.qty")}</dt>
          <dd>{item.quantity}</dd>
        </div>
        <div>
          <dt>{label("unitPrice")}</dt>
          <dd>{money(item.unitPrice)}</dd>
        </div>
        {item.type === "rental" ? (
          <div>
            <dt>{label("days")}</dt>
            <dd>{item.days}</dd>
          </div>
        ) : (
          <div>
            <dt>{label("returned")}</dt>
            <dd>{item.returned}</dd>
          </div>
        )}
      </dl>
      <Facts
        rows={[
          ["gross", money(item.gross)],
          ["shipping", money(item.shipping)],
          ["discount", money(item.discount)],
          ["refunds", money(item.refunds)],
          ["net", money(item.net)],
          ["cost", item.type === "rental" ? "–" : money(item.cost)],
          ["margin", money(item.margin)],
        ]}
      />
      {item.unknown > 0 && (
        <p role="alert">
          {label("unknown")}: {item.unknown}
        </p>
      )}
      {item.refunds === null && <p role="alert">{label("unknownRefunds")}</p>}
      {item.lots.length > 0 && <h3>{label("lots")}</h3>}
      {item.lots.map((lot) => (
        <div key={lot.id} className="supplier-invoice">
          <strong>
            {label("lot")} #{lot.id} · {lot.invoice || label("noInvoice")}
          </strong>
          {lot.supplier && <small>{lot.supplier}</small>}
          <dl className="supplier-facts">
            <div>
              <dt>{label("purchase.qty")}</dt>
              <dd>{lot.quantity}</dd>
            </div>
            <div>
              <dt>{label("returned")}</dt>
              <dd>{lot.returned}</dd>
            </div>
            <div>
              <dt>{label("unitCost")}</dt>
              <dd>
                {lot.unitCost === null
                  ? label("inventory.unknown")
                  : money(lot.unitCost, true)}
              </dd>
            </div>
          </dl>
        </div>
      ))}
    </dialog>
  );
}

function Lines({ sales }: { sales: Sale[] }) {
  const { label, money, date } = useText();
  const [item, select] = useState<Sale | null>(null);
  const [search, setSearch] = useState("");
  const [missing, setMissing] = useState(false);
  const [page, setPage] = useState(1);
  const q = search.trim().toLowerCase();
  const rows = sales.filter(
    (row) =>
      (!missing || row.unknown || row.refunds === null) &&
      (!q ||
        [row.sku, row.order, row.name].some((v) =>
          v?.toLowerCase().includes(q),
        )),
  );
  const size = 15,
    pages = Math.ceil(rows.length / size);
  return (
    <div className="admin-panel">
      <div className="finance-controls">
        <label>
          {label("supplier.search")}
          <input
            type="search"
            value={search}
            placeholder={label("filter")}
            onChange={(e) => {
              setPage(1);
              setSearch(e.target.value);
            }}
          />
        </label>
        <label className="finance-check">
          <input
            type="checkbox"
            checked={missing}
            onChange={(e) => {
              setPage(1);
              setMissing(e.target.checked);
            }}
          />
          {label("unavailable")} (
          {sales.filter((row) => row.unknown || row.refunds === null).length})
        </label>
      </div>
      {rows.length === 0 ? (
        <p>{label("none")}</p>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table finance-lines">
            <thead>
              <tr>
                {[
                  "order",
                  "product",
                  "purchase.qty",
                  "net",
                  "cost",
                  "margin",
                  "details",
                ].map((k) => (
                  <th key={k}>{label(k)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice((page - 1) * size, page * size).map((row) => (
                <tr key={row.id}>
                  <td>
                    {row.order}
                    <small>
                      {date(row.day)} · {label(row.type)}
                    </small>
                  </td>
                  <td>
                    <strong>{row.name}</strong>
                    <small>{row.sku}</small>
                  </td>
                  <td data-label={label("purchase.qty")}>{row.quantity}</td>
                  <td data-label={label("net")}>{money(row.net)}</td>
                  <td data-label={label("cost")}>
                    {row.type === "rental"
                      ? "–"
                      : row.unknown
                        ? label("inventory.unknown")
                        : money(row.cost)}
                  </td>
                  <td
                    data-label={label("margin")}
                    className={(row.margin ?? 0) < 0 ? "finance-negative" : ""}
                  >
                    {money(row.margin)}
                  </td>
                  <td>
                    <button
                      className="supplier-icon"
                      title={label("details")}
                      aria-label={
                        label("details") + " " + row.order + " " + row.sku
                      }
                      onClick={() => select(row)}
                    >
                      <Eye size={17} />
                    </button>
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
            disabled={page <= 1}
            aria-label={label("supplier.previous")}
            onClick={() => setPage(page - 1)}
          >
            <ChevronLeft size={16} />
          </button>
          <strong>
            {page} / {pages}
          </strong>
          <button
            disabled={page >= pages}
            aria-label={label("supplier.next")}
            onClick={() => setPage(page + 1)}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      )}
      {item && <SaleDetail item={item} close={() => select(null)} />}
    </div>
  );
}

function preset(key: string) {
  const today = new Date(),
    y = today.getFullYear(),
    m = today.getMonth();
  const day = (month: number, d: number) =>
    new Date(Date.UTC(y, month, d)).toISOString().slice(0, 10);
  const start = key === "last" ? m - 1 : key === "year" ? 0 : m;
  return { from: day(start, 1), to: day(key === "year" ? 12 : start + 1, 0) };
}

const journals = {
  monthly: "monthly",
  sales: "lines",
  lots: "lots",
  invoices: "invoices",
  items: "purchase.items",
  credits: "credits",
  expenses: "expenseList",
  movements: "movements",
};
const formats = {
  zip: FileArchive,
  xlsx: FileSpreadsheet,
  pdf: FileText,
  csv: Table2,
};

function ExportButton({
  period,
  disabled,
}: {
  period: ReturnType<typeof preset>;
  disabled: boolean;
}) {
  const { language } = useContext(LanguageContext);
  const { label, date } = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [format, setFormat] = useState<keyof typeof formats>("zip");
  const [journal, setJournal] = useState("sales");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function download() {
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    const key = format === "csv" ? journal : format;
    const path =
      "/finance/export/" +
      key +
      "?" +
      new URLSearchParams({ ...period, language });
    const name =
      [
        "AK",
        format === "csv" ? journal : "finance",
        period.from,
        period.to,
        language,
      ].join("-") +
      "." +
      format;
    try {
      await downloadDocument(path, name);
      dialog.current?.close();
    } catch (err) {
      const code = err instanceof Error ? err.cause : null;
      setError(
        code === 413
          ? "tooLarge"
          : code === 409
            ? "missingFile"
            : code === 403
              ? "forbidden"
              : "exportError",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        className="finance-export-trigger"
        type="button"
        disabled={disabled || busy}
        aria-haspopup="dialog"
        onClick={() => {
          setError("");
          setOpen(true);
        }}
      >
        <Download size={17} />
        {label("export")}
      </button>
      {open && (
        <dialog
          onClose={() => setOpen(false)}
          ref={dialog}
          aria-labelledby="finance-export-title"
          className="supplier-dialog finance-export"
        >
          <div className="supplier-line">
            <h2 id="finance-export-title">{label("exportTitle")}</h2>
            <button
              type="button"
              className="supplier-icon"
              aria-label={label("supplier.close")}
              title={label("supplier.close")}
              onClick={() => dialog.current?.close()}
            >
              <X size={18} />
            </button>
          </div>
          <p>
            {date(period.from)} / {date(period.to)} · EUR ·{" "}
            {language.toUpperCase()}
          </p>
          <fieldset disabled={busy}>
            <legend>{label("format")}</legend>
            {(Object.keys(formats) as (keyof typeof formats)[]).map((key) => {
              const Icon = formats[key];
              return (
                <label className="finance-format" key={key}>
                  <input
                    type="radio"
                    name="finance-format"
                    value={key}
                    checked={format === key}
                    onChange={() => {
                      setFormat(key);
                      setError("");
                    }}
                  />
                  <Icon size={20} aria-hidden="true" />
                  <span>
                    {label(key)}
                    {key === "zip" && <small>{label("contents")}</small>}
                  </span>
                </label>
              );
            })}
            {format === "csv" && (
              <label className="finance-register">
                {label("journal")}
                <select
                  value={journal}
                  onChange={(e) => {
                    setJournal(e.target.value);
                    setError("");
                  }}
                >
                  {Object.entries(journals).map(([key, title]) => (
                    <option key={key} value={key}>
                      {label(title)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </fieldset>
          {error && <p role="alert">{label(error)}</p>}
          <button
            type="button"
            className="finance-save"
            disabled={busy || disabled}
            onClick={download}
          >
            <Download size={17} />
            {label(busy ? "exporting" : "download")}
          </button>
        </dialog>
      )}
    </>
  );
}

export default function FinancePage(
  props: Omit<ComponentProps<typeof AdminLayout>, "children">,
) {
  const { label, money, date, percent } = useText();
  const [period, setPeriod] = useState(() => preset("month"));
  const [filter, setFilter] = useState(period);
  const [version, setVersion] = useState(0);
  const [tab, setTab] = useState("summary");
  const { data, error } = useAdminData<Report>(
    "/finance?" + new URLSearchParams(period),
    version,
  );
  const b = data?.totals;
  const days = (Date.parse(filter.to) - Date.parse(filter.from)) / 86400000;
  const invalid = !(days >= 0 && days <= 365);
  function apply(next: typeof period) {
    setFilter(next);
    setPeriod(next);
    setVersion((v) => v + 1);
  }
  return (
    <AdminLayout {...props}>
      <section className="supplier-page finance-page" data-no-translate>
        <div className="admin-hero">
          <div className="supplier-line">
            <div>
              <p>{label("admin.module.finance")}</p>
              <h2>{label("admin.nav.finance")}</h2>
            </div>
            <button
              className="supplier-icon"
              aria-label={label("inventory.refresh")}
              title={label("inventory.refresh")}
              onClick={() => apply(period)}
            >
              <RefreshCw size={17} />
            </button>
          </div>
          <form
            className="finance-controls"
            onSubmit={(e) => {
              e.preventDefault();
              if (!invalid) apply(filter);
            }}
          >
            <div className="finance-switch">
              {["month", "last", "year"].map((key) => {
                const span = preset(key);
                return (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={
                      span.from === period.from && span.to === period.to
                    }
                    onClick={() => apply(span)}
                  >
                    {label(key)}
                  </button>
                );
              })}
            </div>
            {(["from", "to"] as const).map((key) => (
              <label key={key}>
                {label(key === "from" ? "activity.since" : "activity.until")}
                <input
                  type="date"
                  name={key}
                  min="1000-01-01"
                  max="9999-12-31"
                  required
                  value={filter[key]}
                  onChange={(e) =>
                    setFilter({ ...filter, [key]: e.target.value })
                  }
                />
              </label>
            ))}
            <button type="submit" disabled={invalid}>
              {label("apply")}
            </button>
          </form>
          {invalid && <p role="alert">{label("invalid")}</p>}
        </div>
        {error ? (
          <p role="alert">{label(error)}</p>
        ) : !b || !data ? (
          <p role="status">{label("supplier.loading")}</p>
        ) : (
          <>
            <div className="finance-kpis">
              <div>
                {date(period.from)} <span> / </span> {date(period.to)}
              </div>
              <dl className="stock-summary">
                {(["revenue", "margin", "expenses", "result"] as const).map(
                  (k) => (
                    <div key={k}>
                      <dt>{label(k)}</dt>
                      <dd>{money(b[k])}</dd>
                      {k === "margin" && b.rate !== null && (
                        <small>{percent(b.rate)}</small>
                      )}
                    </div>
                  ),
                )}
              </dl>
            </div>
            {(b.unknown > 0 || b.unknownRefunds > 0 || b.unknownLoss !== 0) && (
              <div className="finance-warning" role="alert">
                <strong>{label("unavailable")}.</strong>
                {b.unknown > 0 && (
                  <span>
                    {label("unknown")}: {b.unknown}.
                  </span>
                )}
                {b.unknownRefunds > 0 && <span>{label("unknownRefunds")}</span>}
                {b.unknownLoss !== 0 && <span>{label("unknownLoss")}</span>}
              </div>
            )}
            <div className="finance-tools">
              <div className="finance-switch">
                {["summary", "months", "lines"].map((key) => (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={tab === key}
                    onClick={() => setTab(key)}
                  >
                    {label(key)}
                    {key === "lines" ? " (" + data.sales.length + ")" : ""}
                  </button>
                ))}
              </div>
              <ExportButton
                period={period}
                disabled={
                  filter.from !== period.from || filter.to !== period.to
                }
              />
            </div>
            {tab === "summary" ? (
              <Summary data={data} />
            ) : tab === "months" ? (
              <Months months={data.months} />
            ) : (
              <Lines sales={data.sales} />
            )}
            <p className="finance-basis">{label("basis")}</p>
          </>
        )}
      </section>
    </AdminLayout>
  );
}
