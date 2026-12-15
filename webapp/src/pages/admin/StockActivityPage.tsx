import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
} from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  Minus,
  RefreshCw,
  Undo2,
  X,
} from "lucide-react";
import AdminLayout from "../../components/layout/AdminLayout";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { post } from "../../services/api";

type Variant = {
  id: number;
  sku: string;
  name_fr: string;
  name_pt: string;
  name_en: string;
  size: string | null;
  color_name: string | null;
  stock_quantity: number;
  reserved_quantity: number;
};
type Entry = Variant & {
  variant_id: number;
  occurred_at: string;
  reference: string | null;
  actor: string;
  quantity_before: number;
  quantity_after: number;
  quantity_change: number;
  movement_type?: string;
  reference_type?: string;
  notes?: string;
  reason?: string;
  status?: string;
  reviewer?: string;
  reviewed_at?: string;
  rejection_note?: string;
  reversal_of?: number;
  reversed_by?: number;
  adjustment_id?: number;
};
type Edit =
  | { action: "new" | "newCount" }
  | { action: "approve" | "reject" | "reverse"; row: Entry };
type View = "counts" | "adjustments" | "movements";
type Result = { rows: Entry[]; hasNext: boolean };

const reasons = ["defect", "damage", "lost", "theft", "other"];
const types = [
  "stock_in",
  "sale",
  "sale_cancelled",
  "rental_out",
  "rental_return",
  "damage",
  "lost",
  "adjustment",
  "company_resale",
];
const signed = (value: number) => (value > 0 ? "+" + value : String(value));

function useText() {
  const { t, language } = useContext(LanguageContext);
  const label = (key: string) =>
    t["activity." + key] ||
    t["inventory." + key] ||
    t["supplier." + key] ||
    t[key] ||
    t["supplier.error"];
  const date = new Intl.DateTimeFormat(
    { fr: "fr-FR", pt: "pt-PT", en: "en-GB" }[language],
    { dateStyle: "short", timeStyle: "short" },
  );
  return {
    label,
    t,
    date: (value: string) => date.format(new Date(value)),
    name: (row: Variant) => row[`name_${language}`] || row.name_pt,
    sku: (row: Variant) =>
      [row.sku, row.size, row.color_name].filter(Boolean).join(" · "),
  };
}

