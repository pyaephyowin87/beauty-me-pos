import { useEffect, useRef, useState, type ReactNode } from "react";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { fmtDateIso, ks, todayStr } from "./lib";
import { useLocations } from "./locations";
import { api } from "./api";
import { useAuth } from "./auth";
import { DataTable, Td, Th } from "./DataTable";

// The purchase-payment and sale-payment actions share identical field
// limits (amount 1..1,000,000,000, note ≤500), so the shared form
// spreads one action's fields — the server enforces the same limits
// on both. There is no "By" field: the activity log stamps the
// logged-in account's name server-side (Pyae, 2026-12-11).
const FIELDS = actionFields<typeof Actions>();

/** AI payment-check record stored on a sale payment (Banking,
 * 2026-12-12): what the AI extracted from the screenshot +
 * statement photos, the problems found, and who/when checked. */
export type AiCheckRecord = {
  extracted: {
    screenshot: {
      amount: number | null;
      dateTime: string;
      receiverName: string;
      receiverAccount: string;
      senderName: string;
      txnRef: string;
    };
    statement: {
      amount: number | null;
      date: string;
      reference: string;
      description: string;
    };
    warnings: string[];
  };
  problems: { code: string; message: string }[];
  model: string;
  checkedBy: string;
  checkedAt: string;
};

/** The AI check payload sent back with a sale payment save. */
export type AiCheckPayload = {
  extracted: AiCheckRecord["extracted"];
  verdict: "match" | "mismatch" | "duplicate";
  problems: { code: string; message: string }[];
  model: string;
  override: boolean;
};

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
  /** Bank statement line photo URL (sale Banking payments). */
  statementImageUrl?: string | null;
  /** AI verdict: "" / undefined = not checked, else match /
   * mismatch / duplicate. */
  aiCheckStatus?: string;
  aiCheck?: AiCheckRecord | null;
  /** Who saved past a red AI result ("" when none). */
  aiOverrideBy?: string;
};

/** A freshly picked payment screenshot, ready to send with the form. */
export type PickedPaymentImage = {
  dataBase64: string;
  mimeType: string;
  previewUrl: string;
  /** SHA-256 hex of the original file — duplicate detection. */
  hash?: string;
};

/** One line of a multi-line Add payment (split transfer entered in one
 * dialog save — Pyae, 2026-12-10). */
