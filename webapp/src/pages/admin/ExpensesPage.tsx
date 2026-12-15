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
  Download,
  Eye,
  FilterX,
  Pencil,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import AdminLayout from "../../components/layout/AdminLayout";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { downloadDocument, post, postForm, putForm } from "../../services/api";

type Supplier = {
  id: number;
  name: string;
  tax_number: string | null;
  archived_at: string | null;
};
type Options = {
  suppliers: Supplier[];
  categories: string[];
  methods: string[];
};
type Expense = {
  id: number;
  revision: number;
  status: "draft" | "posted" | "cancelled";
  expense_date: string;
  category: string;
  description: string;
  supplier_id: number | null;
  supplier_name: string | null;
  supplier_tax_number: string | null;
  reference: string | null;
  payment_method: string | null;
  amount_excl_tax_eur: number;
  tax_eur: number;
  total_eur: number;
  document_id: number | null;
  original_name: string | null;
  created_at: string;
  creator: string;
  posted_at: string | null;
  reviewer: string;
  cancelled_at: string | null;
  canceller: string;
  cancellation_reason: string | null;
};
type Report = {
  rows: Expense[];
  pages: number;
  totals: {
    records: number;
    posted: number;
    net: number;
    tax: number;
    gross: number;
  };
};
const initial = {
  q: "",
  from: "",
  to: "",
  supplier: "",
  category: "",
  status: "",
  payment_method: "",
};
const statuses = ["draft", "posted", "cancelled"];

function useExpenseText() {
  const { language, t } = useContext(LanguageContext);
  const locale = { fr: "fr-FR", pt: "pt-PT", en: "en-GB" }[language];
  const money = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "EUR",
  }).format;
  const date = new Intl.DateTimeFormat(locale, { timeZone: "UTC" }).format;
  const stamp = new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "short",
  }).format;
  const label = (key: string) =>
    t["expense." + key] ||
    t["purchase." + key] ||
    t["supplier." + key] ||
    t[key] ||
    t["supplier.error"];
  return {
    label,
    money,
    date: (day: string) => date(new Date(day)),
    stamp: (day: string) => stamp(new Date(day)),
  };
}

function SupplierOptions({
  suppliers,
  editing = false,
}: {
  suppliers: Supplier[];
  editing?: boolean;
}) {
  return suppliers
    .filter((s) => !editing || !s.archived_at)
    .map((s) => (
      <option key={s.id} value={s.id}>
        {s.name}
        {s.tax_number ? " · " + s.tax_number : ""}
      </option>
    ));
}

function cents(value: string) {
  if (!/^\d{1,10}([.,]\d{1,2})?$/.test(value)) return NaN;
  const [whole, fraction = ""] = value.split(/[.,]/);
  return Number(whole + fraction.padEnd(2, "0"));
}

