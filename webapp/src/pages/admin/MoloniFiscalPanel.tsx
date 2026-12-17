import { useContext, useState, type ReactNode } from "react";
import { Download, RefreshCw, Save, Undo2 } from "lucide-react";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { post, put } from "../../services/api";

type Choice = { id: number; name: string };
type Draft = Record<string, string>;
type Settings = {
  companyId: number | null;
  revision: number;
  syncedAt: number | null;
  savedAt: number | null;
  removed?: number;
  draft: Draft;
  catalog: {
    companyName: string;
    zone: string;
    series: Record<string, (Choice & { active: boolean })[]>;
    payments: Choice[];
    vat: (Choice & { value: number })[];
    exemptions: { code: string; name: string }[];
  } | null;
};

type Props = {
  companyId: number | null;
  ready: boolean;
  enabled: boolean;
  setLocked: (value: boolean) => void;
};

export default function MoloniFiscalPanel({
  companyId,
  ready,
  enabled,
  setLocked,
}: Props) {
  const { t, language } = useContext(LanguageContext);
  const label = (key: string) => t["moloni.fiscal." + key];
  const [version, setVersion] = useState(0);
  const { data, error } = useAdminData<Settings>("/moloni/fiscal", version);
  const [saved, setSaved] = useState<Settings>();
  const [edits, setEdits] = useState<Draft>();
  const [busy, setBusy] = useState<"refresh" | "save">();
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const settings = saved ?? data;
  const catalog = settings?.catalog;
  const draft = edits ?? settings?.draft ?? {};
  const locale = language === "pt" ? "pt-PT" : language;
  const dates = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const rates = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 });
  const unavailable = !ready
    ? "moloni.notConfigured"
    : !enabled
      ? "moloni.paused"
      : settings && settings.companyId !== companyId
        ? "moloni.mismatch"
        : "";
  const blocked = !!unavailable || !settings || !!busy;
  const message = error || failure;
  const selectedReasons = catalog?.exemptions.filter((reason) =>
    Object.values(draft).includes("exempt:" + reason.code),
  );

  function reset() {
    setLocked(false);
    setEdits(undefined);
    setNotice("");
    setFailure("");
    setSaved(undefined);
    setVersion((v) => v + 1);
  }

  async function run(action: "refresh" | "save") {
    if (blocked || !settings) return;
    setBusy(action);
    setLocked(true);
    setFailure("");
    setNotice("");
    try {
      const stamp = { companyId, revision: settings.revision };
      const result =
        action === "refresh"
          ? await post<Settings>("/moloni/fiscal/refresh", stamp)
          : await put<Settings>("/moloni/fiscal", { ...stamp, draft });
      setSaved(result);
      setEdits(undefined);
      setNotice(
        action === "save" ? "saved" : result.removed ? "removed" : "imported",
      );
      setLocked(false);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "moloni.unavailable");
      setLocked(!!edits);
    } finally {
      setBusy(undefined);
    }
  }

  function field(
    key: string,
    title: string,
    options: ReactNode,
    country?: string,
  ) {
    return (
      <label key={key}>
        <span>{title}</span>
        <select
          name={key}
          aria-label={country ? title + " · " + country : title}
          disabled={blocked}
          value={draft[key] ?? ""}
          onChange={(event) => {
            const next = { ...draft };
            if (event.target.value) next[key] = event.target.value;
            else delete next[key];
            const initial = settings?.draft ?? {};
            const dirty = Object.keys({ ...initial, ...next }).some(
              (k) => initial[k] !== next[k],
            );
            setEdits(dirty ? next : undefined);
            setLocked(dirty);
            setNotice("");
          }}
        >
          <option value="">{label("unset")}</option>
          {options}
        </select>
      </label>
    );
  }

  const rules = catalog && (
    <>
      <optgroup label={label("vat")}>
        {catalog.vat.map((v) => (
          <option key={v.id} value={"vat:" + v.id}>
            {rates.format(v.value)} % · {v.name}
          </option>
        ))}
      </optgroup>
      <optgroup label={label("exemptions")}>
        {catalog.exemptions.map((r) => (
          <option key={r.code} value={"exempt:" + r.code}>
            {r.code} · {r.name}
          </option>
        ))}
      </optgroup>
    </>
  );

  return (
    <>
      <header className="admin-hero">
        <div>
          <p>{label("draft")}</p>
          <h2>{label("title")}</h2>
        </div>
        <div className="supplier-actions">
          <button
            type="button"
            className="supplier-icon"
            title={t["inventory.refresh"]}
            aria-label={t["inventory.refresh"]}
            disabled={!!busy || !!edits}
            onClick={reset}
          >
            <RefreshCw size={17} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => run("refresh")}
            disabled={blocked || !!edits}
          >
            <Download size={17} aria-hidden />
            {busy === "refresh" ? t["moloni.loading"] : label("import")}
          </button>
        </div>
      </header>
      {unavailable && (
        <div role="status" className="moloni-message">
          {t[unavailable]}
        </div>
      )}
      {message && !edits && (
        <div role="alert" className="moloni-message">
          {t[message] || t["moloni.unavailable"]}
        </div>
      )}
      {notice && (
        <div role="status" className="moloni-message">
          {label(notice)}
        </div>
      )}
      {!settings && !error && <div role="status">{t["moloni.loading"]}</div>}
      {settings && !catalog && (
        <p className="moloni-message">{label("empty")}</p>
      )}
      {catalog && settings && (
        <div className="moloni-content moloni-fiscal">
          <div className="moloni-meta">
            <strong>
              {catalog.companyName} · {catalog.zone} ·{" "}
              {t["moloni.invoice.revision"]} {settings.revision}
            </strong>
            {settings.syncedAt && (
              <time>
                {label("sync")} : {dates.format(settings.syncedAt)}
              </time>
            )}
          </div>
          <section>
            <h3>{label("series")}</h3>
            <div className="moloni-fields">
              {Object.entries(catalog.series).map(([code, options]) =>
                field(
                  "series." + code,
                  code + " · " + label(code),
                  options.map((s) => (
                    <option key={s.id} value={s.id} disabled={!s.active}>
                      {s.name}
                      {!s.active && " · " + label("inactive")}
                    </option>
                  )),
                ),
              )}
            </div>
          </section>
          <section>
            <h3>{label("payments")}</h3>
            <div className="moloni-fields">
              {["stripe", "gift_card"].map((key) =>
                field(
                  "payments." + key,
                  key === "stripe" ? "Stripe" : label(key),
                  catalog.payments.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  )),
                ),
              )}
            </div>
          </section>
          <section className="moloni-rules">
            <h3>{label("taxRules")}</h3>
            {field(
              "priceBasis",
              label("basis"),
              ["inclusive", "exclusive"].map((k) => (
                <option key={k} value={k}>
                  {label(k)}
                </option>
              )),
            )}
            {["PT", "AO"].map((code) => (
              <div key={code} className="moloni-fields">
                <strong>{code === "PT" ? "Portugal" : "Angola"}</strong>
                {[
                  "sale",
                  "second_hand",
                  "rental",
                  "shipping",
                  "deposit",
                  "gift",
                ].map((key) =>
                  field(code + "." + key, label(key), rules, code),
                )}
              </div>
            ))}
            {!!selectedReasons?.length && (
              <div className="moloni-reasons">
                <strong>{label("exemptions")}</strong>
                {selectedReasons.map((reason) => (
                  <p key={reason.code}>
                    {reason.code} · {reason.name}
                  </p>
                ))}
              </div>
            )}
          </section>
          <div className="moloni-meta">
            <div>
              <strong>{label("review")}</strong>
              {edits && message && (
                <div role="alert" className="moloni-message">
                  {t[message] || t["moloni.unavailable"]}
                </div>
              )}
              {edits ? (
                <p>{label("unsaved")}</p>
              ) : (
                settings.savedAt && (
                  <p>
                    {label("lastSave")} : {dates.format(settings.savedAt)}
                  </p>
                )
              )}
            </div>
            <div className="supplier-actions">
              <button
                type="button"
                className="supplier-icon"
                aria-label={label("discard")}
                title={label("discard")}
                disabled={!edits || !!busy}
                onClick={reset}
              >
                <Undo2 size={17} aria-hidden />
              </button>
              <button
                type="button"
                disabled={!edits || blocked}
                onClick={() => run("save")}
              >
                <Save size={17} aria-hidden />
                {busy === "save" ? t["moloni.loading"] : label("save")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
