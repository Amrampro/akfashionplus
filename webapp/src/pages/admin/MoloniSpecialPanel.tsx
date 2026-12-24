import { useContext, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  FileMinus2,
  RefreshCw,
  Upload,
  X,
} from "lucide-react";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { post } from "../../services/api";
import { TaxReview, type Draft, type Review } from "./MoloniOperationsPanel";

type Entry = {
  id: number;
  reference: string;
  amount: number;
  name?: string;
  invoice?: string;
  creditId?: number;
  state?: string;
  giftValue?: number;
  deposit?: number;
  quantity?: number;
  days?: number;
  rentalStatus?: string;
  giftStatus?: string;
  balance?: number;
  reserved?: number;
  expiresAt?: number;
  review?: Review;
};
type List = {
  companyId: number | null;
  items: Entry[];
  more: boolean;
  writeEnabled: boolean;
};
type Preview = {
  reference: string;
  amount: number;
  signature: string;
  recover: boolean;
  lines: { name: string; price: number; max: number; selected: number }[];
};
type Props = {
  initialId?: number;
  companyId: number | null;
  ready: boolean;
  setLocked: (locked: boolean) => void;
};
const kinds = ["refunds", "review", "rentals", "gifts", "cards"];

export default function MoloniSpecialPanel({
  initialId,
  companyId,
  ready,
  setLocked,
}: Props) {
  const { t, language } = useContext(LanguageContext);
  const label = (key: string) => t["moloni.special." + key];
  const [kind, setKind] = useState(kinds[0]);
  const [focus, setFocus] = useState(initialId);
  const [page, setPage] = useState(1);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [reviewing,setReviewing] = useState(false);
  const draft = useAdminData<Draft>(kind==="cards"?"/moloni/operations/rules":"",version);
  const [failure, setFailure] = useState("");
  const [done, setDone] = useState<number>();
  const [preview, setPreview] = useState<Preview & { id: number }>();
  const [quantities, setQuantities] = useState<number[]>([]);
  const { data, error } = useAdminData<List>(
    "/moloni/special?kind=" +
      kind +
      "&page=" +
      page +
      (focus ? "&id=" + focus : ""),
    version,
  );
  const locale = language === "pt" ? "pt-PT" : language;
  const money = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "EUR",
  });
  const sum =
    preview?.lines.reduce(
      (s, l, k) => s + quantities[k] * Math.round(l.price * 100),
      0,
    ) ?? 0;
  const valid =
    preview &&
    sum === Math.round(preview.amount * 100) &&
    quantities.every(
      (q, k) => Number.isInteger(q) && q >= 0 && q <= preview.lines[k].max,
    );
  const disabled = busy || !ready || !data || companyId !== data.companyId;
  function refresh(next: number) {
    setFailure("");
    setDone(undefined);
    setPreview(undefined);
    setPage(next);
    setVersion((v) => v + 1);
  }
  async function submit(id: number, write = false) {
    if (disabled) return;
    setBusy(true);
    setLocked(true);
    setFailure("");
    setDone(undefined);
    setPreview(undefined);
    try {
      if (write && preview?.id === id) {
        const result = await post<{ documentId: number }>(
          "/moloni/special/credit",
          { companyId, id, signature: preview.signature, quantities },
        );
        refresh(page);
        setDone(result.documentId);
      } else {
        const result = await post<Preview>("/moloni/special/preview", {
          companyId,
          id,
        });
        setQuantities(result.lines.map((l) => l.selected));
        setPreview({ ...result, id });
      }
    } catch (e) {
      if (write) refresh(page);
      setFailure(e instanceof Error ? e.message : "moloni.unavailable");
    } finally {
      setBusy(false);
      setLocked(false);
    }
  }
  return (
    <section className="ak-sync">
      <div className="finance-switch" role="group" aria-label={label("title")}>
        {kinds.map((key) => (
          <button
            type="button"
            key={key}
            aria-pressed={kind === key}
            disabled={busy || reviewing}
            onClick={() => {
              setFocus(undefined);
              setKind(key);
              refresh(1);
            }}
          >
            {label(key)}
          </button>
        ))}
      </div>
      {focus && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setFocus(undefined);
            refresh(1);
          }}
        >
          {t["moloni.admin.all"]}
        </button>
      )}
      {kind === "refunds" && (!ready || (data && !data.writeEnabled)) && (
        <div role="status" className="moloni-message">
          {ready ? t["moloni.sync.readOnly"] : t["moloni.paused"]}
        </div>
      )}
      {kind === "cards" && <p className="moloni-message">{t["moloni.ops.vfm"]}</p>}
      {(error || failure) && (
        <div role="alert" className="moloni-message">
          {t[error || failure] || t["moloni.unavailable"]}
        </div>
      )}
      {done && (
        <div role="status" className="moloni-message">
          {label("linked")} #{done}
        </div>
      )}
      {(busy || (!data && !error)) && (
        <p role="status">{t["moloni.loading"]}</p>
      )}
      {data && !data.items.length && <p>{label("empty")}</p>}
      {data?.items.map((row) => {
        const open = preview?.id === row.id;
        const available = row.state === "confirmed" || row.state === "pending";
        return (
          <div key={row.id} className="ak-sync-entry">
            <div>
              <strong>{row.reference}</strong>
              {row.invoice && <small>{row.invoice}</small>}
              {row.name && <small>{row.name}</small>}
              {!!row.expiresAt && <small>{t["moloni.ops.expires"]} : {new Date(row.expiresAt).toLocaleDateString(locale, {timeZone:"Europe/Lisbon"})}</small>}
              {row.state && (
                <small>
                  {label(row.state)}
                  {row.creditId ? " #" + row.creditId : ""}
                </small>
              )}
              {kind==="cards" && row.state!=="cardRefund" && <TaxReview
                companyId={companyId} setLocked={v=>{setLocked(v);setReviewing(v);}}
                subject="voucher" draft={draft.data} target={row.id} refresh={()=>refresh(page)}
                choices={["VFU","VFM"]} previous={row.review} disabled={reviewing}/>}
              {row.rentalStatus && (
                <small>
                  {label("status." + row.rentalStatus)} · {row.quantity} ×{" "}
                  {row.days} {label("days")}
                </small>
              )}
              {row.giftStatus && (
                <small>{label("status." + row.giftStatus)}</small>
              )}
            </div>
            <div>
              <strong>{money.format(row.amount)}</strong>
              {row.balance != null && <small>{t["moloni.ops.balance"]} : {money.format(row.balance)}</small>}
              {!!row.reserved && <small>{t["moloni.ops.reserved"]} : {money.format(row.reserved)}</small>}
              {row.deposit != null && (
                <small>
                  {t["moloni.fiscal.deposit"]} : {money.format(row.deposit)}
                </small>
              )}
              {row.giftValue != null && (
                <small>{row.giftValue.toLocaleString(locale)} AOA</small>
              )}
            </div>
            {available && (
              <button
                type="button"
                disabled={disabled}
                aria-expanded={open}
                onClick={() => (open ? setPreview(undefined) : submit(row.id))}
              >
                {open ? <X size={16} /> : <FileMinus2 size={16} />}
                {open
                  ? t["moloni.purchase.close"]
                  : row.state === "pending"
                    ? t["moloni.purchase.recover"]
                    : label("prepare")}
              </button>
            )}
            {open && (
              <div className="ak-sync-preview ak-credit">
                <strong>
                  {preview.reference} · {label("quantity")}
                </strong>
                {preview.lines.map((l, k) => (
                  <label key={k}>
                    <span>
                      {l.name}
                      <small>
                        {money.format(l.price)} · {label("remaining")} : {l.max}
                      </small>
                    </span>
                    <input
                      type="number"
                      step={1}
                      min={0}
                      max={l.max}
                      disabled={busy || preview.recover || !l.max}
                      value={quantities[k]}
                      onChange={(e) => {
                        const value = Number(e.target.value);
                        setQuantities((prev) =>
                          prev.map((q, i) => (k === i ? value : q)),
                        );
                      }}
                    />
                  </label>
                ))}
                <div className="ak-credit-total">
                  <div>
                    <strong>
                      {label("credit")} : {money.format(sum / 100)} /{" "}
                      {money.format(preview.amount)}
                    </strong>
                    {!valid && (
                      <small className="ak-invoice-error">
                        {label("amount")}
                      </small>
                    )}
                    <small>{label("draft")}</small>
                  </div>
                  <button
                    type="button"
                    disabled={disabled || !data.writeEnabled || !valid}
                    onClick={() => submit(row.id, true)}
                  >
                    <Upload size={16} />
                    {preview.recover
                      ? t["moloni.purchase.link"]
                      : label("confirm")}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
      <div className="supplier-actions">
        <button
          disabled={page === 1 || busy || reviewing}
          title={t["moloni.sync.previous"]}
          aria-label={t["moloni.sync.previous"]}
          onClick={() => refresh(page - 1)}
        >
          <ArrowLeft size={16} />
        </button>
        {page}
        <button
          disabled={!data?.more || busy || reviewing}
          title={t["moloni.sync.next"]}
          aria-label={t["moloni.sync.next"]}
          onClick={() => refresh(page + 1)}
        >
          <ArrowRight size={16} />
        </button>
        <button
          disabled={busy || reviewing}
          title={t["inventory.refresh"]}
          aria-label={t["inventory.refresh"]}
          onClick={() => refresh(page)}
        >
          <RefreshCw size={16} />
        </button>
      </div>
    </section>
  );
}
