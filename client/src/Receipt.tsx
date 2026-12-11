import { useQuery } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { fmtDateTime, ks, num } from "./lib";
import {
  DEFAULT_RETAIL_REMARK,
  DEFAULT_WHOLESALE_REMARK,
  useLocations,
} from "./locations";
import { sourceLabel } from "./SourceFields";

/** Percent display back-computed from a Ks amount: whole numbers
 * without a decimal, otherwise one decimal (12.5%). Only legacy
 * vouchers (sold before the discount type was stored) still use
 * this, on the surfaces that always showed it (A5 / invoice). */
export function pctText(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return "0%";
  const pct = (part / whole) * 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
}

/** How a discount was entered, as stored on the voucher / line
 * (Pyae, 2026-12-09): "percent" (value = entered %), "fixed"
 * (value = Ks), or "" = sold before the type was stored. */
export type DiscountType = "" | "fixed" | "percent";

/** The % label a discount prints with, or null for none: a percent
 * discount shows the ENTERED % ("Discount 10% −6,700 Ks"), a fixed
 * discount never shows a % ("Discount −5,000 Ks"), and a legacy
 * discount (type "") keeps its old display — the back-computed %
 * only where `legacyDerived` says that surface always showed one
 * (A5 voucher / invoice sheet), nowhere else. */
export function discountPctLabel(
  type: string,
  value: number,
  amountKs: number,
  grossKs: number,
  legacyDerived: boolean,
): string | null {
  if (amountKs <= 0) return null;
  if (type === "percent" && value > 0)
    return `${parseFloat(value.toFixed(2))}%`;
  if (type === "" && legacyDerived) return pctText(amountKs, grossKs);
  return null;
}

/** The sale-time info a printed voucher / invoice / packing slip can
 * carry (Pyae, 2026-12-09): everything entered when the voucher was
 * cut. Each line prints ONLY when it was filled in, so a plain counter
 * sale stays as clean as before — Counter source, COLLECTION shipping
 * status and the shared Walk-In phone never print. */
export interface VoucherPrintInfo {
  customerName: string;
  customerPhone: string;
  customerSecondPhone: string;
  customerAddress: string;
  customerBusinessName: string;
  customerFacebookName: string;
  sourceChannel: string;
  sourcePage: string;
  // Website order no. (Phase 3 vouchers) — prints under Source.
  websiteOrderNo?: string;
  sellNote: string;
  staffNote: string;
  // Customer note (website vouchers): the customer's own note,
  // prints in the info block only when filled.
  customerNote?: string;
  shippingDetails: string;
  shippingStatus: string;
  addedBy: string;
}

export function VoucherInfoLines({
  info,
  className = "text-xs",
}: {
  info: VoucherPrintInfo;
  className?: string;
}) {
  const walkIn = ["walk-in", "walk in", "walk-in customer", "walk-in,"].includes(
    info.customerName.trim().toLowerCase(),
  );
  const phones = walkIn
    ? []
    : [info.customerPhone, info.customerSecondPhone]
        .map((p) => p.trim())
        .filter((p) => p && p !== "09000001111");
  const shipping = info.shippingDetails.trim();
  const showShippingStatus =
    (shipping !== "" && shipping.toUpperCase() !== "COLLECTION") ||
    info.shippingStatus === "delivered";
  const lines: [string, string][] = [];
  if (phones.length > 0) lines.push(["Phone", phones.join(" / ")]);
  if (info.customerFacebookName.trim())
    lines.push(["ACN", info.customerFacebookName.trim()]);
  if (!walkIn && info.customerBusinessName.trim())
    lines.push(["Business", info.customerBusinessName.trim()]);
  if (!walkIn && info.customerAddress.trim())
    lines.push(["Address", info.customerAddress.trim()]);
  if (info.sourceChannel === "website" || info.sourceChannel === "messenger")
    lines.push(["Source", sourceLabel(info.sourceChannel, info.sourcePage)]);
  if (info.websiteOrderNo?.trim())
    lines.push(["Website order", info.websiteOrderNo.trim()]);
  if (info.customerNote?.trim())
    lines.push(["Customer note", info.customerNote.trim()]);
  if (info.sellNote.trim()) lines.push(["Sell note", info.sellNote.trim()]);
  if (info.staffNote.trim()) lines.push(["Staff note", info.staffNote.trim()]);
  if (showShippingStatus)
    lines.push([
      "Shipping status",
      info.shippingStatus === "delivered"
        ? "Delivered"
        : info.shippingStatus === "delivering"
          ? "Delivering (ပို့နေပြီ)"
          : "Ordered",
    ]);
  // Sales Person (Pyae, 2026-12-10): who cut the voucher, stamped
  // from the login name at sale time — prints on Retail + Wholesale.
  if (info.addedBy.trim()) lines.push(["Sales Person", info.addedBy.trim()]);
  return (
    <>
      {lines.map(([label, value]) => (
        <p key={label} className={`${className} break-words whitespace-pre-wrap`}>
          <span className="font-semibold">{label}:</span> {value}
        </p>
      ))}
    </>
  );
}

