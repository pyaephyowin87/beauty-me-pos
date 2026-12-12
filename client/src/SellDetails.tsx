import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { fmtDateTime, ks, num } from "./lib";
import {
  DEFAULT_RETAIL_REMARK,
  DEFAULT_WHOLESALE_REMARK,
  useLocations,
} from "./locations";
import { discountPctLabel, VoucherInfoLines } from "./Receipt";
import {
PaymentFormModal,
PaymentsList,
ShippingBadge,
nextShippingStatus,
todayPaidAt,
type PaymentFormValues,
type PaymentRecord,
} from "./Payments";
import { useAuth } from "./auth";
import { sourceLabel } from "./SourceFields";
import { DataTable, Td, Th } from "./DataTable";

/** 3-state payment status labels (UltimatePOS-style, as in the sample's
 * Activities log: Due → Partial → Paid). */
const DETAIL_STATUS_LABELS: Record<string, string> = {
  due: "Due",
  partial: "Partial",
  paid: "Paid",
};

const ACTION_LABELS: Record<string, string> = {
  added: "Added (ဘောင်ချာ ထည့်ပြီး)",
  payment_added: "Payment added",
  payment_edited: "Payment edited",
  payment_deleted: "Payment deleted",
  voided: "ပယ်ဖျက်ပြီး (Voided)",
  shipping_changed: "Shipping ပြောင်းပြီး",
  edited: "ပြင်ပြီး (Edited)",
};

