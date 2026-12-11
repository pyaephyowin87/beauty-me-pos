import { useEffect, useRef, useState, type ReactNode } from "react";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { fmtDateIso, ks, todayStr } from "./lib";
import { useLocations } from "./locations";
import { DataTable, Td, Th } from "./DataTable";

// The purchase-payment and sale-payment actions share identical field
// limits (amount 1..1,000,000,000, note ≤500), so the shared form
// spreads one action's fields — the server enforces the same limits
// on both. There is no "By" field: the activity log stamps the
// logged-in account's name server-side (Pyae, 2026-12-11).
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
  /** Attached payment screenshot / receipt photo URL, null when none. */
  imageUrl: string | null;
};

/** A freshly picked payment screenshot, ready to send with the form. */
export type PickedPaymentImage = {
  dataBase64: string;
  mimeType: string;
  previewUrl: string;
};

/** One line of a multi-line Add payment (split transfer entered in one
 * dialog save — Pyae, 2026-12-10). */
export type PaymentLineValues = {
  amount: number;
  method: string;
  note: string;
  paidAt: string;
  image?: { dataBase64: string; mimeType: string };
};

export type PaymentFormValues = {
  amount: number;
  method: string;
  note: string;
  paidAt: string;
  /** New screenshot to attach (replaces any existing one). */
  image?: { dataBase64: string; mimeType: string };
  /** Clear the existing screenshot (edit form only). */
  removeImage: boolean;
  /** All entered lines when the Add form allows multiple (amount above
   * is their total, method/note/paidAt/image mirror the first line).
   * Undefined on the single-line edit form. */
  lines?: PaymentLineValues[];
};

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

/** Shipping status badge (Ordered / Delivering / Delivered) for the
 * Sell list and Sell Details. Tappable when `onClick` is given —
 * tapping flips it. Delivering (ပို့နေပြီ) is the website-order
 * middle step (Phase 3). */
export function ShippingBadge({
  status,
  onClick,
  ariaLabel,
}: {
  status: string;
  onClick?: () => void;
  ariaLabel?: string;
}) {
  const cls = `rounded px-2 py-0.5 text-[11px] font-bold ${
    status === "delivered"
      ? "bg-[var(--ok-bg)] text-[var(--ok)]"
      : status === "delivering"
        ? "bg-[var(--accent)] text-[var(--accent-ink)]"
        : "bg-[var(--warn-bg)] text-[var(--warn)]"
  }`;
  const label =
    status === "delivered"
      ? "Delivered"
      : status === "delivering"
        ? "Delivering (ပို့နေပြီ)"
        : "Ordered";
  if (!onClick) return <span className={cls}>{label}</span>;
  return (
    <button type="button" onClick={onClick} aria-label={ariaLabel} className={cls}>
      {label}
    </button>
  );
}

/** Next shipping status when the badge is tapped: a website-order
 * voucher steps ordered → delivering (ပို့နေပြီ) → delivered →
 * ordered (each flip pushes to the website server-side); every
 * other voucher keeps the two-state ordered ↔ delivered flip. */
export function nextShippingStatus(
  status: string,
  sourceChannel: string,
): "ordered" | "delivering" | "delivered" {
  if (sourceChannel === "website" || status === "delivering") {
    if (status === "ordered") return "delivering";
    if (status === "delivering") return "delivered";
    return "ordered";
  }
  return status === "delivered" ? "ordered" : "delivered";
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
  const { paymentLabel } = useLocations();
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [viewPhoto, setViewPhoto] = useState<string | null>(null);
  if (payments.length === 0)
    return (
      <p className="py-4 text-center text-sm text-[var(--dim)]">
        Payment မှတ်တမ်း မရှိသေးပါ
      </p>
    );
  return (
    <>
    <DataTable ariaLabel="Payment မှတ်တမ်း" minWidth={720}>
      <thead>
        <tr>
          <Th>Date</Th>
          <Th>Reference No</Th>
          <Th>Method</Th>
          <Th>Screenshot</Th>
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
          <Td className="whitespace-nowrap">{paymentLabel(p.method)}</Td>
          <Td>
            {p.imageUrl ? (
              <button
                type="button"
                onClick={() => setViewPhoto(p.imageUrl)}
                aria-label={`${p.referenceNo || "Payment"} screenshot ကြည့်မယ်`}
                className="block"
              >
                <img
                  src={p.imageUrl}
                  alt="Payment screenshot"
                  className="h-11 w-11 rounded-md border border-[var(--border)] object-cover"
                />
              </button>
            ) : (
              <span className="text-[var(--dim)]">—</span>
            )}
          </Td>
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
    {viewPhoto && (
      <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 px-3 py-6">
        <div className="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)]">
          <div className="flex items-center justify-between p-3">
            <h3 className="text-base font-bold text-[var(--text)]">Payment screenshot</h3>
            <button
              type="button"
              onClick={() => setViewPhoto(null)}
              aria-label="ပိတ်မယ်"
              className="rounded-full bg-[var(--surface-alt)] px-4 py-1 text-sm font-semibold text-[var(--text)]"
            >
              ပိတ်မယ်
            </button>
          </div>
          <img
            src={viewPhoto}
            alt="Payment screenshot"
            className="min-h-0 w-full flex-1 object-contain"
          />
        </div>
      </div>
    )}
    </>
  );
}