function ActionDialog({
  edit,
  close,
  saved,
}: {
  edit: Edit;
  close: () => void;
  saved: (status: string) => void;
}) {
  const { label, name, sku, t } = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const row = "row" in edit ? edit.row : null;
  const counting = edit.action === "newCount";
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const [value, setValue] = useState("");
  const { data, error: loadError } = useAdminData<{ rows: Variant[] }>(
    row ? "" : "/inventory",
    0,
  );
  const options = (data?.rows ?? []).filter((v) =>
    [name(v), sku(v)]
      .join(" ")
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  const variant = row ?? options.find((v) => String(v.id) === selected);
  const before = variant?.stock_quantity ?? 0;
  const delta = row
    ? row.quantity_change * (edit.action === "reverse" ? -1 : 1)
    : counting
      ? Number(value) - before
      : -Number(value);
  const after = before + delta;
  const rejecting = edit.action === "reject";
  const stale =
    edit.action === "approve" &&
    row?.reason === "count" &&
    row.quantity_before !== before;
  const blocked =
    !rejecting &&
    variant &&
    (row || value !== "") &&
    after < variant.reserved_quantity;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!variant || busy || blocked || stale) return;
    const fields = new FormData(event.currentTarget);
    const notes = String(fields.get("notes") ?? "").trim();
    setBusy(true);
    setError("");
    try {
      const result = await post<{ status: string }>(
        row
          ? "/inventory/adjustments/" + row.id + "/" + edit.action
          : "/inventory/" + variant.id + "/adjustments",
        row
          ? { expected: before, notes }
          : {
              expected: before,
              quantity: Number(value),
              reason: counting ? "count" : fields.get("reason"),
              notes,
            },
      );
      saved(result.status);
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      setError(message.startsWith("inventory.") ? message.slice(10) : message);
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="supplier-dialog activity-dialog"
      aria-labelledby="activity-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="supplier-line">
        <h2 id="activity-title">
          {label(edit.action)}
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
      <form onSubmit={submit}>
        {row ? (
          <>
            <strong>
              {name(row)} · {sku(row)}
            </strong>
            <p>
              {label(row.reason || "adjustment")} ·{" "}
              {signed(row.quantity_change)} · {row.actor}
            </p>
            <p>{row.notes}</p>
          </>
        ) : (
          <div className="admin-product-form-grid">
            <label className="wide">
              {t["supplier.search"]}
              <input
                type="search"
                value={search}
                placeholder={label("search")}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setSelected("");
                  setValue("");
                }}
              />
            </label>
            <label className="wide">
              {label("variant")}
              <select
                required
                value={selected}
                onChange={(e) => {
                  setSelected(e.target.value);
                  setValue("");
                }}
              >
                <option value="">
                  {!data
                    ? label(loadError || "loading")
                    : !options.length
                      ? label("none")
                      : label("select")}
                </option>
                {options.map((v) => (
                  <option value={v.id} key={v.id}>
                    {name(v)} · {sku(v)}
                  </option>
                ))}
              </select>
            </label>
            {!counting && (
              <label>
                {t["purchase.reason"]}
                <select name="reason" required defaultValue="">
                  <option value="">...</option>
                  {reasons.map((r) => (
                    <option key={r} value={r}>
                      {label(r)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className={counting ? "wide" : ""}>
              {label(counting ? "counted" : "quantity")}
              <input
                name="quantity"
                type="number"
                step={1}
                required
                min={counting ? 0 : 1}
                max={2147483647}
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </label>
          </div>
        )}
        {variant && (
          <dl className="supplier-facts">
            <div>
              <dt>{label("physical")}</dt>
              <dd>{before}</dd>
            </div>
            <div>
              <dt>{label("reserved")}</dt>
              <dd>{variant.reserved_quantity}</dd>
            </div>
            {!rejecting && (row || value !== "") && (
              <div>
                <dt>{label("after")}</dt>
                <dd>
                  {after} ({signed(delta)})
                </dd>
              </div>
            )}
          </dl>
        )}
        {stale ? (
          <p role="alert">{label("stale")}</p>
        ) : blocked ? (
          <p role="alert">{label("protected")}</p>
        ) : (
          delta > 0 &&
          edit.action !== "reverse" &&
          !rejecting && <p>{label("surplus")}</p>
        )}
        {edit.action !== "approve" && (
          <div className="admin-product-form-grid">
            <label className="wide">
              {label("note")}
              <textarea
                name="notes"
                rows={2}
                maxLength={500}
                required={!counting || delta !== 0}
              />
            </label>
          </div>
        )}
        {error && <p role="alert">{label(error)}</p>}
        <div className="table-actions">
          <button type="button" onClick={close} disabled={busy}>
            {label("cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || !variant || !!blocked || stale}
          >
            {label(
              row ? edit.action : counting && delta === 0 ? "record" : "submit",
            )}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export default function StockActivityPage(
  props: Omit<ComponentProps<typeof AdminLayout>, "children">,
) {
  const { label, t, name, date, sku } = useText();
  const journal = props.page === "admin-inventory";
  const [view, setView] = useState<View>(journal ? "movements" : "adjustments");
  const [edit, setEdit] = useState<Edit | null>(null);
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useState("");
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({
    q: "",
    filter: "",
    from: "",
    to: "",
  });
  const [q, setQ] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setFilters((f) => ({ ...f, q }));
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [q]);
  const params = new URLSearchParams({ ...filters, view, page: String(page) });
  const { data, error } = useAdminData<Result>(
    "/inventory/activity?" + params,
    version,
  );
  const counting = view === "counts";
  function selectView(newView: View) {
    setView(newView);
    setPage(1);
    setFilters((f) => ({ ...f, filter: "" }));
    setMessage("");
  }
  function refresh(status = "") {
    if (status) {
      if (status === "matched") setView("counts");
      else setView("adjustments");
      setQ("");
      setFilters({ q: "", filter: "", from: "", to: "" });
      setPage(1);
    }
    setEdit(null);
    setMessage(status ? status + "Ok" : "");
    setVersion((n) => n + 1);
  }
  const options = journal
    ? types
    : ["pending", "approved", "rejected", ...(counting ? ["matched"] : [])];
  const headings = [
    "date",
    "variant",
    "type",
    counting ? "expected" : "before",
    "delta",
    counting ? "counted" : "after",
    "person",
  ];
  if (view === "adjustments") headings.push("actions");
  function control(row: Entry, action: "approve" | "reject" | "reverse") {
    const Icon = action === "approve" ? Check : action === "reject" ? X : Undo2;
    return (
      <button
        type="button"
        className="supplier-icon"
        title={label(action)}
        aria-label={label(action) + " #" + row.id}
        onClick={() => setEdit({ action, row })}
      >
        <Icon size={17} />
      </button>
    );
  }
  return (
    <AdminLayout {...props}>
      <section className="supplier-page activity-page" data-no-translate>
        <div className="admin-hero">
          <div>
            <p>{t["admin.module.inventory"]}</p>
            <h2>
              {t[journal ? "admin.nav.movements" : "admin.nav.adjustments"]}
            </h2>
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
            {journal ? (
              <button
                type="button"
                onClick={() => props.go("admin-adjustments")}
              >
                {t["admin.nav.adjustments"]}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setEdit({ action: "newCount" })}
                >
                  <ClipboardList size={17} />
                  {label("newCount")}
                </button>
                <button
                  type="button"
                  onClick={() => setEdit({ action: "new" })}
                >
                  <Minus size={17} />
                  {label("new")}
                </button>
              </>
            )}
          </div>
        </div>
        {!journal && (
          <div className="activity-tabs">
            <button
              type="button"
              aria-pressed={!counting}
              onClick={() => selectView("adjustments")}
            >
              {t["admin.nav.adjustments"]}
            </button>
            <button
              type="button"
              aria-pressed={counting}
              onClick={() => selectView("counts")}
            >
              {label("counts")}
            </button>
          </div>
        )}
        {message && <strong role="status">{label(message)}</strong>}
        <div className="admin-product-filters">
          <label>
            {t["supplier.search"]}
            <input
              type="search"
              maxLength={120}
              value={q}
              placeholder={label("search")}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
          <label>
            {label(journal ? "type" : "filter")}
            <select
              value={filters.filter}
              onChange={(e) => {
                setFilters({ ...filters, filter: e.target.value });
                setPage(1);
              }}
            >
              <option value="">{label("all")}</option>
              {options.map((k) => (
                <option key={k} value={k}>
                  {label(k)}
                </option>
              ))}
            </select>
          </label>
          {(["from", "to"] as const).map((k) => (
            <label key={k}>
              {label(k === "from" ? "since" : "until")}
              <input
                type="date"
                value={filters[k]}
                onChange={(e) => {
                  setFilters({ ...filters, [k]: e.target.value });
                  setPage(1);
                }}
              />
            </label>
          ))}
        </div>
        <div className="admin-panel">
          {error ? (
            <p role="alert">
              {label(error === "inventory.invalid" ? "invalid" : error)}
            </p>
          ) : !data ? (
            <p>{label("loading")}</p>
          ) : !data.rows.length ? (
            <p>{label("noRows")}</p>
          ) : (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    {headings.map((key) => (
                      <th key={key}>{label(key)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((row) => {
                    const pending = row.status === "pending";
                    const status = row.reversed_by ? "reversed" : row.status;
                    const reason =
                      row.reason ||
                      (row.reference_type === "purchase_return"
                        ? "purchase_return"
                        : row.movement_type);
                    return (
                      <tr key={row.id}>
                        <td>
                          <strong>#{row.id}</strong>{" "}
                          {row.reference && <small>{row.reference}</small>}
                          <small>{date(row.occurred_at)}</small>
                        </td>
                        <td>
                          <strong>{name(row)}</strong>
                          <small>{sku(row)}</small>
                        </td>
                        <td className="activity-desc">
                          {reason && (
                            <strong>
                              {label(reason)}{" "}
                              {row.reversal_of && "#" + row.reversal_of}
                            </strong>
                          )}
                          {status && (
                            <span
                              className={
                                "stock-state is-" +
                                (pending
                                  ? "low"
                                  : status === "approved" ||
                                      status === "matched"
                                    ? "ok"
                                    : "inactive")
                              }
                            >
                              {label(status)}
                            </span>
                          )}
                          {row.notes && <small>{row.notes}</small>}
                          {row.rejection_note && (
                            <small>
                              {label("rejected")} : {row.rejection_note}
                            </small>
                          )}
                          {(row.reversed_by || row.adjustment_id) && (
                            <small>
                              {label("adjustment")} #
                              {row.reversed_by || row.adjustment_id}
                            </small>
                          )}
                        </td>
                        <td data-label={label(headings[3])}>
                          {row.quantity_before}
                        </td>
                        <td data-label={label("delta")}>
                          <strong
                            className={
                              row.quantity_change < 0
                                ? "activity-out"
                                : "activity-in"
                            }
                          >
                            {signed(row.quantity_change)}
                          </strong>
                        </td>
                        <td data-label={label(headings[5])}>
                          {row.quantity_after}
                        </td>
                        <td data-label={label("person")}>
                          {row.actor || "-"}
                          {row.reviewed_at && (
                            <small>
                              {label("reviewer")} : {row.reviewer} ·{" "}
                              {date(row.reviewed_at)}
                            </small>
                          )}
                        </td>
                        {view === "adjustments" && (
                          <td>
                            <div className="supplier-actions">
                              {pending ? (
                                <>
                                  {control(row, "approve")}
                                  {control(row, "reject")}
                                </>
                              ) : status === "approved" && !row.reversal_of ? (
                                control(row, "reverse")
                              ) : null}
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {(page > 1 || data?.hasNext) && (
            <div className="admin-pagination">
              <button
                type="button"
                aria-label={label("previous")}
                onClick={() => setPage(page - 1)}
                disabled={page <= 1}
              >
                <ChevronLeft size={16} />
              </button>
              <strong>{page}</strong>
              <button
                type="button"
                aria-label={label("next")}
                onClick={() => setPage(page + 1)}
                disabled={!data?.hasNext}
              >
                <ChevronRight size={16} />
              </button>
            </div>
          )}
        </div>
        {edit && (
          <ActionDialog
            edit={edit}
            close={() => setEdit(null)}
            saved={refresh}
          />
        )}
      </section>
    </AdminLayout>
  );
}