function StatusChip({ status }: { status: string }) {
  return (
    <span
      className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-bold ${
        status === "paid"
          ? "bg-[var(--ok-bg)] text-[var(--ok)]"
          : status === "partial"
            ? "bg-[var(--warn-bg)] text-[var(--warn)]"
            : "bg-[var(--danger-bg)] text-[var(--danger)]"
      }`}
    >
      {DETAIL_STATUS_LABELS[status] ?? status}
    </span>
  );
}

/**
 * Sell Details for one sold voucher (Pyae, 2026-12-01 — the UltimatePOS
 * sample, kept clean & phone-friendly): header (Invoice No, Status,
 * Payment Status, customer + mobile, date, location), products (qty,
 * unit price, discount, subtotal — NO Tax), payment info (the counter
 * payment plus every linked sale payment, with add / edit / delete while
 * a due remains), totals (Total, Discount, Total Payable, Total paid,
 * Total remaining — NO Order Tax, NO Round Off; the delivery fee ပို့ခ
 * shows as its own line and never enters the payable — paid on
 * delivery), customer note (website vouchers only, read-only, shown
 * only when the customer wrote one) + sell note + staff note,
 * Shipping Details (which deli /
 * collection), and the Activities log. Footer: Packing Slip + Print Invoice +
 * Close. Address shows the delivery address saved on the linked
 * customer record (entered via the Sell quick-add form), or "—" when
 * the customer has none; both notes are stored on the voucher (sell_note / staff_note).
 * Shipping status is real stored state (Ordered/Delivered)
 * and the header badge flips it.
 */
export function SellDetailsModal({
  saleId,
  onClose,
  onEdit,
}: {
  saleId: number;
  onClose: () => void;
  /** Opens the Voucher Edit form for this sale (Sales list wires it to
   * EditSaleModal). The Edit button only renders when the logged-in
   * role carries the sell.edit permission. */
  onEdit?: (saleId: number) => void;
}) {
  const queryClient = useQueryClient();
  const { settings, label, layoutFor, visiblePaymentMethods, paymentLabel } = useLocations();
  const { can, viewerAuth } = useAuth();
  const canEditSale = can("sell.edit");
  /** Adding / editing / deleting a payment needs the sell.payment
   * role permission (like Voucher Edit) — the server enforces it too. */
  const canPayment = can("sell.payment");
  const q = useQuery({
    queryKey: ["saleDetail", saleId],
    queryFn: () => api.getSaleDetail({ saleId }),
  });
  const [form, setForm] = useState<
    null | { mode: "add" } | { mode: "edit"; payment: PaymentRecord }
  >(null);
  const [formError, setFormError] = useState("");
  const [listError, setListError] = useState("");
  const [printMode, setPrintMode] = useState<null | "invoice" | "packing">(null);

  const done = () => {
    setForm(null);
    setFormError("");
    setListError("");
    queryClient.invalidateQueries();
  };
  const fail = (e: unknown) =>
    setFormError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ");

  const addMut = useMutation({
    mutationFn: async (v: PaymentFormValues) => {
      return await api.addSalePayment({
        saleId,
        amount: v.amount,
        method: v.method,
        note: v.note,
        paidAt: v.paidAt || undefined,
        image: v.image,
        statementImage: v.statementImage,
        aiCheck: v.aiCheck,
        // Split transfer: every entered line in one save (server
        // checks the lines' total against the remaining due).
        lines: v.lines?.map((l) => ({
          amount: l.amount,
          method: l.method,
          note: l.note,
          paidAt: l.paidAt || undefined,
          image: l.image,
          statementImage: l.statementImage,
          aiCheck: l.aiCheck,
        })),
        viewerAuth,
      });
    },
    onSuccess: done,
    onError: fail,
  });
  const editMut = useMutation({
    mutationFn: async (v: PaymentFormValues & { paymentId: number }) => {
      return await api.updateSalePayment({
        paymentId: v.paymentId,
        amount: v.amount,
        method: v.method,
        note: v.note,
        paidAt: v.paidAt || undefined,
        image: v.image,
        removeImage: v.removeImage,
        statementImage: v.statementImage,
        removeStatementImage: v.removeStatementImage,
        aiCheck: v.aiCheck,
        viewerAuth,
      });
    },
    onSuccess: done,
    onError: fail,
  });
  const delMut = useMutation({
    mutationFn: async (paymentId: number) =>
      await api.deleteSalePayment({ paymentId, viewerAuth }),
    onSuccess: done,
    onError: (e) =>
      setListError(e instanceof Error ? e.message : "ဖျက်လို့ မရပါ"),
  });
  const shipMut = useMutation({
    mutationFn: async (next: "ordered" | "delivering" | "delivered") =>
      await api.updateSaleShippingStatus({
        saleId,
        shippingStatus: next,
        viewerAuth,
      }),
    onSuccess: (r) => {
      if (r.websiteStatusPushed === false)
        setListError(r.websiteStatusError);
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setListError(e instanceof Error ? e.message : "ပြောင်းလို့ မရပါ"),
  });

  const s = q.data?.sale;
  // Invoice layout follows the sale's location (Settings → Invoice
  // Settings): Wholesale layout prints A5 (paper-a5 below). Discount
  // % display follows the stored discount type; only legacy
  // vouchers (type not stored) keep the old layout-based derived %
  // on the invoice sheet.
  const wholesaleLayout = s ? layoutFor(s.location) === "wholesale" : false;
  const payments = q.data?.payments ?? [];
  const activities = q.data?.activities ?? [];
  const counterPaid = s ? Math.max(0, s.amountPaidAtSale - s.changeGiven) : 0;
  const canPay =
    !!s && s.status === "completed" && s.dueAmount > 0 && canPayment;

  function doPrint(mode: "invoice" | "packing") {
    setPrintMode(mode);
    window.setTimeout(() => window.print(), 80);
  }

  const formHeader = s && (
    <div className="rounded-lg bg-[var(--surface-alt)] px-3 py-2.5 text-sm text-[var(--text)]">
      <p>
        <span className="font-semibold text-[var(--dim)]">Customer:</span>{" "}
        {s.customerName}
        {s.customerPhone ? ` · ${s.customerPhone}` : ""}
      </p>
      <p>
        <span className="font-semibold text-[var(--dim)]">Invoice No:</span>{" "}
        {s.voucherNo} · {label(s.location)}
      </p>
      <p>
        <span className="font-semibold text-[var(--dim)]">Total amount:</span>{" "}
        <span className="font-bold tabular-nums">{ks(s.total)}</span> ·{" "}
        <span className="font-semibold text-[var(--dim)]">ကျန်ငွေ:</span>{" "}
        <span className="font-bold tabular-nums text-[var(--warn)]">
          {ks(s.dueAmount)}
        </span>
      </p>
    </div>
  );

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
        <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-lg font-bold text-[var(--text)]">
                Sell Details
                {s && (
                  <span className="ml-1.5 text-sm font-semibold text-[var(--dim)]">
                    ( Invoice No. : {s.voucherNo} )
                  </span>
                )}
              </h3>
              <button
                type="button"
                onClick={onClose}
                aria-label="ပိတ်မယ်"
                className="rounded-full bg-[var(--surface-alt)] px-4 py-1 text-sm font-semibold text-[var(--text)]"
              >
                ပိတ်မယ်
              </button>
            </div>

            {q.isPending && (
              <p className="py-8 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
            )}
            {q.error && (
              <p className="py-8 text-center text-[var(--danger)]">
                ဖွင့်လို့ မရပါ — ပြန်စမ်းပါ
              </p>
            )}

            {s && (
              <>
                {/* Header */}
                <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-sm text-[var(--text)]">
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      Invoice No.:
                    </span>{" "}
                    #{s.voucherNo}
                  </p>
                  <p className="text-right">
                    <span className="font-semibold text-[var(--dim)]">Date:</span>{" "}
                    {fmtDateTime(s.createdAt)}
                  </p>
                  <p>
                    <span className="font-semibold text-[var(--dim)]">Status:</span>{" "}
                    {s.status === "completed" ? "Final" : "ပယ်ဖျက်ပြီး (Voided)"}
                  </p>
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      Payment Status:
                    </span>{" "}
                    <StatusChip status={s.paymentStatusDetail} />
                  </p>
                  {/* "Payment by" (Pyae, 2026-12-12): the method picked
                      at sell time, shown with the Due status — it does
                      not mean the money is in. */}
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      Payment by:
                    </span>{" "}
                    <span className="font-semibold">
                      {paymentLabel(s.paymentMethod)}
                    </span>
                  </p>
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      Customer:
                    </span>{" "}
                    {s.customerName}
                  </p>
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      Location:
                    </span>{" "}
                    {label(s.location)}
                  </p>
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      Source:
                    </span>{" "}
                    <span className="font-semibold">
                      {sourceLabel(s.sourceChannel, s.sourcePage)}
                    </span>
                  </p>
                  {s.websiteOrderNo && (
                    <p>
                      <span className="font-semibold text-[var(--dim)]">
                        Website order:
                      </span>{" "}
                      <span className="font-semibold">
                        {s.websiteOrderNo}
                      </span>
                    </p>
                  )}
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      ACN:
                    </span>{" "}
                    {s.customerFacebookName || "—"}
                  </p>
                  <p>
                    <span className="font-semibold text-[var(--dim)]">Mobile:</span>{" "}
                    {s.customerPhone || "—"}
                  </p>
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      Address:
                    </span>{" "}
                    {s.customerAddress || "—"}
                  </p>
                  <p className="flex items-center gap-1.5">
                    <span className="font-semibold text-[var(--dim)]">
                      Shipping:
                    </span>{" "}
                    {s.status === "completed" ? (
                      <ShippingBadge
                        status={s.shippingStatus}
                        onClick={() =>
                          shipMut.mutate(
                            nextShippingStatus(
                              s.shippingStatus,
                              s.sourceChannel,
                            ),
                          )
                        }
                        ariaLabel={`Shipping status ပြောင်းမယ် (အခု ${s.shippingStatus})`}
                      />
                    ) : (
                      <ShippingBadge status={s.shippingStatus} />
                    )}
                    {s.addedBy && (
                      <span className="text-xs text-[var(--dim)]">
                        · Sales Person: {s.addedBy}
                      </span>
                    )}
                  </p>
                  <p>
                    <span className="font-semibold text-[var(--dim)]">
                      Shipping Details:
                    </span>{" "}
                    <span className="font-semibold">
                      {s.shippingDetails || "—"}
                    </span>
                    {s.shippingFee > 0 && (
                      <span className="tabular-nums text-[var(--dim)]">
                        {" "}· ပို့ခ {ks(s.shippingFee)}
                      </span>
                    )}
                  </p>
                </div>

                {/* Voucher Edit entry (Pyae, 2026-12-01): completed
                    vouchers only, and only when the login's role has
                    the sell.edit permission. */}
                {s.status === "completed" && canEditSale && onEdit && (
                  <button
                    type="button"
                    onClick={() => onEdit(saleId)}
                    aria-label={`${s.voucherNo} ဘောင်ချာ ပြင်မယ်`}
                    className="mt-3 w-full rounded-lg border border-[var(--accent)] py-2 font-bold text-[var(--accent)]"
                  >
                    ✎ ဘောင်ချာ ပြင်မယ် (Edit)
                  </button>
                )}

                {/* Products — no Tax column */}
                <h4 className="mt-4 text-sm font-bold text-[var(--text)]">
                  Products:
                </h4>
                <DataTable ariaLabel="Products" minWidth={640}>
                  <thead>
                    <tr>
                      <Th>Product</Th>
                      <Th numeric>Qty</Th>
                      <Th numeric>Unit Price</Th>
                      <Th numeric>Discount</Th>
                      <Th numeric>Subtotal</Th>
                    </tr>
                  </thead>
                  <tbody>
                  {s.items.map((it, i) => (
                    <tr key={i}>
                      <Td className="min-w-52 font-semibold">
                        {it.productName}
                        {it.optionName ? ` (${it.optionName})` : ""}
                      </Td>
                      <Td numeric>{num(it.qty)} ခု</Td>
                      <Td numeric>{ks(it.unitPrice)}</Td>
                      <Td numeric>
                        {it.lineDiscount > 0 ? (() => {
                          const pct = discountPctLabel(it.lineDiscountType, it.lineDiscountValue, it.lineDiscount, it.qty * it.unitPrice, false);
                          return `${pct ? `${pct} ` : ""}−${ks(it.lineDiscount)}`;
                        })() : "—"}
                      </Td>
                      <Td numeric className="font-bold">{ks(it.lineTotal)}</Td>
                    </tr>
                  ))}
                  </tbody>
                </DataTable>

                {/* Payment info */}
                <h4 className="mt-4 text-sm font-bold text-[var(--text)]">
                  Payment info:
                </h4>
                <p className="mt-0.5 text-xs text-[var(--dim)]">
                  Payment Status (Due / Partial / Paid) ကို တိုက်ရိုက်
                  ပြောင်းလို့ မရပါ — payment မှတ်တမ်းတွေ (ထည့် / ပြင် /
                  ဖျက်) အတိုင်း အလိုအလျောက် ပြောင်းပါတယ်။
                </p>
                {!canPayment && s.status === "completed" && (
                  <p className="mt-0.5 text-xs font-semibold text-[var(--warn)]">
                    Payment ထည့်/ပြင်/ဖျက်ဖို့ permission လိုပါတယ် —
                    sell.payment ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ်။
                  </p>
                )}
                {/* Customer payment screenshot (prepaid website order,
                    Pyae 2026-12-12): attached to the voucher for
                    Account to check against the money actually in
                    before recording Add Payment — the voucher opened
                    Due even with this screenshot; it is not proof
                    of payment by itself. */}
                {s.hasWebsitePaymentScreenshot && (
                  <div className="mt-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
                    <p className="text-sm font-bold text-[var(--text)]">
                      Customer payment screenshot
                    </p>
                    <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                      Customer က website မှာ ငွေကြိုရှင်းထားတဲ့ screenshot
                      ပါ — voucher က Due နဲ့ပဲ ဖွင့်ထားပါတယ်။ Account က
                      ငွေတကယ်ဝင်တာ စစ်ပြီးမှ Add Payment မှတ်ပါ။
                    </p>
                    {s.websitePaymentScreenshotUrl ? (
                      <a
                        href={s.websitePaymentScreenshotUrl}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`${s.voucherNo} customer payment screenshot ကြည့်မယ်`}
                        className="mt-2 block"
                      >
                        <img
                          src={s.websitePaymentScreenshotUrl}
                          alt={`${s.voucherNo} customer payment screenshot`}
                          className="max-h-96 w-full rounded-lg bg-[var(--surface-alt)] object-contain"
                        />
                      </a>
                    ) : (
                      <p className="mt-2 rounded-md bg-[var(--warn-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--warn)]">
                        Screenshot ပါပါတယ် — ပုံကို website ကနေ
                        ဆွဲလို့ မရသေးပါ။ ချိတ်ဆက်မှု switch / config
                        စစ်ပြီး ပြန်ဖွင့်ကြည့်ပါ။
                      </p>
                    )}
                  </div>
                )}
                {counterPaid > 0 && (
                  <div className="mt-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
                    <div className="flex items-baseline justify-between gap-2">
                      <p className="text-sm font-bold tabular-nums text-[var(--text)]">
                        {ks(counterPaid)}
                      </p>
                      <p className="text-xs text-[var(--dim)]">
                        {fmtDateTime(s.createdAt)}
                      </p>
                    </div>
                    <p className="text-[13px] text-[var(--dim)]">
                      {paymentLabel(s.paymentMethod)} ·
                      ရောင်းချိန်မှာ ပေးပြီး
                    </p>
                  </div>
                )}
                <div className="px-0.5">
                  <PaymentsList
                    payments={payments}
                    onEdit={(p) => {
                      setFormError("");
                      setForm({ mode: "edit", payment: p });
                    }}
                    onDelete={(p) => delMut.mutate(p.id)}
                    deleting={delMut.isPending}
                    canManage={canPayment}
                  />
                </div>
                {listError && (
                  <p
                    role="alert"
                    className="mt-1.5 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                  >
                    {listError}
                  </p>
                )}
                {canPay && (
                  <button
                    type="button"
                    onClick={() => {
                      setFormError("");
                      setForm({ mode: "add" });
                    }}
                    className="mt-2 w-full rounded-lg border border-[var(--accent)] py-2 font-bold text-[var(--accent)]"
                  >
                    + Add payment
                  </button>
                )}

                {/* Totals — no Order Tax, no Round Off */}
                <div className="mt-4 space-y-1 rounded-lg bg-[var(--surface-alt)] px-3 py-2.5 text-sm">
                  <div className="flex justify-between">
                    <span className="text-[var(--dim)]">Total:</span>
                    <span className="font-bold tabular-nums text-[var(--text)]">
                      {ks(s.subtotal)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[var(--dim)]">
                      {(() => {
                        const pct = discountPctLabel(
                          s.discountType,
                          s.discountValue,
                          s.discount,
                          s.subtotal,
                          false,
                        );
                        return `Discount${pct ? ` ${pct}` : ""}: (−)`;
                      })()}
                    </span>
                    <span className="font-bold tabular-nums text-[var(--text)]">
                      {ks(s.discount)}
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-[var(--border)] pt-1">
                    <span className="font-semibold text-[var(--text)]">
                      Total Payable:
                    </span>
                    <span className="font-bold tabular-nums text-[var(--text)]">
                      {ks(s.total)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[var(--dim)]">Total paid:</span>
                    <span className="font-bold tabular-nums text-[var(--text)]">
                      {ks(s.paidTotal)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[var(--dim)]">Total remaining:</span>
                    <span
                      className={`font-bold tabular-nums ${
                        s.dueAmount > 0 ? "text-[var(--warn)]" : "text-[var(--text)]"
                      }`}
                    >
                      {ks(s.dueAmount)}
                    </span>
                  </div>
                  {s.shippingFee > 0 && (
                    <div className="flex justify-between border-t border-[var(--border)] pt-1">
                      <span className="text-[var(--dim)]">
                        ပို့ခ (Delivery fee — Total ထဲ မပါ၊ ပို့တဲ့အခါ ပေးရန်):
                      </span>
                      <span className="font-bold tabular-nums text-[var(--text)]">
                        {ks(s.shippingFee)}
                      </span>
                    </div>
                  )}
                </div>

                {/* Notes — Customer note (the customer's own website
                    note) is its own read-only box, shown only when
                    filled; Sell / Staff note are staff's. */}
                <div className="mt-4 grid gap-2 sm:grid-cols-2">
                  {s.customerNote.trim() && (
                    <div className="sm:col-span-2">
                      <p className="text-xs font-semibold text-[var(--dim)]">
                        Customer note:
                      </p>
                      <p className="mt-0.5 whitespace-pre-wrap break-words rounded-md bg-[var(--warn-bg)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]">
                        {s.customerNote}
                      </p>
                    </div>
                  )}
                  <div>
                    <p className="text-xs font-semibold text-[var(--dim)]">
                      Sell note:
                    </p>
                    <p className="mt-0.5 rounded-md bg-[var(--surface-alt)] px-2.5 py-2 text-sm text-[var(--text)]">
                      {s.sellNote || "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-[var(--dim)]">
                      Staff note:
                    </p>
                    <p className="mt-0.5 rounded-md bg-[var(--surface-alt)] px-2.5 py-2 text-sm text-[var(--text)]">
                      {s.staffNote || "—"}
                    </p>
                  </div>
                </div>

                {/* Activities */}
                <h4 className="mt-4 text-sm font-bold text-[var(--text)]">
                  Activities:
                </h4>
                <DataTable ariaLabel="Activities" minWidth={640}>
                  <thead>
                    <tr>
                      <Th>Activity</Th>
                      <Th>Date</Th>
                      <Th>By</Th>
                      <Th>Detail</Th>
                    </tr>
                  </thead>
                  <tbody>
                  {activities.map((a) => (
                    <tr key={a.id}>
                      <Td className="whitespace-nowrap font-semibold">{ACTION_LABELS[a.action] ?? a.action}</Td>
                      <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(a.createdAt)}</Td>
                      <Td className="whitespace-nowrap">{a.byWhom || "—"}</Td>
                      <Td className="min-w-52 text-[13px] text-[var(--dim)]">
                        <span className="flex flex-wrap items-center gap-1.5">
                        {a.action === "added" && (
                          <>
                            Status: <span className="font-bold text-[var(--text)]">Final</span> · Total:{" "}
                            <span className="font-bold tabular-nums text-[var(--text)]">{ks(s.total)}</span> · Payment Status:{" "}
                            {a.statusTo && <StatusChip status={a.statusTo} />}
                          </>
                        )}
                        {(a.action === "payment_added" || a.action === "payment_edited" || a.action === "payment_deleted" || a.action === "edited") && (
                          <>
                            Payment Status: {a.statusFrom && <StatusChip status={a.statusFrom} />}
                            {a.statusFrom && a.statusTo && <span>→</span>}
                            {a.statusTo && <StatusChip status={a.statusTo} />}
                          </>
                        )}
                        {a.action === "voided" && (
                          <span className="font-bold text-[var(--danger)]">ဘောင်ချာ ပယ်ဖျက်ပြီး — stock ပြန်ဝင်ပြီး</span>
                        )}
                        {a.note && a.action !== "edited" && <span>· {a.note}</span>}
                        </span>
                        {/* Voucher-edit audit detail (Pyae, 2026-12-11):
                            item-level changes (multiline), who asked
                            for the edit, and why. */}
                        {a.action === "edited" && (
                          <span className="mt-1 block">
                            {(a.requestedByName || a.editReason) && (
                              <span className="block font-semibold text-[var(--text)]">
                                {a.requestedByName && <>လုပ်ခိုင်းသူ: {a.requestedByName}</>}
                                {a.requestedByName && a.editReason && " · "}
                                {a.editReason && <>အကြောင်းရင်း: {a.editReason}</>}
                              </span>
                            )}
                            {a.note && (
                              <span className="block whitespace-pre-line break-words">{a.note}</span>
                            )}
                          </span>
                        )}
                      </Td>
                    </tr>
                  ))}
                  </tbody>
                </DataTable>
              </>
            )}
          </div>

          {/* Footer buttons */}
          <div className="flex shrink-0 gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <button
              type="button"
              onClick={() => doPrint("packing")}
              disabled={!s}
              className="flex-1 rounded-lg bg-[var(--ok)] py-2.5 font-bold text-white disabled:opacity-50"
            >
              Packing Slip
            </button>
            <button
              type="button"
              onClick={() => doPrint("invoice")}
              disabled={!s}
              className="flex-1 rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
            >
              Print Invoice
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

        {form && s && (
          <PaymentFormModal
            heading={form.mode === "add" ? "Add payment" : "Payment ပြင်မယ်"}
            header={formHeader}
            initial={
              form.mode === "add"
                ? {
                    amount: s.dueAmount,
                    // Preselect the voucher's "Payment by" method
                    // (Pyae, 2026-12-12) — Account can still change
                    // it. Credit (အကြွေး) is not a payment method,
                    // so those vouchers start on the first visible.
                    method:
                      s.paymentMethod !== "credit"
                        ? s.paymentMethod
                        : (visiblePaymentMethods[0]?.code ?? "cash"),
                    note: "",
                    paidAt: todayPaidAt(),
                  }
                : {
                    amount: form.payment.amount,
                    method: form.payment.method,
                    note: form.payment.note,
                    paidAt: form.payment.paidAt.slice(0, 10),
                    imageUrl: form.payment.imageUrl,
                    statementImageUrl: form.payment.statementImageUrl,
                  }
            }
            maxAmount={
              form.mode === "add" ? s.dueAmount : s.dueAmount + form.payment.amount
            }
            allowMultiple={form.mode === "add"}
            saleAiCheck={{ saleId }}
            error={formError}
            pending={addMut.isPending || editMut.isPending}
            onSubmit={(v) =>
              form.mode === "add"
                ? addMut.mutate(v)
                : editMut.mutate({ ...v, paymentId: form.payment.id })
            }
            onClose={() => setForm(null)}
          />
        )}
      </div>

      {/* Print sheets — only the chosen one is rendered, and the print
          CSS isolates it (theme.css). */}
      {s && printMode === "invoice" && (
        <div
          className={`invoice-sheet mx-auto hidden w-full max-w-[560px] bg-white p-5 text-black ${wholesaleLayout ? "paper-a5" : ""}`}
        >
          <div className="text-center">
            <p className="text-xl font-extrabold tracking-wide">
              {settings?.businessName ?? "Beauty & Me"}
            </p>
            <p className="text-xs">
              {settings?.businessAddress ??
                "တိုက် 7 အခန်း 2, ယုဇနအိမ်ယာ, သံသုမာလမ်းမကြီး"}{" "}
              · ဖုန်း {settings?.businessPhone ?? "09765117366"}
            </p>
          </div>
          <div className="my-3 border-t border-black/40" />
          <div className="flex justify-between text-sm">
            <span>
              Invoice No: <b>{s.voucherNo}</b>
            </span>
            <span>{fmtDateTime(s.createdAt)}</span>
          </div>
          <p className="text-sm">
            Customer: {s.customerName} · {label(s.location)}
          </p>
          {s.shippingDetails && (
            <p className="text-sm">Shipping: {s.shippingDetails}</p>
          )}
          <VoucherInfoLines info={s} className="text-sm" />
          <table className="mt-3 w-full text-sm">
            <thead>
              <tr className="border-b border-black/40 text-left">
                <th className="py-1">Product</th>
                <th className="py-1 text-right">Qty</th>
                <th className="py-1 text-right">Unit Price</th>
                <th className="py-1 text-right">Subtotal</th>
              </tr>
            </thead>
            <tbody>
              {s.items.map((it, i) => (
                <tr key={i} className="border-b border-black/10 align-top">
                  <td className="py-1 pr-2">
                    {it.productName}
                    {it.optionName ? ` (${it.optionName})` : ""}
                    {it.lineDiscount > 0 && (
                      <span>
                        {" "}
                        ·{" "}
                        {(() => {
                          const pct = discountPctLabel(
                            it.lineDiscountType,
                            it.lineDiscountValue,
                            it.lineDiscount,
                            it.qty * it.unitPrice,
                            wholesaleLayout,
                          );
                          return `Discount −${num(it.lineDiscount)}${pct ? ` (${pct})` : ""}`;
                        })()}
                      </span>
                    )}
                  </td>
                  <td className="py-1 text-right">{num(it.qty)}</td>
                  <td className="py-1 text-right">{num(it.unitPrice)}</td>
                  <td className="py-1 text-right font-semibold">
                    {num(it.lineTotal)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-3 space-y-0.5 text-sm">
            <div className="flex justify-between">
              <span>Total</span>
              <span>{num(s.subtotal)}</span>
            </div>
            <div className="flex justify-between">
              <span>
                {(() => {
                  const pct = discountPctLabel(
                    s.discountType,
                    s.discountValue,
                    s.discount,
                    s.subtotal,
                    wholesaleLayout,
                  );
                  return `Discount${pct ? ` (${pct})` : ""}`;
                })()}
              </span>
              <span>−{num(s.discount)}</span>
            </div>
            <div className="flex justify-between text-base font-extrabold">
              <span>Total Payable</span>
              <span>{ks(s.total)}</span>
            </div>
            <div className="flex justify-between">
              <span>Total paid</span>
              <span>{num(s.paidTotal)}</span>
            </div>
            <div className="flex justify-between">
              <span>Total remaining</span>
              <span>{num(s.dueAmount)}</span>
            </div>
            <div className="flex justify-between">
              <span>Payment by</span>
              <span className="font-semibold">
                {paymentLabel(s.paymentMethod)}
                {s.dueAmount > 0 ? " · Due" : ""}
              </span>
            </div>
            {s.shippingFee > 0 && (
              <div className="flex justify-between">
                <span>Delivery fee (ပို့ခ — Total ထဲ မပါ)</span>
                <span>{num(s.shippingFee)}</span>
              </div>
            )}
          </div>
          <div className="my-3 border-t border-black/40" />
          {/* The invoice sheet carries its layout's remark, same as
              the voucher (Wholesale remark on A5, Retail on thermal). */}
          {(wholesaleLayout
            ? (settings?.wholesaleRemark ?? DEFAULT_WHOLESALE_REMARK)
            : (settings?.retailRemark ?? DEFAULT_RETAIL_REMARK)
          ).trim() && (
            <p
              className={`whitespace-pre-wrap break-words text-xs ${wholesaleLayout ? "" : "text-center"}`}
            >
              {wholesaleLayout
                ? (settings?.wholesaleRemark ?? DEFAULT_WHOLESALE_REMARK)
                : (settings?.retailRemark ?? DEFAULT_RETAIL_REMARK)}
            </p>
          )}
        </div>
      )}
      {s && printMode === "packing" && (
        <div className="packing-sheet mx-auto hidden w-full max-w-[560px] bg-white p-5 text-black">
          <div className="flex items-baseline justify-between">
            <p className="text-lg font-extrabold">Packing Slip</p>
            <p className="text-sm">{s.voucherNo}</p>
          </div>
          <p className="text-sm">
            {settings?.businessName ?? "Beauty & Me"} · {fmtDateTime(s.createdAt)}
          </p>
          <p className="text-sm">
            Customer: {s.customerName} · {label(s.location)}
          </p>
          {s.shippingDetails && (
            <p className="text-sm font-bold">
              Shipping: {s.shippingDetails}
              {s.shippingFee > 0 ? ` · ပို့ခ ${num(s.shippingFee)} Ks` : ""}
            </p>
          )}
          <VoucherInfoLines info={s} className="text-sm" />
          <p className="text-sm">
            <span className="font-semibold">Payment by:</span>{" "}
            {paymentLabel(s.paymentMethod)}
            {s.dueAmount > 0 ? " · Due" : ""}
          </p>
          {s.dueAmount > 0 && (
            <p className="text-sm font-extrabold">
              Due (ကျန်ငွေ): {ks(s.dueAmount)}
            </p>
          )}
          <div className="my-3 border-t border-black/40" />
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-black/40 text-left">
                <th className="py-1">Product</th>
                <th className="py-1 text-right">Qty</th>
                <th className="py-1 text-center">✓</th>
              </tr>
            </thead>
            <tbody>
              {s.items.map((it, i) => (
                <tr key={i} className="border-b border-black/10">
                  <td className="py-1.5 pr-2">
                    {it.productName}
                    {it.optionName ? ` (${it.optionName})` : ""}
                  </td>
                  <td className="py-1.5 text-right font-bold">{num(it.qty)}</td>
                  <td className="py-1.5 text-center">☐</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-sm font-bold">
            စုစုပေါင်း {num(s.items.reduce((sum, it) => sum + it.qty, 0))} ခု
          </p>
          <div className="mt-8 flex justify-between text-sm">
            <span>စစ်ဆေးပြီး ထုပ်ပိုးသူ: ________________</span>
            <span>လက်ခံသူ: ________________</span>
          </div>
        </div>
      )}
    </>
  );
}
