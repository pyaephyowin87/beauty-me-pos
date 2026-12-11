import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { fmtDateTime, ks, num, type SaleLocation } from "./lib";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import { useLang } from "./i18n";
import { DateRangeFilter, presetRangeMs, type DateRange } from "./DateRangeFilter";
import { SalePayChip, ShippingBadge, nextShippingStatus } from "./Payments";
import { WebsiteOrdersScreen } from "./WebsiteOrdersScreen";
import { SellDetailsModal } from "./SellDetails";
import { sourceLabel, sourceTagLabel } from "./SourceFields";
import { EditSaleModal } from "./SellEdit";
import {
ActionsMenu,
DataTable,
ExportButtons,
Td,
Th,
tableActionCls,
} from "./DataTable";

// အရောင်းစာရင်း (Sales list) — its own bottom-nav tab (Pyae, 2026-12-01:
// "အရောင်းစာရင်းကြည့်ဖို့ သီးသန့်တခု ခွဲထုတ်ရမယ်"), split OUT of the
// Reports tab the same way Purchase and Stock Transfers got their own
// sections. The Sell tab keeps only the till.
//
// The list is a table (Pyae, 2026-12-09 — the UltimatePOS All sales
// screenshot): Action, Date, Invoice No (tap → Sell Details), Customer
// name (ACN snapshot as a second line under it), Contact
// Number, Location, Payment Status Paid / Partial / Due,
// Shipping Status Ordered / Delivered (tap flips), Total, Total paid,
// Sell Due (tap → payments in Sell Details), Profit (Admin view only),
// Total Items, Added By, Sell note, Staff note, Shipping Details,
// Source tag (Counter / Website / Messenger Page; "—" on legacy)
// (which deli / collection + ပို့ခ when there is one);
// search by invoice no / customer / phone / notes / shipping details
// + payment-status and shipping-status filters + Export CSV / Excel
// over the filtered rows; no Payment Method column, no Sell Return
// Due, no "+ Add" button (sales are made on the Sell tab). On the
// phone the table scrolls sideways, key columns first.
// Date filtering uses the ONE standard Date Range filter (quick ranges
// + Custom Range, default Today) shared by every list in the POS; the
// text search (invoice / customer name / phone) applies within the
// chosen range, and location is picked beside it.
// Under the list sits a summary bar that follows EVERY filter (date,
// location, customer search, payment/shipping status, source) —
// voucher count / total amount / Paid / Due over exactly the rows
// shown (voided excluded) — for the daily shop-close retail Walk-In
// cash handover (Pyae, 2026-12-12). It sticks to the bottom of the
// list on phone and desktop.
export function SalesScreen() {
  const queryClient = useQueryClient();
  const { saleLocs, label: locLabel, messengerPages } = useLocations();
  const { viewerAuth, isAdmin, can } = useAuth();
  const { t, lang } = useLang();
  const canEditSale = can("sell.edit");
  // Website Orders queue (Phase 3): lives in this tab behind its own
  // sell.website_orders toggle — the segment + badge only exist for
  // logins holding it. A toggle-only login (no sell.view) lands
  // straight on the queue and never sees the sales list segment.
  const canWebsiteOrders = can("sell.website_orders");
  const canSellView = can("sell.view");
  const [view, setView] = useState<"sales" | "website">(
    canSellView ? "sales" : "website",
  );
  const websiteBadge = useQuery({
    queryKey: ["websiteOrdersBadge"],
    queryFn: () => api.getWebsiteOrdersBadge({ viewerAuth }),
    enabled: canWebsiteOrders,
    refetchInterval: 60000,
  });
  const websitePending = websiteBadge.data?.pendingCount ?? 0;
  // The ONE standard Date Range filter (default: Today) — the date
  // range bounds the server query, and the text search below filters
  // invoice no / customer name / phone WITHIN that range, so customer
  // + date search combine (Pyae, 2026-12-01).
  const [range, setRange] = useState<DateRange>(() => presetRangeMs("today"));
  const [locFilter, setLocFilter] = useState<"all" | SaleLocation>("all");
  const [detailSaleId, setDetailSaleId] = useState<number | null>(null);
  const [editSaleId, setEditSaleId] = useState<number | null>(null);
  const [confirmVoid, setConfirmVoid] = useState<number | null>(null);
  const [voidError, setVoidError] = useState("");
  const [saleQuery, setSaleQuery] = useState("");
  const [payChip, setPayChip] = useState<"all" | "paid" | "partial" | "due">("all");
  const [shipChip, setShipChip] = useState<
    "all" | "ordered" | "delivering" | "delivered"
  >("all");
  const [shipError, setShipError] = useState("");
  // Source filter (Pyae, 2026-12-09): all / counter / website /
  // messenger (every Page) / page:<name> / unset (legacy "—").
  const [sourceFilter, setSourceFilter] = useState("all");

  const locArg = locFilter === "all" ? undefined : locFilter;
  const sales = useQuery({
    queryKey: ["sales", range.fromMs, range.toMs, locFilter, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.listSales({
        fromMs: range.fromMs,
        toMs: range.toMs,
        location: locArg,
        limit: 500,
        viewerAuth,
      }),
  });

  // Voucher void is Admin-only (Pyae, 2026-12-09): the Void action
  // only renders for an Admin login and the server re-verifies
  // viewerAuth as Admin — no Roles toggle can grant it away.
  const voidMut = useMutation({
    mutationFn: async (saleId: number) =>
      await api.voidSale({ saleId, viewerAuth }),
    onSuccess: () => {
      setConfirmVoid(null);
      setVoidError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setVoidError(e instanceof Error ? e.message : "ပယ်ဖျက်လို့ မရပါ"),
  });

  const shipMut = useMutation({
    mutationFn: async (v: {
      saleId: number;
      next: "ordered" | "delivering" | "delivered";
    }) =>
      await api.updateSaleShippingStatus({
        saleId: v.saleId,
        shippingStatus: v.next,
        viewerAuth,
      }),
    onSuccess: (r) => {
      // A website-order voucher pushes its delivery state back; a
      // failed push is recorded server-side and retried on the next
      // poll — surface it so staff know the website lags behind.
      setShipError(
        r.websiteStatusPushed === false ? r.websiteStatusError : "",
      );
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setShipError(e instanceof Error ? e.message : "Shipping ပြောင်းလို့ မရပါ"),
  });

  const sellRows = (sales.data?.sales ?? []).filter((s) => {
    if (payChip !== "all" && s.paymentStatusDetail !== payChip) return false;
    if (shipChip !== "all" && s.shippingStatus !== shipChip) return false;
    if (sourceFilter === "unset" && s.sourceChannel !== "") return false;
    if (
      (sourceFilter === "counter" || sourceFilter === "website" || sourceFilter === "messenger") &&
      s.sourceChannel !== sourceFilter
    )
      return false;
    if (
      sourceFilter.startsWith("page:") &&
      !(s.sourceChannel === "messenger" && s.sourcePage === sourceFilter.slice(5))
    )
      return false;
    const q = saleQuery.trim().toLowerCase();
    if (!q) return true;
    // "Walk-In" must be findable however staff type it — Walk-In /
    // walk in / walkin (Pyae, 2026-12-12, the daily walk-in total):
    // compare the customer name with spaces/hyphens stripped too.
    const qNorm = q.replace(/[\s-]/g, "");
    return (
      s.voucherNo.toLowerCase().includes(q) ||
      s.customerName.toLowerCase().includes(q) ||
      (qNorm !== "" &&
        s.customerName.toLowerCase().replace(/[\s-]/g, "").includes(qNorm)) ||
      s.customerFacebookName.toLowerCase().includes(q) ||
      s.customerPhone.toLowerCase().includes(q) ||
      s.sellNote.toLowerCase().includes(q) ||
      s.customerNote.toLowerCase().includes(q) ||
      s.staffNote.toLowerCase().includes(q) ||
      s.shippingDetails.toLowerCase().includes(q) ||
      s.websiteOrderNo.toLowerCase().includes(q) ||
      sourceLabel(s.sourceChannel, s.sourcePage).toLowerCase().includes(q)
    );
  });

  // Filter-following summary (Pyae, 2026-12-12): over exactly the
  // rows the current filters show. Voided vouchers never count
  // (their money is not real); Paid is capped per voucher by the
  // server already, so Paid + Due = total amount.
  const summaryRows = sellRows.filter((s) => s.status === "completed");
  const summary = {
    vouchers: summaryRows.length,
    amount: summaryRows.reduce((sum, s) => sum + s.total, 0),
    paid: summaryRows.reduce((sum, s) => sum + s.paidAmount, 0),
    due: summaryRows.reduce((sum, s) => sum + s.dueAmount, 0),
    voided: sellRows.length - summaryRows.length,
  };
  // listSales loads at most 500 vouchers; at the cap the summary can
  // only cover those, so say so instead of silently undercounting.
  const summaryCapped = (sales.data?.sales.length ?? 0) >= 500;

  // Profit column only exists in the Admin view: the server returns
  // profit as null for staff logins, so the column (and its export
  // field) simply never appears for them.
  const showProfit = sellRows.some((s) => s.profit !== null);
  const sourcePageOptions = [
    ...new Set([
      ...messengerPages,
      ...(sales.data?.sales ?? [])
        .filter((x) => x.sourceChannel === "messenger" && x.sourcePage)
        .map((x) => x.sourcePage),
    ]),
  ];

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      {canWebsiteOrders && (
        <div
          className="mb-3 flex rounded-lg bg-[var(--surface-alt)] p-0.5"
          role="group"
          aria-label={t("wo.title")}
        >
          {canSellView && (
            <button
              type="button"
              onClick={() => setView("sales")}
              aria-pressed={view === "sales"}
              className={`flex-1 rounded-md px-3.5 py-2 text-sm font-bold sm:flex-none ${
                view === "sales"
                  ? "bg-[var(--surface)] text-[var(--text)]"
                  : "text-[var(--dim)]"
              }`}
            >
              {t("sales.title")}
            </button>
          )}
          <button
            type="button"
            onClick={() => setView("website")}
            aria-pressed={view === "website"}
            className={`flex-1 rounded-md px-3.5 py-2 text-sm font-bold sm:flex-none ${
              view === "website"
                ? "bg-[var(--surface)] text-[var(--text)]"
                : "text-[var(--dim)]"
            }`}
          >
            {t("wo.title")}
            {websitePending > 0 && (
              <span className="ml-2 rounded-full bg-[var(--danger)] px-2 py-0.5 text-[12px] font-bold text-white">
                {t("wo.newBadge")} {num(websitePending)}
              </span>
            )}
          </button>
        </div>
      )}
      {canWebsiteOrders && view === "website" ? (
        <WebsiteOrdersScreen />
      ) : (
        <>
      {/* Date Range (the standard filter) + location picker */}
      <DateRangeFilter defaultPreset="today" onChange={setRange} />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg bg-[var(--surface-alt)] p-0.5" role="group" aria-label={t("reports.locationAria")}>
          {(
            [
              ["all", t("reports.allLocations")],
              ...saleLocs.map((l) => [l.code, locLabel(l.code)] as [string, string]),
            ] as ["all" | SaleLocation, string][]
          ).map(([l, label]) => (
            <button
              key={l}
              type="button"
              onClick={() => setLocFilter(l)}
              aria-pressed={locFilter === l}
              className={`rounded-md px-3.5 py-1.5 text-sm font-semibold ${locFilter === l ? "bg-[var(--surface)] text-[var(--text)]" : "text-[var(--dim)]"}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Sell list — table (Pyae, 2026-12-09, UltimatePOS-style):
          Action, Date, Invoice No (tap → Sell Details), Customer,
          Contact Number, Location, Payment Status, Shipping, Total /
          Paid / Due (Due tap → payments), Profit (Admin only), Items,
          Added By, Sell note, Staff note, Shipping Details.
          Export covers the filtered rows. */}
      <section className="mt-4" aria-label={t("sales.title")}>
        <h2 className="text-[15px] font-bold text-[var(--text)]">{t("sales.title")}</h2>
        <input
          value={saleQuery}
          onChange={(e) => setSaleQuery(e.target.value)}
          placeholder={t("sales.searchPlaceholder")}
          aria-label={t("sales.searchAria")}
          className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
        <div className="mt-2 flex flex-wrap gap-1.5">
          <div className="flex gap-1.5" role="group" aria-label={t("sales.payFilterAria")}>
            {(
              [
                ["all", t("common.all")],
                ["paid", "Paid"],
                ["partial", "Partial"],
                ["due", "Due"],
              ] as ["all" | "paid" | "partial" | "due", string][]
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                onClick={() => setPayChip(v)}
                aria-pressed={payChip === v}
                className={`rounded-full px-3 py-1 text-[13px] font-bold ${
                  payChip === v
                    ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex gap-1.5" role="group" aria-label={t("sales.shipFilterAria")}>
            {(
              [
                ["all", t("sales.shippingAll")],
                ["ordered", "Ordered"],
                ["delivering", t("sales.delivering")],
                ["delivered", "Delivered"],
              ] as ["all" | "ordered" | "delivering" | "delivered", string][]
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                onClick={() => setShipChip(v)}
                aria-pressed={shipChip === v}
                className={`rounded-full px-3 py-1 text-[13px] font-bold ${
                  shipChip === v
                    ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            aria-label={t("sales.sourceFilterAria")}
            className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-[13px] font-bold text-[var(--text)]"
          >
            <option value="all">{t("sales.sourceAll")}</option>
            <option value="counter">Counter</option>
            <option value="website">Website</option>
            <option value="messenger">{t("sales.sourceMessengerAll")}</option>
            {sourcePageOptions.map((pg) => (
              <option key={pg} value={`page:${pg}`}>
                Messenger — {pg}
              </option>
            ))}
            <option value="unset">{t("sales.sourceUnset")}</option>
          </select>
        </div>
        {sales.isPending && <p className="py-6 text-center text-[var(--dim)]">{t("shell.loading")}</p>}
        {sales.data && sales.data.sales.length === 0 && (
          <p className="mt-2 text-sm text-[var(--dim)]">{t("reports.noInvoicePeriod")}</p>
        )}
        {sales.data && sales.data.sales.length > 0 && sellRows.length === 0 && (
          <p className="mt-2 text-sm text-[var(--dim)]">{t("common.noResults")}</p>
        )}
        {voidError && (
          <p role="alert" className="mt-2 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
            {voidError}
          </p>
        )}
        {shipError && (
          <p role="alert" className="mt-2 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
            {shipError}
          </p>
        )}
        {sellRows.length > 0 && (
          <>
            <ExportButtons
              data={{
                label: "Sales",
                filename: "sales",
                headers: [
                  "Date",
                  "Invoice No",
                  "Customer name",
                  "ACN",
                  "Contact Number",
                  "Location",
                  "Payment Status",
                  "Shipping Status",
                  "Total amount",
                  "Total paid",
                  "Due",
                  ...(showProfit ? ["Profit"] : []),
                  "Total Items",
                  "Added By",
                  "Sell note",
                  "Staff note",
                  "Shipping Details",
                  "Delivery Fee",
                  "Source",
                ],
                rows: sellRows.map((s) => [
                  fmtDateTime(s.createdAt),
                  s.voucherNo,
                  s.customerName,
                  s.customerFacebookName,
                  s.customerPhone,
                  locLabel(s.location),
                  s.status === "voided"
                    ? "Voided"
                    : s.paymentStatusDetail === "paid"
                      ? "Paid"
                      : s.paymentStatusDetail === "partial"
                        ? "Partial"
                        : "Due",
                  s.status === "voided"
                    ? ""
                    : s.shippingStatus === "delivered"
                      ? "Delivered"
                      : s.shippingStatus === "delivering"
                        ? "Delivering"
                        : "Ordered",
                  s.total,
                  s.status === "completed" ? s.paidAmount : "",
                  s.status === "completed" ? s.dueAmount : "",
                  ...(showProfit ? [s.profit ?? ""] : []),
                  s.itemCount,
                  s.addedBy,
                  s.sellNote,
                  s.staffNote,
                  s.shippingDetails,
                  s.shippingFee,
                  sourceLabel(s.sourceChannel, s.sourcePage),
                ]),
              }}
            />
            <DataTable ariaLabel={t("sales.title")} minWidth={1620}>
              <thead>
                <tr>
                  <Th>Action</Th>
                  <Th>Date</Th>
                  <Th>Invoice No</Th>
                  <Th>Customer name</Th>
                  <Th>Contact Number</Th>
                  <Th>Location</Th>
                  <Th>{t("sales.source")}</Th>
                  <Th>Payment Status</Th>
                  <Th>Shipping Status</Th>
                  <Th numeric>Total amount</Th>
                  <Th numeric>Total paid</Th>
                  <Th numeric>Due</Th>
                  {showProfit && <Th numeric>{t("shell.profit")}</Th>}
                  <Th numeric>Items</Th>
                  <Th>Added By</Th>
                  <Th>{t("sales.sellNote")}</Th>
                  <Th>{t("sales.staffNote")}</Th>
                  <Th>{t("sales.shippingDetails")}</Th>
                </tr>
              </thead>
              <tbody>
                {sellRows.map((s) => (
                  <tr key={s.id} className={s.status === "voided" ? "opacity-55" : ""}>
                    <Td>
                      {confirmVoid === s.id ? (
                        <div className="flex flex-wrap gap-1">
                          <button
                            type="button"
                            onClick={() => voidMut.mutate(s.id)}
                            disabled={voidMut.isPending}
                            className="whitespace-nowrap rounded-md bg-[var(--danger)] px-2.5 py-1 text-[13px] font-semibold text-white disabled:opacity-50"
                          >
                            {t("sales.voidConfirm")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmVoid(null)}
                            className={tableActionCls}
                          >
                            {t("common.cancel")}
                          </button>
                        </div>
                      ) : (
                        <ActionsMenu
                          ariaLabel={`${s.voucherNo} Actions`}
                          items={[
                            {
                              label: t("sales.viewDetails"),
                              ariaLabel: `${s.voucherNo} အသေးစိတ် ကြည့်မယ်`,
                              onClick: () => setDetailSaleId(s.id),
                            },
                            // Voucher Edit (Pyae, 2026-12-01): only for
                            // logins whose role carries sell.edit; voided
                            // vouchers can't be edited. Server enforces.
                            canEditSale &&
                              s.status === "completed" && {
                                label: t("sales.editVoucher"),
                                ariaLabel: `${s.voucherNo} ဘောင်ချာ ပြင်မယ်`,
                                accent: true,
                                onClick: () => setEditSaleId(s.id),
                              },
                            isAdmin &&
                              s.status === "completed" && {
                                label: t("sales.void"),
                                ariaLabel: `${s.voucherNo} ပယ်ဖျက်မယ်`,
                                danger: true,
                                onClick: () => setConfirmVoid(s.id),
                              },
                          ]}
                        />
                      )}
                    </Td>
                    <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(s.createdAt)}</Td>
                    <Td className="whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => setDetailSaleId(s.id)}
                        aria-label={`${s.voucherNo} အသေးစိတ် ကြည့်မယ်`}
                        className="font-bold text-[var(--accent)] underline underline-offset-2"
                      >
                        {s.voucherNo}
                      </button>
                    </Td>
                    <Td className="min-w-36 font-medium">
                      {s.customerName}
                      {s.customerFacebookName && (
                        <span className="block text-[13px] font-normal text-[var(--dim)]">
                          ACN: {s.customerFacebookName}
                        </span>
                      )}
                    </Td>
                    <Td className="whitespace-nowrap tabular-nums">{s.customerPhone || "—"}</Td>
                    <Td className="whitespace-nowrap">{locLabel(s.location)}</Td>
                    <Td className="whitespace-nowrap">
                      {s.sourceChannel === "" ? (
                        "—"
                      ) : (
                        <span className="rounded bg-[var(--surface-alt)] px-2 py-0.5 text-[11px] font-bold text-[var(--text)]">
                          {sourceTagLabel(s.sourceChannel, s.sourcePage)}
                        </span>
                      )}
                    </Td>
                    <Td>
                      {s.status === "voided" ? (
                        <span className="rounded bg-[var(--danger-bg)] px-2 py-0.5 text-[11px] font-bold text-[var(--danger)]">
                          {t("sales.voided")}
                        </span>
                      ) : (
                        <SalePayChip
                          status={s.paymentStatusDetail}
                          onClick={() => setDetailSaleId(s.id)}
                          ariaLabel={`${s.voucherNo} payment တွေ ကြည့်မယ်`}
                        />
                      )}
                    </Td>
                    <Td>
                      {s.status === "completed" ? (
                        <ShippingBadge
                          status={s.shippingStatus}
                          onClick={() =>
                            shipMut.mutate({
                              saleId: s.id,
                              next: nextShippingStatus(
                                s.shippingStatus,
                                s.sourceChannel,
                              ),
                            })
                          }
                          ariaLabel={`${s.voucherNo} shipping status ပြောင်းမယ်`}
                        />
                      ) : (
                        "—"
                      )}
                    </Td>
                    <Td numeric className="font-bold">{ks(s.total)}</Td>
                    <Td numeric>{s.status === "completed" ? ks(s.paidAmount) : "—"}</Td>
                    <Td numeric>
                      {s.status === "completed" && s.dueAmount > 0 ? (
                        <button
                          type="button"
                          onClick={() => setDetailSaleId(s.id)}
                          aria-label={`${s.voucherNo} ကျန်ငွေ payment ကြည့်မယ်`}
                          className="font-bold tabular-nums text-[var(--warn)] underline underline-offset-2"
                        >
                          {ks(s.dueAmount)}
                        </button>
                      ) : s.status === "completed" ? (
                        ks(0)
                      ) : (
                        "—"
                      )}
                    </Td>
                    {showProfit && (
                      <Td numeric className="font-bold text-[var(--ok)]">
                        {s.status === "completed" && s.profit !== null ? ks(s.profit) : "—"}
                      </Td>
                    )}
                    <Td numeric>
                      {num(s.itemCount)} {lang === "en" ? "items" : "ခု"}
                    </Td>
                    <Td className="whitespace-nowrap">{s.addedBy || "—"}</Td>
                    <Td className="min-w-28 text-[13px] text-[var(--dim)]">{s.sellNote || "—"}</Td>
                    <Td className="min-w-28 text-[13px] text-[var(--dim)]">{s.staffNote || "—"}</Td>
                    <Td className="min-w-32 whitespace-nowrap text-[13px] font-semibold">
                      {s.shippingDetails || "—"}
                      {s.shippingFee > 0 && (
                        <span className="font-normal tabular-nums text-[var(--dim)]">
                          {" "}· ပို့ခ {ks(s.shippingFee)}
                        </span>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </>
        )}
        {/* Filter-following summary (Pyae, 2026-12-12) — sticks to
            the bottom of the list (above the phone nav bar) so the
            daily Walk-In total stays in sight while scrolling, on
            phone and desktop alike. Shows even at 0 rows, so a
            filter that matches nothing reads as 0, not as missing. */}
        {sales.data && (
          <div
            aria-label={t("sales.summary")}
            className="sticky bottom-20 z-30 mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 shadow-lg lg:bottom-4"
          >
            <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
              <span className="text-sm font-extrabold text-[var(--text)]">
                {t("sales.summary")}
              </span>
              <span className="text-sm tabular-nums text-[var(--dim)]">
                {t("sales.summaryVouchers")}{" "}
                <span className="text-base font-extrabold text-[var(--text)]">
                  {num(summary.vouchers)}
                  {lang === "en" ? "" : " စောင်"}
                </span>
              </span>
              <span className="text-sm tabular-nums text-[var(--dim)]">
                {t("sales.summaryAmount")}{" "}
                <span className="text-base font-extrabold text-[var(--text)]">
                  {ks(summary.amount)}
                </span>
              </span>
              <span className="text-sm tabular-nums text-[var(--dim)]">
                Paid{" "}
                <span className="text-base font-extrabold text-[var(--ok)]">
                  {ks(summary.paid)}
                </span>
              </span>
              <span className="text-sm tabular-nums text-[var(--dim)]">
                Due{" "}
                <span className="text-base font-extrabold text-[var(--warn)]">
                  {ks(summary.due)}
                </span>
              </span>
              {summary.voided > 0 && (
                <span className="text-[13px] tabular-nums text-[var(--dim)]">
                  ({t("sales.voided")} {num(summary.voided)}
                  {lang === "en" ? "" : " စောင်"} — {t("sales.summaryVoided")})
                </span>
              )}
            </div>
            {summaryCapped && (
              <p className="mt-1 text-[13px] font-semibold text-[var(--warn)]">
                {t("sales.summaryCapped")}
              </p>
            )}
          </div>
        )}
      </section>

        </>
      )}
      {detailSaleId !== null && (
        <SellDetailsModal
          saleId={detailSaleId}
          onClose={() => setDetailSaleId(null)}
          onEdit={(id) => {
            setDetailSaleId(null);
            setEditSaleId(id);
          }}
        />
      )}
      {editSaleId !== null && (
        <EditSaleModal saleId={editSaleId} onClose={() => setEditSaleId(null)} />
      )}
    </div>
  );
}
