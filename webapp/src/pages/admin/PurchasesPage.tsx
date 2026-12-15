import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
} from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import AdminLayout from "../../components/layout/AdminLayout";
import { LanguageContext } from "../../contexts/LanguageContext";
import { downloadDocument, get, post, postForm, putForm } from "../../services/api";

type Row = {
  id: number;
  supplier_name: string;
  invoice_number: string;
  invoice_date: string;
  total_eur: number;
  credit_eur: number;
  status: string;
  payment_status: string;
};
type Amounts = {
  subtotal_eur: number;
  shipping_eur: number;
  discount_eur: number;
  tax_eur: number;
  total_eur: number;
};
type Invoice = Row &
  Amounts & {
    supplier_id: number;
    supplier_tax_number: string | null;
    notes: string | null;
    payment_method: string | null;
    items: {
      id: number;
      product_variant_id: number;
      product_name: string;
      sku: string;
      quantity: number;
      returned: number;
      unit_price_eur: number;
      tax_eur: number;
      tax_rate: number;
      unit_cost_eur: number | null;
    }[];
    documents: { id: number; document_type: string; original_name: string }[];
    returns: {
      id: number;
      credit_eur: number;
      reason: string;
      created_at: string;
      lines: { sku: string; quantity: number }[];
    }[];
  };
type Options = {
  suppliers: { id: number; name: string; tax_number: string | null }[];
  variants: {
    id: number;
    sku: string;
    name_fr: string;
    name_pt: string;
    name_en: string;
    size: string | null;
    color_name: string | null;
  }[];
};
type View =
  "list" | "new" | "edit" | "details" | "payment" | "cancel" | "return";
type Props = Omit<ComponentProps<typeof AdminLayout>, "children">;
type Action = (view: View, id?: number, message?: string) => void;

function useCopy() {
  const { t, language } = useContext(LanguageContext);
  const locale = { pt: "pt-PT", fr: "fr-FR", en: "en-GB" }[language];
  const format = (precision: number) =>
    new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "EUR",
      maximumFractionDigits: precision,
    }).format;
  return {
    language,
    label: (key: string) =>
      t["purchase." + key] ||
      t["supplier." + key] ||
      t[key] ||
      t["supplier.error"],
    money: format(2),
    unit: format(4),
    date: (day: string) =>
      new Date(day).toLocaleDateString(locale, { timeZone: "UTC" }),
  };
}

function Totals({ values, credit = 0 }: { values: Amounts; credit?: number }) {
  const { label, money } = useCopy();
  return (
    <dl className="purchase-totals">
      {(["subtotal", "discount", "shipping", "tax", "total"] as const).map(
        (key) => (
          <div key={key}>
            <dt>{label(key)}</dt>
            <dd>{money(values[`${key}_eur`])}</dd>
          </div>
        ),
      )}
      {credit > 0 && (
        <>
          <div>
            <dt>{label("credit")}</dt>
            <dd>{money(credit)}</dd>
          </div>
          <div>
            <dt>{label("net")}</dt>
            <dd>{money(values.total_eur - credit)}</dd>
          </div>
        </>
      )}
    </dl>
  );
}

