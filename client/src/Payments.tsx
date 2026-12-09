import { useState, type ReactNode } from "react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { fmtDateIso, ks, SUPPLIER_PAYMENT_LABELS, todayStr } from "./lib";
import { DataTable, Td, Th } from "./DataTable";

// The purchase-payment and sale-payment actions share identical field
// limits (amount 1..1,000,000,000, note ≤500, byWhom ≤100), so the shared
// form spreads one action's fields — the server enforces the same limits
// on both.
const FIELDS = actionFields<typeof Actions>();

/** One payment record as both View Payments lists render it (purchase
 * payments and sale payments share the shape). */
export type PaymentRecord = {
  id: number;
  referenceNo: string;
  amount: number;
  method: string;
  note: string;
  paidAt: string;
};

export type PaymentFormValues = {
  amount: number;
  method: string;
  note: string;
  paidAt: string;
  byWhom: string;
};

export const PAYMENT_METHODS = Object.keys(SUPPLIER_PAYMENT_LABELS);

const inputCls =
  "w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

/** Paid / Due badge that acts as the entry point into View Payments —
 * green when fully paid, orange while money is still due. */
export function PayStatusBadge({
  status,
  onClick,
  ariaLabel,
}: {
  status: "paid" | "due";
  onClick: () => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      className={`rounded px-2 py-0.5 text-[11px] font-bold ${
        status === "paid"
          ? "bg-[var(--ok-bg)] text-[var(--ok)]"
          : "bg-[var(--warn-bg)] text-[var(--warn)]"
      }`}
    >
      {status === "paid" ? "Paid" : "Due"}
    </button>
  );
}

/** 3-state sale payment status chip (Paid / Partial / Due) for the Sell
 * list. When `onClick` is given it renders as a button (tapping opens
 * the voucher's payments); otherwise a plain badge. */
export function SalePayChip({
  status,
  onClick,
  ariaLabel,
}: {
  status: "due" | "partial" | "paid";
  onClick?: () => void;
  ariaLabel?: string;
}) {
  const cls = `rounded px-2 py-0.5 text-[11px] font-bold ${
    status === "paid"
      ? "bg-[var(--ok-bg)] text-[var(--ok)]"
      : status === "partial"
        ? "bg-[var(--warn-bg)] text-[var(--warn)]"
        : "bg-[var(--danger-bg)] text-[var(--danger)]"
  }`;
  const label = status === "paid" ? "Paid" : status === "partial" ? "Partial" : "Due";
  if (!onClick) return <span className={cls}>{label}</span>;
  return (
    <button type="button" onClick={onClick} aria-label={ariaLabel} className={cls}>
      {label}
    </button>
  );
}

/** Shipping status badge (Ordered / Delivered) for the Sell list and
 * Sell Details. Tappable when `onClick` is given — tapping flips it. */
export function ShippingBadge({
  status,
  onClick,
  ariaLabel,
}: {
  status: string;
  onClick?: () => void;
  ariaLabel?: string;
}) {
  const delivered = status === "delivered";
  const cls = `rounded px-2 py-0.5 text-[11px] font-bold ${
    delivered
      ? "bg-[var(--ok-bg)] text-[var(--ok)]"
      : "bg-[var(--warn-bg)] text-[var(--warn)]"
  }`;
  const label = delivered ? "Delivered" : "Ordered";
  if (!onClick) return <span className={cls}>{label}</span>;
  return (
    <button type="button" onClick={onClick} aria-label={ariaLabel} className={cls}>
      {label}
    </button>
  );
}

/** The payments table of a View Payments / Sell Details popup: one row
 * per payment (date, reference no, amount, method, note) with edit and
 * delete actions; delete asks inline first (no browser confirm). The
 * edit/delete controls render only when `canManage` is true — the
 * logged-in role must carry the payment permission (sell.payment /
 * purchase.payment); without it the records are view-only, exactly
 * like the server enforces. */
export function PaymentsList({
  payments,
  onEdit,
  onDelete,
  deleting,
  canManage = true,
}: {
  payments: PaymentRecord[];
  onEdit: (p: PaymentRecord) => void;
  onDelete: (p: PaymentRecord) => void;
  deleting: boolean;
  canManage?: boolean;
}) {
  const [confirmId, setConfirmId] = useState<number | null>(null);
  if (payments.length === 0)
    return (
      <p className="py-4 text-center text-sm text-[var(--dim)]">
        Payment မှတ်တမ်း မရှိသေးပါ
      </p>
    );
  return (
    <DataTable ariaLabel="Payment မှတ်တမ်း" minWidth={640}>
      <thead>
        <tr>
          <Th>Date</Th>
          <Th>Reference No</Th>
          <Th>Method</Th>
          <Th>Note</Th>
          <Th numeric>Amount</Th>
          {canManage && <Th>Action</Th>}
        </tr>
      </thead>
      <tbody>
      {payments.map((p) => (
        <tr key={p.id}>
          <Td className="whitespace-nowrap text-[13px]">{fmtDateIso(p.paidAt)}</Td>
          <Td className="whitespace-nowrap">{p.referenceNo || "—"}</Td>
          <Td className="whitespace-nowrap">{SUPPLIER_PAYMENT_LABELS[p.method] ?? p.method}</Td>
          <Td className="min-w-36 text-[13px] text-[var(--dim)]">{p.note || "—"}</Td>
          <Td numeric className="font-bold">{ks(p.amount)}</Td>
          {canManage && (
            <Td>
              {confirmId === p.id ? (
                <div className="flex gap-1">
                  <button type="button" onClick={() => { setConfirmId(null); onDelete(p); }} disabled={deleting} className="whitespace-nowrap rounded-md bg-[var(--danger)] px-2.5 py-1 text-[13px] font-semibold text-white disabled:opacity-50">တကယ် ဖျက်မယ်</button>
                  <button type="button" onClick={() => setConfirmId(null)} className="whitespace-nowrap rounded-md bg-[var(--surface-alt)] px-2.5 py-1 text-[13px] font-semibold text-[var(--text)]">မလုပ်တော့ပါ</button>
                </div>
              ) : (
                <div className="flex gap-1">
                  <button type="button" onClick={() => onEdit(p)} aria-label={`${p.referenceNo || "Payment"} ပြင်မယ်`} className="rounded-md bg-[var(--surface-alt)] px-2.5 py-1 text-[13px] font-semibold text-[var(--text)]">ပြင်မယ်</button>
                  <button type="button" onClick={() => setConfirmId(p.id)} aria-label={`${p.referenceNo || "Payment"} ဖျက်မယ်`} className="rounded-md bg-[var(--danger-bg)] px-2.5 py-1 text-[13px] font-semibold text-[var(--danger)]">ဖျက်မယ်</button>
                </div>
              )}
            </Td>
          )}
        </tr>
      ))}
      </tbody>
    </DataTable>
  );
}

