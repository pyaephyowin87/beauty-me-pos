import { fmtDate, fmtDateTime, ks, num, type ApiTransfer } from "./lib";
import { useLocations } from "./locations";

export const TRANSFER_STATUS_LABELS: Record<string, string> = {
  pending: "Pending (ခွင့်ပြုစောင့်)",
  in_transit: "In Transit",
  completed: "Received",
};

/** Printable stock transfer document (A4-friendly) — the ONE sheet
 * printed once by the creator at create time; it travels with the
 * goods (Pyae, 2026-12-11), so it carries the creator + mover names
 * up front, and the approver / checker / receiver names fill in on
 * a later reprint. Rendered inside a modal; the print CSS in
 * theme.css isolates `.transfer-sheet` so only the document prints.
 * Ends with signature lines for the mover/giver (ရွှေ့သူ/ထုတ်ပေးသူ)
 * and the receiving checker (လက်ခံစစ်ဆေးသူ). */
export function TransferSheet({ transfer }: { transfer: ApiTransfer }) {
  const { settings, label } = useLocations();
  const t = transfer;
  return (
    <div className="transfer-sheet mx-auto w-full max-w-[720px] bg-white p-5 text-black sm:p-7">
      <div className="text-center">
        <p className="text-xl font-extrabold tracking-wide">
          {settings?.businessName ?? "Beauty & Me"}
        </p>
        <p className="text-xs">
          {settings?.businessAddress ?? "တိုက် 7 အခန်း 2, ယုဇနအိမ်ယာ, သံသုမာလမ်းမကြီး"} · ဖုန်း{" "}
          {settings?.businessPhone ?? "09765117366"}
        </p>
      </div>
      <div className="my-3 border-t-2 border-black" />
      <p className="text-center text-lg font-extrabold">Stock Transfer / ပစ္စည်းရွှေ့ပြောင်းစာရွက်</p>

      <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
        <p>
          <span className="text-black/60">Reference No:</span>{" "}
          <span className="font-bold">{t.referenceNo || "—"}</span>
        </p>
        <p>
          <span className="text-black/60">ရက်စွဲ (Date):</span> {fmtDateTime(t.createdAt)}
        </p>
        <p>
          <span className="text-black/60">From:</span>{" "}
          <span className="font-bold">{label(t.fromLocation)}</span>
        </p>
        <p>
          <span className="text-black/60">To:</span>{" "}
          <span className="font-bold">{label(t.toLocation)}</span>
        </p>
        <p>
          <span className="text-black/60">Status:</span>{" "}
          <span className="font-bold">{TRANSFER_STATUS_LABELS[t.status] ?? t.status}</span>
        </p>
        <p>
          <span className="text-black/60">Create လုပ်သူ:</span>{" "}
          <span className="font-bold">{t.createdBy || "—"}</span>
        </p>
        <p>
          <span className="text-black/60">ရွှေ့သူ/ထုတ်ပေးသူ:</span>{" "}
          <span className="font-bold">{t.moverName || t.sentBy || "—"}</span>
          {t.sentAt ? ` · ပို့ပြီး ${fmtDateTime(t.sentAt)}` : ""}
        </p>
        {t.approvedBy && (
          <p>
            <span className="text-black/60">Approve လုပ်သူ:</span> {t.approvedBy}
            {t.approvedAt ? ` · ${fmtDateTime(t.approvedAt)}` : ""}
          </p>
        )}
        {t.checkerName && (
          <p>
            <span className="text-black/60">လက်ခံစစ်ဆေးသူ:</span> {t.checkerName}
          </p>
        )}
        {t.receivedBy && (
          <p>
            <span className="text-black/60">Received နှိပ်သူ:</span> {t.receivedBy}
            {t.receivedAt ? ` · ${fmtDateTime(t.receivedAt)}` : ""}
          </p>
        )}
      </div>

      <table className="mt-4 w-full border-collapse text-sm">
        <thead>
          <tr className="border-y border-black text-left">
            <th className="py-1.5 pr-2 font-bold">ပစ္စည်း (Product)</th>
            <th className="py-1.5 pr-2 font-bold">Batch / Expiry</th>
            <th className="py-1.5 text-right font-bold">အရေအတွက်</th>
          </tr>
        </thead>
        <tbody>
          {t.items.map((it, i) => (
            <tr key={i} className="border-b border-black/20 align-top">
              <td className="py-1.5 pr-2 font-medium">
                {it.productName}
                {it.optionName ? ` (${it.optionName})` : ""}
              </td>
              <td className="py-1.5 pr-2">
                {it.batches.length === 0
                  ? "—"
                  : it.batches.map((b, bi) => {
                      const received =
                        b.receivedQty ?? (t.status === "completed" ? b.qty : null);
                      return (
                        <span key={bi} className="block">
                          {b.expiryDate ? `Exp ${fmtDate(b.expiryDate)}` : "Expiry မရှိ"} · ပို့{" "}
                          {num(b.qty)} ခု
                          {received !== null &&
                            ` · ရောက် ${num(received)} ခု${received < b.qty ? ` (လျော့ ${num(b.qty - received)})` : ""}`}
                        </span>
                      );
                    })}
              </td>
              <td className="py-1.5 text-right font-bold tabular-nums">{num(it.qty)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-3 space-y-1 text-sm">
        <div className="flex justify-between">
          <span>စုစုပေါင်း အရေအတွက် (Total Qty)</span>
          <span className="font-bold tabular-nums">{num(t.totalQty)} ခု</span>
        </div>
        <div className="flex justify-between">
          <span>Shipping Charges (ပို့ခ)</span>
          <span className="font-bold tabular-nums">
            {t.shippingCharges > 0 ? ks(t.shippingCharges) : "—"}
            {t.shippingCharges > 0 &&
              (t.shippingPaidBy === "company" ? " (Company ပေး)" : " (Company မပေး)")}
          </span>
        </div>
        {t.perKgCost !== null && (
          <div className="flex justify-between">
            <span>ပို့ခ ခွဲဝေမှု (kg အလိုက် အရင်းထဲ)</span>
            <span className="font-bold tabular-nums">
              စုစုပေါင်း {t.totalWeightKg.toLocaleString("en-US", { maximumFractionDigits: 3 })} kg
              {" · "}1 kg ={" "}
              {t.perKgCost.toLocaleString("en-US", { maximumFractionDigits: 2 })} Ks
            </span>
          </div>
        )}
        {t.note && (
          <p>
            <span className="text-black/60">မှတ်ချက် (Notes):</span> {t.note}
          </p>
        )}
      </div>

      {/* Signature lines — giver hands over, receiver accepts. The step
          log names are prefilled when the steps already happened. */}
      <div className="mt-14 grid grid-cols-2 gap-10 text-sm">
        <div>
          <div className="border-b border-black" />
          <p className="mt-2 font-bold">ရွှေ့သူ/ထုတ်ပေးသူ (Given by){(t.moverName || t.sentBy) ? ` — ${t.moverName || t.sentBy}` : ""}</p>
          <p className="mt-6 text-black/60">
            ရက်စွဲ: {t.sentAt ? fmtDateTime(t.sentAt) : "……………………"}
          </p>
        </div>
        <div>
          <div className="border-b border-black" />
          <p className="mt-2 font-bold">
            လက်ခံစစ်ဆေးသူ (Checked by){t.checkerName ? ` — ${t.checkerName}` : ""}
          </p>
          <p className="mt-6 text-black/60">
            ရက်စွဲ: {t.receivedAt ? fmtDateTime(t.receivedAt) : "……………………"}
          </p>
        </div>
      </div>
    </div>
  );
}

export function TransferPrintModal({
  transfer,
  onClose,
}: {
  transfer: ApiTransfer;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-bold text-[var(--text)]">
              Transfer စာရွက် {transfer.referenceNo}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="ပိတ်မယ်"
              className="rounded-full bg-[var(--surface-alt)] px-4 py-1 text-sm font-semibold text-[var(--text)]"
            >
              ပိတ်မယ်
            </button>
          </div>
          <div className="rounded-lg bg-white p-1">
            <TransferSheet transfer={transfer} />
          </div>
        </div>
        <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={() => window.print()}
            className="w-full rounded-lg bg-[var(--accent)] py-3 text-base font-bold text-[var(--accent-ink)]"
          >
            🖨 Print ထုတ်မယ်
          </button>
          <p className="mt-2 text-center text-xs text-[var(--dim)]">
            Printer မချိတ်ရသေးရင် browser ရဲ့ print / PDF အနေနဲ့ သိမ်းလို့ရပါတယ်
          </p>
        </div>
      </div>
    </div>
  );
}
