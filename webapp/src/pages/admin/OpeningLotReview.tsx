import { useContext, useState, type FormEvent } from "react";
import { Download, FileCheck2, Pencil } from "lucide-react";
import { countries } from "../../config/countries";
import { LanguageContext } from "../../contexts/LanguageContext";
import { useAdminData } from "../../hooks/useAdminData";
import { downloadDocument, post, postForm } from "../../services/api";

type Review = {
  document_id: number;
  original_name: string;
  seller_name: string;
  seller_status: "private" | "margin_dealer" | "other";
  acquisition_country: string;
  acquired_on: string;
  unit_price_eur: number;
  review_status: "pending" | "m13" | "excluded";
};

type Props = {
  lot: {
    id: number;
    initial_quantity: number;
    remaining_quantity: number;
    received_date: string;
  };
  variantId: number;
  discrepancy: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  saved: (message: string) => void;
  onPending: () => void;
  label: (key: string) => string;
  date: (value: string) => string;
  price: (value: number) => string;
};

export default function OpeningLotReview({
  lot,
  variantId,
  discrepancy,
  busy,
  setBusy,
  saved,
  onPending,
  label,
  date,
  price,
}: Props) {
  const { language } = useContext(LanguageContext);
  const names = new Intl.DisplayNames(language, { type: "region" });
  const [editing, setEditing] = useState(false);
  const [problem, setProblem] = useState("");
  const [version, setVersion] = useState(0);
  const path = "/inventory/opening/" + lot.id;
  const { data: review, error } = useAdminData<Review | null>(path, version);
  if (error) return <p role="alert">{label(error)}</p>;
  if (review === undefined) return <p>{label("loading")}</p>;
  const expected = {
    variant_id: variantId,
    initial: lot.initial_quantity,
    remaining: lot.remaining_quantity,
    document_id: review?.document_id ?? null,
  };
  const pending = review?.review_status === "pending";
  const withinScope =
    review?.acquisition_country === "PT" &&
    ["private", "margin_dealer"].includes(review.seller_status);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setProblem("");
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const file = form.get("evidence");
    if (!(file instanceof File) || !file.size || file.size > 5 * 1024 * 1024) {
      setProblem("purchase.file");
      return;
    }
    const payload = new FormData();
    payload.append(
      "payload",
      JSON.stringify({
        ...expected,
        seller_name: form.get("seller_name"),
        seller_status: form.get("seller_status"),
        acquisition_country: form.get("acquisition_country"),
        acquired_on: form.get("acquired_on"),
        unit_price_eur: form.get("unit_price_eur"),
        same_terms: form.has("same_terms"),
      }),
    );
    payload.append("evidence", file);
    void run(async () => {
      await postForm(path, payload);
      onPending();
      setEditing(false);
      setVersion((v) => v + 1);
    });
  }

  function decide(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    void run(async () => {
      await post(path + "/review", {
        ...expected,
        confirmed: form.has("confirmed"),
        decision: form.get("decision"),
      });
      saved("lotSaved");
    });
  }

  return (
    <section className="opening-review">
      <div className="supplier-line">
        <h3>{label("regularize")}</h3>
        <span className="stock-state">
          {label("review_" + (review?.review_status || "missing"))}
        </span>
      </div>
      <p>{label("lotNotice")}</p>
      {review && !editing && (
        <>
          <dl className="supplier-facts">
            <div>
              <dt>{label("lotSeller")}</dt>
              <dd>{review.seller_name}</dd>
            </div>
            <div>
              <dt>{label("lotStatus")}</dt>
              <dd>{label("seller_" + review.seller_status)}</dd>
            </div>
            <div>
              <dt>{label("lotDate")}</dt>
              <dd>{date(review.acquired_on)}</dd>
            </div>
            <div>
              <dt>{label("lotCountry")}</dt>
              <dd>{names.of(review.acquisition_country)}</dd>
            </div>
            <div>
              <dt>{label("lotPrice")}</dt>
              <dd>{price(review.unit_price_eur)}</dd>
            </div>
          </dl>
          <div className="table-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                run(() =>
                  downloadDocument(
                    path + "/documents/" + review.document_id,
                    review.original_name,
                  ),
                )
              }
            >
              <Download size={16} />
              {review.original_name}
            </button>
            {pending && !discrepancy && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setProblem("");
                  setEditing(true);
                }}
              >
                <Pencil size={16} />
                {label("lotReplace")}
              </button>
            )}
          </div>
        </>
      )}
      {!discrepancy && (!review || editing) && (
        <form onSubmit={submit}>
          <div className="admin-product-form-grid">
            <label>
              {label("lotSeller")}
              <input
                required
                name="seller_name"
                maxLength={190}
                defaultValue={review?.seller_name}
              />
            </label>
            <label>
              {label("lotStatus")}
              <select
                required
                name="seller_status"
                defaultValue={review?.seller_status || ""}
              >
                <option value="" disabled>
                  —
                </option>
                {["private", "margin_dealer", "other"].map((k) => (
                  <option value={k} key={k}>
                    {label("seller_" + k)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {label("lotDate")}
              <input
                type="date"
                name="acquired_on"
                required
                max={lot.received_date}
                defaultValue={review?.acquired_on}
              />
            </label>
            <label>
              {label("lotCountry")}
              <select
                required
                name="acquisition_country"
                defaultValue={review?.acquisition_country || ""}
              >
                <option value="" disabled>
                  —
                </option>
                <option value="PT">{names.of("PT")}</option>
                {countries
                  .filter((c) => c !== "PT")
                  .sort((a, b) =>
                    (names.of(a) || a).localeCompare(
                      names.of(b) || b,
                      language,
                    ),
                  )
                  .map((c) => (
                    <option key={c} value={c}>
                      {names.of(c)}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              {label("lotPrice")}
              <input
                name="unit_price_eur"
                inputMode="decimal"
                pattern="[0-9]{1,10}([.,][0-9]{1,4})?"
                required
                defaultValue={review?.unit_price_eur}
              />
            </label>
            <label>
              {label("lotFile")}
              <input
                name="evidence"
                type="file"
                accept="image/jpeg,image/png,application/pdf"
                required
              />
              <small>{label("purchase.file")}</small>
            </label>
          </div>
          <label className="opening-check">
            <input type="checkbox" required name="same_terms" />
            {label("lotSame")} ({lot.initial_quantity})
          </label>
          <div className="table-actions">
            {editing && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditing(false)}
              >
                {label("cancel")}
              </button>
            )}
            <button disabled={busy} type="submit">
              {label("lotSubmit")}
            </button>
          </div>
        </form>
      )}
      {!discrepancy && pending && !editing && (
        <form onSubmit={decide}>
          {!withinScope && <p>{label("lotScope")}</p>}
          <label>
            {label("lotDecision")}
            <select name="decision" required defaultValue="">
              <option value="" disabled>
                —
              </option>
              {withinScope && (
                <option value="m13">{label("review_m13")}</option>
              )}
              <option value="excluded">{label("review_excluded")}</option>
            </select>
          </label>
          <label className="opening-check">
            <input name="confirmed" required type="checkbox" />
            {label("lotConfirm")}
          </label>
          <div className="table-actions">
            <button type="submit" disabled={busy}>
              <FileCheck2 size={16} />
              {label("lotValidate")}
            </button>
          </div>
        </form>
      )}
      {problem && <p role="alert">{label(problem)}</p>}
    </section>
  );
}
