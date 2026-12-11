import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { fmtDateTime, ks, num } from "./lib";
import { useAuth } from "./auth";
import { useLang } from "./i18n";
import { useLocations } from "./locations";
import {
  ShippingFields,
  isCollection,
  resolveShippingDetails,
} from "./ShippingFields";

const FIELDS = actionFields<typeof Actions>();

type WebsiteOrder = ApiResponse<
  typeof api,
  "listWebsiteOrders"
>["orders"][number];
type StatusFilter = "pending" | "confirmed" | "cancelled" | "all";

// Website Orders queue (Phase 3, 2026-12-11 — built now, switched on
// in January): website orders land here pending; staff open one,
// check the payment screenshot, and only then confirm — confirming
// cuts the voucher (Retail stock FIFO, Source=Website) and pushes
// status confirmed back to the website. Cancelling asks a short
// reason and pushes cancelled so the website auto-cancels too.
// Opening this screen polls for new orders (the server no-ops while
// the master switch is OFF), and ↻ polls again manually. Rendered
// inside the Sales tab behind the sell.website_orders permission.
//
// Admin fields at confirm (Pyae, 2026-12-11): Channel shows Website
// locked (auto, uneditable); Shipping must be picked from the
// Settings registry (+ Other) with NO default — Confirm stays
// disabled until picked, and the server refuses a blank pick too;
// the delivery fee is pre-filled from the website order and editable
// (COLLECTION locks it to 0, never in the total); Sell note / Staff
// note start blank (staff's own) and ride the confirm onto the
// voucher, so staff never re-edit the voucher just to add notes.
// The customer's website note shows separately as a read-only
// "Customer note" (Pyae, 2026-12-11) and is copied onto the voucher
// in its own field — never pre-filled into Sell note. Payment:
// the voucher ALWAYS opens Due (Pyae, 2026-12-12) — even a prepaid
// order with a customer screenshot; "Payment by" shows the method
// the customer picked on the website, the screenshot stays
// attached to the voucher for Account to check in Sell Details,
// and only Account's Add Payment (after verifying the money
// actually arrived) makes it Paid. COD is Due the same way.
export function WebsiteOrdersScreen() {
  const queryClient = useQueryClient();
  const { viewerAuth } = useAuth();
  const { t, lang } = useLang();
  const { shippingMethods, paymentLabel } = useLocations();
  const [filter, setFilter] = useState<StatusFilter>("pending");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [cancelMode, setCancelMode] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [reasonError, setReasonError] = useState("");
  // Admin confirm fields — seeded once per opened order (below):
  // shipping starts UNPICKED, fee from the order, Sell note / Staff
  // note blank (the customer note is separate, read-only).
  const [shippingChoice, setShippingChoice] = useState("");
  const [shippingOther, setShippingOther] = useState("");
  const [shippingFee, setShippingFee] = useState<number | "">("");
  const [sellNote, setSellNote] = useState("");
  const [staffNote, setStaffNote] = useState("");
  const seededOrderId = useRef<number | null>(null);

  const list = useQuery({
    queryKey: ["websiteOrders", filter],
    queryFn: () => api.listWebsiteOrders({ status: filter, viewerAuth }),
  });
  const detail = useQuery({
    queryKey: ["websiteOrder", selectedId],
    queryFn: () =>
      api.getWebsiteOrder({ orderId: selectedId ?? 0, viewerAuth }),
    enabled: selectedId !== null,
  });
  const order: WebsiteOrder | null =
    detail.data?.order ??
    list.data?.orders.find((o) => o.id === selectedId) ??
    null;
  // The screenshot lives behind the website's secret-gated endpoint,
  // so the POS server fetches + caches it and hands back a viewable
  // photo URL — the browser never loads the website URL directly.
  const screenshot = useQuery({
    queryKey: ["websiteOrderScreenshot", order?.id ?? null],
    queryFn: () =>
      api.getWebsiteOrderScreenshot({
        orderId: order?.id ?? 0,
        viewerAuth,
      }),
    enabled: order !== null && order.paymentScreenshotUrl !== "",
  });
  const enabled = list.data?.enabled ?? detail.data?.enabled ?? true;
  const pendingCount = list.data?.pendingCount ?? 0;

  // Seed the Admin fields when a (different) order opens — once per
  // order, so a background refetch never wipes what staff typed.
  useEffect(() => {
    if (!order || seededOrderId.current === order.id) return;
    seededOrderId.current = order.id;
    setShippingChoice("");
    setShippingOther("");
    setShippingFee(order.deliveryFee > 0 ? order.deliveryFee : "");
    setSellNote("");
    setStaffNote("");
  }, [order]);
  const shippingDetails = resolveShippingDetails(
    shippingChoice,
    shippingOther,
  );
  const shippingPicked = shippingDetails.trim() !== "";

  const pollMut = useMutation({
    mutationFn: async (_manual: boolean) =>
      await api.pollWebsiteOrders({ viewerAuth }),
    onSuccess: (r, manual) => {
      if (manual || r.inserted > 0) setNotice(r.message);
      if (r.inserted > 0 || r.statusPushed > 0)
        queryClient.invalidateQueries();
      else {
        queryClient.invalidateQueries({ queryKey: ["websiteOrders"] });
        queryClient.invalidateQueries({ queryKey: ["websiteOrdersBadge"] });
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : t("wo.loadError")),
  });

  // Poll once when the queue screen opens (server gate-checks the
  // master switch — OFF is a no-op with no network call).
  const polledOnOpen = useRef(false);
  useEffect(() => {
    if (polledOnOpen.current) return;
    polledOnOpen.current = true;
    pollMut.mutate(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const confirmMut = useMutation({
    mutationFn: async (orderId: number) =>
      await api.confirmWebsiteOrder({
        orderId,
        shippingDetails,
        shippingFee: isCollection(shippingDetails)
          ? 0
          : shippingFee === ""
            ? 0
            : Number(shippingFee),
        sellNote: sellNote.trim(),
        staffNote: staffNote.trim(),
        viewerAuth,
      }),
    onSuccess: (r) => {
      setError("");
      setCancelMode(false);
      setNotice(
        lang === "en"
          ? `Voucher ${r.voucherNo} cut — ${ks(r.total)} (Payment by: ${paymentLabel(r.paymentMethod)} · Due${r.hasPaymentScreenshot ? " · customer screenshot attached" : ""})${r.websiteStatusPushed ? "" : `. ${r.websiteStatusError}`}`
          : `Voucher ${r.voucherNo} ဖြတ်ပြီးပါပြီ — ${ks(r.total)} (Payment by: ${paymentLabel(r.paymentMethod)} · Due${r.hasPaymentScreenshot ? " · customer screenshot တွဲထားပါတယ်" : ""})${r.websiteStatusPushed ? "" : `။ ${r.websiteStatusError}`}`,
      );
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : t("wo.loadError")),
  });

  const cancelMut = useMutation({
    mutationFn: async (v: { orderId: number; reason: string }) =>
      await api.cancelWebsiteOrder({
        orderId: v.orderId,
        reason: v.reason,
        viewerAuth,
      }),
    onSuccess: (r) => {
      setError("");
      setCancelMode(false);
      setCancelReason("");
      setNotice(
        (lang === "en" ? "Order cancelled" : "Order ပယ်ဖျက်ပြီးပါပြီ") +
          (r.websiteStatusPushed ? "" : ` — ${r.websiteStatusError}`),
      );
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : t("wo.loadError")),
  });

  const statusChip = (status: string) => {
    const cls =
      status === "confirmed"
        ? "bg-[var(--ok-bg)] text-[var(--ok)]"
        : status === "cancelled"
          ? "bg-[var(--danger-bg)] text-[var(--danger)]"
          : "bg-[var(--warn-bg)] text-[var(--warn)]";
    const label =
      status === "confirmed"
        ? t("wo.confirmed")
        : status === "cancelled"
          ? t("wo.cancelled")
          : t("wo.pending");
    return (
      <span className={`rounded px-2 py-0.5 text-[11px] font-bold ${cls}`}>
        {label}
      </span>
    );
  };

  return (
    <section aria-label={t("wo.title")}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-bold text-[var(--text)]">
          {t("wo.title")}
          {pendingCount > 0 && (
            <span className="ml-2 rounded-full bg-[var(--danger)] px-2 py-0.5 text-[12px] font-bold text-white">
              {t("wo.newBadge")} {num(pendingCount)}
            </span>
          )}
        </h2>
        <button
          type="button"
          onClick={() => {
            setError("");
            pollMut.mutate(true);
          }}
          disabled={pollMut.isPending}
          className="ml-auto rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-bold text-[var(--text)] disabled:opacity-50"
        >
          {pollMut.isPending ? t("wo.refreshing") : t("wo.refresh")}
        </button>
      </div>

      {!enabled && (
        <p className="mt-2 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
          {t("wo.switchOff")}
        </p>
      )}
      {notice && (
        <p className="mt-2 rounded-xl bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">
          {notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="mt-2 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]"
        >
          {error}
        </p>
      )}

      <div
        className="mt-3 flex flex-wrap gap-1.5"
        role="group"
        aria-label={t("wo.statusAria")}
      >
        {(
          [
            ["pending", t("wo.pending")],
            ["confirmed", t("wo.confirmed")],
            ["cancelled", t("wo.cancelled")],
            ["all", t("wo.all")],
          ] as [StatusFilter, string][]
        ).map(([v, label]) => (
          <button
            key={v}
            type="button"
            onClick={() => setFilter(v)}
            aria-pressed={filter === v}
            className={`rounded-full px-3 py-1 text-[13px] font-bold ${
              filter === v
                ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                : "bg-[var(--surface-alt)] text-[var(--dim)]"
            }`}
          >
            {label}
            {v === "pending" && pendingCount > 0 ? ` ${num(pendingCount)}` : ""}
          </button>
        ))}
      </div>

      <div className="mt-3 grid gap-4 lg:grid-cols-[minmax(320px,430px)_1fr]">
        {/* Queue list — phone: hidden while an order is open. */}
        <div className={selectedId !== null ? "hidden lg:block" : "block"}>
          {list.isPending && (
            <p className="py-6 text-center text-[var(--dim)]">
              {t("shell.loading")}
            </p>
          )}
          {list.data && list.data.orders.length === 0 && (
            <p className="rounded-xl bg-[var(--surface)] px-3 py-6 text-center text-sm text-[var(--dim)]">
              {filter === "pending" ? t("wo.emptyPending") : t("wo.empty")}
            </p>
          )}
          <div className="flex flex-col gap-2">
            {(list.data?.orders ?? []).map((o) => (
              <button
                key={o.id}
                type="button"
                onClick={() => {
                  setSelectedId(o.id);
                  setCancelMode(false);
                  setError("");
                }}
                aria-label={`${o.orderNo} ${t("wo.review")}`}
                aria-pressed={selectedId === o.id}
                className={`rounded-xl border bg-[var(--surface)] px-3 py-2.5 text-left ${
                  selectedId === o.id
                    ? "border-[var(--accent)]"
                    : "border-[var(--border)]"
                }`}
              >
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-[var(--text)]">
                    {o.orderNo}
                  </span>
                  {statusChip(o.status)}
                  <span className="ml-auto font-bold tabular-nums text-[var(--text)]">
                    {ks(o.total)}
                  </span>
                </span>
                <span className="mt-1 block text-sm text-[var(--text)]">
                  {o.customerName || "—"}
                  {o.customerPhone ? (
                    <span className="tabular-nums text-[var(--dim)]">
                      {" "}
                      · {o.customerPhone}
                    </span>
                  ) : null}
                </span>
                <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[13px] text-[var(--dim)]">
                  <span>
                    {t("wo.items")} {num(o.itemCount)}{" "}
                    {lang === "en" ? "pcs" : "ခု"}
                  </span>
                  <span>· {o.paymentMethod || "COD"}</span>
                  <span>
                    ·{" "}
                    {o.paymentScreenshotUrl
                      ? `📷 ${t("wo.screenshot")}`
                      : "COD"}
                  </span>
                  <span className="tabular-nums">
                    · {fmtDateTime(o.createdAt)}
                  </span>
                  <span className="ml-auto font-bold text-[var(--accent)]">
                    {t("wo.review")} →
                  </span>
                </span>
                {o.confirmedVoucherNo && (
                  <span className="mt-0.5 block text-[13px] font-semibold text-[var(--ok)]">
                    {t("wo.voucher")}: {o.confirmedVoucherNo}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Order detail / review */}
        <div className={selectedId === null ? "hidden lg:block" : "block"}>
          {selectedId === null && (
            <p className="rounded-xl bg-[var(--surface)] px-3 py-10 text-center text-sm text-[var(--dim)]">
              {t("wo.selectHint")}
            </p>
          )}
          {selectedId !== null && !order && (
            <p className="py-6 text-center text-[var(--dim)]">
              {t("shell.loading")}
            </p>
          )}
          {order && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-3 sm:px-4">
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                className="mb-2 text-sm font-bold text-[var(--accent)] lg:hidden"
              >
                {t("wo.back")}
              </button>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-extrabold text-[var(--text)]">
                  {order.orderNo}
                </h3>
                {statusChip(order.status)}
                <span className="ml-auto text-[13px] tabular-nums text-[var(--dim)]">
                  {t("wo.orderedAt")}: {fmtDateTime(order.createdAt)}
                </span>
              </div>

              <dl className="mt-3 grid gap-1 text-sm">
                <div className="flex flex-wrap gap-x-2">
                  <dt className="font-bold text-[var(--dim)]">
                    {t("wo.customer")}:
                  </dt>
                  <dd className="font-semibold text-[var(--text)]">
                    {order.customerName || "—"}
                  </dd>
                </div>
                <div className="flex flex-wrap gap-x-2">
                  <dt className="font-bold text-[var(--dim)]">
                    {t("wo.phone")}:
                  </dt>
                  <dd className="tabular-nums text-[var(--text)]">
                    {order.customerPhone || "—"}
                  </dd>
                </div>
                {order.customerAddress && (
                  <div className="flex flex-wrap gap-x-2">
                    <dt className="font-bold text-[var(--dim)]">
                      {t("wo.address")}:
                    </dt>
                    <dd className="text-[var(--text)]">
                      {order.customerAddress}
                    </dd>
                  </div>
                )}
              </dl>

              {/* Customer note — the customer's own website note,
                  verbatim and read-only, kept separate from the
                  staff Sell note / Staff note below. Hidden when
                  the customer wrote none. */}
              {order.note.trim() && (
                <div className="mt-3 rounded-xl bg-[var(--warn-bg)] px-3 py-2">
                  <p className="text-xs font-extrabold text-[var(--warn)]">
                    📝 {t("wo.note")}
                  </p>
                  <p className="mt-0.5 whitespace-pre-wrap break-words text-sm font-semibold text-[var(--text)]">
                    {order.note}
                  </p>
                </div>
              )}

              <h4 className="mt-4 text-sm font-extrabold text-[var(--text)]">
                {t("wo.items")}
              </h4>
              <div className="mt-1 divide-y divide-[var(--border)]">
                {order.items.map((it, i) => (
                  <div
                    key={`${it.sku}-${i}`}
                    className="flex items-start gap-2 py-2 text-sm"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-[var(--text)]">
                        {it.name || it.sku}
                        {it.option ? ` — ${it.option}` : ""}
                      </p>
                      <p className="text-[13px] tabular-nums text-[var(--dim)]">
                        {it.sku ? `SKU: ${it.sku} · ` : ""}
                        {num(it.qty)} × {ks(it.unitPrice)}
                        {it.discount > 0
                          ? ` · ${t("wo.discount")} −${ks(it.discount)}`
                          : ""}
                      </p>
                    </div>
                    <p className="font-bold tabular-nums text-[var(--text)]">
                      {ks(it.lineTotal)}
                    </p>
                  </div>
                ))}
              </div>
              <dl className="mt-2 grid gap-1 border-t border-[var(--border)] pt-2 text-sm">
                <div className="flex justify-between">
                  <dt className="text-[var(--dim)]">{t("wo.subtotal")}</dt>
                  <dd className="tabular-nums text-[var(--text)]">
                    {ks(order.subtotal)}
                  </dd>
                </div>
                {order.discountTotal > 0 && (
                  <div className="flex justify-between">
                    <dt className="text-[var(--dim)]">{t("wo.discount")}</dt>
                    <dd className="tabular-nums text-[var(--text)]">
                      −{ks(order.discountTotal)}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between text-base font-extrabold">
                  <dt className="text-[var(--text)]">{t("wo.total")}</dt>
                  <dd className="tabular-nums text-[var(--text)]">
                    {ks(order.total)}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="font-semibold text-[var(--warn)]">
                    {t("wo.deliveryFee")}
                  </dt>
                  <dd className="font-semibold tabular-nums text-[var(--warn)]">
                    {ks(order.deliveryFee)}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-[var(--dim)]">
                    {t("wo.paymentMethod")}
                  </dt>
                  <dd className="font-semibold text-[var(--text)]">
                    {order.paymentMethod || "COD"}
                  </dd>
                </div>
              </dl>

              {order.paymentScreenshotUrl ? (
                <div className="mt-4">
                  <h4 className="text-sm font-extrabold text-[var(--text)]">
                    {t("wo.screenshot")}
                  </h4>
                  <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                    {t("wo.screenshotCheck")}
                  </p>
                  {screenshot.isPending && (
                    <p className="mt-2 rounded-xl bg-[var(--surface-alt)] px-3 py-8 text-center text-sm text-[var(--dim)]">
                      {t("shell.loading")}
                    </p>
                  )}
                  {screenshot.data?.imageUrl && (
                    <a
                      href={screenshot.data.imageUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`${order.orderNo} ${t("wo.screenshot")}`}
                      className="mt-2 block"
                    >
                      <img
                        src={screenshot.data.imageUrl}
                        alt={`${order.orderNo} payment screenshot`}
                        className="max-h-96 w-full rounded-xl bg-[var(--surface-alt)] object-contain"
                      />
                    </a>
                  )}
                  {screenshot.data && !screenshot.data.available && (
                    <p className="mt-2 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
                      {screenshot.data.message}
                    </p>
                  )}
                  {screenshot.isError && (
                    <p
                      role="alert"
                      className="mt-2 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]"
                    >
                      {screenshot.error instanceof Error
                        ? screenshot.error.message
                        : t("wo.loadError")}
                    </p>
                  )}
                </div>
              ) : (
                <p className="mt-4 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
                  {t("wo.noScreenshot")}
                </p>
              )}

              {order.statusPushPending && (
                <p className="mt-3 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
                  {t("wo.pushPending")}
                  {order.statusPushError
                    ? ` (${order.statusPushError})`
                    : ""}
                </p>
              )}

              {order.status === "confirmed" && (
                <p className="mt-4 rounded-xl bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">
                  {t("wo.confirmed")}
                  {order.confirmedVoucherNo
                    ? ` — ${t("wo.voucher")}: ${order.confirmedVoucherNo}`
                    : ""}
                  {order.confirmedBy
                    ? ` · ${t("wo.confirmedBy")}: ${order.confirmedBy}`
                    : ""}
                  {order.confirmedAt
                    ? ` · ${fmtDateTime(order.confirmedAt)}`
                    : ""}
                </p>
              )}
              {order.status === "cancelled" && (
                <p className="mt-4 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                  {t("wo.cancelled")}
                  {order.cancelReason ? ` — ${order.cancelReason}` : ""}
                  {order.cancelledBy
                    ? ` · ${t("wo.cancelledBy")}: ${order.cancelledBy}`
                    : ""}
                  {order.cancelledAt
                    ? ` · ${fmtDateTime(order.cancelledAt)}`
                    : ""}
                </p>
              )}

              {order.status === "pending" && !cancelMode && (
                <div className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
                  <h4 className="text-sm font-extrabold text-[var(--text)]">
                    {t("wo.adminFields")}
                  </h4>
                  {/* Channel — locked Website, exactly like the Sell
                      screen's Source picker but uneditable. */}
                  <div className="mt-2">
                    <p className="text-sm font-bold text-[var(--text)]">
                      Source{" "}
                      <span className="text-xs font-semibold text-[var(--dim)]">
                        (ဘယ်က လာဝယ်တာလဲ)
                      </span>
                    </p>
                    <label
                      className="mt-1.5 block text-xs font-semibold text-[var(--dim)]"
                      htmlFor="wo-source-channel"
                    >
                      {t("wo.channel")}
                      <select
                        id="wo-source-channel"
                        value="website"
                        disabled
                        aria-label={`${t("wo.channel")} — Website`}
                        className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-2 text-[var(--text)] opacity-80 sm:max-w-xs"
                      >
                        <option value="website">Website</option>
                      </select>
                    </label>
                    <p className="mt-1 text-xs text-[var(--dim)]">
                      {t("wo.channelLocked")}
                    </p>
                  </div>
                  <div className="mt-3">
                    <ShippingFields
                      methods={shippingMethods}
                      choice={shippingChoice}
                      other={shippingOther}
                      fee={shippingFee}
                      onChoiceChange={setShippingChoice}
                      onOtherChange={setShippingOther}
                      onFeeChange={setShippingFee}
                      idPrefix="wo"
                      placeholder={t("wo.shippingPick")}
                    />
                  </div>
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    <label
                      className="text-xs font-semibold text-[var(--dim)]"
                      htmlFor="wo-sell-note"
                    >
                      {t("wo.sellNote")}
                      <input
                        {...FIELDS.confirmWebsiteOrder.sellNote}
                        id="wo-sell-note"
                        value={sellNote}
                        onChange={(e) => setSellNote(e.target.value)}
                        placeholder={t("wo.sellNotePlaceholder")}
                        aria-label="Sell note"
                        className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[var(--text)]"
                      />
                    </label>
                    <label
                      className="text-xs font-semibold text-[var(--dim)]"
                      htmlFor="wo-staff-note"
                    >
                      {t("wo.staffNote")}
                      <input
                        {...FIELDS.confirmWebsiteOrder.staffNote}
                        id="wo-staff-note"
                        value={staffNote}
                        onChange={(e) => setStaffNote(e.target.value)}
                        placeholder={t("wo.staffNotePlaceholder")}
                        aria-label="Staff note"
                        className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[var(--text)]"
                      />
                    </label>
                  </div>
                  {!shippingPicked && (
                    <p className="mt-2 text-sm font-semibold text-[var(--warn)]">
                      {t("wo.shippingRequired")}
                    </p>
                  )}
                </div>
              )}

              {order.status === "pending" && !cancelMode && (
                <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                  <button
                    type="button"
                    onClick={() => {
                      setError("");
                      setNotice("");
                      confirmMut.mutate(order.id);
                    }}
                    disabled={confirmMut.isPending || !shippingPicked}
                    className="flex-1 rounded-xl bg-[#1e7d4f] px-4 py-3 text-base font-extrabold text-white disabled:opacity-50"
                  >
                    {confirmMut.isPending
                      ? t("wo.confirming")
                      : `✓ ${t("wo.confirm")}`}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCancelMode(true);
                      setReasonError("");
                    }}
                    disabled={confirmMut.isPending}
                    className="rounded-xl border-2 border-[var(--danger)] px-4 py-3 text-base font-extrabold text-[var(--danger)] disabled:opacity-50"
                  >
                    {t("wo.cancelOrder")}
                  </button>
                </div>
              )}

              {order.status === "pending" && cancelMode && (
                <div className="mt-4 rounded-xl border border-[var(--danger)] px-3 py-3">
                  <label
                    htmlFor="wo-cancel-reason"
                    className="text-sm font-bold text-[var(--text)]"
                  >
                    {t("wo.cancelReason")}
                  </label>
                  <input
                    {...FIELDS.cancelWebsiteOrder.reason}
                    id="wo-cancel-reason"
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    placeholder={t("wo.cancelReasonPlaceholder")}
                    className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--danger)]"
                  />
                  {reasonError && (
                    <p
                      role="alert"
                      className="mt-1 text-sm font-semibold text-[var(--danger)]"
                    >
                      {reasonError}
                    </p>
                  )}
                  <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                    <button
                      type="button"
                      onClick={() => {
                        if (!cancelReason.trim()) {
                          setReasonError(t("wo.cancelReasonRequired"));
                          return;
                        }
                        setError("");
                        setNotice("");
                        cancelMut.mutate({
                          orderId: order.id,
                          reason: cancelReason.trim(),
                        });
                      }}
                      disabled={cancelMut.isPending}
                      className="flex-1 rounded-xl bg-[var(--danger)] px-4 py-2.5 font-extrabold text-white disabled:opacity-50"
                    >
                      {cancelMut.isPending
                        ? t("wo.cancelling")
                        : t("wo.cancelConfirm")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setCancelMode(false)}
                      disabled={cancelMut.isPending}
                      className="rounded-xl bg-[var(--surface-alt)] px-4 py-2.5 font-bold text-[var(--text)] disabled:opacity-50"
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
