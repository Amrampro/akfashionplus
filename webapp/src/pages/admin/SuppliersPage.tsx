import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  ChevronRight,
  Eye,
  Pencil,
  Plus,
  X,
} from "lucide-react";
import AdminLayout from "../../components/layout/AdminLayout";
import { LanguageContext } from "../../contexts/LanguageContext";
import { post, put } from "../../services/api";
import { useAdminData } from "../../hooks/useAdminData";

type Supplier = {
  id: number;
  name: string;
  country_code: string;
  tax_number: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  postal_code: string | null;
  city: string | null;
  archived_at: string | null;
  receipts: number;
  total_eur: number;
  last_purchase: string | null;
};

type Invoice = {
  id: number;
  invoice_number: string;
  invoice_date: string;
  supplier_name: string;
  supplier_tax_number: string | null;
  status: string;
  payment_status: string;
  subtotal_eur: number;
  tax_eur: number;
  discount_eur: number;
  shipping_eur: number;
  total_eur: number;
  credit_eur?: number;
  items: {
    product_name: string;
    sku: string;
    quantity: number;
    unit_price_eur: number;
  }[];
};

type Modal =
  { mode: "new" } | { mode: "details" | "edit" | "archive"; row: Supplier };
type Props = Omit<ComponentProps<typeof AdminLayout>, "children">;

const countries = (
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
  "NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ " +
  "UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" ");

const inputs = [
  ["name", 190],
  ["tax_number", 50],
  ["country_code", 2],
  ["address", 255],
  ["postal_code", 24],
  ["city", 100],
  ["email", 190],
  ["phone", 50],
] as const;

function useLabels() {
  const { t, language } = useContext(LanguageContext);
  return useMemo(() => {
    const locale = { fr: "fr-FR", pt: "pt-PT", en: "en-GB" }[language];
    const regions = new Intl.DisplayNames(locale, { type: "region" });
    const country = (code: string) => regions.of(code) || code;
    const currency = new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "EUR",
    });
    const date = new Intl.DateTimeFormat(locale, { timeZone: "UTC" });
    return {
      label: (key: string) => t["supplier." + key],
      errorText: (key: string) => t[key] || t["supplier.error"],
      country,
      options: [...countries].sort((a, b) =>
        country(a).localeCompare(country(b), locale),
      ),
      money: currency.format,
      day: (value: string | null) =>
        value ? date.format(new Date(value)) : "-",
    };
  }, [language, t]);
}

function Pager({
  page,
  pages,
  change,
}: {
  page: number;
  pages: number;
  change: (page: number) => void;
}) {
  const { label } = useLabels();
  if (pages <= 1) return null;
  return (
    <div className="admin-pagination">
      <button
        type="button"
        disabled={page <= 1}
        aria-label={label("previous")}
        onClick={() => change(page - 1)}
      >
        <ChevronLeft size={16} />
      </button>
      <strong>
        {page} / {pages}
      </strong>
      <button
        type="button"
        disabled={page >= pages}
        aria-label={label("next")}
        onClick={() => change(page + 1)}
      >
        <ChevronRight size={16} />
      </button>
    </div>
  );
}