type SaleData = ApiResponse<typeof api, "getSale">["sale"];

/** The A5 wholesale voucher sheet (148mm wide on screen; the print
 * CSS in theme.css puts it on an A5 page). Carries everything the
 * thermal voucher carries — customer phone / address / ACN, Source,
 * Sell note / Staff note, Shipping status, Sales Person, Due — laid out
 * as a proper invoice table. Discounts print per their stored type:
 * percent shows the entered %, fixed shows no % (legacy vouchers
 * keep the back-computed % they always showed here). */
function A5VoucherSheet({ sale: s }: { sale: SaleData }) {
  const { settings, label, paymentLabel } = useLocations();
  return (
    <div className="receipt-sheet paper-a5 mx-auto w-full max-w-[560px] bg-white p-5 text-black shadow-none sm:p-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          {settings?.logoUrl && (
            <img
              src={settings.logoUrl}
              alt=""
              className="mb-1 max-h-14 object-contain"
            />
          )}
          <p className="text-2xl font-extrabold tracking-wide">
            {settings?.businessName ?? "Beauty & Me"}
          </p>
          <p className="text-[13px]">
            {settings?.businessAddress ?? "တိုက် 7 အခန်း 2, ယုဇနအိမ်ယာ, သံသုမာလမ်းမကြီး"}
          </p>
          <p className="text-[13px]">
            ဖုန်း {settings?.businessPhone ?? "09765117366"} ·{" "}
            {settings?.businessHours ?? "9 AM – 6 PM"}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-lg font-extrabold">ဘောင်ချာ</p>
          <p className="text-[13px] font-semibold">{label(s.location)} Sale</p>
          <p className="text-[13px] tabular-nums">{s.voucherNo}</p>
          <p className="text-[13px] tabular-nums">{fmtDateTime(s.createdAt)}</p>
        </div>
      </div>
      <div className="my-3 border-t-2 border-black/70" />
      <p className="text-sm">
        <span className="font-semibold">Customer:</span> {s.customerName}
      </p>
      {s.shippingDetails && (
        <p className="text-sm">
          <span className="font-semibold">Shipping:</span> {s.shippingDetails}
        </p>
      )}
      <VoucherInfoLines info={s} className="text-sm" />
      {s.status === "voided" && (
        <p className="mt-2 text-center text-base font-bold">*** ပယ်ဖျက်ပြီး (VOIDED) ***</p>
      )}
      <table className="mt-4 w-full text-sm">
        <thead>
          <tr className="border-y border-black/60 text-left">
            <th className="py-1.5 pr-2 font-bold">Product</th>
            <th className="py-1.5 text-right font-bold">Qty</th>
            <th className="py-1.5 text-right font-bold">Unit Price</th>
            <th className="py-1.5 text-right font-bold">Discount</th>
            <th className="py-1.5 text-right font-bold">Subtotal</th>
          </tr>
        </thead>
        <tbody>
          {s.items.map((it, i) => (
            <tr key={i} className="border-b border-black/15 align-top">
              <td className="py-1.5 pr-2">
                {it.productName}
                {it.optionName ? ` (${it.optionName})` : ""}
              </td>
              <td className="py-1.5 text-right tabular-nums">{num(it.qty)}</td>
              <td className="py-1.5 text-right tabular-nums">{num(it.unitPrice)}</td>
              <td className="py-1.5 text-right tabular-nums">
                {it.lineDiscount > 0
                  ? (() => {
                      const pct = discountPctLabel(
                        it.lineDiscountType,
                        it.lineDiscountValue,
                        it.lineDiscount,
                        it.qty * it.unitPrice,
                        true,
                      );
                      return pct
                        ? `−${num(it.lineDiscount)} (${pct})`
                        : `−${num(it.lineDiscount)}`;
                    })()
                  : "—"}
              </td>
              <td className="py-1.5 text-right font-semibold tabular-nums">
                {num(it.lineTotal)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-3 flex justify-end">
        <div className="w-full max-w-[280px] space-y-1 text-sm">
          <div className="flex justify-between">
            <span>Subtotal</span>
            <span className="tabular-nums">{num(s.subtotal)}</span>
          </div>
          {s.discount > 0 && (
            <div className="flex justify-between">
              <span>
                Discount
                {(() => {
                  const pct = discountPctLabel(
                    s.discountType,
                    s.discountValue,
                    s.discount,
                    s.subtotal,
                    true,
                  );
                  return pct ? ` (${pct})` : "";
                })()}
              </span>
              <span className="tabular-nums">−{num(s.discount)}</span>
            </div>
          )}
          <div className="flex justify-between border-t border-black/60 pt-1.5 text-lg font-extrabold">
            <span>Total</span>
            <span className="tabular-nums">{ks(s.total)}</span>
          </div>
          {s.shippingFee > 0 && (
            <div className="flex justify-between">
              <span>Delivery fee (ပို့ခ — Total ထဲ မပါ)</span>
              <span className="tabular-nums">{num(s.shippingFee)}</span>
            </div>
          )}
          {/* "Payment by" (Pyae, 2026-12-12): method picked at sell
              time, printed with the Due line below — money paid at
              the counter (legacy / website-paid vouchers) still
              shows its amount + change. */}
          {s.amountPaid > 0 ? (
            <>
              <div className="flex justify-between">
                <span>Payment by: {paymentLabel(s.paymentMethod)}</span>
                <span className="tabular-nums">{num(s.amountPaid)}</span>
              </div>
              {s.changeGiven > 0 && (
                <div className="flex justify-between">
                  <span>Change</span>
                  <span className="tabular-nums">{num(s.changeGiven)}</span>
                </div>
              )}
            </>
          ) : (
            <div className="flex justify-between">
              <span>Payment by</span>
              <span className="font-semibold">
                {paymentLabel(s.paymentMethod)}
                {s.dueAmount > 0 ? " · Due" : ""}
              </span>
            </div>
          )}
          {s.dueAmount > 0 && (
            <div className="flex justify-between text-base font-extrabold">
              <span>Due (ကျန်ငွေ)</span>
              <span className="tabular-nums">{ks(s.dueAmount)}</span>
            </div>
          )}
        </div>
      </div>
      <div className="my-4 border-t border-black/40" />
      {/* Wholesale remark (Settings → Invoice Settings): the A5
          voucher always carries the Wholesale layout's remark. */}
      {(settings?.wholesaleRemark ?? DEFAULT_WHOLESALE_REMARK).trim() && (
        <p className="whitespace-pre-wrap break-words text-[13px]">
          {settings?.wholesaleRemark ?? DEFAULT_WHOLESALE_REMARK}
        </p>
      )}
    </div>
  );
}

/** Printable voucher. Rendered inside a modal; the print CSS in
 * theme.css isolates `.receipt-sheet` so only the voucher prints. The
 * header / footer come from Settings, and the LAYOUT + PAPER follow
 * the sale's own location (Settings → Invoice Settings, Pyae
 * 2026-12-09): a Wholesale-layout sale (the Wholesale location)
 * prints on A5 — wholesale does not use the thermal printer; a
 * Retail-layout sale stays on the thermal paper chosen in Settings
 * (80mm, or 58mm). Staff pick nothing: the size follows the sale
 * automatically. Discounts print per their stored type on both
 * papers (percent shows its %, fixed none, per-line discounts
 * included); legacy vouchers keep their old display. */
export function ReceiptView({ saleId }: { saleId: number }) {
  const { settings, label, layoutFor, paymentLabel } = useLocations();
  const q = useQuery({
    queryKey: ["sale", saleId],
    queryFn: () => api.getSale({ saleId }),
  });
  if (q.isPending) return <p className="py-8 text-center text-[var(--dim)]">ဘောင်ချာ ဖွင့်နေပါတယ်…</p>;
  if (q.error || !q.data)
    return <p className="py-8 text-center text-[var(--danger)]">ဘောင်ချာ ဖွင့်လို့ မရပါ</p>;
  const s = q.data.sale;
  if (layoutFor(s.location) === "wholesale") return <A5VoucherSheet sale={s} />;
  const paper58 = settings?.receiptPaper === "58mm";
  return (
    <div
      className={`receipt-sheet mx-auto w-full bg-white p-4 text-black shadow-none ${paper58 ? "paper-58 max-w-[250px]" : "max-w-[340px]"}`}
    >
      <div className="text-center">
        {settings?.logoUrl && (
          <img
            src={settings.logoUrl}
            alt=""
            className="mx-auto mb-1 max-h-12 object-contain"
          />
        )}
        <p className="text-lg font-extrabold tracking-wide">
          {settings?.businessName ?? "Beauty & Me"}
        </p>
        <p className="text-xs">
          {settings?.businessAddress ?? "တိုက် 7 အခန်း 2, ယုဇနအိမ်ယာ, သံသုမာလမ်းမကြီး"}
        </p>
        <p className="text-xs">
          ဖုန်း {settings?.businessPhone ?? "09765117366"} ·{" "}
          {settings?.businessHours ?? "9 AM – 6 PM"}
        </p>
      </div>
      <div className="my-2 border-t border-dashed border-black/50" />
      <div className="flex justify-between text-xs">
        <span>{s.voucherNo}</span>
        <span>{fmtDateTime(s.createdAt)}</span>
      </div>
      <p className="text-xs">Customer: {s.customerName}</p>
      <p className="text-xs">{label(s.location)} Sale</p>
      {s.shippingDetails && (
        <p className="text-xs">Shipping: {s.shippingDetails}</p>
      )}
      <VoucherInfoLines info={s} />
      {s.status === "voided" && (
        <p className="mt-1 text-center text-sm font-bold">*** ပယ်ဖျက်ပြီး (VOIDED) ***</p>
      )}
      <div className="my-2 border-t border-dashed border-black/50" />
      <table className="w-full text-xs">
        <tbody>
          {s.items.map((it, i) => (
            <tr key={i} className="align-top">
              <td className="py-0.5 pr-1">
                {it.productName}
                {it.optionName ? ` (${it.optionName})` : ""}
                <br />
                <span className="text-black/60">
                  {num(it.qty)} × {num(it.unitPrice)}
                </span>
                {/* Per-line discount (Pyae, 2026-12-09): printed on
                    thermal too, per its stored type — percent shows
                    its %, fixed shows Ks only. Legacy lines (type
                    not stored) keep the old thermal display: no
                    per-line discount line. */}
                {it.lineDiscount > 0 && it.lineDiscountType !== "" && (
                  <>
                    <br />
                    <span className="text-black/60">
                      {(() => {
                        const pct = discountPctLabel(
                          it.lineDiscountType,
                          it.lineDiscountValue,
                          it.lineDiscount,
                          it.qty * it.unitPrice,
                          false,
                        );
                        return `Discount ${pct ? `${pct} ` : ""}−${num(it.lineDiscount)} Ks`;
                      })()}
                    </span>
                  </>
                )}
              </td>
              <td className="py-0.5 text-right font-semibold">{num(it.lineTotal)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="my-2 border-t border-dashed border-black/50" />
      <div className="space-y-0.5 text-xs">
        <div className="flex justify-between">
          <span>Subtotal</span>
          <span>{num(s.subtotal)}</span>
        </div>
        {s.discount > 0 && (
          <div className="flex justify-between">
            <span>
              {(() => {
                const pct = discountPctLabel(
                  s.discountType,
                  s.discountValue,
                  s.discount,
                  s.subtotal,
                  false,
                );
                return `Discount${pct ? ` ${pct}` : ""}`;
              })()}
            </span>
            <span>−{num(s.discount)}</span>
          </div>
        )}
        <div className="flex justify-between text-base font-extrabold">
          <span>Total</span>
          <span>{ks(s.total)}</span>
        </div>
        {s.shippingFee > 0 && (
          <div className="flex justify-between">
            <span>Delivery fee (ပို့ခ — Total ထဲ မပါ)</span>
            <span>{num(s.shippingFee)}</span>
          </div>
        )}
        {/* "Payment by" — see the A5 sheet note above. */}
        {s.amountPaid > 0 ? (
          <>
            <div className="flex justify-between">
              <span>Payment by: {paymentLabel(s.paymentMethod)}</span>
              <span>{num(s.amountPaid)}</span>
            </div>
            {s.changeGiven > 0 && (
              <div className="flex justify-between">
                <span>Change</span>
                <span>{num(s.changeGiven)}</span>
              </div>
            )}
          </>
        ) : (
          <div className="flex justify-between">
            <span>Payment by</span>
            <span className="font-semibold">
              {paymentLabel(s.paymentMethod)}
              {s.dueAmount > 0 ? " · Due" : ""}
            </span>
          </div>
        )}
        {s.dueAmount > 0 && (
          <div className="flex justify-between font-extrabold">
            <span>Due (ကျန်ငွေ)</span>
            <span>{ks(s.dueAmount)}</span>
          </div>
        )}
      </div>
      <div className="my-2 border-t border-dashed border-black/50" />
      {/* Retail remark (Settings → Invoice Settings): the thermal
          voucher always carries the Retail layout's remark. */}
      {(settings?.retailRemark ?? DEFAULT_RETAIL_REMARK).trim() && (
        <p className="whitespace-pre-wrap break-words text-center text-xs">
          {settings?.retailRemark ?? DEFAULT_RETAIL_REMARK}
        </p>
      )}
    </div>
  );
}

export function ReceiptModal({
  saleId,
  onClose,
}: {
  saleId: number;
  onClose: () => void;
}) {
  const { layoutFor } = useLocations();
  // Same query key as ReceiptView, so this reads the cached sale and
  // only decides the modal width + print hint: a Wholesale-layout
  // voucher previews/prints A5, a Retail one stays thermal.
  const q = useQuery({
    queryKey: ["sale", saleId],
    queryFn: () => api.getSale({ saleId }),
  });
  const isA5 = q.data ? layoutFor(q.data.sale.location) === "wholesale" : false;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div
        className={`flex max-h-[calc(100dvh_-_7rem)] w-full ${isA5 ? "max-w-2xl" : "max-w-md"} flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]`}
      >
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-bold text-[var(--text)]">
            ဘောင်ချာ{isA5 ? " (A5)" : ""}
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
          <ReceiptView saleId={saleId} />
        </div>
        </div>
        <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={() => window.print()}
            className="w-full rounded-lg bg-[var(--accent)] py-3 text-base font-bold text-[var(--accent-ink)]"
          >
            🖨 Print ထုတ်မယ်{isA5 ? " (A5)" : ""}
          </button>
          <p className="mt-2 text-center text-xs text-[var(--dim)]">
            {isA5
              ? "Wholesale ဘောင်ချာမို့ A5 size နဲ့ ထွက်ပါမယ် — print dialog မှာ A5 printer / paper ကို ရွေးပါ"
              : "Printer မချိတ်ရသေးရင် browser ရဲ့ print / PDF အနေနဲ့ သိမ်းလို့ရပါတယ်"}
          </p>
        </div>
      </div>
    </div>
  );
}