/** Payment screenshot attach field (Pyae, 2026-12-10 — like the
 * Purchase invoice photo / Expense photo): camera capture or gallery
 * pick, preview with change / remove. `existingUrl` is the saved
 * photo on an edit form; the parent owns picked / removed state so
 * the submit payload can carry them. */
export function PaymentPhotoField({
  existingUrl,
  picked,
  removed,
  onPick,
  onRemove,
  onError,
  ariaSuffix = "",
}: {
  existingUrl: string | null;
  picked: PickedPaymentImage | null;
  removed: boolean;
  onPick: (img: PickedPaymentImage) => void;
  onRemove: () => void;
  onError: (msg: string) => void;
  /** Appended to the picker aria-labels when several lines each carry
   * their own screenshot field (e.g. " (လိုင်း 2)"). */
  ariaSuffix?: string;
}) {
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const shownUrl = picked ? picked.previewUrl : removed ? null : existingUrl;

  async function pick(file: File | undefined) {
    if (!file) return;
    if (file.type !== "image/jpeg" && file.type !== "image/png") {
      onError("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      onError("ပုံက 5MB ထက် ကြီးနေပါတယ် — ပိုသေးတဲ့ ပုံ ရွေးပေးပါ");
      return;
    }
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      onPick({ dataBase64, mimeType, previewUrl: URL.createObjectURL(file) });
      onError("");
    } catch {
      onError("ပုံ ဖတ်လို့ မရပါ — နောက်တစ်ပုံ စမ်းကြည့်ပါ");
    }
  }

  return (
    <div>
      <span className={labelCls}>Payment screenshot ပုံ (မထည့်လည်းရ)</span>
      <input
        ref={cameraRef}
        type="file"
        accept="image/jpeg,image/png"
        capture="environment"
        className="hidden"
        aria-label={`Camera နဲ့ payment screenshot ရိုက်မယ်${ariaSuffix}`}
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <input
        ref={galleryRef}
        type="file"
        accept="image/jpeg,image/png"
        className="hidden"
        aria-label={`Gallery က payment screenshot ရွေးမယ်${ariaSuffix}`}
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {shownUrl ? (
        <div className="mt-1.5">
          <img
            src={shownUrl}
            alt="Payment screenshot"
            className="max-h-56 w-full rounded-xl border border-[var(--border)] object-contain"
          />
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => cameraRef.current?.click()}
              className="rounded-md bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
            >
              Camera နဲ့ ပြန်ရိုက်မယ်
            </button>
            <button
              type="button"
              onClick={() => galleryRef.current?.click()}
              className="rounded-md bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
            >
              ပြောင်းမယ်
            </button>
            <button
              type="button"
              onClick={onRemove}
              className="rounded-md px-3.5 py-2 text-sm font-bold text-[var(--danger)]"
            >
              ဖယ်မယ်
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-1.5 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => cameraRef.current?.click()}
            className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-5 text-[var(--dim)]"
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
              <circle cx="12" cy="13" r="3" />
            </svg>
            <span className="text-sm font-semibold">Camera နဲ့ ရိုက်မယ်</span>
            <span className="text-xs">Screenshot ကို တန်းရိုက်ပြီး တွဲမယ်</span>
          </button>
          <button
            type="button"
            onClick={() => galleryRef.current?.click()}
            className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-5 text-[var(--dim)]"
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="9" cy="9" r="2" />
              <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
            </svg>
            <span className="text-sm font-semibold">Gallery က ရွေးမယ်</span>
            <span className="text-xs">ရိုက်ပြီးသား screenshot ရွေးမယ်</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** One editable payment line inside PaymentFormModal. */
type PaymentLineState = {
  key: number;
  amount: number | "";
  method: string;
  paidAt: string;
  note: string;
  picked: PickedPaymentImage | null;
  imageRemoved: boolean;
};

/** Add / Edit payment form, shown as its own popup over the payments
 * view (the sample's second screenshot). Amount is prefilled by the
 * caller — the remaining due for an add, the payment's own amount for
 * an edit — and may not exceed `maxAmount`. Add mode (`allowMultiple`)
 * can carry several lines in one save (Pyae, 2026-12-10 — split
 * transfers: "+ လိုင်းထပ်ထည့်မယ်" adds a line, each line has its own
 * Method / Amount / Date / Note / Screenshot, the lines' total may not
 * exceed the remaining due, and one Save records them all — sell
 * voucher and purchase share this dialog). Edit stays single-line. */
export function PaymentFormModal({
  heading,
  header,
  initial,
  maxAmount,
  allowMultiple = false,
  error,
  pending,
  onSubmit,
  onClose,
}: {
  heading: string;
  header: ReactNode;
  initial: {
    amount: number;
    method: string;
    note: string;
    paidAt: string;
    /** Saved screenshot on an edit form (null on add / none attached). */
    imageUrl?: string | null;
  };
  maxAmount: number;
  /** Add mode: allow "+ လိုင်းထပ်ထည့်မယ်" extra payment lines. */
  allowMultiple?: boolean;
  error: string;
  pending: boolean;
  onSubmit: (v: PaymentFormValues) => void;
  onClose: () => void;
}) {
  const { visiblePaymentMethods, paymentLabel } = useLocations();
  const lineKeyRef = useRef(1);
  const [lines, setLines] = useState<PaymentLineState[]>(() => [
    {
      key: 0,
      amount: initial.amount || "",
      method: initial.method,
      paidAt: initial.paidAt,
      note: initial.note,
      picked: null,
      imageRemoved: false,
    },
  ]);
  const [localError, setLocalError] = useState("");
  const total = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const overDue = allowMultiple && total > maxAmount;
  // Revoke every line's screenshot preview URL on unmount.
  const linesRef = useRef(lines);
  linesRef.current = lines;
  useEffect(() => {
    return () => {
      for (const l of linesRef.current)
        if (l.picked) URL.revokeObjectURL(l.picked.previewUrl);
    };
  }, []);

  function updateLine(key: number, patch: Partial<PaymentLineState>) {
    setLines((prev) =>
      prev.map((l) => (l.key === key ? { ...l, ...patch } : l)),
    );
  }

  function addLine() {
    const last = lines[lines.length - 1];
    // Prefill the new line with whatever due is still unentered, so a
    // split adds up to the due without mental arithmetic.
    const remaining = maxAmount - total;
    setLines((prev) => [
      ...prev,
      {
        key: lineKeyRef.current++,
        amount: remaining > 0 ? remaining : "",
        method: visiblePaymentMethods[0]?.code ?? last?.method ?? "cash",
        paidAt: last?.paidAt || todayStr(),
        note: "",
        picked: null,
        imageRemoved: false,
      },
    ]);
    setLocalError("");
  }

  function removeLine(key: number) {
    const line = lines.find((l) => l.key === key);
    if (line?.picked) URL.revokeObjectURL(line.picked.previewUrl);
    setLines((prev) => prev.filter((l) => l.key !== key));
    setLocalError("");
  }

  // Picker = visible registry methods; an edit whose method was since
  // hidden keeps it as an extra option so saving doesn't force a change.
  function methodOptionsFor(method: string) {
    return visiblePaymentMethods.some((m) => m.code === method)
      ? visiblePaymentMethods
      : [
          ...visiblePaymentMethods,
          { code: method, label: paymentLabel(method), hidden: true },
        ];
  }

  function submit() {
    for (const [i, line] of lines.entries()) {
      const a = Number(line.amount);
      if (!a || a <= 0) {
        setLocalError(
          allowMultiple && lines.length > 1
            ? `လိုင်း ${i + 1} — ငွေ ပမာဏ ထည့်ပါ`
            : "ငွေ ပမာဏ ထည့်ပါ",
        );
        return;
      }
    }
    if (total > maxAmount) {
      setLocalError(
        allowMultiple && lines.length > 1
          ? `စုစုပေါင်း ${ks(total)} က ကျန်ငွေ ${ks(maxAmount)} ထက် များနေပါတယ် — လိုင်းတွေ ပြန်စစ်ပေးပါ`
          : `ငွေ ပမာဏ က ${ks(maxAmount)} ထက် များလို့ မရပါ`,
      );
      return;
    }
    const first = lines[0];
    if (!first) return;
    setLocalError("");
    onSubmit({
      amount: total,
      method: first.method,
      note: first.note.trim(),
      paidAt: first.paidAt,
      image: first.picked
        ? { dataBase64: first.picked.dataBase64, mimeType: first.picked.mimeType }
        : undefined,
      removeImage: first.imageRemoved && !first.picked,
      lines: allowMultiple
        ? lines.map((l) => ({
            amount: Number(l.amount),
            method: l.method,
            note: l.note.trim(),
            paidAt: l.paidAt,
            image: l.picked
              ? { dataBase64: l.picked.dataBase64, mimeType: l.picked.mimeType }
              : undefined,
          }))
        : undefined,
    });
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
          <div className="mt-3 space-y-3">
            {lines.map((line, i) => {
              const suffix = lines.length > 1 ? ` (လိုင်း ${i + 1})` : "";
              const fields = (
                <>
                  <label className={labelCls}>
                    Payment Method
                    <select
                      value={line.method}
                      onChange={(e) =>
                        updateLine(line.key, { method: e.target.value })
                      }
                      aria-label={`Payment method ရွေးရန်${suffix}`}
                      className={`mt-0.5 ${inputCls}`}
                    >
                      {methodOptionsFor(line.method).map((m) => (
                        <option key={m.code} value={m.code}>
                          {m.label}
                          {m.hidden ? " (ဖျောက်ထားတယ်)" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className={labelCls}>
                    Paid on (ပေးတဲ့ ရက်စွဲ)
                    <input
                      type="date"
                      value={line.paidAt}
                      onChange={(e) =>
                        updateLine(line.key, { paidAt: e.target.value })
                      }
                      aria-label={`ပေးတဲ့ ရက်စွဲ${suffix}`}
                      className={`mt-0.5 ${inputCls}`}
                    />
                  </label>
                  <label className={labelCls}>
                    Amount (Ks)
                    <input
                      {...FIELDS.addSalePayment.amount}
                      type="number"
                      inputMode="numeric"
                      value={line.amount}
                      onChange={(e) =>
                        updateLine(line.key, {
                          amount:
                            e.target.value === ""
                              ? ""
                              : Number(e.target.value),
                        })
                      }
                      aria-label={`ငွေ ပမာဏ${suffix}`}
                      className={`mt-0.5 text-right tabular-nums ${inputCls}`}
                    />
                  </label>
                  <label className={labelCls}>
                    Payment Note (မှတ်ချက်)
                    <input
                      {...FIELDS.addSalePayment.note}
                      value={line.note}
                      onChange={(e) =>
                        updateLine(line.key, { note: e.target.value })
                      }
                      aria-label={`Payment မှတ်ချက်${suffix}`}
                      className={`mt-0.5 ${inputCls}`}
                    />
                  </label>
                  <PaymentPhotoField
                    existingUrl={i === 0 ? (initial.imageUrl ?? null) : null}
                    picked={line.picked}
                    removed={line.imageRemoved}
                    ariaSuffix={suffix}
                    onPick={(img) => {
                      if (line.picked)
                        URL.revokeObjectURL(line.picked.previewUrl);
                      updateLine(line.key, {
                        picked: img,
                        imageRemoved: false,
                      });
                    }}
                    onRemove={() => {
                      if (line.picked)
                        URL.revokeObjectURL(line.picked.previewUrl);
                      updateLine(line.key, {
                        picked: null,
                        imageRemoved: true,
                      });
                    }}
                    onError={setLocalError}
                  />
                </>
              );
              return lines.length > 1 ? (
                <div
                  key={line.key}
                  className="space-y-2.5 rounded-xl border border-[var(--border)] p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold text-[var(--text)]">
                      လိုင်း {i + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeLine(line.key)}
                      aria-label={`လိုင်း ${i + 1} ဖယ်မယ်`}
                      className="rounded-md px-2.5 py-1 text-[13px] font-bold text-[var(--danger)]"
                    >
                      ဖယ်မယ်
                    </button>
                  </div>
                  {fields}
                </div>
              ) : (
                <div key={line.key} className="space-y-2.5">
                  {fields}
                </div>
              );
            })}
            {allowMultiple && lines.length < 10 && (
              <button
                type="button"
                onClick={addLine}
                className="w-full rounded-lg border border-dashed border-[var(--accent)] py-2 font-bold text-[var(--accent)]"
              >
                + လိုင်းထပ်ထည့်မယ်
              </button>
            )}
            {allowMultiple && (
              <div className="space-y-1 rounded-lg bg-[var(--surface-alt)] px-3 py-2.5 text-sm">
                <div className="flex justify-between">
                  <span className="text-[var(--dim)]">စုစုပေါင်း</span>
                  <span
                    className={`font-bold tabular-nums ${
                      overDue ? "text-[var(--danger)]" : "text-[var(--text)]"
                    }`}
                  >
                    {ks(total)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[var(--dim)]">ကျန်ငွေ (Due)</span>
                  <span className="font-bold tabular-nums text-[var(--text)]">
                    {ks(maxAmount)}
                  </span>
                </div>
                {overDue && (
                  <p
                    role="alert"
                    className="pt-0.5 text-[13px] font-semibold text-[var(--danger)]"
                  >
                    စုစုပေါင်း က ကျန်ငွေ ထက် များနေပါတယ် — လိုင်းတွေ
                    ပြန်စစ်ပေးပါ
                  </p>
                )}
              </div>
            )}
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