function Editor({
  row,
  options,
  close,
  saved,
}: {
  row: Expense | null;
  options: Options;
  close: () => void;
  saved: (message: string) => void;
}) {
  const { label, money, date, stamp } = useExpenseText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [voiding, setVoiding] = useState(false);
  const [amount, setAmount] = useState(
    row?.amount_excl_tax_eur.toFixed(2) ?? "",
  );
  const [tax, setTax] = useState(row?.tax_eur.toFixed(2) ?? "0");
  const total = cents(amount) + cents(tax);
  const locked = row && row.status !== "draft";
  const now = new Date();
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10);
  useEffect(() => {
    const d = dialog.current!;
    d.showModal();
    return () => d.close();
  }, []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    setError("");
    setBusy(true);
    try {
      if (row && voiding) {
        await post("/expenses/" + row.id + "/cancel", {
          revision: row.revision,
          reason: form.get("reason"),
        });
        saved("voidOk");
        return;
      }
      const action =
        (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value") ===
        "post"
          ? "post"
          : "draft";
      const file = form.get("evidence");
      form.delete("evidence");
      const body = new FormData();
      if (file instanceof File && file.name) {
        if (!file.size || file.size > 5 * 1024 * 1024) {
          setError("file");
          return;
        }
        body.append("evidence", file);
      }
      if (action === "post") {
        if (!form.get("payment_method")) {
          setError("invalid");
          return;
        }
        if (!body.has("evidence") && !row?.document_id) {
          setError("proof");
          return;
        }
        if (!window.confirm(label("confirm"))) return;
      }
      body.append(
        "payload",
        JSON.stringify({
          ...Object.fromEntries(form),
          revision: row?.revision,
          action,
        }),
      );
      if (row) await putForm("/expenses/" + row.id, body);
      else await postForm("/expenses", body);
      saved(action === "post" ? "saved" : "draftOk");
    } catch (err) {
      setError(err instanceof Error ? err.message : "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="supplier-dialog expense-dialog"
      aria-labelledby="expense-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="supplier-line">
        <h2 id="expense-title">
          {label(!row ? "new" : locked ? "details" : "edit")}
          {row && " #" + row.id}
        </h2>
        <button
          type="button"
          className="supplier-icon"
          aria-label={label("close")}
          onClick={close}
          disabled={busy}
        >
          <X size={18} />
        </button>
      </div>
      {row?.document_id && (
        <div className="table-actions">
          <button
            type="button"
            onClick={() =>
              downloadDocument(
                "/expenses/" + row.id + "/documents/" + row.document_id,
                row.original_name || "receipt",
              ).catch(() => setError("missing"))
            }
          >
            <Download size={16} /> {row.original_name}
          </button>
        </div>
      )}
      {row && (locked || voiding) ? (
        <>
          <p>
            <strong>{row.description}</strong>
          </p>
          <dl className="supplier-facts">
            {[
              ["date", date(row.expense_date)],
              ["category", label(row.category)],
              ["status", label(row.status)],
              [
                "supplier",
                [row.supplier_name, row.supplier_tax_number]
                  .filter(Boolean)
                  .join(" · "),
              ],
              ["reference", row.reference],
              ["method", row.payment_method && label(row.payment_method)],
              ["amount", money(row.amount_excl_tax_eur)],
              ["tax", money(row.tax_eur)],
              ["total", money(row.total_eur)],
              ["createdBy", row.creator + " · " + stamp(row.created_at)],
              [
                "postedBy",
                row.posted_at && row.reviewer + " · " + stamp(row.posted_at),
              ],
              [
                "cancelledBy",
                row.cancelled_at &&
                  row.canceller + " · " + stamp(row.cancelled_at),
              ],
            ].map(([key, value]) =>
              key && value ? (
                <div key={key}>
                  <dt>{label(key)}</dt>
                  <dd>{value}</dd>
                </div>
              ) : null,
            )}
          </dl>
          {row.cancellation_reason && (
            <p>
              <strong>{label("why")} : </strong>
              {row.cancellation_reason}
            </p>
          )}
          {voiding && (
            <form onSubmit={submit}>
              <div className="admin-product-form-grid">
                <label className="wide">
                  {label("why")}
                  <textarea name="reason" maxLength={500} required rows={2} />
                </label>
              </div>
              <div className="table-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setVoiding(false)}
                >
                  {label("cancel")}
                </button>
                <button type="submit" disabled={busy}>
                  {label("confirmVoid")}
                </button>
              </div>
            </form>
          )}
        </>
      ) : (
        <form onSubmit={submit}>
          <div className="admin-product-form-grid">
            <label>
              {label("date")}
              <input
                type="date"
                name="expense_date"
                required
                defaultValue={row?.expense_date ?? today}
              />
            </label>
            <label>
              {label("category")}
              <select
                name="category"
                required
                defaultValue={row?.category ?? ""}
              >
                <option value="">{label("choose")}</option>
                {options.categories.map((k) => (
                  <option key={k} value={k}>
                    {label(k)}
                  </option>
                ))}
              </select>
            </label>
            <label className="wide">
              {label("description")}
              <input
                required
                name="description"
                maxLength={255}
                defaultValue={row?.description}
              />
            </label>
            <label>
              {label("supplier")}
              <select name="supplier_id" defaultValue={row?.supplier_id ?? ""}>
                <option value="">{label("noSupplier")}</option>
                {row?.supplier_id &&
                  options.suppliers.some(
                    (s) => s.id === row.supplier_id && s.archived_at,
                  ) && (
                    <option value={row.supplier_id}>
                      {row.supplier_name} · {label("archived")}
                    </option>
                  )}
                <SupplierOptions suppliers={options.suppliers} editing />
              </select>
            </label>
            <label>
              {label("reference")}
              <input
                name="reference"
                maxLength={120}
                defaultValue={row?.reference ?? ""}
              />
            </label>
            <label>
              {label("amount")} (€)
              <input
                name="amount_excl_tax_eur"
                inputMode="decimal"
                required
                pattern="[0-9]{1,10}([.,][0-9]{1,2})?"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            <label>
              {label("tax")} (€)
              <input
                name="tax_eur"
                inputMode="decimal"
                required
                pattern="[0-9]{1,10}([.,][0-9]{1,2})?"
                value={tax}
                onChange={(e) => setTax(e.target.value)}
              />
            </label>
            <label>
              {label("method")}
              <select
                name="payment_method"
                defaultValue={row?.payment_method ?? ""}
              >
                <option value="">{label("choose")}</option>
                {options.methods.map((k) => (
                  <option key={k} value={k}>
                    {label(k)}
                  </option>
                ))}
              </select>
            </label>
            <div className="expense-total">
              {label("total")}
              <output>
                {Number.isFinite(total) ? money(total / 100) : "-"}
              </output>
            </div>
            <label className="wide">
              {label(row?.document_id ? "replace" : "evidence")}
              <input
                name="evidence"
                type="file"
                accept="application/pdf,image/jpeg,image/png"
              />
              <small>{label("file")}</small>
            </label>
          </div>
          <div className="table-actions">
            <button
              type="submit"
              className="expense-draft"
              value="draft"
              disabled={busy}
            >
              {label("saveDraft")}
            </button>
            <button type="submit" value="post" disabled={busy}>
              {label("post")}
            </button>
          </div>
        </form>
      )}
      {row && row.status !== "cancelled" && !voiding && (
        <button
          className="stock-reset expense-void"
          type="button"
          disabled={busy}
          onClick={() => {
            setError("");
            setVoiding(true);
          }}
        >
          {label("void")}
        </button>
      )}
      {error && <p role="alert">{label(error)}</p>}
    </dialog>
  );
}

export default function ExpensesPage(
  props: Omit<ComponentProps<typeof AdminLayout>, "children">,
) {
  const { label, money, date } = useExpenseText();
  const [version, setVersion] = useState(0);
  const [filters, setFilters] = useState(initial);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [message, setMessage] = useState("");
  const [editing, setEditing] = useState<Expense | null | undefined>();
  useEffect(() => {
    const timer = setTimeout(() => {
      setFilters((f) => ({ ...f, q: search }));
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  const params = new URLSearchParams({ ...filters, page: String(page) });
  const { data: options, error: optionError } = useAdminData<Options>(
    "/expenses/options",
    version,
  );
  const { data, error } = useAdminData<Report>("/expenses?" + params, version);
  function filter(key: keyof typeof initial, value: string) {
    setFilters((f) => ({ ...f, [key]: value }));
    setPage(1);
  }
  function reset() {
    setPage(1);
    setSearch("");
    setFilters(initial);
  }
  function refresh(msg = "") {
    setEditing(undefined);
    setMessage(msg);
    setVersion((v) => v + 1);
    if (msg) reset();
  }
  const selects = [
    { key: "category", title: "category", values: options?.categories },
    { key: "payment_method", title: "method", values: options?.methods },
    { key: "status", title: "status", values: statuses },
  ] as const;
  return (
    <AdminLayout {...props}>
      <section className="supplier-page expense-page" data-no-translate>
        <div className="admin-hero">
          <div>
            <p>{label("admin.module.finance")}</p>
            <h2>{label("admin.nav.expenses")}</h2>
          </div>
          <div className="table-actions">
            <button
              type="button"
              onClick={() => refresh()}
              title={label("inventory.refresh")}
              aria-label={label("inventory.refresh")}
            >
              <RefreshCw size={17} />
            </button>
            <button
              type="button"
              disabled={!options}
              onClick={() => setEditing(null)}
            >
              <Plus size={17} />
              {label("new")}
            </button>
          </div>
        </div>
        {message && <strong role="status">{label(message)}</strong>}
        <div className="admin-product-filters">
          <label>
            {label("search")}
            <input
              type="search"
              maxLength={120}
              value={search}
              placeholder={label("find")}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {(["from", "to"] as const).map((k) => (
            <label key={k}>
              {label(k === "from" ? "activity.since" : "activity.until")}
              <input
                type="date"
                value={filters[k]}
                onChange={(e) => filter(k, e.target.value)}
              />
            </label>
          ))}
          <label>
            {label("supplier")}
            <select
              value={filters.supplier}
              onChange={(e) => filter("supplier", e.target.value)}
            >
              <option value="">{label("all")}</option>
              <SupplierOptions suppliers={options?.suppliers ?? []} />
            </select>
          </label>
          {selects.map(({ key, title, values }) => (
            <label key={key}>
              {label(title)}
              <select
                value={filters[key]}
                onChange={(e) => filter(key, e.target.value)}
              >
                <option value="">{label("all")}</option>
                {values?.map((v) => (
                  <option key={v} value={v}>
                    {label(v)}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <button
            type="button"
            className="supplier-icon"
            aria-label={label("reset")}
            title={label("reset")}
            onClick={reset}
          >
            <FilterX size={17} />
          </button>
        </div>
        {error || optionError ? (
          <p role="alert">{label(error || optionError || "error")}</p>
        ) : !data || !options ? (
          <p>{label("loading")}</p>
        ) : (
          <>
            <dl className="stock-summary">
              <div>
                <dt>{label("totals")}</dt>
                <dd>
                  {data.totals.posted} / {data.totals.records}
                </dd>
              </div>
              <div>
                <dt>{label("amount")}</dt>
                <dd>{money(data.totals.net)}</dd>
              </div>
              <div>
                <dt>{label("tax")}</dt>
                <dd>{money(data.totals.tax)}</dd>
              </div>
              <div>
                <dt>{label("total")}</dt>
                <dd>{money(data.totals.gross)}</dd>
              </div>
            </dl>
            <div className="admin-panel">
              {!data.rows.length ? (
                <p>{label("none")}</p>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        {[
                          "date",
                          "description",
                          "supplier",
                          "amount",
                          "tax",
                          "total",
                          "status",
                          "actions",
                        ].map((k) => (
                          <th key={k}>{label(k)}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.rows.map((row) => {
                        const draft = row.status === "draft";
                        const Icon = draft ? Pencil : Eye;
                        const title = label(draft ? "edit" : "details");
                        return (
                          <tr key={row.id}>
                            <td>
                              {date(row.expense_date)}
                              <small>#{row.id}</small>
                            </td>
                            <td>
                              <strong>{row.description}</strong>
                              <small>{label(row.category)}</small>
                            </td>
                            <td data-label={label("supplier")}>
                              {row.supplier_name || "-"}
                              <small>{row.reference}</small>
                            </td>
                            <td data-label={label("amount")}>
                              {money(row.amount_excl_tax_eur)}
                            </td>
                            <td data-label={label("tax")}>
                              {money(row.tax_eur)}
                            </td>
                            <td data-label={label("total")}>
                              <strong>{money(row.total_eur)}</strong>
                              <small>
                                {row.payment_method &&
                                  label(row.payment_method)}
                              </small>
                            </td>
                            <td>
                              <span
                                className={
                                  "stock-state is-" +
                                  (draft
                                    ? "low"
                                    : row.status === "posted"
                                      ? "ok"
                                      : "inactive")
                                }
                              >
                                {label(row.status)}
                              </span>
                            </td>
                            <td>
                              <button
                                className="supplier-icon"
                                type="button"
                                title={title}
                                aria-label={title + " #" + row.id}
                                onClick={() => setEditing(row)}
                              >
                                <Icon size={17} />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {(data.pages > 1 || page > 1) && (
                <div className="admin-pagination">
                  <button
                    type="button"
                    disabled={page <= 1}
                    aria-label={label("previous")}
                    onClick={() => setPage(page - 1)}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <strong>
                    {page} / {data.pages}
                  </strong>
                  <button
                    type="button"
                    disabled={page >= data.pages}
                    aria-label={label("next")}
                    onClick={() => setPage(page + 1)}
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>
              )}
            </div>
          </>
        )}
        {options && editing !== undefined && (
          <Editor
            row={editing}
            options={options}
            close={() => setEditing(undefined)}
            saved={refresh}
          />
        )}
      </section>
    </AdminLayout>
  );
}