function PurchaseHistory({ id }: { id: number }) {
  const { label, errorText, day, money } = useLabels();
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const { data, error } = useAdminData<{ invoices: Invoice[]; pages: number }>(
    `/suppliers/${id}/invoices?page=${page}`,
    retry,
  );
  if (error)
    return (
      <div role="alert">
        {errorText(error)}{" "}
        <button type="button" onClick={() => setRetry(retry + 1)}>
          {label("retry")}
        </button>
      </div>
    );
  if (!data) return <p>{label("loading")}</p>;
  if (!data.invoices.length) return <p>{label("noHistory")}</p>;
  return (
    <>
      {data.invoices.map((invoice) => (
        <details className="supplier-invoice" key={invoice.id}>
          <summary>
            <strong>{invoice.invoice_number}</strong> ·{" "}
            {day(invoice.invoice_date)}
            <b>{money(invoice.total_eur)}</b>
            <small>
              {label(invoice.status)} · {label(invoice.payment_status)}
            </small>
          </summary>
          <p>
            {[invoice.supplier_name, invoice.supplier_tax_number]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {invoice.items.map((item, index) => (
            <div className="supplier-line" key={index}>
              <span>
                {item.product_name} · {item.sku}
              </span>
              <strong>
                {item.quantity} × {money(item.unit_price_eur)}
              </strong>
            </div>
          ))}
          <dl className="supplier-facts">
            {Boolean(invoice.credit_eur) && <div>
              <dt>{label("credit")}</dt><dd>{money(invoice.credit_eur || 0)}</dd>
            </div>}
            {(
              ["subtotal", "discount", "shipping", "tax", "total"] as const
            ).map((key) => (
              <div key={key}>
                <dt>{label(key)}</dt>
                <dd>{money(invoice[`${key}_eur`])}</dd>
              </div>
            ))}
          </dl>
        </details>
      ))}
      <Pager page={page} pages={data.pages} change={setPage} />
    </>
  );
}

function SupplierDialog({
  modal,
  close,
  saved,
}: {
  modal: Modal;
  close: () => void;
  saved: (message: string) => void;
}) {
  const { label, errorText, country, options, money, day } = useLabels();
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const row = modal.mode === "new" ? undefined : modal.row;
  const restoring = Boolean(row?.archived_at);
  const title =
    modal.mode === "archive"
      ? restoring
        ? "confirmRestore"
        : "confirmArchive"
      : modal.mode;

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (modal.mode === "archive") {
        await put(`/suppliers/${modal.row.id}/archive`, {
          archived: !restoring,
        });
        saved(restoring ? "restored" : "archivedOk");
      } else {
        const fields = Object.fromEntries(new FormData(event.currentTarget));
        if (row) await put("/suppliers/" + row.id, fields);
        else await post("/suppliers", fields);
        saved("saved");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "supplier.error");
      setBusy(false);
    }
  }

  return (
    <dialog
      className="supplier-dialog"
      aria-labelledby="supplier-title"
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="supplier-line">
        <h2 id="supplier-title">{label(title)}</h2>
        <button
          className="supplier-icon"
          type="button"
          disabled={busy}
          onClick={close}
          title={label("close")}
          aria-label={label("close")}
        >
          <X size={20} />
        </button>
      </div>
      {modal.mode === "details" && row ? (
        <>
          <h3>{row.name}</h3>
          <dl className="supplier-facts">
            {inputs.slice(1).map(([field]) => (
              <div key={field}>
                <dt>{label(field)}</dt>
                <dd>
                  {field === "country_code"
                    ? country(row.country_code)
                    : row[field] || "-"}
                </dd>
              </div>
            ))}
            <div>
              <dt>{label("last")}</dt>
              <dd>{day(row.last_purchase)}</dd>
            </div>
            <div>
              <dt>{label("receipts")}</dt>
              <dd>{row.receipts}</dd>
            </div>
            <div>
              <dt>{label("purchases")}</dt>
              <dd>{money(row.total_eur)}</dd>
            </div>
          </dl>
          <h3>{label("history")}</h3>
          <PurchaseHistory id={row.id} />
        </>
      ) : (
        <form onSubmit={submit}>
          {modal.mode === "archive" ? (
            <>
              <h3>{row?.name}</h3>
              <p>{label("keep")}</p>
            </>
          ) : (
            <div className="admin-product-form-grid">
              {inputs.map(([field, max]) => (
                <label
                  key={field}
                  className={
                    field === "name" || field === "address" ? "wide" : ""
                  }
                >
                  {label(field)}
                  {field === "name" || field === "country_code" ? " *" : ""}
                  {field === "country_code" ? (
                    <select
                      required
                      name={field}
                      defaultValue={row?.country_code || "PT"}
                    >
                      {options.map((code) => (
                        <option key={code} value={code}>
                          {country(code)} ({code})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      name={field}
                      maxLength={max}
                      required={field === "name"}
                      type={
                        field === "email"
                          ? "email"
                          : field === "phone"
                            ? "tel"
                            : "text"
                      }
                      defaultValue={row?.[field] ?? ""}
                    />
                  )}
                </label>
              ))}
            </div>
          )}
          {error && <p role="alert">{errorText(error)}</p>}
          <div className="table-actions">
            <button type="button" disabled={busy} onClick={close}>
              {label("cancel")}
            </button>
            <button type="submit" disabled={busy}>
              {busy
                ? label("loading")
                : modal.mode === "archive"
                  ? label(restoring ? "restore" : "archive")
                  : label("save")}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

function normalize(text: string) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}|\s/gu, "");
}

export default function SuppliersPage(props: Props) {
  const { t } = useContext(LanguageContext);
  const { label, errorText, country, money, day } = useLabels();
  const [version, setVersion] = useState(0);
  const { data: rows, error } = useAdminData<Supplier[]>("/suppliers", version);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [region, setRegion] = useState("");
  const [current, setCurrent] = useState(1);
  const [modal, setModal] = useState<Modal | null>(null);
  const [message, setMessage] = useState("");
  const needle = normalize(query);
  const filtered = (rows || []).filter(
    (row) =>
      (status === "all" ||
        status === (row.archived_at ? "archived" : "active")) &&
      (!region || row.country_code === region) &&
      (!needle ||
        [
          row.name,
          row.tax_number,
          row.city,
          row.email,
          row.phone,
          country(row.country_code),
        ].some((value) => value && normalize(value).includes(needle))),
  );
  const regions = [...new Set(rows?.map((row) => row.country_code))].sort();
  const pages = Math.max(1, Math.ceil(filtered.length / 12));
  const page = Math.min(current, pages);

  function open(next: Modal) {
    setMessage("");
    setModal(next);
  }

  function saved(key: string) {
    setMessage(key);
    setModal(null);
    if (modal?.mode === "new") {
      setQuery("");
      setStatus("all");
      setRegion("");
      setCurrent(1);
    }
    setVersion(version + 1);
  }

  function action(
    row: Supplier,
    mode: "details" | "edit" | "archive",
    icon: ReactNode,
  ) {
    const title = label(
      mode === "archive" && row.archived_at ? "restore" : mode,
    );
    return (
      <button
        type="button"
        className="supplier-icon"
        title={title}
        aria-label={title + " : " + row.name}
        onClick={() => open({ mode, row })}
      >
        {icon}
      </button>
    );
  }

  return (
    <AdminLayout {...props}>
      <section className="supplier-page" data-no-translate>
        <div className="admin-hero">
          <div>
            <p>{t["admin.module.commercial"]}</p>
            <h2>{t["admin.nav.suppliers"]}</h2>
          </div>
          <button
            type="button"
            onClick={() => open({ mode: "new" })}
            disabled={!rows}
          >
            <Plus size={18} />
            {label("new")}
          </button>
        </div>
        <div className="admin-product-filters">
          <label>
            {label("search")}
            <input
              type="search"
              value={query}
              placeholder={label("find")}
              onChange={(event) => {
                setQuery(event.target.value);
                setCurrent(1);
              }}
            />
          </label>
          <label>
            {label("country_code")}
            <select
              value={region}
              onChange={(event) => {
                setRegion(event.target.value);
                setCurrent(1);
              }}
            >
              <option value="">{label("all")}</option>
              {regions.map((code) => (
                <option key={code} value={code}>
                  {country(code)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {label("status")}
            <select
              value={status}
              onChange={(event) => {
                setStatus(event.target.value);
                setCurrent(1);
              }}
            >
              {["all", "active", "archived"].map((key) => (
                <option key={key} value={key}>
                  {label(key)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="admin-panel">
          {error ? (
            <div role="alert" className="table-actions">
              {errorText(error)}
              <button type="button" onClick={() => setVersion(version + 1)}>
                {label("retry")}
              </button>
            </div>
          ) : !rows ? (
            <p>{label("loading")}</p>
          ) : (
            <>
              {message && <strong role="status">{label(message)}</strong>}
              {!filtered.length ? (
                <p>{label(rows.length ? "none" : "empty")}</p>
              ) : (
                <>
                  <div className="admin-table-wrap">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          {[
                            "name",
                            "contact",
                            "last",
                            "purchases",
                            "status",
                            "actions",
                          ].map((key) => (
                            <th key={key}>{label(key)}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {filtered
                          .slice((page - 1) * 12, page * 12)
                          .map((row) => (
                            <tr key={row.id}>
                              <td>
                                <strong>{row.name}</strong>
                                <small>
                                  {[row.city, country(row.country_code)]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </small>
                                {row.tax_number && (
                                  <small>
                                    {label("tax_number")}: {row.tax_number}
                                  </small>
                                )}
                              </td>
                              <td>
                                {row.email || "-"}
                                <small>{row.phone}</small>
                              </td>
                              <td data-label={label("last")}>
                                {day(row.last_purchase)}
                              </td>
                              <td data-label={label("purchases")}>
                                <strong>{money(row.total_eur)}</strong>
                                <small>
                                  {label("receipts")}: {row.receipts}
                                </small>
                              </td>
                              <td>
                                <span
                                  className={
                                    row.archived_at
                                      ? "supplier-inactive"
                                      : "supplier-active"
                                  }
                                >
                                  {label(
                                    row.archived_at ? "archived" : "active",
                                  )}
                                </span>
                              </td>
                              <td>
                                <div className="supplier-actions">
                                  {action(row, "details", <Eye size={17} />)}
                                  {!row.archived_at &&
                                    action(row, "edit", <Pencil size={17} />)}
                                  {action(
                                    row,
                                    "archive",
                                    row.archived_at ? (
                                      <ArchiveRestore size={17} />
                                    ) : (
                                      <Archive size={17} />
                                    ),
                                  )}
                                </div>
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                  <Pager page={page} pages={pages} change={setCurrent} />
                </>
              )}
            </>
          )}
        </div>
        {modal && (
          <SupplierDialog
            modal={modal}
            close={() => setModal(null)}
            saved={saved}
          />
        )}
      </section>
    </AdminLayout>
  );
}