function Directory({ rows, open }: { rows: Row[]; open: Action }) {
  const { label, money, date } = useCopy();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [payment, setPayment] = useState("");
  const [page, setPage] = useState(1);
  const filtered = rows.filter(
    (row) =>
      (!status || row.status === status) &&
      (!payment || row.payment_status === payment) &&
      (row.invoice_number + " " + row.supplier_name)
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const pages = Math.max(1, Math.ceil(filtered.length / 15));
  return (
    <>
      <div className="admin-product-filters">
        <label>
          {label("search")}
          <input
            type="search"
            value={query}
            placeholder={label("find")}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
          />
        </label>
        <label>
          {label("status")}
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">{label("all")}</option>
            {["draft", "received", "cancelled", "reversed"].map((key) => (
              <option key={key} value={key}>
                {label(key)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {label("payment")}
          <select
            value={payment}
            onChange={(e) => {
              setPayment(e.target.value);
              setPage(1);
            }}
          >
            <option value="">{label("all")}</option>
            {["unpaid", "partial", "paid", "refunded"].map((key) => (
              <option key={key} value={key}>
                {label(key)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="admin-panel">
        {!filtered.length ? (
          <p>{label("none")}</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  {[
                    "number",
                    "supplier",
                    "payment",
                    "total",
                    "status",
                    "actions",
                  ].map((key) => (
                    <th key={key}>{label(key)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.slice(15 * (page - 1), 15 * page).map((row) => (
                  <tr key={row.id}>
                    <td>
                      <strong>{row.invoice_number}</strong>
                      <small>{date(row.invoice_date)}</small>
                    </td>
                    <td>{row.supplier_name}</td>
                    <td data-label={label("payment")}>
                      {label(row.payment_status)}
                    </td>
                    <td data-label={label("total")}>
                      <strong>{money(row.total_eur)}</strong>
                      {row.credit_eur > 0 && (
                        <small>
                          {label("credit")}: {money(row.credit_eur)}
                        </small>
                      )}
                    </td>
                    <td>
                      <span
                        className={
                          row.status === "received"
                            ? "supplier-active"
                            : "supplier-inactive"
                        }
                      >
                        {label(row.status)}
                      </span>
                    </td>
                    <td>
                      <div className="supplier-actions">
                        <button
                          type="button"
                          className="supplier-icon"
                          title={label("invoice")}
                          aria-label={row.invoice_number}
                          onClick={() => open("details", row.id)}
                        >
                          <Eye size={18} />
                        </button>
                        {row.status === "draft" && (
                          <button
                            type="button"
                            className="supplier-icon"
                            title={label("edit")}
                            aria-label={label("edit")}
                            onClick={() => open("edit", row.id)}
                          >
                            <Pencil size={18} />
                          </button>
                        )}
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
              onClick={() => setPage(page - 1)}
              disabled={page === 1}
            >
              <ChevronLeft size={16} />
            </button>
            <span>
              {page} / {pages}
            </span>
            <button
              type="button"
              aria-label={label("next")}
              onClick={() => setPage(page + 1)}
              disabled={page >= pages}
            >
              <ChevronRight size={16} />
            </button>
          </div>
        )}
      </div>
    </>
  );
}

function Documents({ bill }: { bill: Invoice }) {
  const { label } = useCopy();
  const [error, setError] = useState(false);
  async function download(file: Invoice["documents"][number]) {
    setError(false);
    try {
      await downloadDocument(
        `/purchases/${bill.id}/documents/${file.id}`,
        file.original_name,
      );
    } catch {
      setError(true);
    }
  }
  return (
    <div className="table-actions">
      {bill.documents.map((file) => (
        <button type="button" key={file.id} onClick={() => download(file)}>
          <Download size={15} />
          {label(
            file.document_type === "payment"
              ? "proofPayment"
              : file.document_type,
          )}{" "}
          · {file.original_name}
        </button>
      ))}
      {error && <p role="alert">{label("error")}</p>}
    </div>
  );
}

function Details({ bill, open }: { bill: Invoice; open: Action }) {
  const { label, money, unit, date } = useCopy();
  const credit = bill.returns.reduce((sum, r) => sum + r.credit_eur, 0);
  return (
    <div className="admin-panel">
      <div className="supplier-line">
        <strong>
          {bill.supplier_name} · {bill.supplier_tax_number} ·{" "}
          {date(bill.invoice_date)}
        </strong>
        <span>
          {label(bill.status)} · {label(bill.payment_status)}{" "}
          {bill.payment_method && " · " + label(bill.payment_method)}
        </span>
      </div>
      <div className="table-actions">
        {bill.status === "draft" && (
          <>
            <button type="button" onClick={() => open("edit", bill.id)}>
              {label("edit")}
            </button>
            <button type="button" onClick={() => open("cancel", bill.id)}>
              {label("cancelDraft")}
            </button>
          </>
        )}
        {bill.status === "received" && (
          <>
            <button type="button" onClick={() => open("payment", bill.id)}>
              {label("update")}
            </button>
            {bill.items.some((i) => i.quantity > i.returned) && (
              <button type="button" onClick={() => open("return", bill.id)}>
                {label("return")}
              </button>
            )}
          </>
        )}
      </div>
      <h3>{label("items")}</h3>
      {bill.items.map((i) => (
        <div className="purchase-item" key={i.id}>
          <strong>
            {i.product_name} · {i.sku}
          </strong>
          <span>
            {i.quantity} × {unit(i.unit_price_eur)}
          </span>
          <span>
            {label("tax")} {i.tax_rate}% · {money(i.tax_eur)}
          </span>
          {i.unit_cost_eur !== null && (
            <span>
              {label("cost")}: {unit(i.unit_cost_eur)}
            </span>
          )}
          {i.returned > 0 && (
            <span>
              {label("returned")}: {i.returned}
            </span>
          )}
        </div>
      ))}
      <Totals values={bill} credit={credit} />
      {bill.notes && <p>{bill.notes}</p>}
      {bill.returns.map((ret) => (
        <div className="purchase-item" key={ret.id}>
          <strong>
            {label("return")} · {date(ret.created_at)}
          </strong>
          <span>{ret.reason}</span>
          <span>
            {ret.lines.map((l) => l.sku + " × " + l.quantity).join(", ")}
          </span>
          <span>
            {label("credit")}: {money(ret.credit_eur)}
          </span>
        </div>
      ))}
      <Documents bill={bill} />
    </div>
  );
}
type EditorMode = Exclude<View, "list" | "details">;
function payload(
  form: HTMLFormElement,
  keys: number[],
  mode: EditorMode,
  bill?: Invoice,
) {
  const values = new FormData(form);
  const field = (name: string) => String(values.get(name) ?? "").trim();
  const payment = {
    payment_status: field("payment_status"),
    payment_method: field("payment_method"),
  };
  if (mode === "payment") return payment;
  if (mode === "cancel") return { reason: field("reason") };
  if (mode === "return")
    return {
      revision: bill?.returns.length,
      reason: field("reason"),
      credit_eur: field("credit_eur"),
      items: bill?.items
        .map((i) => ({ id: i.id, quantity: Number(field("return" + i.id)) }))
        .filter((i) => i.quantity > 0),
    };
  return {
    ...payment,
    invoice_number: field("invoice_number"),
    invoice_date: field("invoice_date"),
    supplier_id: field("supplier_id"),
    revision: bill?.items[0]?.id,
    notes: field("notes"),
    discount_eur: field("discount_eur") || 0,
    shipping_eur: field("shipping_eur") || 0,
    shipping_tax_eur: field("shipping_tax_eur") || 0,
    items: keys.map((key) => ({
      product_variant_id: field("variant" + key),
      quantity: field("quantity" + key),
      unit_price_eur: field("price" + key),
      tax_rate: field("tax" + key) || 0,
    })),
  };
}

function Editor({
  mode,
  bill,
  options,
  open,
}: {
  mode: EditorMode;
  bill?: Invoice;
  options?: Options;
  open: Action;
}) {
  const { label, language, unit, money } = useCopy();
  const form = useRef<HTMLFormElement>(null);
  const [keys, setKeys] = useState(() => bill?.items.map((_, i) => i) ?? [0]);
  const next = useRef(keys.length);
  const [changes, setChanges] = useState(0);
  const [preview, setPreview] = useState<
    (Amounts & { costs: number[] }) | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const invoiceMode = mode === "edit" || mode === "new";
  const shippingTax = bill
    ? Number(
        (bill.tax_eur - bill.items.reduce((s, i) => s + i.tax_eur, 0)).toFixed(
          2,
        ),
      )
    : 0;
  useEffect(() => {
    if (!invoiceMode || !form.current) return;
    const body = payload(form.current, keys, mode, bill);
    let active = true;
    const timer = setTimeout(() => {
      if (!form.current?.checkValidity()) return;
      post<Amounts & { costs: number[] }>("/purchases/preview", body)
        .then((result) => {
          if (active) setPreview(result);
        })
        .catch(() => {
          if (active) setPreview(null);
        });
    }, 450);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [invoiceMode, keys, mode, bill, changes]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const action =
      (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") ||
      "draft";
    const source = new FormData(event.currentTarget);
    const files = new FormData();
    for (const key of ["invoice", "payment", "credit_note"]) {
      const file = source.get(key);
      if (file instanceof File && file.name) {
        if (!file.size || file.size > 5242880) {
          setError("file");
          return;
        }
        files.append(key, file);
      }
    }
    if (action === "receive") {
      if (
        !files.has("invoice") &&
        !bill?.documents.some((d) => d.document_type === "invoice")
      ) {
        setError("proof");
        return;
      }
      if (!window.confirm(label("confirm"))) return;
    }
    if (mode === "return" && !window.confirm(label("confirmReturn"))) return;
    files.append(
      "payload",
      JSON.stringify({
        ...payload(event.currentTarget, keys, mode, bill),
        action,
      }),
    );
    setBusy(true);
    setError("");
    try {
      const path = "/purchases";
      const result =
        mode === "edit"
          ? await putForm<{ id: number }>(path + "/" + bill!.id, files)
          : await postForm<{ id: number }>(
              mode === "new" ? path : path + "/" + bill!.id + "/" + mode,
              files,
            );
      open(
        "details",
        result.id,
        invoiceMode
          ? action === "receive"
            ? "stockOk"
            : "draftOk"
          : mode === "return"
            ? "returnOk"
            : "saved",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
      setBusy(false);
    }
  }
  if (options && (!options.suppliers.length || !options.variants.length))
    return <p>{label("noOptions")}</p>;
  const upload = (name: string) => (
    <label>
      {label(name === "payment" ? "proofPayment" : name)}
      <input type="file" name={name} accept=".pdf,.jpeg,.jpg,.png" />
    </label>
  );
  return (
    <form
      className="admin-panel"
      onSubmit={submit}
      ref={form}
      onChange={() => {
        setPreview(null);
        setChanges(changes + 1);
      }}
    >
      {invoiceMode && options && (
        <>
          <div className="admin-product-form-grid purchase-fields">
            <label>
              {label("supplier")}
              <select
                name="supplier_id"
                required
                defaultValue={bill?.supplier_id ?? ""}
              >
                <option value="">{label("choose")}</option>
                {options.suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} {s.tax_number}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {label("number")}
              <input
                name="invoice_number"
                required
                maxLength={120}
                defaultValue={bill?.invoice_number}
              />
            </label>
            <label>
              {label("date")}
              <input
                name="invoice_date"
                type="date"
                required
                defaultValue={bill?.invoice_date}
              />
            </label>
          </div>
          <h3>{label("items")}</h3>
          {keys.map((key, index) => {
            const item = bill?.items[key];
            return (
              <div key={key} className="admin-product-form-grid purchase-row">
                <label>
                  {label("product")} · {index + 1}
                  <select
                    name={"variant" + key}
                    required
                    defaultValue={item?.product_variant_id ?? ""}
                  >
                    <option value="">{label("choose")}</option>
                    {options.variants.map((v) => (
                      <option key={v.id} value={v.id}>
                        {[v[`name_${language}`], v.size, v.color_name, v.sku]
                          .filter(Boolean)
                          .join(" · ")}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {label("qty")}
                  <input
                    required
                    type="number"
                    min={1}
                    max={1000000}
                    name={"quantity" + key}
                    defaultValue={item?.quantity ?? 1}
                  />
                </label>
                <label>
                  {label("price")}
                  <input
                    required
                    inputMode="decimal"
                    name={"price" + key}
                    defaultValue={item?.unit_price_eur}
                  />
                </label>
                <label>
                  {label("rate")}
                  <input
                    required
                    inputMode="decimal"
                    name={"tax" + key}
                    defaultValue={item?.tax_rate ?? 0}
                  />
                </label>
                <button
                  type="button"
                  className="supplier-icon"
                  aria-label={label("remove")}
                  title={label("remove")}
                  disabled={keys.length === 1}
                  onClick={() => {
                    setPreview(null);
                    setKeys(keys.filter((k) => k !== key));
                  }}
                >
                  <Trash2 size={17} />
                </button>
                {preview?.costs[index] != null && (
                  <small>
                    {label("cost")}: {unit(preview.costs[index])}
                  </small>
                )}
              </div>
            );
          })}
          <div className="table-actions">
            <button
              type="button"
              disabled={keys.length >= 100}
              onClick={() => {
                setPreview(null);
                setKeys([...keys, next.current++]);
              }}
            >
              <Plus size={16} />
              {label("add")}
            </button>
          </div>
          <div className="admin-product-form-grid purchase-fields">
            <label>
              {label("discount")} (€)
              <input
                name="discount_eur"
                inputMode="decimal"
                defaultValue={bill?.discount_eur ?? 0}
              />
            </label>
            <label>
              {label("shipping")} (€)
              <input
                name="shipping_eur"
                inputMode="decimal"
                defaultValue={bill?.shipping_eur ?? 0}
              />
            </label>
            <label>
              {label("shippingTax")} (€)
              <input
                name="shipping_tax_eur"
                inputMode="decimal"
                defaultValue={shippingTax}
              />
            </label>
          </div>
          {preview ? <Totals values={preview} /> : <p>{label("preview")}</p>}
          <div className="admin-product-form-grid">
            <label className="wide">
              {label("notes")}
              <textarea
                name="notes"
                maxLength={4000}
                defaultValue={bill?.notes ?? ""}
              />
            </label>
          </div>
        </>
      )}
      {(invoiceMode || mode === "payment") && (
        <div className="admin-product-form-grid">
          <label>
            {label("payment")}
            <select
              name="payment_status"
              defaultValue={bill?.payment_status || "unpaid"}
            >
              {["unpaid", "partial", "paid", "refunded"].map((key) => (
                <option key={key} value={key}>
                  {label(key)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {label("method")}
            <select
              name="payment_method"
              defaultValue={bill?.payment_method || ""}
            >
              <option value="">{label("choose")}</option>
              {["bank", "card", "cash", "other"].map((key) => (
                <option key={key} value={key}>
                  {label(key)}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {(mode === "cancel" || mode === "return") && bill && (
        <div className="admin-product-form-grid">
          <strong className="wide">
            {bill.supplier_name} · {bill.invoice_number} ·{" "}
            {money(bill.total_eur)}
          </strong>
          {mode === "return" && (
            <>
              {bill.items
                .filter((item) => item.quantity > item.returned)
                .map((item) => (
                  <label key={item.id}>
                    {item.sku} · {label("returnQty")} /{" "}
                    {item.quantity - item.returned}
                    <input
                      type="number"
                      min={0}
                      max={item.quantity - item.returned}
                      defaultValue={0}
                      name={"return" + item.id}
                    />
                  </label>
                ))}
              <label>
                {label("credit")} (€)
                <input name="credit_eur" required inputMode="decimal" />
              </label>
            </>
          )}
          <label className="wide">
            {label("reason")}
            <textarea required name="reason" maxLength={500} />
          </label>
        </div>
      )}
      {mode !== "cancel" && (
        <>
          <h3>{label("documents")}</h3>
          <small>{label("file")}</small>
          {bill && <Documents bill={bill} />}
          <div className="admin-product-form-grid">
            {invoiceMode && upload("invoice")}
            {upload(mode === "return" ? "credit_note" : "payment")}
          </div>
        </>
      )}
      {error && <p role="alert">{label(error)}</p>}
      <div className="table-actions purchase-footer">
        <button
          type="button"
          disabled={busy}
          onClick={() => open(bill ? "details" : "list", bill?.id)}
        >
          {label("cancel")}
        </button>
        {invoiceMode && (
          <button type="submit" disabled={busy} value="draft">
            {label("saveDraft")}
          </button>
        )}
        <button
          type="submit"
          disabled={busy}
          value={invoiceMode ? "receive" : mode}
        >
          {busy
            ? label("loading")
            : label(
                invoiceMode
                  ? "receive"
                  : mode === "cancel"
                    ? "cancelDraft"
                    : mode === "payment"
                      ? "update"
                      : "return",
              )}
        </button>
      </div>
    </form>
  );
}
type Screen = { view: View; id?: number; message?: string };
type Content = {
  rows?: Row[];
  bill?: Invoice;
  options?: Options;
  error?: string;
};

export default function PurchasesPage(props: Props) {
  const { label } = useCopy();
  const { t } = useContext(LanguageContext);
  const [screen, setScreen] = useState<Screen>({ view: "list" });
  const [content, setContent] = useState<Content>({});
  const { view, message } = screen;
  const { bill, options, rows, error } = content;
  function open(view: View, id?: number, message?: string) {
    setContent({});
    setScreen({ view, id, message });
    window.scrollTo(0, 0);
  }
  useEffect(() => {
    let current = true;
    const root = "/purchases";
    Promise.all([
      screen.view === "list" ? get<Row[]>(root) : undefined,
      screen.id ? get<Invoice>(root + "/" + screen.id) : undefined,
      screen.view === "edit" || screen.view === "new"
        ? get<Options>(root + "/options")
        : undefined,
    ])
      .then(([rows, bill, options]) => {
        if (current) setContent({ rows, bill, options });
      })
      .catch((e) => {
        if (current) setContent({ error: e.message });
      });
    return () => {
      current = false;
    };
  }, [screen]);
  return (
    <AdminLayout {...props}>
      <section className="supplier-page purchase-page" data-no-translate>
        <div className="admin-hero">
          <div>
            <p>
              {view === "list"
                ? t["admin.module.commercial"]
                : t["admin.nav.purchases"]}
            </p>
            <h2>
              {view === "list"
                ? t["admin.nav.purchases"]
                : view === "details"
                  ? bill?.invoice_number
                  : label(
                      view === "cancel"
                        ? "cancelDraft"
                        : view === "payment"
                          ? "update"
                          : view,
                    )}
            </h2>
          </div>
          {view === "list" ? (
            <button type="button" disabled={!rows} onClick={() => open("new")}>
              <Plus size={18} />
              {label("new")}
            </button>
          ) : (
            <button type="button" onClick={() => open("list")}>
              <ArrowLeft size={18} />
              {label("back")}
            </button>
          )}
        </div>
        {message && <strong role="status">{label(message)}</strong>}
        {error ? (
          <div className="table-actions" role="alert">
            {label(error)}
            <button type="button" onClick={() => open(view, screen.id)}>
              {label("retry")}
            </button>
          </div>
        ) : !rows && !bill && !options ? (
          <p>{label("loading")}</p>
        ) : view === "list" ? (
          <Directory rows={rows!} open={open} />
        ) : view === "details" ? (
          <Details bill={bill!} open={open} />
        ) : (
          <Editor mode={view} bill={bill} options={options} open={open} />
        )}
      </section>
    </AdminLayout>
  );
}
