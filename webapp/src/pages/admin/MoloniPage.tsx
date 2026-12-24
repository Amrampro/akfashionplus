import { useContext, useState, type ComponentProps } from "react";
import {
  CircleCheck,
  Calculator,
  CircleX,
  FileDown,
  FileText,
  History,
  Package,
  Plug,
  ReceiptText,
  RefreshCw,
  ShieldCheck,
  ShoppingBasket,
  FileMinus2,
} from "lucide-react";
import AdminLayout from "../../components/layout/AdminLayout";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { post, put } from "../../services/api";
import MoloniFiscalPanel from "./MoloniFiscalPanel";
import MoloniInvoicesPanel from "./MoloniInvoicesPanel";
import MoloniEntitiesPanel from "./MoloniEntitiesPanel";
import MoloniPurchasesPanel from "./MoloniPurchasesPanel";
import MoloniSpecialPanel from "./MoloniSpecialPanel";
import MoloniSaftPanel from "./MoloniSaftPanel";
import MoloniOperationsPanel from "./MoloniOperationsPanel";

type Connection = {
  companyId: number | null;
  keyStatus: "configured" | "missing" | "invalid";
  enabled: boolean;
  checks: {
    id: number;
    result: string;
    companyName: string | null;
    checkedAt: number;
  }[];
};

