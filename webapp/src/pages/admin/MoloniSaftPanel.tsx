import { useContext, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CircleCheck,
  Download,
  FileOutput,
  Mail,
  Paperclip,
  RefreshCw,
  Send,
  X,
} from "lucide-react";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { downloadDocument, post } from "../../services/api";

type ExportRow = {
  id: number;
  month: string;
  requester: string;
  requestedAt: number;
  downloadedAt: number | null;
  completedAt: number | null;
  invoices: number | null;
  bytes: number | null;
  status: "pending" | "ready" | "failed";
  failure: string | null;
  deliveryId: number | null;
  deliveryStatus: "sending" | "accepted" | "failed" | "unknown" | null;
  deliveryAt: number | null;
  deliveryFailure: string | null;
  recipient: string | null;
  sender: string;
};
type History = {
  companyId: number | null;
  lastMonth: string;
  mailConfigured: boolean;
  rows: ExportRow[];
  hasNext: boolean;
};

export default function MoloniSaftPanel({
  companyId,
  ready,
  setLocked,
}: {
  companyId: number | null;
  ready: boolean;
  setLocked: (locked: boolean) => void;
}) {
  const { t, language } = useContext(LanguageContext);
  const label = (key: string) => t["moloni.saft." + key];
  const locale = language === "pt" ? "pt-PT" : language;
  const dates = new Intl.DateTimeFormat(locale, {
    timeZone: "Europe/Lisbon",
    dateStyle: "medium",
    timeStyle: "short",
  });
  const monthNames = new Intl.DateTimeFormat(locale, {
    month: "long",
    timeZone: "UTC",
  });
  const [selected, setSelected] = useState("");
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState(1);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState<number | "generate" | "mail" | null>(null);
  const [mailRow, setMailRow] = useState<ExportRow | null>(null);
  const [sent, setSent] = useState("");
  const { data, error } = useAdminData<History>(
    "/moloni/saft?page=" + page,
    version,
  );
  const last = data?.lastMonth ?? "";
  const month = selected || last;
  const [year, part] = month.split("-");
  const lastYear = Number(last.slice(0, 4));
  const pending = data?.rows.some((row) => row.status === "pending");
  const unavailable = !ready
    ? companyId
      ? "moloni.paused"
      : "moloni.notConfigured"
    : data && data.companyId !== companyId
      ? "moloni.mismatch"
      : "";
  const message = error || failure || unavailable;
  const disabled = !!unavailable || !data || busy !== null;

  function refresh(next = page) {
    setPage(next);
    setFailure("");
    setSent("");
    setVersion((v) => v + 1);
  }

  async function run(row?: ExportRow) {
    if (disabled) return;
    setBusy(row?.id ?? "generate");
    setLocked(true);
    setFailure("");
    setSent("");
    try {
      if (row) {
        await downloadDocument(
          "/moloni/saft/" + row.id + "/download",
          "SAF-T_PT_" + row.month + ".xml",
        );
      } else {
        await post("/moloni/saft", { companyId, month });
      }
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "moloni.unavailable");
    } finally {
      if (!row) setPage(1);
      setVersion((v) => v + 1);
      setBusy(null);
      setLocked(false);
    }
  }

  async function send(recipient: string) {
    if (disabled || !mailRow || !data?.mailConfigured) return;
    setBusy("mail");
    setLocked(true);
    setFailure("");
    setSent("");
    try {
      const result = await post<{ status: string }>(
        "/moloni/saft/" + mailRow.id + "/send",
        {
          companyId,
          month: mailRow.month,
          previousId: mailRow.deliveryId,
          recipient,
          confirmed: true,
        },
      );
      if (result?.status === "accepted") setSent(mailRow.month);
      else setFailure("moloni.saft.mail.unknown");
    } catch (e) {
      setFailure(
        e instanceof Error && t[e.message]
          ? e.message
          : "moloni.saft.mail.unknown",
      );
    } finally {
      setMailRow(null);
      setVersion((v) => v + 1);
      setBusy(null);
      setLocked(false);
    }
  }

  return (
    <>
      <header className="admin-hero">
        <div>
          <p>Moloni ON · SAF-T (PT)</p>
          <h2>{label("title")}</h2>
        </div>
        <form
          className="saft-controls"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <label>
            {label("month")}
            <select
              disabled={disabled}
              value={part ?? ""}
              onChange={(e) => setSelected(year + "-" + e.target.value)}
            >
              {Array.from({ length: 12 }, (_, i) => {
                const value = String(i + 1).padStart(2, "0");
                return (
                  <option
                    key={value}
                    value={value}
                    disabled={year + "-" + value > last}
                  >
                    {monthNames.format(Date.UTC(2000, i, 1))}
                  </option>
                );
              })}
            </select>
          </label>
          <label>
            {label("year")}
            <select
              disabled={disabled}
              value={year}
              onChange={(e) => {
                const next = e.target.value + "-" + part;
                setSelected(next > last ? last : next);
              }}
            >
              {Array.from({ length: lastYear - 1999 }, (_, i) => (
                <option key={lastYear - i}>{lastYear - i}</option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={disabled || pending}>
            <FileOutput size={17} aria-hidden />
            {label(busy === "generate" || pending ? "pending" : "generate")}
          </button>
        </form>
      </header>
      {message && (
        <div className="moloni-message" role="alert">
          {t[message] || t["moloni.unavailable"]}
        </div>
      )}
      {sent && (
        <div className="moloni-message" role="status">
          <CircleCheck size={18} aria-hidden />
          {sent} · {label("mail.accepted")}
        </div>
      )}
      {data && !data.mailConfigured && (
        <div className="moloni-message" role="alert">
          {label("noMail")}
        </div>
      )}
      <section className="admin-panel saft-history" aria-busy={!!busy}>
        <div className="ak-invoice-heading">
          <h3>{label("history")}</h3>
          <div className="supplier-actions">
            <button
              type="button"
              className="supplier-icon"
              disabled={!!busy}
              onClick={() => refresh()}
              title={t["inventory.refresh"]}
              aria-label={t["inventory.refresh"]}
            >
              <RefreshCw size={17} />
            </button>
            {(page > 1 || data?.hasNext) && (
              <>
                <button
                  type="button"
                  className="supplier-icon"
                  disabled={!!busy || page === 1}
                  onClick={() => refresh(page - 1)}
                  title={t["supplier.previous"]}
                  aria-label={t["supplier.previous"]}
                >
                  <ArrowLeft size={17} />
                </button>
                {page}
                <button
                  type="button"
                  className="supplier-icon"
                  disabled={!!busy || !data?.hasNext}
                  onClick={() => refresh(page + 1)}
                  title={t["supplier.next"]}
                  aria-label={t["supplier.next"]}
                >
                  <ArrowRight size={17} />
                </button>
              </>
            )}
          </div>
        </div>
        <div role="status">
          {busy === "generate"
            ? label("pending")
            : !data && !error
              ? t["moloni.loading"]
              : data && !data.rows.length
                ? label("empty")
                : null}
        </div>
        {!!data?.rows.length && (
          <table className="admin-table">
            <thead>
              <tr>
                <th>{label("month")}</th>
                <th>{label("requested")}</th>
                <th>{t["moloni.admin.status"]}</th>
                <th>{label("invoices")}</th>
                <th>{label("downloaded")}</th>
                <th>XML</th>
                <th>{label("accountant")}</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => (
                <tr key={row.id}>
                  <td data-label={label("month")}>
                    <strong>{row.month}</strong>
                  </td>
                  <td data-label={label("requested")}>
                    {row.requester || t["moloni.admin.formerAdmin"]}
                    <small>{dates.format(row.requestedAt)}</small>
                  </td>
                  <td data-label={t["moloni.admin.status"]}>
                    <span className={"saft-state " + row.status}>
                      {row.status === "ready" && (
                        <CircleCheck size={15} aria-hidden />
                      )}
                      {label(row.status)}
                    </span>
                    {row.failure && (
                      <small>{t[row.failure] || t["moloni.unavailable"]}</small>
                    )}
                    {row.completedAt && (
                      <small>{dates.format(row.completedAt)}</small>
                    )}
                  </td>
                  <td data-label={label("invoices")}>{row.invoices ?? "–"}</td>
                  <td data-label={label("downloaded")}>
                    {row.downloadedAt ? dates.format(row.downloadedAt) : "–"}
                  </td>
                  <td className="saft-action">
                    {row.status === "ready" && (
                      <>
                        <button
                          type="button"
                          className="saft-download"
                          disabled={disabled}
                          aria-label={label("download") + " " + row.month}
                          onClick={() => void run(row)}
                        >
                          <Download size={16} aria-hidden />
                          {busy === row.id
                            ? t["moloni.loading"]
                            : label("download")}
                        </button>
                        {row.bytes && (
                          <small>
                            {(row.bytes / 1024).toLocaleString(locale, {
                              maximumFractionDigits: 1,
                            })}{" "}
                            KiB
                          </small>
                        )}
                      </>
                    )}
                  </td>
                  <td className="saft-action" data-label={label("accountant")}>
                    {row.status === "ready" && (
                      <>
                        <button
                          type="button"
                          className="saft-mail-button"
                          disabled={
                            disabled ||
                            !data.mailConfigured ||
                            row.deliveryStatus === "sending"
                          }
                          title={label("mailTitle")}
                          aria-label={label("mailTitle") + " " + row.month}
                          onClick={() => setMailRow(row)}
                        >
                          <Mail size={16} aria-hidden />
                          {label(
                            row.deliveryStatus === "accepted" ||
                              row.deliveryStatus === "unknown"
                              ? "resend"
                              : "send",
                          )}
                        </button>
                        {row.deliveryStatus && row.deliveryAt && (
                          <>
                            <small
                              className={"saft-state " + row.deliveryStatus}
                            >
                              {label(row.deliveryStatus)} ·{" "}
                              {dates.format(row.deliveryAt)}
                            </small>
                            <small>{row.recipient}</small>
                          </>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {mailRow && (
        <MailDialog
          row={mailRow}
          dates={dates}
          sending={busy === "mail"}
          onCancel={() => setMailRow(null)}
          onSend={send}
        />
      )}
    </>
  );
}

function MailDialog({
  row,
  dates,
  sending,
  onCancel,
  onSend,
}: {
  row: ExportRow;
  dates: Intl.DateTimeFormat;
  sending: boolean;
  onCancel: () => void;
  onSend: (recipient: string) => void;
}) {
  const { t } = useContext(LanguageContext);
  const label = (key: string) => t["moloni.saft." + key];
  const dialog = useRef<HTMLDialogElement>(null);
  const [email, setEmail] = useState("");
  const [review, setReview] = useState(false);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="supplier-dialog saft-mail"
      aria-labelledby="saft-mail-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!sending) onCancel();
      }}
    >
      <header className="supplier-line">
        <h2 id="saft-mail-title">{label("mailTitle")}</h2>
        <button
          type="button"
          className="supplier-icon"
          disabled={sending}
          aria-label={t["supplier.close"]}
          title={t["supplier.close"]}
          onClick={onCancel}
        >
          <X size={18} aria-hidden />
        </button>
      </header>
      <dl className="saft-file supplier-facts">
        <div>
          <dt>{label("attached")}</dt>
          <dd>
            <Paperclip size={16} aria-hidden />
            SAF-T_PT_{row.month}.xml
          </dd>
        </div>
        <div>
          <dt>{label("invoices")}</dt>
          <dd>{row.invoices}</dd>
        </div>
      </dl>
      {row.deliveryStatus && row.deliveryAt && (
        <div className="saft-previous">
          <strong>
            {label("lastAttempt")} · {label(row.deliveryStatus)}
          </strong>
          <div>
            {row.recipient} · {dates.format(row.deliveryAt)} ·{" "}
            {row.sender || t["moloni.admin.formerAdmin"]}
          </div>
          {row.deliveryStatus === "unknown" ? (
            <div role="alert">{label("mail.unknown")}</div>
          ) : (
            row.deliveryFailure && (
              <div role="alert">{t[row.deliveryFailure]}</div>
            )
          )}
        </div>
      )}
      {review ? (
        <>
          <dl className="saft-review supplier-facts">
            <div>
              <dt>{label("recipient")}</dt>
              <dd>{email.trim()}</dd>
            </div>
            <div>
              <dt>{label("subject")}</dt>
              <dd>AK Fashion Plus | SAF-T (PT) de faturação | {row.month}</dd>
            </div>
          </dl>
          <p>{label("confidential")}</p>
          <div className="table-actions">
            <button
              type="button"
              onClick={() => setReview(false)}
              disabled={sending}
            >
              {label("edit")}
            </button>
            <button
              type="button"
              className="saft-confirm"
              onClick={() => onSend(email.trim())}
              disabled={sending}
            >
              <Send size={16} aria-hidden />
              {label(sending ? "sending" : "confirm")}
            </button>
          </div>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setReview(true);
          }}
        >
          <label>
            {label("recipient")}
            <input
              type="email"
              autoComplete="off"
              maxLength={254}
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <div className="table-actions">
            <button type="button" onClick={onCancel}>
              {t["supplier.cancel"]}
            </button>
            <button type="submit">
              <Mail size={16} aria-hidden />
              {label("review")}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