export type PaymentLineValues = {
  amount: number;
  method: string;
  note: string;
  paidAt: string;
  image?: { dataBase64: string; mimeType: string };
  statementImage?: { dataBase64: string; mimeType: string };
  aiCheck?: AiCheckPayload;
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
  /** New bank statement photo (sale Banking payments). */
  statementImage?: { dataBase64: string; mimeType: string };
  removeStatementImage: boolean;
  aiCheck?: AiCheckPayload;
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
  const [viewPhoto, setViewPhoto] = useState<{
    url: string;
    title: string;
  } | null>(null);
  if (payments.length === 0)
    return (
      <p className="py-4 text-center text-sm text-[var(--dim)]">
        Payment မှတ်တမ်း မရှိသေးပါ
      </p>
    );
  return (
    <>
    <DataTable ariaLabel="Payment မှတ်တမ်း" minWidth={900}>
      <thead>
        <tr>
          <Th>Date</Th>
          <Th>Reference No</Th>
          <Th>Method</Th>
          <Th>Screenshot</Th>
          <Th>Statement</Th>
          <Th>AI စစ်ချက်</Th>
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
                onClick={() =>
                  setViewPhoto({
                    url: p.imageUrl as string,
                    title: "Customer screenshot",
                  })
                }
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
          <Td>
            {p.statementImageUrl ? (
              <button
                type="button"
                onClick={() =>
                  setViewPhoto({
                    url: p.statementImageUrl as string,
                    title: "Bank statement",
                  })
                }
                aria-label={`${p.referenceNo || "Payment"} bank statement ကြည့်မယ်`}
                className="block"
              >
                <img
                  src={p.statementImageUrl}
                  alt="Bank statement"
                  className="h-11 w-11 rounded-md border border-[var(--border)] object-cover"
                />
              </button>
            ) : (
              <span className="text-[var(--dim)]">—</span>
            )}
          </Td>
          <Td className="min-w-44">
            {p.aiCheckStatus ? (
              <span className="block">
                <span
                  className={`inline-block rounded px-2 py-0.5 text-[11px] font-bold ${
                    p.aiCheckStatus === "match"
                      ? "bg-[var(--ok-bg)] text-[var(--ok)]"
                      : "bg-[var(--danger-bg)] text-[var(--danger)]"
                  }`}
                >
                  {p.aiCheckStatus === "match"
                    ? "✅ AI ကိုက်တယ်"
                    : p.aiCheckStatus === "duplicate"
                      ? "❌ AI သုံးပြီးသား"
                      : "❌ AI မကိုက်"}
                </span>
                {p.aiCheck && (
                  <span className="mt-1 block text-xs leading-relaxed text-[var(--dim)]">
                    Screenshot{" "}
                    {p.aiCheck.extracted.screenshot.amount !== null
                      ? ks(p.aiCheck.extracted.screenshot.amount)
                      : "—"}
                    {p.aiCheck.extracted.screenshot.receiverName
                      ? ` · ${p.aiCheck.extracted.screenshot.receiverName}`
                      : ""}
                    {" · "}Statement{" "}
                    {p.aiCheck.extracted.statement.amount !== null
                      ? ks(p.aiCheck.extracted.statement.amount)
                      : "—"}
                    {p.aiCheck.checkedBy
                      ? ` · စစ်သူ ${p.aiCheck.checkedBy}`
                      : ""}
                  </span>
                )}
                {p.aiCheck?.problems.map((pr, i) => (
                  <span
                    key={i}
                    className="mt-0.5 block text-xs font-semibold leading-relaxed text-[var(--danger)]"
                  >
                    {pr.message}
                  </span>
                ))}
                {p.aiOverrideBy && (
                  <span className="mt-0.5 block text-xs font-bold text-[var(--warn)]">
                    ဒါပေမယ့် Paid လုပ်သူ: {p.aiOverrideBy}
                  </span>
                )}
              </span>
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
            <h3 className="text-base font-bold text-[var(--text)]">{viewPhoto.title}</h3>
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
            src={viewPhoto.url}
            alt={viewPhoto.title}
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
  title = "Payment screenshot ပုံ (မထည့်လည်းရ)",
  kindLabel = "payment screenshot",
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
  /** Field heading — the statement slot names itself differently. */
  title?: string;
  /** Short name used in aria-labels / alt text. */
  kindLabel?: string;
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
      // SHA-256 of the original file for duplicate detection (the
      // server stores the same hash from the saved bytes).
      let hash: string | undefined;
      try {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          await file.arrayBuffer(),
        );
        hash = [...new Uint8Array(digest)]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      } catch {
        hash = undefined;
      }
      onPick({
        dataBase64,
        mimeType,
        previewUrl: URL.createObjectURL(file),
        hash,
      });
      onError("");
    } catch {
      onError("ပုံ ဖတ်လို့ မရပါ — နောက်တစ်ပုံ စမ်းကြည့်ပါ");
    }
  }

  return (
    <div>
      <span className={labelCls}>{title}</span>
      <input
        ref={cameraRef}
        type="file"
        accept="image/jpeg,image/png"
        capture="environment"
        className="hidden"
        aria-label={`Camera နဲ့ ${kindLabel} ရိုက်မယ်${ariaSuffix}`}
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
        aria-label={`Gallery က ${kindLabel} ရွေးမယ်${ariaSuffix}`}
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {shownUrl ? (
        <div className="mt-1.5">
          <img
            src={shownUrl}
            alt={kindLabel}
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

/** Downscale an evidence photo for the AI check only (same recipe
 * as the HRM attendance read: long edge ≤2400px, JPEG q0.88 — the
 * attached evidence keeps the original bytes). Failure returns
 * null and the caller sends the original; the server guard
 * backstops the Anthropic per-image cap. */
async function downscaleForAi(
  img: PickedPaymentImage,
): Promise<{ dataBase64: string; mimeType: string } | null> {
  try {
    const binary = atob(img.dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: img.mimeType });
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const cx = canvas.getContext("2d");
    if (!cx) return null;
    cx.fillStyle = "#ffffff";
    cx.fillRect(0, 0, w, h);
    cx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const out = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.88),
    );
    if (!out) return null;
    const { dataBase64 } = await fileToBase64(
      new File([out], "ai-check.jpg", { type: "image/jpeg" }),
    );
    return { dataBase64, mimeType: "image/jpeg" };
  } catch {
    return null;
  }
}

/** One line's AI check state. `key` fingerprints the exact inputs
 * checked (both image hashes + amount + method) — changing any of
 * them makes the result stale and re-runs / hides it. */
type AiLineState = {
  key: string;
  status: "checking" | "done" | "failed";
  note: string;
  result: {
    extracted: AiCheckRecord["extracted"];
    verdict: "match" | "mismatch" | "duplicate";
    problems: { code: string; message: string }[];
    model: string;
  } | null;
};

function aiKeyFor(line: {
  amount: number | "";
  method: string;
  picked: PickedPaymentImage | null;
  statementPicked: PickedPaymentImage | null;
}): string {
  return [
    line.picked?.hash ?? line.picked?.previewUrl ?? "",
    line.statementPicked?.hash ?? line.statementPicked?.previewUrl ?? "",
    String(Number(line.amount) || 0),
    line.method,
  ].join("|");
}

/** The preview's result panel: green all-match, red mismatch
 * (every problem listed), red duplicate — plus what the AI read
 * from both photos so Account can eyeball it. A failed / disabled
 * check shows the amber manual-proceed note instead. */
function AiResultPanel({ ai }: { ai: AiLineState }) {
  if (ai.status === "checking")
    return (
      <p className="rounded-xl bg-[var(--surface-alt)] px-3 py-2.5 text-sm font-semibold text-[var(--dim)]">
        🤖 AI စစ်နေပါတယ်… (screenshot + statement တိုက်စစ်နေတယ်)
      </p>
    );
  if (ai.status === "failed" || !ai.result)
    return (
      <p
        role="alert"
        className="rounded-xl bg-[var(--warn-bg)] px-3 py-2.5 text-sm font-semibold text-[var(--warn)]"
      >
        {ai.note}
      </p>
    );
  const { extracted, verdict, problems } = ai.result;
  const scr = extracted.screenshot;
  const stmt = extracted.statement;
  const green = verdict === "match";
  return (
    <div
      role="alert"
      className={`rounded-xl border px-3 py-2.5 ${
        green
          ? "border-[var(--ok)] bg-[var(--ok-bg)]"
          : "border-[var(--danger)] bg-[var(--danger-bg)]"
      }`}
    >
      <p
        className={`text-base font-extrabold ${
          green ? "text-[var(--ok)]" : "text-[var(--danger)]"
        }`}
      >
        {green
          ? "✅ ကိုက်တယ် — Paid လုပ်လို့ရပြီ"
          : verdict === "duplicate"
            ? "❌ ဒီပုံ / ဒီစာကြောင်း သုံးပြီးသား"
            : "❌ မကိုက်ပါ"}
      </p>
      {problems.length > 0 && (
        <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-sm font-semibold text-[var(--danger)]">
          {problems.map((pr, i) => (
            <li key={i}>{pr.message}</li>
          ))}
        </ul>
      )}
      <div className="mt-2 space-y-0.5 text-[13px] leading-relaxed text-[var(--text)]">
        <p>
          <span className="font-semibold text-[var(--dim)]">Screenshot:</span>{" "}
          {scr.amount !== null ? ks(scr.amount) : "ပမာဏ မဖတ်ရ"}
          {scr.dateTime ? ` · ${scr.dateTime}` : ""}
          {scr.receiverName ? ` · လက်ခံသူ ${scr.receiverName}` : ""}
          {scr.senderName ? ` · လွှဲသူ ${scr.senderName}` : ""}
          {scr.txnRef ? ` · Ref ${scr.txnRef}` : ""}
        </p>
        <p>
          <span className="font-semibold text-[var(--dim)]">Statement:</span>{" "}
          {stmt.amount !== null ? ks(stmt.amount) : "ပမာဏ မဖတ်ရ"}
          {stmt.date ? ` · ${stmt.date}` : ""}
          {stmt.reference ? ` · Ref ${stmt.reference}` : ""}
          {stmt.description ? ` · ${stmt.description}` : ""}
        </p>
        {extracted.warnings.map((w, i) => (
          <p key={i} className="font-semibold text-[var(--warn)]">
            ⚠ {w}
          </p>
        ))}
      </div>
      {!green && (
        <p className="mt-1.5 text-[13px] font-semibold text-[var(--dim)]">
          မကိုက်ပေမယ့် Paid လုပ်လို့တော့ ရတယ် — ဒီသတိပေးချက်က
          မှတ်တမ်းထဲ ကျန်ခဲ့မယ်။
        </p>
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
  statementPicked: PickedPaymentImage | null;
  statementRemoved: boolean;
  ai: AiLineState | null;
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
  saleAiCheck,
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
    /** Saved bank statement photo on an edit form. */
    statementImageUrl?: string | null;
  };
  maxAmount: number;
  /** Add mode: allow "+ လိုင်းထပ်ထည့်မယ်" extra payment lines. */
  allowMultiple?: boolean;
  /** Sale-voucher payments only: non-cash lines get the bank
   * statement evidence slot + AI cross-check (2026-12-12).
   * Purchase payments pass nothing and stay exactly as before;
   * cash lines never show it either. */
  saleAiCheck?: { saleId: number };
  error: string;
  pending: boolean;
  onSubmit: (v: PaymentFormValues) => void;
  onClose: () => void;
}) {
  const { visiblePaymentMethods, paymentLabel, settings } = useLocations();
  const { viewerAuth } = useAuth();
  const aiSettings = settings?.aiPaymentCheck;
  const aiUsable =
    !!saleAiCheck && !!aiSettings?.enabled && !!aiSettings?.canUse;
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
      statementPicked: null,
      statementRemoved: false,
      ai: null,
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
      for (const l of linesRef.current) {
        if (l.picked) URL.revokeObjectURL(l.picked.previewUrl);
        if (l.statementPicked)
          URL.revokeObjectURL(l.statementPicked.previewUrl);
      }
    };
  }, []);

  function updateLine(key: number, patch: Partial<PaymentLineState>) {
    setLines((prev) =>
      prev.map((l) => (l.key === key ? { ...l, ...patch } : l)),
    );
  }

  /** Run the AI cross-check for one Banking line (both evidence
   * photos freshly picked). Failure of any kind lands as the
   * amber manual-proceed panel — saving is never blocked by AI. */
  async function checkLine(line: PaymentLineState) {
    if (!saleAiCheck || !line.picked || !line.statementPicked) return;
    const key = aiKeyFor(line);
    const amount = Number(line.amount) || 0;
    if (amount <= 0) return;
    updateLine(line.key, {
      ai: { key, status: "checking", note: "", result: null },
    });
    const apply = (ai: AiLineState) =>
      setLines((prev) =>
        prev.map((l) =>
          l.key === line.key && l.ai?.key === key ? { ...l, ai } : l,
        ),
      );
    try {
      const [scrAi, stmtAi] = await Promise.all([
        downscaleForAi(line.picked),
        downscaleForAi(line.statementPicked),
      ]);
      const r = await api.checkSalePaymentAi({
        saleId: saleAiCheck.saleId,
        amount,
        method: line.method,
        screenshot: scrAi ?? {
          dataBase64: line.picked.dataBase64,
          mimeType: line.picked.mimeType,
        },
        statement: stmtAi ?? {
          dataBase64: line.statementPicked.dataBase64,
          mimeType: line.statementPicked.mimeType,
        },
        screenshotHash: line.picked.hash,
        statementHash: line.statementPicked.hash,
        viewerAuth,
      });
      if (r.status === "ok" && r.result)
        apply({ key, status: "done", note: r.note, result: r.result });
      else apply({ key, status: "failed", note: r.note, result: null });
    } catch (e) {
      apply({
        key,
        status: "failed",
        note: `${e instanceof Error ? e.message : "AI စစ်လို့ မရပါ"} — ပုံတွေကို ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။`,
        result: null,
      });
    }
  }

  // Auto-check: the moment both evidence photos are attached on a
  // Banking line (or amount/method changes after a check), AI runs
  // by itself — the preview flow. The manual button re-runs it.
  const linesSignature = lines
    .map((l) => `${l.key}:${aiKeyFor(l)}:${l.ai?.key ?? ""}:${l.ai?.status ?? ""}`)
    .join(";");
  useEffect(() => {
    if (!aiUsable) return;
    for (const line of linesRef.current) {
      if (line.method === "cash") continue;
      if (!line.picked || !line.statementPicked) continue;
      if ((Number(line.amount) || 0) <= 0) continue;
      const key = aiKeyFor(line);
      if (line.ai && line.ai.key === key) continue;
      void checkLine(line);
    }
    // linesSignature captures every input a check depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linesSignature, aiUsable]);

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
        statementPicked: null,
        statementRemoved: false,
        ai: null,
      },
    ]);
    setLocalError("");
  }

  function removeLine(key: number) {
    const line = lines.find((l) => l.key === key);
    if (line?.picked) URL.revokeObjectURL(line.picked.previewUrl);
    if (line?.statementPicked)
      URL.revokeObjectURL(line.statementPicked.previewUrl);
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
    // The AI record only travels when it still describes the exact
    // inputs being saved (same photos / amount / method).
    const aiPayload = (l: PaymentLineState): AiCheckPayload | undefined =>
      l.ai?.status === "done" && l.ai.result && l.ai.key === aiKeyFor(l)
        ? {
            extracted: l.ai.result.extracted,
            verdict: l.ai.result.verdict,
            problems: l.ai.result.problems,
            model: l.ai.result.model,
            override: l.ai.result.verdict !== "match",
          }
        : undefined;
    onSubmit({
      amount: total,
      method: first.method,
      note: first.note.trim(),
      paidAt: first.paidAt,
      image: first.picked
        ? { dataBase64: first.picked.dataBase64, mimeType: first.picked.mimeType }
        : undefined,
      removeImage: first.imageRemoved && !first.picked,
      statementImage: first.statementPicked
        ? {
            dataBase64: first.statementPicked.dataBase64,
            mimeType: first.statementPicked.mimeType,
          }
        : undefined,
      removeStatementImage:
        first.statementRemoved && !first.statementPicked,
      aiCheck: aiPayload(first),
      lines: allowMultiple
        ? lines.map((l) => ({
            amount: Number(l.amount),
            method: l.method,
            note: l.note.trim(),
            paidAt: l.paidAt,
            image: l.picked
              ? { dataBase64: l.picked.dataBase64, mimeType: l.picked.mimeType }
              : undefined,
            statementImage: l.statementPicked
              ? {
                  dataBase64: l.statementPicked.dataBase64,
                  mimeType: l.statementPicked.mimeType,
                }
              : undefined,
            aiCheck: aiPayload(l),
          }))
        : undefined,
    });
  }

  // Preview save states: a red AI verdict greys the button into
  // "ဒါပေမယ့် Paid လုပ်မယ်" (still tappable — Account decides,
  // the override is recorded); while a check runs, Save waits.
  const aiChecking = lines.some((l) => l.ai?.status === "checking");
  const aiRed = lines.some(
    (l) =>
      l.ai?.status === "done" &&
      l.ai.result &&
      l.ai.result.verdict !== "match" &&
      l.ai.key === aiKeyFor(l),
  );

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
                    title={
                      saleAiCheck && line.method !== "cash"
                        ? "1) Customer screenshot ပုံ (ငွေလွှဲ screenshot)"
                        : undefined
                    }
                    kindLabel={
                      saleAiCheck && line.method !== "cash"
                        ? "customer screenshot"
                        : undefined
                    }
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
                  {saleAiCheck && line.method !== "cash" && (
                    <>
                      <PaymentPhotoField
                        existingUrl={
                          i === 0 ? (initial.statementImageUrl ?? null) : null
                        }
                        picked={line.statementPicked}
                        removed={line.statementRemoved}
                        ariaSuffix={suffix}
                        title="2) Bank statement ပုံ (ငွေဝင်တဲ့ စာကြောင်း)"
                        kindLabel="bank statement"
                        onPick={(img) => {
                          if (line.statementPicked)
                            URL.revokeObjectURL(
                              line.statementPicked.previewUrl,
                            );
                          updateLine(line.key, {
                            statementPicked: img,
                            statementRemoved: false,
                          });
                        }}
                        onRemove={() => {
                          if (line.statementPicked)
                            URL.revokeObjectURL(
                              line.statementPicked.previewUrl,
                            );
                          updateLine(line.key, {
                            statementPicked: null,
                            statementRemoved: true,
                          });
                        }}
                        onError={setLocalError}
                      />
                      {!aiSettings?.enabled ? (
                        <p className="rounded-xl bg-[var(--surface-alt)] px-3 py-2.5 text-[13px] font-semibold text-[var(--dim)]">
                          AI payment စစ်တာ ပိတ်ထားပါတယ် (Settings → AI
                          Payment Check) — ပုံ ၂ ပုံကို ကိုယ်တိုင် တိုက်စစ်ပြီး
                          Save လုပ်ပါ။
                        </p>
                      ) : !aiSettings.canUse ? (
                        <p className="rounded-xl bg-[var(--surface-alt)] px-3 py-2.5 text-[13px] font-semibold text-[var(--dim)]">
                          AI နဲ့ တိုက်စစ်ခွင့် မရှိပါ (payments.ai_check
                          permission လိုပါတယ်) — ပုံ ၂ ပုံကို ကိုယ်တိုင်
                          တိုက်စစ်ပြီး Save လုပ်ပါ။
                        </p>
                      ) : (
                        <>
                          {line.picked && line.statementPicked ? (
                            <button
                              type="button"
                              onClick={() => void checkLine(line)}
                              disabled={line.ai?.status === "checking"}
                              aria-label={`AI နဲ့ တိုက်စစ်မယ်${suffix}`}
                              className="w-full rounded-lg border border-[var(--accent)] py-2 font-bold text-[var(--accent)] disabled:opacity-50"
                            >
                              {line.ai?.status === "checking"
                                ? "🤖 AI စစ်နေပါတယ်…"
                                : line.ai?.status === "done"
                                  ? "🤖 AI ပြန်စစ်မယ်"
                                  : "🤖 AI နဲ့ တိုက်စစ်မယ်"}
                            </button>
                          ) : (
                            <p className="text-[13px] font-semibold text-[var(--dim)]">
                              ပုံ ၂ ပုံလုံး attach လိုက်ရင် AI က
                              အလိုအလျောက် တိုက်စစ်ပေးမယ် (ပမာဏ ·
                              လက်ခံသူ · statement · သုံးပြီးသား ဟုတ်/မဟုတ်)။
                              {!aiSettings.keyConfigured &&
                                " API key မထည့်ရသေးလို့ အခုတော့ AI မစစ်နိုင်သေးပါ — ကိုယ်တိုင် စစ်ပါ။"}
                            </p>
                          )}
                          {line.ai && line.ai.key === aiKeyFor(line) && (
                            <AiResultPanel ai={line.ai} />
                          )}
                        </>
                      )}
                    </>
                  )}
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
            disabled={pending || aiChecking}
            className={`flex-1 rounded-lg py-2.5 font-bold disabled:opacity-50 ${
              aiRed
                ? "bg-[var(--surface-alt)] text-[var(--dim)]"
                : "bg-[var(--accent)] text-[var(--accent-ink)]"
            }`}
          >
            {pending
              ? "သိမ်းနေပါတယ်…"
              : aiChecking
                ? "AI စစ်နေပါတယ်…"
                : aiRed
                  ? "ဒါပေမယ့် Paid လုပ်မယ်"
                  : "Save"}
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