export default function MoloniPage(
  props: Omit<ComponentProps<typeof AdminLayout>, "children">,
) {
  const { language, t } = useContext(LanguageContext);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<"toggle" | "test" | null>(null);
  const [feedback, setFeedback] = useState("");
  const [tab, selectTab] = useState<
    "connection" | "fiscal" | "entities" | "invoices" | "purchases" | "special" | "saft" | "operations"
  >("invoices");
  const [target, setTarget] = useState<number>();
  function setTab(next: typeof tab, id?: number) {
    setTarget(id);
    selectTab(next);
  }
  const [locked, setLocked] = useState(false);
  const { data, error } = useAdminData<Connection>("/moloni", version);
  const ready = Boolean(data?.companyId && data.keyStatus === "configured");
  const dates = new Intl.DateTimeFormat(
    language === "pt" ? "pt-PT" : language,
    {
      dateStyle: "medium",
      timeStyle: "medium",
    },
  );

  async function run(action: "toggle" | "test") {
    if (busy || !data) return;
    setBusy(action);
    setFeedback("");
    try {
      if (action === "toggle") await put("/moloni", { enabled: !data.enabled });
      else {
        await post("/moloni/test");
        setFeedback("moloni.verified");
      }
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : "moloni.unavailable");
    } finally {
      setBusy(null);
      setVersion((v) => v + 1);
    }
  }

  const message = error || feedback;
  const success = message === "moloni.verified";
  return (
    <AdminLayout {...props}>
      <section className="supplier-page moloni-page" data-no-translate>
        <div className="finance-switch" role="group" aria-label="Moloni ON">
          <button
            type="button"
            aria-pressed={tab === "invoices"}
            disabled={!!busy || !data || locked}
            onClick={() => setTab("invoices")}
          >
            <ReceiptText size={16} aria-hidden />
            {t["moloni.admin.title"]}
          </button>
          <button
            type="button"
            aria-pressed={tab === "saft"}
            disabled={!!busy || !data || locked}
            onClick={() => setTab("saft")}
          >
            <FileDown size={16} aria-hidden />
            SAF-T (PT)
          </button>
          <button
            type="button"
            aria-pressed={tab === "connection"}
            disabled={locked}
            onClick={() => setTab("connection")}
          >
            <Plug size={16} aria-hidden />
            {t["moloni.fiscal.connection"]}
          </button>
          <button
            type="button"
            aria-pressed={tab === "fiscal"}
            disabled={!!busy || !data || locked}
            onClick={() => setTab("fiscal")}
          >
            <FileText size={16} aria-hidden />
            {t["moloni.fiscal.title"]}
          </button>
          <button
            type="button"
            aria-pressed={tab === "entities"}
            disabled={!!busy || !data || locked}
            onClick={() => setTab("entities")}
          >
            <Package size={16} aria-hidden />
            {t["moloni.admin.entities"]}
          </button>
          <button
            type="button"
            aria-pressed={tab === "purchases"}
            disabled={!!busy || !data || locked}
            onClick={() => setTab("purchases")}
          >
            <ShoppingBasket size={16} aria-hidden />
            {t["moloni.admin.purchases"]}
          </button>
          <button
            type="button"
            aria-pressed={tab === "special"}
            disabled={!!busy || !data || locked}
            onClick={() => setTab("special")}
          >
            <FileMinus2 size={16} aria-hidden />
            {t["moloni.special.title"]}
          </button>
          <button type="button" aria-pressed={tab === "operations"}
            disabled={!!busy || !data || locked} onClick={() => setTab("operations")}>
            <Calculator size={16} aria-hidden />
            {t["moloni.ops.title"]}
          </button>
        </div>
        {tab === "operations" && data ? (
          <MoloniOperationsPanel companyId={data.companyId} setLocked={setLocked} />
        ) : tab === "saft" && data ? (
          <MoloniSaftPanel
            companyId={data.companyId}
            ready={ready && data.enabled}
            setLocked={setLocked}
          />
        ) : tab === "special" && data ? (
          <MoloniSpecialPanel
            initialId={target}
            companyId={data.companyId}
            ready={ready && data.enabled}
            setLocked={setLocked}
          />
        ) : tab === "purchases" && data ? (
          <MoloniPurchasesPanel
            initialId={target}
            companyId={data.companyId}
            ready={ready}
            enabled={data.enabled}
            setLocked={setLocked}
          />
        ) : tab === "invoices" && data ? (
          <MoloniInvoicesPanel
            ready={ready && data.enabled}
            companyId={data.companyId}
            setLocked={setLocked}
            onRecover={(kind, id) =>
              setTab(kind === "NC" ? "special" : "purchases", id)
            }
          />
        ) : tab === "entities" && data ? (
          <MoloniEntitiesPanel
            companyId={data.companyId}
            ready={ready}
            enabled={data.enabled}
            setLocked={setLocked}
          />
        ) : tab === "fiscal" && data ? (
          <MoloniFiscalPanel
            companyId={data.companyId}
            ready={ready}
            enabled={data.enabled}
            setLocked={setLocked}
          />
        ) : (
          <>
            <header className="admin-hero">
              <div>
                <p>{t["moloni.readOnly"]}</p>
                <h2>{t["moloni.title"]}</h2>
              </div>
              <div className="supplier-actions">
                <button
                  type="button"
                  className="supplier-icon"
                  title={t["inventory.refresh"]}
                  aria-label={t["inventory.refresh"]}
                  disabled={!!busy || (!data && !error)}
                  onClick={() => {
                    setFeedback("");
                    setVersion((v) => v + 1);
                  }}
                >
                  <RefreshCw size={17} aria-hidden />
                </button>
                <button
                  type="button"
                  disabled={!ready || !data?.enabled || !!busy}
                  onClick={() => run("test")}
                >
                  <Plug size={18} aria-hidden />
                  {t[busy === "test" ? "moloni.testing" : "moloni.test"]}
                </button>
              </div>
            </header>
            {message && (
              <div
                className="moloni-message"
                role={success ? "status" : "alert"}
              >
                {success ? <CircleCheck size={18} /> : <CircleX size={18} />}
                {message === "Insufficient permissions"
                  ? t["moloni.denied"]
                  : t[message] || t["moloni.unavailable"]}
              </div>
            )}
            {!data && !error && <div role="status">{t["moloni.loading"]}</div>}
            {data && (
              <div className="moloni-content">
                <section>
                  <h3>
                    <ShieldCheck size={19} aria-hidden />
                    {t["moloni.access"]}
                  </h3>
                  <dl className="finance-facts">
                    <div>
                      <dt>{t["moloni.id"]}</dt>
                      <dd>{data.companyId ?? t["moloni.missing"]}</dd>
                    </div>
                    <div>
                      <dt>{t["moloni.key"]}</dt>
                      <dd>{t["moloni." + data.keyStatus]}</dd>
                    </div>
                    <div>
                      <dt>
                        <label htmlFor="moloni-enabled">
                          {t["moloni.enable"]}
                        </label>
                      </dt>
                      <dd>
                        <input
                          type="checkbox"
                          role="switch"
                          id="moloni-enabled"
                          checked={data.enabled}
                          disabled={!!busy || (!ready && !data.enabled)}
                          onChange={() => run("toggle")}
                        />
                      </dd>
                    </div>
                  </dl>
                  {!ready && <p>{t["moloni.notConfigured"]}</p>}
                  {ready && !data.enabled && <p>{t["moloni.paused"]}</p>}
                </section>
                <section>
                  <h3>
                    <History size={19} aria-hidden />
                    {t["moloni.history"]}
                  </h3>
                  {!data.checks.length && <p>{t["moloni.empty"]}</p>}
                  <ol>
                    {data.checks.map((item) => (
                      <li key={item.id}>
                        {item.result === "verified" ? (
                          <CircleCheck size={18} />
                        ) : (
                          <CircleX size={18} />
                        )}
                        <div>
                          <strong>
                            {t["moloni." + item.result] ||
                              t["moloni.unavailable"]}
                          </strong>
                          {item.companyName && <span>{item.companyName}</span>}
                        </div>
                        <time dateTime={new Date(item.checkedAt).toISOString()}>
                          {dates.format(item.checkedAt)}
                        </time>
                      </li>
                    ))}
                  </ol>
                </section>
              </div>
            )}
          </>
        )}
      </section>
    </AdminLayout>
  );
}
