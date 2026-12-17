import { useContext, useEffect, useState } from "react";
import { Save, Trash2, Undo2 } from "lucide-react";
import { LanguageContext } from "../contexts/LanguageContext";
import { get, put, del } from "../services/api";

const empty = {
  name: "",
  country: "",
  vat: "",
  address: "",
  city: "",
  zip_code: "",
};
const limits = {
  name: 150,
  country: 2,
  vat: 30,
  address: 180,
  city: 80,
  zip_code: 20,
};
type Profile = typeof empty;
type Props = { onPending?: (pending: boolean) => void; disabled?: boolean };

export default function BillingForm({ onPending, disabled }: Props) {
  const { t } = useContext(LanguageContext);
  const [saved, setSaved] = useState<Profile | null>(null);
  const [form, setForm] = useState<Profile>(empty);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const endpoint = "/users/me/billing";
  const dirty = (Object.keys(empty) as (keyof Profile)[]).some(
    (k) => form[k] !== (saved?.[k] ?? ""),
  );
  useEffect(() => {
    let current = true;
    get<Profile | null>(endpoint)
      .then((row) => {
        if (!current) return;
        const data = row ? { ...row, vat: row.vat ?? "" } : null;
        setSaved(data);
        setForm(data ?? empty);
      })
      .catch(() => {
        if (current) setMessage("billing.failed");
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, []);
  useEffect(() => {
    onPending?.(busy || dirty);
  }, [onPending, busy, dirty]);

  async function save(remove = false) {
    if (busy || (remove && !window.confirm(t["billing.confirm"]))) return;
    setBusy(true);
    setMessage("");
    try {
      const row = remove
        ? await del<null>(endpoint)
        : await put<Profile>(endpoint, form);
      const data = row ? { ...row, vat: row.vat ?? "" } : null;
      setSaved(data);
      setForm(data ?? empty);
      setMessage("billing.saved");
    } catch (e) {
      setMessage(
        e instanceof Error && e.message.startsWith("billing.")
          ? e.message
          : "billing.failed",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="ak-billing" data-no-translate>
      <summary>
        {t["billing.title"]}
        {saved && (
          <small>
            {saved.name} · {saved.country}
          </small>
        )}
      </summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <fieldset disabled={disabled || busy}>
          {(Object.keys(empty) as (keyof Profile)[]).map((k) => (
            <label key={k}>
              {t["billing." + k]}
              {k === "country" ? (
                <select
                  required
                  value={form.country}
                  onChange={(e) =>
                    setForm({ ...form, country: e.target.value })
                  }
                >
                  <option value="">{t["moloni.fiscal.unset"]}</option>
                  <option value="PT">Portugal</option>
                  <option value="AO">Angola</option>
                </select>
              ) : (
                <input
                  name={"billing_" + k}
                  maxLength={limits[k]}
                  required={
                    k !== "vat" && (k !== "zip_code" || form.country === "PT")
                  }
                  placeholder={
                    k === "zip_code" && form.country === "PT"
                      ? "0000-000"
                      : undefined
                  }
                  value={form[k]}
                  onChange={(e) => {
                    setForm({ ...form, [k]: e.target.value });
                    setMessage("");
                  }}
                />
              )}
            </label>
          ))}
        </fieldset>
        {message && (
          <p role={message === "billing.saved" ? "status" : "alert"}>
            {t[message]}
          </p>
        )}
        <div className="ak-billing-actions">
          <button type="submit" disabled={!dirty || busy || disabled}>
            <Save size={16} />
            {t["billing.save"]}
          </button>
          {dirty && (
            <button
              type="button"
              disabled={busy || disabled}
              title={t["moloni.fiscal.discard"]}
              aria-label={t["moloni.fiscal.discard"]}
              onClick={() => {
                setForm(saved ?? empty);
                setMessage("");
              }}
            >
              <Undo2 size={16} />
            </button>
          )}
          {saved && (
            <button
              type="button"
              disabled={busy || disabled}
              title={t["billing.remove"]}
              aria-label={t["billing.remove"]}
              onClick={() => void save(true)}
            >
              <Trash2 size={16} />
            </button>
          )}
        </div>
      </form>
    </details>
  );
}