/** Add / Edit payment form, shown as its own popup over the payments
 * view (the sample's second screenshot). Amount is prefilled by the
 * caller — the remaining due for an add, the payment's own amount for
 * an edit — and may not exceed `maxAmount`. */
export function PaymentFormModal({
  heading,
  header,
  initial,
  maxAmount,
  showBy,
  error,
  pending,
  onSubmit,
  onClose,
}: {
  heading: string;
  header: ReactNode;
  initial: { amount: number; method: string; note: string; paidAt: string; byWhom: string };
  maxAmount: number;
  showBy: boolean;
  error: string;
  pending: boolean;
  onSubmit: (v: PaymentFormValues) => void;
  onClose: () => void;
}) {
  const [amount, setAmount] = useState<number | "">(initial.amount || "");
  const [method, setMethod] = useState(initial.method);
  const [paidAt, setPaidAt] = useState(initial.paidAt);
  const [note, setNote] = useState(initial.note);
  const [byWhom, setByWhom] = useState(initial.byWhom);
  const [localError, setLocalError] = useState("");

  function submit() {
    const a = Number(amount);
    if (!a || a <= 0) {
      setLocalError("ငွေ ပမာဏ ထည့်ပါ");
      return;
    }
    if (a > maxAmount) {
      setLocalError(`ငွေ ပမာဏ က ${ks(maxAmount)} ထက် များလို့ မရပါ`);
      return;
    }
    setLocalError("");
    onSubmit({ amount: a, method, note: note.trim(), paidAt, byWhom: byWhom.trim() });
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-lg font-bold text-[var(--text)]">{heading}</h3>
            <button
              type="button"
              onClick={onClose}
              aria-label="ပိတ်မယ်"
              className="rounded-full bg-[var(--surface-alt)] px-4 py-1 text-sm font-semibold text-[var(--text)]"
            >
              ပိတ်မယ်
            </button>
          </div>
          {header}
          <div className="mt-3 space-y-2.5">
            <label className={labelCls}>
              Payment Method
              <select
                value={method}
                onChange={(e) => setMethod(e.target.value)}
                aria-label="Payment method ရွေးရန်"
                className={`mt-0.5 ${inputCls}`}
              >
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {SUPPLIER_PAYMENT_LABELS[m]}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelCls}>
              Paid on (ပေးတဲ့ ရက်စွဲ)
              <input
                type="date"
                value={paidAt}
                onChange={(e) => setPaidAt(e.target.value)}
                aria-label="ပေးတဲ့ ရက်စွဲ"
                className={`mt-0.5 ${inputCls}`}
              />
            </label>
            <label className={labelCls}>
              Amount (Ks)
              <input
                {...FIELDS.addSalePayment.amount}
                type="number"
                inputMode="numeric"
                value={amount}
                onChange={(e) =>
                  setAmount(e.target.value === "" ? "" : Number(e.target.value))
                }
                aria-label="ငွေ ပမာဏ"
                className={`mt-0.5 text-right tabular-nums ${inputCls}`}
              />
            </label>
            {showBy && (
              <label className={labelCls}>
                လုပ်ဆောင်သူ (By)
                <input
                  {...FIELDS.addSalePayment.byWhom}
                  value={byWhom}
                  onChange={(e) => setByWhom(e.target.value)}
                  aria-label="လုပ်ဆောင်သူ နာမည်"
                  className={`mt-0.5 ${inputCls}`}
                />
              </label>
            )}
            <label className={labelCls}>
              Payment Note (မှတ်ချက်)
              <input
                {...FIELDS.addSalePayment.note}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                aria-label="Payment မှတ်ချက်"
                className={`mt-0.5 ${inputCls}`}
              />
            </label>
          </div>
          {(localError || error) && (
            <p
              role="alert"
              className="mt-2.5 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
            >
              {localError || error}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={submit}
            disabled={pending}
            className="flex-1 rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {pending ? "သိမ်းနေပါတယ်…" : "Save"}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-[var(--surface-alt)] px-5 py-2.5 font-bold text-[var(--text)]"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/** Default paid-on value for a new payment form: today. Exported so the
 * screens build their form `initial` the same way. */
export function todayPaidAt(): string {
  return todayStr();
}
