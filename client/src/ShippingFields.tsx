import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

/** Sentinel dropdown value for the free-text choice. */
export const SHIPPING_OTHER = "__other__";

/** Burmese hints for the known methods (Pyae, 2026-12-09):
 * COLLECTION = ဆိုင်လာယူ, AWAY = နယ် customer,
 * DEF = default = ရန်ကုန်မြို့တွင်း အထုတ်. */
const METHOD_HINTS: Record<string, string> = {
  collection: "ဆိုင်လာယူ",
  away: "နယ်",
  def: "ရန်ကုန်မြို့တွင်း",
};

export function shippingMethodLabel(method: string): string {
  const hint = METHOD_HINTS[method.trim().toLowerCase()];
  return hint ? `${method} (${hint})` : method;
}

export function isCollection(details: string): boolean {
  return details.trim().toLowerCase() === "collection";
}

/** The list entry to default to: COLLECTION when present, else first. */
export function defaultShippingChoice(methods: string[]): string {
  return (
    methods.find((m) => m.trim().toLowerCase() === "collection") ??
    methods[0] ??
    "COLLECTION"
  );
}

/** Resolve the dropdown state to the text stored on the voucher. */
export function resolveShippingDetails(choice: string, other: string): string {
  return choice === SHIPPING_OTHER ? other.trim() : choice;
}

/** Seed dropdown state from a stored voucher value: a list entry
 * (case-insensitive) picks itself, anything else is Other free text,
 * and a legacy empty value defaults to COLLECTION. */
export function seedShippingChoice(
  methods: string[],
  stored: string,
): { choice: string; other: string } {
  const value = stored.trim();
  if (!value) return { choice: defaultShippingChoice(methods), other: "" };
  const match = methods.find(
    (m) => m.trim().toLowerCase() === value.toLowerCase(),
  );
  if (match) return { choice: match, other: "" };
  return { choice: SHIPPING_OTHER, other: value };
}

const inputCls =
  "w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

/**
 * Shipping section (Pyae, 2026-12-09) shared by the Sell screen and
 * voucher edit: delivery-method dropdown (Settings list + Other
 * free text) and the delivery-fee (ပို့ခ) box. The fee is NEVER part
 * of the voucher total — it is shown separately and paid on delivery;
 * COLLECTION (ဆိုင်လာယူ) locks the fee at 0.
 */
export function ShippingFields({
  methods,
  choice,
  other,
  fee,
  onChoiceChange,
  onOtherChange,
  onFeeChange,
  idPrefix,
  placeholder,
}: {
  methods: string[];
  choice: string;
  other: string;
  fee: number | "";
  onChoiceChange: (choice: string) => void;
  onOtherChange: (other: string) => void;
  onFeeChange: (fee: number | "") => void;
  idPrefix: string;
  /** When set, the dropdown starts UNPICKED with this prompt as its
   * empty option (website-order confirm, Pyae 2026-12-11: no default
   * shipping, so a delivery can never silently become COLLECTION).
   * The Sell screen leaves it unset and keeps its COLLECTION default. */
  placeholder?: string;
}) {
  const details = resolveShippingDetails(choice, other);
  const collection = choice !== SHIPPING_OTHER && isCollection(details);
  return (
    <div>
      <p className="text-sm font-bold text-[var(--text)]">
        Shipping{" "}
        <span className="text-xs font-semibold text-[var(--dim)]">
          (ပို့တဲ့နည်း + ပို့ခ)
        </span>
      </p>
      <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
        <label className={labelCls} htmlFor={`${idPrefix}-shipping-details`}>
          Shipping Details
          <select
            id={`${idPrefix}-shipping-details`}
            value={choice}
            onChange={(e) => {
              onChoiceChange(e.target.value);
              if (isCollection(e.target.value)) onFeeChange("");
            }}
            aria-label="Shipping Details ရွေးရန်"
            className={`mt-0.5 ${inputCls}`}
          >
            {placeholder !== undefined && (
              <option value="">{placeholder}</option>
            )}
            {methods.map((m) => (
              <option key={m} value={m}>
                {shippingMethodLabel(m)}
              </option>
            ))}
            <option value={SHIPPING_OTHER}>Other (ကိုယ်တိုင်ရိုက်ရန်)</option>
          </select>
        </label>
        <label className={labelCls} htmlFor={`${idPrefix}-shipping-fee`}>
          ပို့ခ (Ks) — Total ထဲ မပါ
          <input
            {...FIELDS.completeSale.shippingFee}
            id={`${idPrefix}-shipping-fee`}
            type="number"
            inputMode="numeric"
            value={collection ? 0 : fee}
            disabled={collection}
            placeholder="0"
            onChange={(e) =>
              onFeeChange(e.target.value === "" ? "" : Number(e.target.value))
            }
            aria-label="ပို့ခ"
            className={`mt-0.5 text-right tabular-nums ${inputCls} disabled:opacity-50`}
          />
        </label>
      </div>
      {choice === SHIPPING_OTHER && (
        <label className={`mt-2 block ${labelCls}`} htmlFor={`${idPrefix}-shipping-other`}>
          ပို့တဲ့နည်း ရိုက်ထည့်ပါ
          <input
            {...FIELDS.completeSale.shippingDetails}
            id={`${idPrefix}-shipping-other`}
            value={other}
            onChange={(e) => onOtherChange(e.target.value)}
            placeholder="ဥပမာ Ninja Van"
            aria-label="Shipping Details ကိုယ်တိုင်ရိုက်ရန်"
            className={`mt-0.5 ${inputCls}`}
          />
        </label>
      )}
      <p className="mt-1 text-xs text-[var(--dim)]">
        {placeholder !== undefined && !choice
          ? "ပို့တဲ့နည်း ရွေးပေးပါ — မရွေးရင် Confirm နှိပ်လို့မရပါ"
          : collection
            ? "ဆိုင်လာယူတာမို့ ပို့ခ မရှိပါ"
            : "ပို့ခက ကျသင့်ငွေ (Total) ထဲ မပါပါ — ပစ္စည်း ပို့တဲ့အခါ သီးသန့် ပေးရပါမယ်"}
      </p>
    </div>
  );
}
