import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import {
fmtDate,
fmtDateIso,
fmtDateTime,
fmtDay,
ks,
num,
todayStr,
type SaleLocation,
} from "./lib";
import { DateRangeFilter, presetRangeMs, type DateRange } from "./DateRangeFilter";
import { useLang } from "./i18n";
import { DataTable, ExportButtons, Td, Th } from "./DataTable";
import { sourceLabel } from "./SourceFields";

const FIELDS = actionFields<typeof Actions>();

type ReportData = ApiResponse<typeof api, "getReport">;
type GroupRow = ReportData["byProduct"][number];

/** MLM segment badge for the Product Purchase Report (Pyae,
 * 2026-12-11): an MLM purchase line splits into the qty already
 * received in Yangon (priced at the landed cost, breakdown under
 * the unit cost) and the qty not yet arrived (MLM cost only).
 * Standard (non-MLM) rows carry no badge. The badge + qty split
 * show for every login; the cost breakdown itself only exists in
 * an Admin payload. */
type PurchaseSegment = "standard" | "mlm_landed" | "mlm_remaining";

function purchaseSegmentLabel(segment: PurchaseSegment, lang: string): string {
  if (segment === "mlm_landed")
    return lang === "en" ? "Arrived in Yangon" : "ရန်ကုန် ရောက်ပြီး";
  if (segment === "mlm_remaining")
    return lang === "en" ? "Still in MLM" : "MLM မှာ ရှိနေသေး";
  return "";
}

type ReportId =
  | "pnl"
  | "purchaseSale"
  | "stock"
  | "expiry"
  | "adjustment"
  | "trending"
  | "productSell"
  | "productPurchase"
  | "batchCost"
  | "purchasePayment"
  | "sellPayment"
  | "supplierCustomer"
  | "expense"
  | "activity"
  | "voucherEditHistory";

/** Each report's own permission key (Pyae, 2026-12-09): the dropdown
 * lists only the reports the logged-in role is ticked for in the
 * Roles editor, and the server refuses a report without its key. */
const REPORT_OPTIONS: { id: ReportId; labelKey: string; permission: string }[] = [
  { id: "pnl", labelKey: "ropt.pnl", permission: "reports.profit" },
  { id: "purchaseSale", labelKey: "ropt.purchaseSale", permission: "reports.purchase_sale" },
  { id: "stock", labelKey: "ropt.stock", permission: "reports.stock" },
  { id: "expiry", labelKey: "ropt.expiry", permission: "reports.stock_expiry" },
  { id: "adjustment", labelKey: "ropt.adjustment", permission: "reports.stock_adjustment" },
  { id: "trending", labelKey: "ropt.trending", permission: "reports.trending" },
  { id: "productSell", labelKey: "ropt.productSell", permission: "reports.product_sell" },
  { id: "productPurchase", labelKey: "ropt.productPurchase", permission: "reports.product_purchase" },
  // Batch ဝယ်ဈေး (Pyae, 2026-12-11): every live batch's remaining
  // qty + unit cost in one list — its own toggle (default off for
  // non-Admin roles); cost columns stay Admin-only server-side.
  { id: "batchCost", labelKey: "ropt.batchCost", permission: "reports.batch_cost" },
  { id: "purchasePayment", labelKey: "ropt.purchasePayment", permission: "reports.purchase_payment" },
  { id: "sellPayment", labelKey: "ropt.sellPayment", permission: "reports.sell_payment" },
  { id: "supplierCustomer", labelKey: "ropt.supplierCustomer", permission: "reports.supplier_customer" },
  { id: "expense", labelKey: "ropt.expense", permission: "reports.expense" },
  { id: "activity", labelKey: "ropt.activity", permission: "reports.activity" },
  // Voucher Edit History (Pyae, 2026-12-11): view-only, its OWN
  // toggle — opens with that toggle alone (no reports.view needed)
  // and never shows the full Activity Log.
  { id: "voucherEditHistory", labelKey: "ropt.voucherEditHistory", permission: "reports.voucher_edit_history" },
];

// Reports that consume the sale-location filter (stock / expiry /
// adjustment / expense rows carry their own or no location).
const LOCATION_REPORTS: ReportId[] = [
  "pnl",
  "purchaseSale",
  "trending",
  "productSell",
  "productPurchase",
  "purchasePayment",
  "sellPayment",
  "supplierCustomer",
  "activity",
  "voucherEditHistory",
];

const WEEKDAY_LABELS: Record<number, string> = {
  0: "တနင်္ဂနွေ (Sunday)",
  1: "တနင်္လာ (Monday)",
  2: "အင်္ဂါ (Tuesday)",
  3: "ဗုဒ္ဓဟူး (Wednesday)",
  4: "ကြာသပတေး (Thursday)",
  5: "သောကြာ (Friday)",
  6: "စနေ (Saturday)",
};

const WEEKDAY_LABELS_EN: Record<number, string> = {
  0: "Sunday",
  1: "Monday",
  2: "Tuesday",
  3: "Wednesday",
  4: "Thursday",
  5: "Friday",
  6: "Saturday",
};

const ACTIVITY_LABELS: Record<string, string> = {
  added: "ဘောင်ချာ အသစ် ဖွင့်",
  payment_added: "Payment ထည့်",
  payment_edited: "Payment ပြင်",
  payment_deleted: "Payment ဖျက်",
  voided: "ဘောင်ချာ ပယ်ဖျက်",
  shipping_changed: "Shipping အခြေအနေ ပြောင်း",
  edited: "ဘောင်ချာ ပြင်",
};

const EXPENSE_LABELS: Record<string, string> = {
  delivery: "Delivery",
};

function Panel({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3">
      {children}
    </div>
  );
}

function EmptyNote({ text }: { text: string }) {
  return <p className="mt-3 text-sm text-[var(--dim)]">{text}</p>;
}

/** One summary line as a table row: label (+ subtext) and amount. */
function SummaryRow({
  label,
  sub,
  value,
  strong,
  danger,
  ok,
}: {
  label: string;
  sub?: string;
  value: string;
  strong?: boolean;
  danger?: boolean;
  ok?: boolean;
}) {
  return (
    <tr>
      <Td>
        <p className={`text-sm ${strong ? "font-bold" : "font-semibold"}`}>{label}</p>
        {sub && <p className="text-xs text-[var(--dim)]">{sub}</p>}
      </Td>
      <Td
        numeric
        className={`${strong ? "text-lg font-bold" : "font-bold"} ${
          danger ? "text-[var(--danger)]" : ok ? "text-[var(--ok)]" : ""
        }`}
      >
        {value}
      </Td>
    </tr>
  );
}

/** One profit-by table (products / categories / brands): name, qty,
 * revenue, and the Admin-only cost / profit columns (they exist only
 * when the server sent them — staff rows carry null). */
function GroupList({
  rows,
  emptyText,
  label,
  filename,
  nameHeader,
}: {
  rows: GroupRow[];
  emptyText?: string;
  label: string;
  filename: string;
  nameHeader: string;
}) {
  const { t, lang } = useLang();
  if (rows.length === 0)
    return <EmptyNote text={emptyText ?? t("reports.noSalesPeriod")} />;
  const showCost = rows.some((p) => p.cogs !== null);
  const showProfit = rows.some((p) => p.profit !== null);
  return (
    <>
      <ExportButtons
        data={{
          label,
          filename,
          headers: [
            nameHeader,
            "Qty",
            "Sales",
            ...(showCost ? ["Cost"] : []),
            ...(showProfit ? ["Profit"] : []),
          ],
          rows: rows.map((p) => [
            p.name,
            p.qty,
            p.revenue,
            ...(showCost ? [p.cogs ?? ""] : []),
            ...(showProfit ? [p.profit ?? ""] : []),
          ]),
        }}
      />
      <DataTable ariaLabel={label} minWidth={620}>
        <thead>
          <tr>
            <Th>{nameHeader}</Th>
            <Th numeric>Qty</Th>
            <Th numeric>{lang === "en" ? "Sales" : "ရောင်းအား"}</Th>
            {showCost && <Th numeric>{lang === "en" ? "Cost" : "ဝယ်ဈေး"}</Th>}
            {showProfit && <Th numeric>{lang === "en" ? "Profit" : "အမြတ်"}</Th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.name}>
              <Td className="min-w-52 font-semibold">{p.name}</Td>
              <Td numeric>{num(p.qty)} ခု</Td>
              <Td numeric>{ks(p.revenue)}</Td>
              {showCost && <Td numeric>{p.cogs !== null ? ks(p.cogs) : "—"}</Td>}
              {showProfit && (
                <Td
                  numeric
                  className={`font-bold ${
                    p.profit !== null && p.profit < 0
                      ? "text-[var(--danger)]"
                      : "text-[var(--ok)]"
                  }`}
                >
                  {p.profit !== null
                    ? `${p.profit < 0 ? "−" : "+"}${ks(Math.abs(p.profit))}`
                    : "—"}
                </Td>
              )}
            </tr>
          ))}
        </tbody>
      </DataTable>
    </>
  );
}

type ProfitTab = "products" | "categories" | "brands" | "locations" | "invoice" | "date" | "day" | "customer";

const PROFIT_TABS: { id: ProfitTab; labelKey: string }[] = [
  { id: "products", labelKey: "ptab.products" },
  { id: "categories", labelKey: "ptab.categories" },
  { id: "brands", labelKey: "ptab.brands" },
  { id: "locations", labelKey: "ptab.locations" },
  { id: "invoice", labelKey: "ptab.invoice" },
  { id: "date", labelKey: "ptab.date" },
  { id: "day", labelKey: "ptab.day" },
  { id: "customer", labelKey: "ptab.customer" },
];

/** Per-tab search hint key for the profit-by search box. */
const PROFIT_SEARCH_HINTS: Record<ProfitTab, string> = {
  products: "psearch.products",
  categories: "psearch.categories",
  brands: "psearch.brands",
  locations: "psearch.locations",
  invoice: "psearch.invoice",
  date: "psearch.date",
  day: "psearch.day",
  customer: "psearch.customer",
};

function ProfitLossReport({ r }: { r: ReportData }) {
  const { label: locLabel } = useLocations();
  const { t, lang } = useLang();
  const [tab, setTab] = useState<ProfitTab>("products");
  // Search over the ACTIVE profit-by tab's rows only (Pyae, 2026-12-02):
  // product / category / brand / location names, invoice no, the date as
  // shown (DD-MM-YYYY), weekday names, customer name or phone.
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const hit = (...fields: string[]) =>
    q === "" || fields.some((f) => f.toLowerCase().includes(q));
  const noMatch = q !== "";
  const noMatchText =
    lang === "en"
      ? `No matches for “${query.trim()}”`
      : `“${query.trim()}” နဲ့ ကိုက်ညီတာ မတွေ့ပါ`;
  const filteredLocations = r.byLocation.filter((l) =>
    hit(locLabel(l.location), l.location),
  );
  const filteredInvoices = r.byInvoice.filter((v) => hit(v.voucherNo));
  const filteredDays = r.byDay.filter((d) => hit(fmtDay(d.day), d.day));
  const filteredWeekdays = [1, 2, 3, 4, 5, 6, 0].filter((wd) =>
    hit(WEEKDAY_LABELS[wd] ?? "", WEEKDAY_LABELS_EN[wd] ?? ""),
  );
  const filteredCustomers = r.byCustomer.filter((c) => hit(c.name, c.phone));
  const showProfit = r.canViewProfit;
  const margin =
    showProfit && r.grossProfit !== null && r.revenue > 0
      ? Math.round((r.grossProfit / r.revenue) * 1000) / 10
      : 0;
  const profitTd = (profit: number | null | undefined) => (
    <Td
      numeric
      className={`font-bold ${
        profit !== null && profit !== undefined && profit < 0
          ? "text-[var(--danger)]"
          : "text-[var(--ok)]"
      }`}
    >
      {profit !== null && profit !== undefined
        ? `${profit < 0 ? "−" : "+"}${ks(Math.abs(profit))}`
        : "—"}
    </Td>
  );

  if (!showProfit) {
    // Profit & Loss is an Admin-only report: staff see the lock note and
    // the operational sales total only — every profit / cost figure is
    // null from the server, so nothing more can render here.
    return (
      <>
        <p className="mt-3 rounded-lg bg-[var(--surface-alt)] px-3.5 py-2.5 text-sm font-semibold text-[var(--dim)]">
          {t("pnl.locked")}
        </p>
        <ExportButtons
          data={{
            label: "Profit and Loss",
            filename: "profit-and-loss",
            headers: ["Item", "Amount"],
            rows: [[t("pnl.totalSales"), r.revenue]],
          }}
        />
        <DataTable ariaLabel={t("ropt.pnl")} minWidth={420}>
          <thead>
            <tr>
              <Th>Item</Th>
              <Th numeric>Amount</Th>
            </tr>
          </thead>
          <tbody>
            <SummaryRow
              label={t("pnl.totalSales")}
              sub={
                lang === "en"
                  ? `${num(r.voucherCount)} vouchers · ${num(r.itemsSold)} items`
                  : `${num(r.voucherCount)} စောင် · ${num(r.itemsSold)} ခု`
              }
              value={ks(r.revenue)}
              strong
            />
          </tbody>
        </DataTable>
      </>
    );
  }

  return (
    <>
      <ExportButtons
        data={{
          label: "Profit and Loss",
          filename: "profit-and-loss",
          headers: ["Item", "Amount"],
          rows: [
            [t("pnl.totalSales"), r.revenue],
            [t("pnl.closingStock"), r.closingStockCost ?? ""],
            [t("pnl.cogs"), r.cogs ?? ""],
            [t("pnl.gross"), r.grossProfit ?? ""],
            ...(r.totalExpense > 0
              ? [[t("pnl.totalExpense"), -r.totalExpense] as (string | number)[]]
              : []),
            ...(r.totalPayroll !== null && r.totalPayroll > 0
              ? [[t("pnl.payroll"), -r.totalPayroll] as (string | number)[]]
              : []),
            ...(r.adjustmentNet !== null && r.adjustmentNet !== 0
              ? [
                  [
                    r.adjustmentNet < 0 ? t("pnl.adjLoss") : t("pnl.adjGain"),
                    r.adjustmentNet,
                  ] as (string | number)[],
                ]
              : []),
            [t("pnl.net"), r.netProfit ?? ""],
          ],
        }}
      />
      <DataTable ariaLabel={t("ropt.pnl")} minWidth={420}>
        <thead>
          <tr>
            <Th>Item</Th>
            <Th numeric>Amount</Th>
          </tr>
        </thead>
        <tbody>
          <SummaryRow
            label={t("pnl.totalSales")}
            sub={
              lang === "en"
                ? `${num(r.voucherCount)} vouchers · ${num(r.itemsSold)} items sold`
                : `${num(r.voucherCount)} စောင် · ${num(r.itemsSold)} ခု ရောင်းထွက်`
            }
            value={ks(r.revenue)}
            strong
          />
          <SummaryRow
            label={t("pnl.closingStock")}
            sub={
              lang === "en"
                ? r.closingStockSale !== null
                  ? `Current stock at purchase price · at sale price ${ks(r.closingStockSale)}`
                  : "Current stock at purchase price"
                : r.closingStockSale !== null
                  ? `လက်ကျန် stock တန်ဖိုး ဝယ်ဈေးနဲ့ · ရောင်းဈေးနဲ့ဆို ${ks(r.closingStockSale)}`
                  : "လက်ကျန် stock တန်ဖိုး ဝယ်ဈေးနဲ့"
            }
            value={r.closingStockCost !== null ? ks(r.closingStockCost) : "—"}
          />
          <SummaryRow
            label={t("pnl.cogs")}
            sub={t("pnl.cogsSub")}
            value={r.cogs !== null ? ks(r.cogs) : "—"}
          />
          <SummaryRow
            label={t("pnl.gross")}
            sub={`Total Sales − COGS · Margin ${margin}%`}
            value={r.grossProfit !== null ? ks(r.grossProfit) : "—"}
            strong
            ok={r.grossProfit !== null && r.grossProfit >= 0}
            danger={r.grossProfit !== null && r.grossProfit < 0}
          />
          {r.totalExpense > 0 && (
            <SummaryRow
              label={t("pnl.totalExpense")}
              sub={
                r.deliveryExpense > 0
                  ? lang === "en"
                    ? `Including Delivery expenses ${ks(r.deliveryExpense)}`
                    : `Delivery အသုံးစရိတ် ${ks(r.deliveryExpense)} အပါအဝင်`
                  : undefined
              }
              value={`−${ks(r.totalExpense)}`}
              danger
            />
          )}
          {r.totalPayroll !== null && r.totalPayroll > 0 && (
            <SummaryRow label={t("pnl.payroll")} value={`−${ks(r.totalPayroll)}`} danger />
          )}
          {r.adjustmentNet !== null && r.adjustmentNet < 0 && (
            <SummaryRow
              label={t("pnl.adjLoss")}
              sub={t("pnl.adjLossSub")}
              value={`−${ks(Math.abs(r.adjustmentNet))}`}
              danger
            />
          )}
          {r.adjustmentNet !== null && r.adjustmentNet > 0 && (
            <SummaryRow
              label={t("pnl.adjGain")}
              sub={t("pnl.adjGainSub")}
              value={`+${ks(r.adjustmentNet)}`}
              ok
            />
          )}
          <SummaryRow
            label={t("pnl.net")}
            sub={t("pnl.netSub")}
            value={r.netProfit !== null ? ks(r.netProfit) : "—"}
            strong
            ok={r.netProfit !== null && r.netProfit >= 0}
            danger={r.netProfit !== null && r.netProfit < 0}
          />
        </tbody>
      </DataTable>
      <p className="mt-2 text-xs text-[var(--dim)]">{t("pnl.note")}</p>

      {/* Profit-by tabs — products / categories / brands / locations /
          invoice / date / day / customer. No service-staff tab: this POS
          does not track commissions. */}
      <div className="mt-4 flex flex-wrap gap-1.5" role="group" aria-label={t("reports.profitTabsAria")}>
        {PROFIT_TABS.map((tb) => (
          <button
            key={tb.id}
            type="button"
            onClick={() => {
              setTab(tb.id);
              setQuery("");
            }}
            aria-pressed={tab === tb.id}
            className={`rounded-full px-3 py-1.5 text-[13px] font-semibold ${
              tab === tb.id
                ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                : "bg-[var(--surface-alt)] text-[var(--dim)]"
            }`}
          >
            {t(tb.labelKey)}
          </button>
        ))}
      </div>

      {/* Search box — filters only the active tab's rows below. */}
      <div className="relative mt-3">
        <svg
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--dim)]"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t(PROFIT_SEARCH_HINTS[tab])}
          aria-label={t("reports.searchAria")}
          className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] py-2 pl-9 pr-9 text-sm text-[var(--text)]"
        />
        {query !== "" && (
          <button
            type="button"
            onClick={() => setQuery("")}
            aria-label={t("reports.clearSearch")}
            className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-base leading-none text-[var(--dim)]"
          >
            ×
          </button>
        )}
      </div>

      {tab === "products" && (
        <GroupList
          rows={r.byProduct.filter((p) => hit(p.name))}
          emptyText={noMatch ? noMatchText : t("reports.noSalesPeriod")}
          label="Profit by Product"
          filename="profit-by-product"
          nameHeader="Product"
        />
      )}
      {tab === "categories" && (
        <GroupList
          rows={r.byCategory.filter((p) => hit(p.name))}
          emptyText={noMatch ? noMatchText : t("reports.noSalesPeriod")}
          label="Profit by Category"
          filename="profit-by-category"
          nameHeader="Category"
        />
      )}
      {tab === "brands" && (
        <GroupList
          rows={r.byBrand.filter((p) => hit(p.name))}
          emptyText={noMatch ? noMatchText : t("reports.noSalesPeriod")}
          label="Profit by Brand"
          filename="profit-by-brand"
          nameHeader="Brand"
        />
      )}
      {tab === "locations" &&
        (filteredLocations.length === 0 ? (
          <EmptyNote text={noMatch ? noMatchText : t("reports.noSalesPeriod")} />
        ) : (
          <>
            <ExportButtons
              data={{
                label: "Profit by Location",
                filename: "profit-by-location",
                headers: ["Location", "Vouchers", "Sales", "Profit"],
                rows: filteredLocations.map((l) => [
                  locLabel(l.location),
                  l.vouchers,
                  l.revenue,
                  l.profit ?? "",
                ]),
              }}
            />
            <DataTable ariaLabel="Profit by Location" minWidth={560}>
              <thead>
                <tr>
                  <Th>Location</Th>
                  <Th numeric>Vouchers</Th>
                  <Th numeric>{lang === "en" ? "Sales" : "ရောင်းအား"}</Th>
                  <Th numeric>{lang === "en" ? "Profit" : "အမြတ်"}</Th>
                </tr>
              </thead>
              <tbody>
                {filteredLocations.map((l) => (
                  <tr key={l.location}>
                    <Td className="font-semibold">{locLabel(l.location)}</Td>
                    <Td numeric>{num(l.vouchers)} စောင်</Td>
                    <Td numeric>{ks(l.revenue)}</Td>
                    {profitTd(l.profit)}
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </>
        ))}
      {tab === "invoice" &&
        (filteredInvoices.length === 0 ? (
          <EmptyNote text={noMatch ? noMatchText : t("reports.noInvoicePeriod")} />
        ) : (
          <>
            <ExportButtons
              data={{
                label: "Profit by Invoice",
                filename: "profit-by-invoice",
                headers: ["Date", "Invoice No", "Customer name", "Location", "Sales", "Profit"],
                rows: filteredInvoices.map((v) => [
                  fmtDateTime(v.date),
                  v.voucherNo,
                  v.customerName,
                  locLabel(v.location),
                  v.revenue,
                  v.profit ?? "",
                ]),
              }}
            />
            <DataTable ariaLabel="Profit by Invoice" minWidth={820}>
              <thead>
                <tr>
                  <Th>Date</Th>
                  <Th>Invoice No</Th>
                  <Th>Customer name</Th>
                  <Th>Location</Th>
                  <Th numeric>{lang === "en" ? "Sales" : "ရောင်းအား"}</Th>
                  <Th numeric>{lang === "en" ? "Profit" : "အမြတ်"}</Th>
                </tr>
              </thead>
              <tbody>
                {filteredInvoices.map((v) => (
                  <tr key={v.voucherNo}>
                    <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(v.date)}</Td>
                    <Td className="whitespace-nowrap font-semibold">{v.voucherNo}</Td>
                    <Td className="min-w-40">{v.customerName}</Td>
                    <Td className="whitespace-nowrap">{locLabel(v.location)}</Td>
                    <Td numeric>{ks(v.revenue)}</Td>
                    {profitTd(v.profit)}
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </>
        ))}
      {tab === "date" &&
        (filteredDays.length === 0 ? (
          <EmptyNote text={noMatch ? noMatchText : t("reports.noSalesPeriod")} />
        ) : (
          <>
            <ExportButtons
              data={{
                label: "Profit by Date",
                filename: "profit-by-date",
                headers: ["Date", "Vouchers", "Sales", "Profit"],
                rows: filteredDays.map((d) => [fmtDay(d.day), d.vouchers, d.revenue, d.profit ?? ""]),
              }}
            />
            <DataTable ariaLabel="Profit by Date" minWidth={560}>
              <thead>
                <tr>
                  <Th>Date</Th>
                  <Th numeric>Vouchers</Th>
                  <Th numeric>{lang === "en" ? "Sales" : "ရောင်းအား"}</Th>
                  <Th numeric>{lang === "en" ? "Profit" : "အမြတ်"}</Th>
                </tr>
              </thead>
              <tbody>
                {filteredDays.map((d) => (
                  <tr key={d.day}>
                    <Td className="whitespace-nowrap font-semibold tabular-nums">{fmtDay(d.day)}</Td>
                    <Td numeric>{num(d.vouchers)} စောင်</Td>
                    <Td numeric>{ks(d.revenue)}</Td>
                    {profitTd(d.profit)}
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </>
        ))}
      {tab === "day" &&
        (filteredWeekdays.length === 0 ? (
          <EmptyNote text={noMatchText} />
        ) : (
          <>
            <ExportButtons
              data={{
                label: "Profit by Day",
                filename: "profit-by-day",
                headers: ["Day", "Vouchers", "Sales", "Profit"],
                rows: filteredWeekdays.map((wd) => {
                  const d = r.byWeekday.find((x) => x.weekday === wd);
                  return [
                    WEEKDAY_LABELS_EN[wd] ?? "",
                    d?.vouchers ?? 0,
                    d?.revenue ?? 0,
                    d?.profit ?? "",
                  ];
                }),
              }}
            />
            <DataTable ariaLabel="Profit by Day" minWidth={560}>
              <thead>
                <tr>
                  <Th>Day</Th>
                  <Th numeric>Vouchers</Th>
                  <Th numeric>{lang === "en" ? "Sales" : "ရောင်းအား"}</Th>
                  <Th numeric>{lang === "en" ? "Profit" : "အမြတ်"}</Th>
                </tr>
              </thead>
              <tbody>
                {filteredWeekdays.map((wd) => {
                  const d = r.byWeekday.find((x) => x.weekday === wd);
                  return (
                    <tr key={wd}>
                      <Td className="font-semibold">
                        {lang === "en" ? WEEKDAY_LABELS_EN[wd] : WEEKDAY_LABELS[wd]}
                      </Td>
                      <Td numeric>{num(d?.vouchers ?? 0)} စောင်</Td>
                      <Td numeric>{ks(d?.revenue ?? 0)}</Td>
                      {profitTd(d?.profit)}
                    </tr>
                  );
                })}
              </tbody>
            </DataTable>
          </>
        ))}
      {tab === "customer" &&
        (filteredCustomers.length === 0 ? (
          <EmptyNote text={noMatch ? noMatchText : t("reports.noSalesPeriod")} />
        ) : (
          <>
            <ExportButtons
              data={{
                label: "Profit by Customer",
                filename: "profit-by-customer",
                headers: ["Customer name", "Phone", "Vouchers", "Sales", "Profit"],
                rows: filteredCustomers.map((c) => [
                  c.name,
                  c.phone,
                  c.vouchers,
                  c.revenue,
                  c.profit ?? "",
                ]),
              }}
            />
            <DataTable ariaLabel="Profit by Customer" minWidth={720}>
              <thead>
                <tr>
                  <Th>Customer name</Th>
                  <Th>Phone</Th>
                  <Th numeric>Vouchers</Th>
                  <Th numeric>{lang === "en" ? "Sales" : "ရောင်းအား"}</Th>
                  <Th numeric>{lang === "en" ? "Profit" : "အမြတ်"}</Th>
                </tr>
              </thead>
              <tbody>
                {filteredCustomers.map((c) => (
                  <tr key={c.name}>
                    <Td className="min-w-44 font-semibold">{c.name}</Td>
                    <Td className="whitespace-nowrap tabular-nums">{c.phone || "—"}</Td>
                    <Td numeric>{num(c.vouchers)} စောင်</Td>
                    <Td numeric>{ks(c.revenue)}</Td>
                    {profitTd(c.profit)}
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </>
        ))}
    </>
  );
}

function MethodSummary({ rows }: { rows: { method: string; amount: number; count: number }[] }) {
  const { paymentLabel } = useLocations();
  if (rows.length === 0) return null;
  return (
    <DataTable ariaLabel="Payment Method Summary" minWidth={420}>
      <thead>
        <tr>
          <Th>Payment Method</Th>
          <Th numeric>Count</Th>
          <Th numeric>Amount</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((m) => (
          <tr key={m.method}>
            <Td>{paymentLabel(m.method)}</Td>
            <Td numeric>{num(m.count)} ကြိမ်</Td>
            <Td numeric className="font-bold">{ks(m.amount)}</Td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}

/** Purchase detail popup behind a Product Purchase Report
 * Reference No (Pyae, 2026-12-11): the whole purchase — every line,
 * totals, who recorded / edited it, invoice photos. Supplier, note,
 * costs and photos only exist in the payload for an Admin login
 * (the server sends null / empty to staff), so this renders exactly
 * what arrived and nothing more. */
function PurchaseReportDetailModal({
  purchaseId,
  onClose,
}: {
  purchaseId: number;
  onClose: () => void;
}) {
  const { label: locLabel } = useLocations();
  const { viewerAuth, isAdmin } = useAuth();
  const q = useQuery({
    queryKey: ["purchaseReportDetail", purchaseId, isAdmin ? "admin" : "staff"],
    queryFn: () => api.getPurchaseReportDetail({ purchaseId, viewerAuth }),
  });
  const pur = q.data?.purchase;
  const showCost = q.data?.canViewCost ?? false;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={pur ? `${pur.referenceNo} Purchase detail` : "Purchase detail"}
        className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]"
      >
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-lg font-bold text-[var(--text)]">
              Purchase detail
              {pur && (
                <span className="ml-1.5 text-sm font-semibold text-[var(--dim)]">
                  ( {pur.referenceNo} )
                </span>
              )}
            </h3>
            <button
              type="button"
              onClick={onClose}
              aria-label="Purchase detail ပိတ်မယ်"
              className="rounded-full bg-[var(--surface-alt)] px-4 py-1 text-sm font-semibold text-[var(--text)]"
            >
              ပိတ်မယ်
            </button>
          </div>

          {q.isPending && (
            <p className="py-8 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
          )}
          {q.error && (
            <p className="py-8 text-center font-semibold text-[var(--danger)]">
              {q.error.message}
            </p>
          )}
          {pur && (
            <>
              <div className="rounded-lg bg-[var(--surface-alt)] px-3 py-2.5 text-sm text-[var(--text)]">
                <p>
                  <span className="font-semibold text-[var(--dim)]">Date:</span>{" "}
                  {fmtDateTime(pur.date)} · {locLabel(pur.location)}
                </p>
                {pur.supplier !== null && (
                  <p className="mt-0.5">
                    <span className="font-semibold text-[var(--dim)]">Supplier:</span>{" "}
                    <span className="font-semibold">
                      {pur.supplier || "Supplier မထည့်ထား"}
                    </span>
                  </p>
                )}
                {pur.note !== null && pur.note !== "" && (
                  <p className="mt-0.5">
                    <span className="font-semibold text-[var(--dim)]">မှတ်ချက်:</span>{" "}
                    {pur.note}
                  </p>
                )}
                {pur.createdBy && (
                  <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                    ထည့်ခဲ့သူ:{" "}
                    <span className="font-semibold text-[var(--text)]">
                      {pur.createdBy}
                    </span>
                  </p>
                )}
                {pur.editedAt && (
                  <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                    ပြင်ခဲ့သူ:{" "}
                    <span className="font-semibold text-[var(--text)]">
                      {pur.editedBy || "—"}
                    </span>{" "}
                    · {fmtDateTime(pur.editedAt)}
                  </p>
                )}
              </div>

              <DataTable
                ariaLabel={`${pur.referenceNo} ပစ္စည်းစာရင်း`}
                minWidth={showCost ? 780 : 560}
              >
                <thead>
                  <tr>
                    <Th>Product</Th>
                    <Th>SKU</Th>
                    <Th numeric>Qty</Th>
                    {showCost && <Th numeric>ဝယ်ဈေး</Th>}
                    {showCost && <Th numeric>Subtotal</Th>}
                    <Th>Exp</Th>
                  </tr>
                </thead>
                <tbody>
                  {pur.items.map((it) => (
                    <tr key={it.id}>
                      <Td className="min-w-52 font-semibold">
                        {it.productName}
                        {it.optionName && (
                          <span className="font-normal text-[var(--dim)]">
                            {" "}
                            ({it.optionName})
                          </span>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap tabular-nums">{it.sku || "—"}</Td>
                      <Td numeric>{num(it.qty)}</Td>
                      {showCost && (
                        <Td numeric>
                          {it.unitCost !== null ? ks(it.unitCost) : "—"}
                        </Td>
                      )}
                      {showCost && (
                        <Td numeric className="font-bold">
                          {it.subtotal !== null ? ks(it.subtotal) : "—"}
                        </Td>
                      )}
                      <Td className="whitespace-nowrap">
                        {it.expiryDate ? fmtDate(it.expiryDate) : "Expiry မရှိ"}
                      </Td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-[var(--border)] bg-[var(--surface-alt)] font-bold">
                    <Td colSpan={2}>စုစုပေါင်း</Td>
                    <Td numeric>{num(pur.totalQty)} ခု</Td>
                    {showCost && <Td numeric>—</Td>}
                    {showCost && (
                      <Td numeric>
                        {pur.totalSubtotal !== null ? ks(pur.totalSubtotal) : "—"}
                      </Td>
                    )}
                    <Td />
                  </tr>
                </tfoot>
              </DataTable>

              {pur.imageUrls.length > 0 && (
                <div className="mt-3">
                  <p className="text-xs font-semibold text-[var(--dim)]">
                    Supplier ဘောင်ချာ / Invoice ပုံ ({num(pur.imageUrls.length)})
                  </p>
                  <div className="mt-1.5 grid gap-2 sm:grid-cols-3">
                    {pur.imageUrls.map((url, i) => (
                      <img
                        key={url}
                        src={url}
                        alt={`Purchase ဘောင်ချာ ပုံ ${num(i + 1)}`}
                        className="max-h-64 w-full rounded-xl border border-[var(--border)] object-contain"
                      />
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function ReportsScreen() {
  const { saleLocs, stockLocs, label: locLabel, paymentLabel } = useLocations();
  const { viewerAuth, isAdmin, can } = useAuth();
  const { t, lang } = useLang();
  // Same standard Date Range filter as every list (default: Today).
  const [range, setRange] = useState<DateRange>(() => presetRangeMs("today"));
  const [locFilter, setLocFilter] = useState<"all" | SaleLocation>("all");
  // Product Purchase Report filters (Pyae, 2026-12-11): its location
  // list is every stock location (Retail / Wholesale / Warehouse /
  // MLM — not just the selling counters the other reports use), so
  // it keeps its own state instead of sharing locFilter; the
  // supplier filter exists only for an Admin login (supplier names
  // never reach staff). Both combine with the date range + search.
  const [purchaseLocFilter, setPurchaseLocFilter] = useState<string>("all");
  const [supplierFilter, setSupplierFilter] = useState<string>("all");
  // Batch ဝယ်ဈေး filters (Pyae, 2026-12-11): location among ALL
  // stock locations + brand — both applied server-side together
  // with the search box (debounced below), so the totals and the
  // export always follow exactly what is shown. Brand "all" = every
  // brand; "" = products with no brand entered.
  const [batchLocFilter, setBatchLocFilter] = useState<string>("all");
  const [batchBrandFilter, setBatchBrandFilter] = useState<string>("all");
  // Reference No tap → that purchase's detail popup.
  const [detailPurchaseId, setDetailPurchaseId] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<ReportId>("pnl");
  // Stock Expiry view (Pyae, 2026-12-11): the 90-day view stays the
  // default; "အားလုံး" (All) shows every live batch that has an
  // expiry date, soonest first.
  const [expiryView, setExpiryView] = useState<"90" | "all">("90");
  // Only the reports this login's role may view (per-report Roles
  // checkboxes). If the selected one is not allowed (e.g. Manager
  // lands here with Profit & Loss preselected), fall back to the
  // first allowed report instead of showing a refused screen.
  // Every report except Voucher Edit History needs reports.view
  // (the tab gate the server also enforces) plus its own key;
  // Voucher Edit History opens on its own toggle alone.
  const allowedOptions = REPORT_OPTIONS.filter((o) =>
    o.id === "voucherEditHistory"
      ? can(o.permission)
      : can("reports.view") && can(o.permission),
  );
  // Activity Log type filter (Pyae, 2026-12-11): all activities, or
  // voucher edits only.
  const [activityType, setActivityType] = useState<"all" | "edited">("all");
  const reportId: ReportId | undefined = allowedOptions.some((o) => o.id === selectedId)
    ? selectedId
    : allowedOptions[0]?.id;
  // Table search (Pyae, 2026-12-09): filters the active report's rows
  // within the date range, like every other list. Profit & Loss keeps
  // its own per-tab search, so this box hides there.
  const [reportQuery, setReportQuery] = useState("");
  const rq = reportQuery.trim().toLowerCase();
  // The Batch ဝယ်ဈေး search runs server-side (with its location /
  // brand filters), so it is debounced instead of refetching on
  // every keystroke.
  const [batchSearch, setBatchSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setBatchSearch(reportQuery.trim()), 300);
    return () => clearTimeout(timer);
  }, [reportQuery]);
  const match = (...fields: (string | null | undefined)[]) =>
    rq === "" || fields.some((f) => (f ?? "").toLowerCase().includes(rq));

  const locArg = locFilter === "all" ? undefined : locFilter;
  const needReport =
    reportId !== undefined &&
    ["pnl", "purchaseSale", "trending", "productSell"].includes(reportId);
  const needHub =
    reportId !== undefined &&
    [
      "purchaseSale",
      "productPurchase",
      "purchasePayment",
      "sellPayment",
      "supplierCustomer",
      "expense",
      "activity",
    ].includes(reportId);
  const needStock = reportId !== undefined && ["stock", "expiry"].includes(reportId);
  const needAdj = reportId === "adjustment";
  const needBatchCost = reportId === "batchCost";
  const needVoucherHistory = reportId === "voucherEditHistory";

  const report = useQuery({
    queryKey: ["report", reportId, range.fromMs, range.toMs, locFilter, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.getReport({
        fromMs: range.fromMs,
        toMs: range.toMs,
        location: locArg,
        report: reportId as "pnl" | "purchaseSale" | "trending" | "productSell",
        viewerAuth,
      }),
    enabled: needReport,
  });
  const hub = useQuery({
    queryKey: [
      "reportsHub",
      reportId,
      range.fromMs,
      range.toMs,
      locFilter,
      purchaseLocFilter,
      supplierFilter,
      isAdmin ? "admin" : "staff",
    ],
    queryFn: () =>
      api.getReportsHub({
        fromMs: range.fromMs,
        toMs: range.toMs,
        // Product Purchase filters on the line's destination among
        // ALL stock locations; the other hub reports keep the
        // sale-location filter.
        location:
          reportId === "productPurchase"
            ? purchaseLocFilter === "all"
              ? undefined
              : purchaseLocFilter
            : locArg,
        supplierKey:
          reportId === "productPurchase" && isAdmin && supplierFilter !== "all"
            ? supplierFilter
            : undefined,
        report: reportId as
          | "purchaseSale"
          | "productPurchase"
          | "purchasePayment"
          | "sellPayment"
          | "supplierCustomer"
          | "expense"
          | "activity",
        viewerAuth,
      }),
    enabled: needHub,
  });
  const stock = useQuery({
    queryKey: ["stockReport", reportId, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.getStockReport({
        today: todayStr(),
        report: reportId as "stock" | "expiry",
        viewerAuth,
      }),
    enabled: needStock,
  });
  const adjustments = useQuery({
    queryKey: ["reportAdjustments", range.fromMs, range.toMs, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.listStockAdjustments({
        limit: 200,
        fromMs: range.fromMs,
        toMs: range.toMs,
        report: "adjustment",
        viewerAuth,
      }),
    enabled: needAdj,
  });

  const batchCost = useQuery({
    queryKey: [
      "batchCostReport",
      batchLocFilter,
      batchBrandFilter,
      batchSearch,
      isAdmin ? "admin" : "staff",
    ],
    queryFn: () =>
      api.getBatchCostReport({
        location: batchLocFilter === "all" ? undefined : batchLocFilter,
        brand: batchBrandFilter === "all" ? undefined : batchBrandFilter,
        search: batchSearch,
        viewerAuth,
      }),
    enabled: needBatchCost,
  });

  const voucherHistory = useQuery({
    queryKey: ["voucherEditHistory", range.fromMs, range.toMs, locFilter],
    queryFn: () =>
      api.listVoucherEditHistory({
        fromMs: range.fromMs,
        toMs: range.toMs,
        location: locArg,
        viewerAuth,
      }),
    enabled: needVoucherHistory,
  });

  const r = report.data;
  const h = hub.data;
  const s = stock.data;

  // Stock Expiry rows — derived from the stock report (which already
  // carries every live batch). "အားလုံး" (All): every live batch WITH
  // an expiry date, soonest first (low to high). Default 90-day view:
  // only batches expiring within 90 days or already expired. Batches
  // with no expiry date can't be sorted by date, so they stay out of
  // both lists — their count shows as a note instead.
  const expiryAllRows = s
    ? s.groups
        .flatMap((g) =>
          g.batches
            .filter((b) => b.daysToExpiry !== null)
            .map((b) => ({
              key: `${g.optionId}-${g.location}-${b.id}`,
              name: g.optionName ? `${g.productName} (${g.optionName})` : g.productName,
              location: g.location,
              expiryDate: b.expiryDate,
              daysToExpiry: b.daysToExpiry ?? 0,
              qty: b.qtyRemaining,
            })),
        )
        .sort((a, b) => a.daysToExpiry - b.daysToExpiry)
    : [];
  const expiryRows =
    expiryView === "all"
      ? expiryAllRows
      : expiryAllRows.filter((b) => b.daysToExpiry <= 90);
  const noExpiryBatchCount = s
    ? s.groups.reduce(
        (n, g) => n + g.batches.filter((b) => b.daysToExpiry === null).length,
        0,
      )
    : 0;

  const adjDocs = adjustments.data?.adjustments ?? [];
  const adjNetChange = adjDocs.reduce((sum, a) => sum + a.totalChange, 0);
  const adjCostImpact = adjustments.data?.canViewCost
    ? adjDocs.reduce((sum, a) => sum + (a.totalCostImpact ?? 0), 0)
    : null;

  if (reportId === undefined) {
    return (
      <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
        <p className="py-10 text-center text-sm text-[var(--dim)]">
          {t("reports.noneAllowed")}
        </p>
      </div>
    );
  }

  const queryError =
    report.error ??
    hub.error ??
    stock.error ??
    adjustments.error ??
    batchCost.error ??
    voucherHistory.error;

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      {/* Report picker — one dropdown listing ONLY the reports this
          role may view (per-report Roles checkboxes). */}
      <label className="block">
        <span className="text-xs font-semibold text-[var(--dim)]">{t("reports.pick")}</span>
        <select
          value={reportId}
          onChange={(e) => { setSelectedId(e.target.value as ReportId); setReportQuery(""); }}
          aria-label={t("reports.pick")}
          className="mt-0.5 w-full max-w-md rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          {allowedOptions.map((o) => (
            <option key={o.id} value={o.id}>
              {t(o.labelKey)}
            </option>
          ))}
        </select>
      </label>

      {queryError && (
        <p className="mt-2 text-sm font-semibold text-[var(--danger)]">
          {queryError.message}
        </p>
      )}

      <div className="mt-3">
        <DateRangeFilter defaultPreset="today" onChange={setRange} />
      </div>
      {LOCATION_REPORTS.includes(reportId) && reportId !== "productPurchase" && (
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
      )}

      {/* Product Purchase filters (Pyae, 2026-12-11): location among
          ALL stock locations (Retail / Wholesale / Warehouse / MLM)
          + supplier — Admin only, because supplier names never
          reach a staff login. Both combine with the date range
          above and the search box below. */}
      {reportId === "productPurchase" && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="min-w-40 flex-1 sm:max-w-56">
            <span className="text-xs font-semibold text-[var(--dim)]">Location</span>
            <select
              value={purchaseLocFilter}
              onChange={(e) => setPurchaseLocFilter(e.target.value)}
              aria-label="Location နဲ့ စစ်ရန်"
              className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
            >
              <option value="all">{t("reports.allLocations")}</option>
              {stockLocs.map((l) => (
                <option key={l.code} value={l.code}>
                  {locLabel(l.code)}
                </option>
              ))}
            </select>
          </label>
          {isAdmin && (
            <label className="min-w-40 flex-1 sm:max-w-64">
              <span className="text-xs font-semibold text-[var(--dim)]">Supplier</span>
              <select
                value={supplierFilter}
                onChange={(e) => setSupplierFilter(e.target.value)}
                aria-label="Supplier နဲ့ စစ်ရန်"
                className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
              >
                <option value="all">Supplier အားလုံး</option>
                {(h?.productPurchase.suppliers ?? []).map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                ))}
                {supplierFilter !== "all" &&
                  !(h?.productPurchase.suppliers ?? []).some(
                    (s) => s.key === supplierFilter,
                  ) && <option value={supplierFilter}>ရွေးထားတဲ့ Supplier</option>}
              </select>
            </label>
          )}
          {(purchaseLocFilter !== "all" ||
            supplierFilter !== "all" ||
            reportQuery !== "") && (
            <button
              type="button"
              onClick={() => {
                setPurchaseLocFilter("all");
                setSupplierFilter("all");
                setReportQuery("");
              }}
              className="py-2 text-[13px] font-semibold text-[var(--accent)] underline underline-offset-2"
            >
              Filter တွေ ရှင်းမယ်
            </button>
          )}
        </div>
      )}

      {/* Batch ဝယ်ဈေး filters (Pyae, 2026-12-11): location among
          ALL stock locations (Retail / Wholesale / Warehouse / MLM,
          plus any code still holding batches) + brand. Both combine
          with the search box below; totals + export follow. */}
      {reportId === "batchCost" && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="min-w-40 flex-1 sm:max-w-56">
            <span className="text-xs font-semibold text-[var(--dim)]">Location</span>
            <select
              value={batchLocFilter}
              onChange={(e) => setBatchLocFilter(e.target.value)}
              aria-label="Location နဲ့ စစ်ရန်"
              className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
            >
              <option value="all">{t("reports.allLocations")}</option>
              {stockLocs.map((l) => (
                <option key={l.code} value={l.code}>
                  {locLabel(l.code)}
                </option>
              ))}
              {(batchCost.data?.locations ?? [])
                .filter((code) => !stockLocs.some((l) => l.code === code))
                .map((code) => (
                  <option key={code} value={code}>
                    {locLabel(code)}
                  </option>
                ))}
            </select>
          </label>
          <label className="min-w-40 flex-1 sm:max-w-64">
            <span className="text-xs font-semibold text-[var(--dim)]">Brand</span>
            <select
              value={batchBrandFilter}
              onChange={(e) => setBatchBrandFilter(e.target.value)}
              aria-label="Brand နဲ့ စစ်ရန်"
              className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
            >
              <option value="all">Brand အားလုံး</option>
              {(batchCost.data?.brands ?? []).map((b) => (
                <option key={b || "__none__"} value={b}>
                  {b || "Brand မရှိ"}
                </option>
              ))}
              {batchBrandFilter !== "all" &&
                !(batchCost.data?.brands ?? []).includes(batchBrandFilter) && (
                  <option value={batchBrandFilter}>
                    {batchBrandFilter || "Brand မရှိ"}
                  </option>
                )}
            </select>
          </label>
          {(batchLocFilter !== "all" ||
            batchBrandFilter !== "all" ||
            reportQuery !== "") && (
            <button
              type="button"
              onClick={() => {
                setBatchLocFilter("all");
                setBatchBrandFilter("all");
                setReportQuery("");
              }}
              className="py-2 text-[13px] font-semibold text-[var(--accent)] underline underline-offset-2"
            >
              Filter တွေ ရှင်းမယ်
            </button>
          )}
        </div>
      )}

      {reportId !== "pnl" && (
        <input
          {...FIELDS.getBatchCostReport.search}
          type="search"
          value={reportQuery}
          onChange={(e) => setReportQuery(e.target.value)}
          placeholder={lang === "en" ? "Search in this report…" : "ဒီ report ထဲမှာ ရှာပါ…"}
          aria-label={lang === "en" ? "Search in this report" : "ဒီ report ထဲမှာ ရှာရန်"}
          className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
      )}

      {/* ---------- Profit & Loss ---------- */}
      {reportId === "pnl" && (
        <>
          {report.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {r && <ProfitLossReport r={r} />}
        </>
      )}

      {/* ---------- Purchase & Sale ---------- */}
      {reportId === "purchaseSale" && (
        <>
          {(report.isPending || hub.isPending) && (
            <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>
          )}
          {h && r && (
            <>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <Panel>
                  <p className="text-[13px] text-[var(--dim)]">စုစုပေါင်း အဝယ် (Purchase)</p>
                  <p className="mt-0.5 text-xl font-bold tabular-nums text-[var(--text)]">
                    {ks(h.purchaseSale.purchaseTotal)}
                  </p>
                  <p className="text-xs text-[var(--dim)]">
                    {num(h.purchaseSale.purchaseCount)} စောင် · {num(h.purchaseSale.purchaseQty)} ခု ဝင်
                  </p>
                </Panel>
                <Panel>
                  <p className="text-[13px] text-[var(--dim)]">စုစုပေါင်း အရောင်း (Sale)</p>
                  <p className="mt-0.5 text-xl font-bold tabular-nums text-[var(--text)]">
                    {ks(h.purchaseSale.saleTotal)}
                  </p>
                  <p className="text-xs text-[var(--dim)]">
                    {num(h.purchaseSale.saleVouchers)} စောင် · {num(h.purchaseSale.saleQty)} ခု ရောင်းထွက်
                    {h.purchaseSale.saleDiscount > 0 && (
                      <> · Discount {ks(h.purchaseSale.saleDiscount)}</>
                    )}
                  </p>
                </Panel>
              </div>
              {r.byLocation.filter((l) => match(locLabel(l.location), l.location)).length > 0 && (
                <>
                  <ExportButtons
                    data={{
                      label: "Sales by Location",
                      filename: "sales-by-location",
                      headers: ["Location", "Vouchers", "Sales"],
                      rows: r.byLocation
                        .filter((l) => match(locLabel(l.location), l.location))
                        .map((l) => [locLabel(l.location), l.vouchers, l.revenue]),
                    }}
                  />
                  <DataTable ariaLabel="Sales by Location" minWidth={520}>
                    <thead>
                      <tr>
                        <Th>Location</Th>
                        <Th numeric>Vouchers</Th>
                        <Th numeric>Sales</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.byLocation
                        .filter((l) => match(locLabel(l.location), l.location))
                        .map((l) => (
                          <tr key={l.location}>
                            <Td className="font-semibold">{locLabel(l.location)}</Td>
                            <Td numeric>{num(l.vouchers)} စောင်</Td>
                            <Td numeric className="font-bold">{ks(l.revenue)}</Td>
                          </tr>
                        ))}
                    </tbody>
                  </DataTable>
                </>
              )}
              {r.bySource.filter((x) => match(sourceLabel(x.channel, x.page), x.channel, x.page)).length > 0 && (
                <>
                  <ExportButtons
                    data={{
                      label: "Sales by Source",
                      filename: "sales-by-source",
                      headers: ["Source", "Vouchers", "Sales"],
                      rows: r.bySource
                        .filter((x) => match(sourceLabel(x.channel, x.page), x.channel, x.page))
                        .map((x) => [sourceLabel(x.channel, x.page), x.vouchers, x.revenue]),
                    }}
                  />
                  <DataTable ariaLabel="Sales by Source" minWidth={520}>
                    <thead>
                      <tr>
                        <Th>Source</Th>
                        <Th numeric>Vouchers</Th>
                        <Th numeric>Sales</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.bySource
                        .filter((x) => match(sourceLabel(x.channel, x.page), x.channel, x.page))
                        .map((x) => (
                          <tr key={`${x.channel}|${x.page}`}>
                            <Td className="font-semibold">{sourceLabel(x.channel, x.page)}</Td>
                            <Td numeric>{num(x.vouchers)} စောင်</Td>
                            <Td numeric className="font-bold">{ks(x.revenue)}</Td>
                          </tr>
                        ))}
                    </tbody>
                  </DataTable>
                </>
              )}
              {r.byPayment.filter((p) => match(paymentLabel(p.method), p.method)).length > 0 && (
                <>
                  <ExportButtons
                    data={{
                      label: "Sales by Payment Method",
                      filename: "sales-by-payment-method",
                      headers: ["Payment Method", "Sales"],
                      rows: r.byPayment
                        .filter((p) => match(paymentLabel(p.method), p.method))
                        .map((p) => [paymentLabel(p.method), p.revenue]),
                    }}
                  />
                  <DataTable ariaLabel="Sales by Payment Method" minWidth={460}>
                    <thead>
                      <tr>
                        <Th>Payment Method</Th>
                        <Th numeric>Sales</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.byPayment
                        .filter((p) => match(paymentLabel(p.method), p.method))
                        .map((p) => (
                          <tr key={p.method}>
                            <Td>{paymentLabel(p.method)}</Td>
                            <Td numeric className="font-bold">{ks(p.revenue)}</Td>
                          </tr>
                        ))}
                    </tbody>
                  </DataTable>
                </>
              )}
              {h.purchaseSale.purchaseCount === 0 && h.purchaseSale.saleVouchers === 0 && (
                <EmptyNote text="ဒီကာလမှာ အဝယ် / အရောင်း မရှိသေးပါ" />
              )}
            </>
          )}
        </>
      )}

      {/* ---------- Stock Report ---------- */}
      {reportId === "stock" && (
        <>
          {stock.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {s && (
            <>
              <Panel>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div>
                    <p className="text-[13px] text-[var(--dim)]">Stock တန်ဖိုး (ဝယ်ဈေး)</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-[var(--text)]">
                      {s.stockValue !== null ? ks(s.stockValue) : "Admin only"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[13px] text-[var(--dim)]">Retail</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-[var(--text)]">
                      {s.stockValueRetail !== null ? ks(s.stockValueRetail) : "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[13px] text-[var(--dim)]">Wholesale</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-[var(--text)]">
                      {s.stockValueWholesale !== null ? ks(s.stockValueWholesale) : "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[13px] text-[var(--dim)]">Warehouse</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-[var(--text)]">
                      {s.stockValueWarehouse !== null ? ks(s.stockValueWarehouse) : "—"}
                    </p>
                  </div>
                </div>
                <p className="mt-2 text-xs text-[var(--dim)]">
                  Stock နည်းနေတာ {num(s.lowStockCount)} မျိုး · သက်တမ်းကုန်တော့မယ် {num(s.expiringSoonCount)} ခု ·
                  သက်တမ်းကုန်ပြီး {num(s.expiredCount)} ခု
                </p>
              </Panel>
              {s.groups.length === 0 ? (
                <EmptyNote text="Stock မရှိသေးပါ" />
              ) : (
                (() => {
                  const groups = s.groups.filter((g) =>
                    match(g.productName, g.optionName, g.brand, locLabel(g.location)),
                  );
                  if (groups.length === 0)
                    return <EmptyNote text={t("common.noResults")} />;
                  return (
                    <>
                      <ExportButtons
                        data={{
                          label: "Stock Report",
                          filename: "stock-report",
                          headers: ["Product", "Brand", "Location", "Batches", "Stock", "Status"],
                          rows: groups.map((g) => [
                            g.optionName ? `${g.productName} (${g.optionName})` : g.productName,
                            g.brand,
                            locLabel(g.location),
                            g.batches.length,
                            g.totalStock,
                            g.lowStock ? "Stock နည်း" : "",
                          ]),
                        }}
                      />
                      <DataTable ariaLabel="Stock Report" minWidth={760}>
                        <thead>
                          <tr>
                            <Th>Product</Th>
                            <Th>Brand</Th>
                            <Th>Location</Th>
                            <Th numeric>Batches</Th>
                            <Th numeric>Stock</Th>
                            <Th>Status</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {groups.slice(0, 100).map((g) => (
                            <tr key={`${g.optionId}-${g.location}`}>
                              <Td className="min-w-52 font-semibold">
                                {g.optionName ? `${g.productName} (${g.optionName})` : g.productName}
                              </Td>
                              <Td>{g.brand || "—"}</Td>
                              <Td className="whitespace-nowrap">{locLabel(g.location)}</Td>
                              <Td numeric>{num(g.batches.length)} ခု</Td>
                              <Td numeric className="font-bold">{num(g.totalStock)} ခု</Td>
                              <Td>
                                {g.lowStock ? (
                                  <span className="rounded bg-[var(--warn-bg)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--warn)]">
                                    Stock နည်း
                                  </span>
                                ) : (
                                  "—"
                                )}
                              </Td>
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                      {groups.length > 100 && (
                        <p className="mt-2 text-xs text-[var(--dim)]">
                          ပထမ ၁၀၀ ပဲ ပြထားပါတယ် — အသေးစိတ်ကို Stock tab မှာ ကြည့်ပါ (Export မှာ အားလုံး ပါပါတယ်)
                        </p>
                      )}
                    </>
                  );
                })()
              )}
            </>
          )}
        </>
      )}

      {/* ---------- Stock Expiry Report ---------- */}
      {reportId === "expiry" && (
        <>
          {stock.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {s && (
            <>
              <Panel>
                <p className="text-sm text-[var(--dim)]">
                  သက်တမ်းကုန်ပြီး <span className="font-bold text-[var(--danger)]">{num(s.expiredCount)} ခု</span> ·
                  ရက် ၉၀ အတွင်း ကုန်တော့မယ်{" "}
                  <span className="font-bold text-[var(--warn)]">{num(s.expiringSoonCount)} ခု</span>
                </p>
              </Panel>
              {/* 90-day view (default) / အားလုံး — every dated live
                  batch, soonest first (Pyae, 2026-12-11). */}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <div
                  className="flex rounded-lg bg-[var(--surface-alt)] p-0.5"
                  role="group"
                  aria-label={t("reports.expiryViewAria")}
                >
                  {(
                    [
                      ["90", t("reports.expiry90")],
                      ["all", t("common.all")],
                    ] as ["90" | "all", string][]
                  ).map(([v, label]) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setExpiryView(v)}
                      aria-pressed={expiryView === v}
                      className={`rounded-md px-3.5 py-1.5 text-sm font-semibold ${expiryView === v ? "bg-[var(--surface)] text-[var(--text)]" : "text-[var(--dim)]"}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {noExpiryBatchCount > 0 && (
                <p className="mt-2 text-[13px] font-semibold text-[var(--warn)]">
                  {lang === "en"
                    ? `⚠ ${num(noExpiryBatchCount)} batches have no expiry date — they can't be sorted by date, so they are not in this list`
                    : `⚠ Expiry date မရှိတဲ့ batch ${num(noExpiryBatchCount)} ခု ရှိပါတယ် — date နဲ့ စီလို့ မရလို့ ဒီစာရင်းထဲ မပါပါ`}
                </p>
              )}
              {expiryRows.length === 0 ? (
                <EmptyNote
                  text={
                    expiryView === "all"
                      ? lang === "en"
                        ? "No batches with an expiry date"
                        : "Expiry date ရှိတဲ့ batch မရှိပါ"
                      : "ရက် ၉၀ အတွင်း သက်တမ်းကုန်မယ့် batch မရှိပါ"
                  }
                />
              ) : (
                (() => {
                  const rows = expiryRows.filter((b) =>
                    match(b.name, locLabel(b.location), b.expiryDate ? fmtDate(b.expiryDate) : ""),
                  );
                  if (rows.length === 0) return <EmptyNote text={t("common.noResults")} />;
                  return (
                    <>
                      <ExportButtons
                        data={{
                          label: "Stock Expiry Report",
                          filename: "stock-expiry-report",
                          headers: ["Product", "Location", "Expiry Date", "Qty", "Days to Expiry"],
                          rows: rows.map((b) => [
                            b.name,
                            locLabel(b.location),
                            b.expiryDate ? fmtDate(b.expiryDate) : "",
                            b.qty,
                            b.daysToExpiry,
                          ]),
                        }}
                      />
                      <DataTable ariaLabel="Stock Expiry Report" minWidth={760}>
                        <thead>
                          <tr>
                            <Th>Product</Th>
                            <Th>Location</Th>
                            <Th>Expiry Date</Th>
                            <Th numeric>Qty</Th>
                            <Th>Status</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((b) => (
                            <tr key={b.key}>
                              <Td className="min-w-52 font-semibold">{b.name}</Td>
                              <Td className="whitespace-nowrap">{locLabel(b.location)}</Td>
                              <Td className="whitespace-nowrap tabular-nums">
                                {b.expiryDate ? fmtDate(b.expiryDate) : "—"}
                              </Td>
                              <Td numeric className="font-bold">{num(b.qty)} ခု</Td>
                              <Td>
                                <span
                                  className={`rounded-md px-2 py-1 text-xs font-bold ${
                                    b.daysToExpiry < 0
                                      ? "bg-[var(--danger-bg)] text-[var(--danger)]"
                                      : b.daysToExpiry <= 90
                                        ? "bg-[var(--warn-bg)] text-[var(--warn)]"
                                        : "bg-[var(--surface-alt)] text-[var(--dim)]"
                                  }`}
                                >
                                  {b.daysToExpiry < 0
                                    ? `ကုန်ပြီး ${num(-b.daysToExpiry)} ရက်`
                                    : `နောက် ${num(b.daysToExpiry)} ရက်`}
                                </span>
                              </Td>
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                    </>
                  );
                })()
              )}
            </>
          )}
        </>
      )}

      {/* ---------- Stock Adjustment Report ---------- */}
      {reportId === "adjustment" && (
        <>
          {adjustments.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {adjustments.data && (
            <>
              <Panel>
                <p className="text-sm text-[var(--dim)]">
                  Adjustment စာရွက် {num(adjDocs.length)} စောင် · အသားတင် ပြောင်းလဲမှု{" "}
                  <span className="font-bold text-[var(--text)]">
                    {adjNetChange > 0 ? "+" : ""}
                    {num(adjNetChange)} ခု
                  </span>
                  {adjCostImpact !== null && (
                    <>
                      {" "}· ဝယ်ဈေး သက်ရောက်မှု{" "}
                      <span
                        className={`font-bold ${adjCostImpact < 0 ? "text-[var(--danger)]" : "text-[var(--ok)]"}`}
                      >
                        {adjCostImpact < 0 ? "−" : "+"}
                        {ks(Math.abs(adjCostImpact))}
                      </span>
                    </>
                  )}
                </p>
              </Panel>
              {adjDocs.length === 0 ? (
                <EmptyNote text="ဒီကာလမှာ Stock Adjustment မရှိသေးပါ" />
              ) : (
                (() => {
                  const docs = adjDocs.filter((a) =>
                    match(
                      a.referenceNo,
                      locLabel(a.location),
                      a.reasonLabel,
                      a.createdBy,
                      a.note,
                      ...a.items.map((it) => it.productName),
                    ),
                  );
                  if (docs.length === 0) return <EmptyNote text={t("common.noResults")} />;
                  const showCost = docs.some((a) => a.totalCostImpact !== null);
                  const flatRows = docs.flatMap((a) =>
                    a.items.map((it) => ({ a, it })),
                  );
                  return (
                    <>
                      <ExportButtons
                        data={{
                          label: "Stock Adjustment Report",
                          filename: "stock-adjustment-report",
                          headers: [
                            "Date",
                            "Reference No",
                            "Location",
                            "Reason",
                            "Product",
                            "System Qty",
                            "Counted Qty",
                            "Change",
                            ...(showCost ? ["Cost Impact"] : []),
                            "Created By",
                            "Note",
                          ],
                          rows: flatRows.map(({ a, it }) => [
                            fmtDateTime(a.createdAt),
                            a.referenceNo,
                            locLabel(a.location),
                            a.reasonLabel,
                            it.optionName ? `${it.productName} (${it.optionName})` : it.productName,
                            it.systemQty,
                            it.countedQty,
                            it.qtyChange,
                            ...(showCost ? [it.costImpact ?? ""] : []),
                            a.createdBy,
                            a.note,
                          ]),
                        }}
                      />
                      <DataTable ariaLabel="Stock Adjustment Report" minWidth={1080}>
                        <thead>
                          <tr>
                            <Th>Date</Th>
                            <Th>Reference No</Th>
                            <Th>Location</Th>
                            <Th>Reason</Th>
                            <Th>Product</Th>
                            <Th numeric>System</Th>
                            <Th numeric>Counted</Th>
                            <Th numeric>Change</Th>
                            {showCost && <Th numeric>Cost Impact</Th>}
                            <Th>Created By</Th>
                            <Th>Note</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {flatRows.map(({ a, it }, i) => (
                            <tr key={`${a.id}-${i}`}>
                              <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(a.createdAt)}</Td>
                              <Td className="whitespace-nowrap font-bold">{a.referenceNo}</Td>
                              <Td className="whitespace-nowrap">{locLabel(a.location)}</Td>
                              <Td className="whitespace-nowrap">{a.reasonLabel}</Td>
                              <Td className="min-w-48 font-semibold">
                                {it.optionName ? `${it.productName} (${it.optionName})` : it.productName}
                              </Td>
                              <Td numeric>{num(it.systemQty)}</Td>
                              <Td numeric>{num(it.countedQty)}</Td>
                              <Td
                                numeric
                                className={`font-bold ${
                                  it.qtyChange < 0 ? "text-[var(--danger)]" : "text-[var(--ok)]"
                                }`}
                              >
                                {it.qtyChange > 0 ? "+" : ""}
                                {num(it.qtyChange)}
                              </Td>
                              {showCost && (
                                <Td numeric>
                                  {it.costImpact !== null
                                    ? `${it.costImpact < 0 ? "−" : "+"}${ks(Math.abs(it.costImpact))}`
                                    : "—"}
                                </Td>
                              )}
                              <Td className="whitespace-nowrap">{a.createdBy || "—"}</Td>
                              <Td className="min-w-36 text-[13px] text-[var(--dim)]">{a.note || "—"}</Td>
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                    </>
                  );
                })()
              )}
            </>
          )}
        </>
      )}

      {/* ---------- Trending Products ---------- */}
      {reportId === "trending" && (
        <>
          {report.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {r &&
            (() => {
              const rows = [...r.byProduct]
                .sort((a, b) => b.qty - a.qty)
                .slice(0, 20)
                .filter((p) => match(p.name));
              if (rows.length === 0)
                return (
                  <EmptyNote
                    text={rq ? t("common.noResults") : "ဒီကာလမှာ အရောင်း မရှိသေးပါ"}
                  />
                );
              const showProfit = rows.some((p) => p.profit !== null);
              return (
                <>
                  <ExportButtons
                    data={{
                      label: "Trending Products",
                      filename: "trending-products",
                      headers: ["Rank", "Product", "Qty Sold", "Sales", ...(showProfit ? ["Profit"] : [])],
                      rows: rows.map((p, i) => [
                        i + 1,
                        p.name,
                        p.qty,
                        p.revenue,
                        ...(showProfit ? [p.profit ?? ""] : []),
                      ]),
                    }}
                  />
                  <DataTable ariaLabel="Trending Products" minWidth={640}>
                    <thead>
                      <tr>
                        <Th numeric>Rank</Th>
                        <Th>Product</Th>
                        <Th numeric>Qty Sold</Th>
                        <Th numeric>Sales</Th>
                        {showProfit && <Th numeric>အမြတ် (Profit)</Th>}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((p, i) => (
                        <tr key={p.name}>
                          <Td numeric className="text-base font-bold text-[var(--accent)]">
                            {num(i + 1)}
                          </Td>
                          <Td className="min-w-52 font-semibold">{p.name}</Td>
                          <Td numeric>{num(p.qty)} ခု</Td>
                          <Td numeric>{ks(p.revenue)}</Td>
                          {showProfit && (
                            <Td
                              numeric
                              className={`font-bold ${
                                p.profit !== null && p.profit < 0
                                  ? "text-[var(--danger)]"
                                  : "text-[var(--ok)]"
                              }`}
                            >
                              {p.profit !== null ? ks(p.profit) : "—"}
                            </Td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </DataTable>
                </>
              );
            })()}
        </>
      )}

      {/* ---------- Product Sell Report ---------- */}
      {reportId === "productSell" && (
        <>
          {report.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {r && (
            <GroupList
              rows={r.byProduct.filter((p) => match(p.name))}
              label="Product Sell Report"
              filename="product-sell-report"
              nameHeader="Product"
            />
          )}
        </>
      )}

      {/* ---------- Product Purchase Report ---------- */}
      {reportId === "productPurchase" && (
        <>
          {hub.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {h &&
            (() => {
              const pp = h.productPurchase;
              // Search narrows the server-filtered rows (date +
              // location + supplier already applied server-side);
              // totals + export below follow exactly what is shown.
              // Supplier is null for staff, so it can never match —
              // searching a supplier name reveals nothing to them.
              const rows = pp.rows.filter((r) =>
                match(
                  fmtDateIso(r.date),
                  r.referenceNo,
                  r.productName,
                  r.optionName,
                  r.sku,
                  r.supplier,
                  locLabel(r.location),
                  r.location,
                  purchaseSegmentLabel(r.segment, lang),
                ),
              );
              if (rows.length === 0)
                return (
                  <EmptyNote
                    text={
                      pp.rows.length === 0 &&
                      purchaseLocFilter === "all" &&
                      supplierFilter === "all" &&
                      rq === ""
                        ? "ဒီကာလမှာ အဝယ် မရှိသေးပါ"
                        : t("common.noResults")
                    }
                  />
                );
              const showCost = pp.canViewCost;
              const totalQty = rows.reduce((sum, r) => sum + r.qty, 0);
              const totalSubtotal = showCost
                ? rows.reduce((sum, r) => sum + (r.subtotal ?? 0), 0)
                : null;
              return (
                <>
                  <ExportButtons
                    data={{
                      label: "Product Purchase Report",
                      filename: "product-purchase-report",
                      headers: [
                        "Date",
                        "Reference No",
                        "Product",
                        "SKU",
                        ...(showCost ? ["Supplier"] : []),
                        "Location",
                        "Status",
                        "Qty",
                        ...(showCost
                          ? [
                              "MLM Unit Cost",
                              "Transport Per Unit",
                              "Unit Cost",
                              "Subtotal",
                            ]
                          : []),
                      ],
                      rows: rows.map((r) => [
                        fmtDateIso(r.date),
                        r.referenceNo,
                        r.optionName
                          ? `${r.productName} (${r.optionName})`
                          : r.productName,
                        r.sku,
                        ...(showCost ? [r.supplier ?? ""] : []),
                        locLabel(r.location),
                        purchaseSegmentLabel(r.segment, lang),
                        r.qty,
                        ...(showCost
                          ? [
                              r.mlmUnitCost ?? "",
                              r.transportPerUnit ?? "",
                              r.unitCost ?? "",
                              r.subtotal ?? "",
                            ]
                          : []),
                      ]),
                    }}
                  />
                  <DataTable
                    ariaLabel="Product Purchase Report"
                    minWidth={showCost ? 1280 : 920}
                  >
                    <thead>
                      <tr>
                        <Th>Date</Th>
                        <Th>Reference No</Th>
                        <Th>Product</Th>
                        <Th>SKU</Th>
                        {showCost && <Th>Supplier</Th>}
                        <Th>Location</Th>
                        <Th numeric>Qty</Th>
                        {showCost && <Th numeric>ဝယ်ဈေး</Th>}
                        {showCost && <Th numeric>Subtotal</Th>}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={`${r.id}-${r.segment}`}>
                          <Td className="whitespace-nowrap tabular-nums">
                            {fmtDateIso(r.date)}
                          </Td>
                          <Td className="whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setDetailPurchaseId(r.purchaseId)}
                              aria-label={`${r.referenceNo} Purchase detail ကြည့်မယ်`}
                              className="font-semibold text-[var(--accent)] underline underline-offset-2"
                            >
                              {r.referenceNo}
                            </button>
                          </Td>
                          <Td className="min-w-52 font-semibold">
                            {r.productName}
                            {r.optionName && (
                              <span className="font-normal text-[var(--dim)]">
                                {" "}
                                ({r.optionName})
                              </span>
                            )}
                            {r.segment !== "standard" && (
                              <span
                                className={`mt-0.5 block w-fit rounded-full px-2 py-px text-[11px] font-bold ${
                                  r.segment === "mlm_landed"
                                    ? "bg-[var(--ok-bg)] text-[var(--ok)]"
                                    : "bg-[var(--warn-bg)] text-[var(--warn)]"
                                }`}
                              >
                                {purchaseSegmentLabel(r.segment, lang)}
                              </span>
                            )}
                          </Td>
                          <Td className="whitespace-nowrap tabular-nums">
                            {r.sku || "—"}
                          </Td>
                          {showCost && (
                            <Td className="min-w-40">
                              {r.supplier || "Supplier မထည့်ထား"}
                            </Td>
                          )}
                          <Td className="whitespace-nowrap">
                            {locLabel(r.location)}
                          </Td>
                          <Td numeric>{num(r.qty)} ခု</Td>
                          {showCost && (
                            <Td numeric>
                              {r.unitCost !== null ? (
                                <>
                                  <span
                                    className={
                                      r.segment === "mlm_landed"
                                        ? "font-bold"
                                        : undefined
                                    }
                                  >
                                    {ks(r.unitCost)}
                                  </span>
                                  {r.segment === "mlm_landed" &&
                                    r.mlmUnitCost !== null &&
                                    r.transportPerUnit !== null && (
                                      <span className="block whitespace-nowrap text-xs font-normal text-[var(--dim)]">
                                        MLM {ks(r.mlmUnitCost)} + ပို့ခ{" "}
                                        {ks(r.transportPerUnit)}
                                      </span>
                                    )}
                                  {r.segment === "mlm_remaining" && (
                                    <span className="block whitespace-nowrap text-xs font-normal text-[var(--dim)]">
                                      MLM ဈေး
                                    </span>
                                  )}
                                </>
                              ) : (
                                "—"
                              )}
                            </Td>
                          )}
                          {showCost && (
                            <Td numeric className="font-bold">
                              {r.subtotal !== null ? ks(r.subtotal) : "—"}
                            </Td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t-2 border-[var(--border)] bg-[var(--surface-alt)] font-bold">
                        <Td colSpan={showCost ? 6 : 5}>စုစုပေါင်း</Td>
                        <Td numeric>{num(totalQty)} ခု</Td>
                        {showCost && <Td numeric>—</Td>}
                        {showCost && (
                          <Td numeric>
                            {totalSubtotal !== null ? ks(totalSubtotal) : "—"}
                          </Td>
                        )}
                      </tr>
                    </tfoot>
                  </DataTable>
                  {rows.some((r) => r.segment !== "standard") && (
                    <p className="mt-2 text-[13px] text-[var(--dim)]">
                      {showCost
                        ? lang === "en"
                          ? "MLM purchases: the qty already received in Yangon is priced at MLM cost + transport (allocated by kg) = Yangon-arrival unit cost; the rest stays at the MLM cost, transport not included yet."
                          : "MLM purchase — ရန်ကုန် ရောက်ပြီးသား qty ကို MLM ဈေး + ပို့ခ (kg နဲ့ ခွဲထားတာ) = ရန်ကုန်အရောက် ဝယ်ဈေးနဲ့ ပြထားပါတယ်။ ကျန်တဲ့ qty က MLM ဈေးနဲ့ပဲ ပြထားပြီး ပို့ခ မပါသေးပါ။"
                        : lang === "en"
                          ? "MLM purchases are split into the qty already received in Yangon and the qty still in MLM."
                          : "MLM purchase — ရန်ကုန် ရောက်ပြီးသား qty နဲ့ MLM မှာ ကျန်နေသေးတဲ့ qty ကို ခွဲပြထားပါတယ်။"}
                    </p>
                  )}
                </>
              );
            })()}
        </>
      )}

      {/* ---------- Batch ဝယ်ဈေး Report ---------- */}
      {reportId === "batchCost" && (
        <>
          {batchCost.isPending && (
            <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>
          )}
          {batchCost.data &&
            (() => {
              const bc = batchCost.data;
              // Cost columns exist only when the server sent them
              // (Admin login) — a toggle-holding non-Admin gets null
              // costs, so neither the columns nor the export carry
              // any cost figure for them.
              const showCost = bc.canViewCost;
              if (bc.rows.length === 0)
                return (
                  <EmptyNote
                    text={
                      batchLocFilter === "all" &&
                      batchBrandFilter === "all" &&
                      batchSearch === ""
                        ? "ကျန်တဲ့ batch မရှိသေးပါ"
                        : t("common.noResults")
                    }
                  />
                );
              return (
                <>
                  <ExportButtons
                    data={{
                      label: "Batch Cost Report",
                      filename: "batch-cost-report",
                      headers: [
                        "Product",
                        "SKU",
                        "Location",
                        "Expiry",
                        "Qty Remaining",
                        ...(showCost ? ["Unit Cost", "Batch Value"] : []),
                      ],
                      rows: bc.rows.map((r) => [
                        r.optionName
                          ? `${r.productName} (${r.optionName})`
                          : r.productName,
                        r.sku,
                        locLabel(r.location),
                        r.expiryDate ? fmtDate(r.expiryDate) : "",
                        r.qtyRemaining,
                        ...(showCost
                          ? [r.unitCost ?? "", r.batchValue ?? ""]
                          : []),
                      ]),
                    }}
                  />
                  <DataTable
                    ariaLabel="Batch Cost Report"
                    minWidth={showCost ? 1080 : 820}
                  >
                    <thead>
                      <tr>
                        <Th>Product</Th>
                        <Th>SKU</Th>
                        <Th>Location</Th>
                        <Th>Expiry</Th>
                        <Th numeric>ကျန် qty</Th>
                        {showCost && <Th numeric>ဝယ်ဈေး</Th>}
                        {showCost && <Th numeric>Batch တန်ဖိုး</Th>}
                      </tr>
                    </thead>
                    <tbody>
                      {bc.rows.map((r) => (
                        <tr key={r.batchId}>
                          <Td className="min-w-52 font-semibold">
                            {r.productName}
                            {r.optionName && (
                              <span className="font-normal text-[var(--dim)]">
                                {" "}
                                ({r.optionName})
                              </span>
                            )}
                            {r.brand && (
                              <span className="block text-xs font-normal text-[var(--dim)]">
                                {r.brand}
                              </span>
                            )}
                          </Td>
                          <Td className="whitespace-nowrap tabular-nums">
                            {r.sku || "—"}
                          </Td>
                          <Td className="whitespace-nowrap">
                            {locLabel(r.location)}
                          </Td>
                          <Td className="whitespace-nowrap tabular-nums">
                            {r.expiryDate ? fmtDate(r.expiryDate) : "—"}
                          </Td>
                          <Td numeric className="font-bold">
                            {num(r.qtyRemaining)} ခု
                          </Td>
                          {showCost && (
                            <Td numeric>
                              {r.unitCost !== null ? ks(r.unitCost) : "—"}
                            </Td>
                          )}
                          {showCost && (
                            <Td numeric className="font-bold">
                              {r.batchValue !== null ? ks(r.batchValue) : "—"}
                            </Td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t-2 border-[var(--border)] bg-[var(--surface-alt)] font-bold">
                        <Td colSpan={4}>စုစုပေါင်း</Td>
                        <Td numeric>{num(bc.totalQty)} ခု</Td>
                        {showCost && <Td numeric>—</Td>}
                        {showCost && (
                          <Td numeric>
                            {bc.totalValue !== null ? ks(bc.totalValue) : "—"}
                          </Td>
                        )}
                      </tr>
                    </tfoot>
                  </DataTable>
                </>
              );
            })()}
        </>
      )}

      {/* ---------- Purchase Payment Report ---------- */}
      {reportId === "purchasePayment" && (
        <>
          {hub.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {h && (
            <>
              <DataTable ariaLabel="Purchase Payment Summary" minWidth={420}>
                <thead>
                  <tr>
                    <Th>Item</Th>
                    <Th numeric>Amount</Th>
                  </tr>
                </thead>
                <tbody>
                  <SummaryRow
                    label="Supplier တွေကို ပေးပြီး စုစုပေါင်း"
                    sub={`${num(h.purchasePayments.count)} ကြိမ်`}
                    value={ks(h.purchasePayments.total)}
                    strong
                  />
                </tbody>
              </DataTable>
              <MethodSummary rows={h.purchasePayments.byMethod} />
              {h.purchasePayments.rows.length === 0 ? (
                <EmptyNote text="ဒီကာလမှာ Purchase payment မရှိသေးပါ" />
              ) : (
                (() => {
                  const rows = h.purchasePayments.rows.filter((p) =>
                    match(
                      p.party,
                      p.purchaseRef,
                      p.referenceNo,
                      paymentLabel(p.method),
                      p.note,
                      fmtDateTime(p.paidAt),
                    ),
                  );
                  if (rows.length === 0) return <EmptyNote text={t("common.noResults")} />;
                  return (
                    <>
                      <ExportButtons
                        data={{
                          label: "Purchase Payment Report",
                          filename: "purchase-payment-report",
                          headers: ["Date", "Supplier", "Purchase Reference", "Reference No", "Payment Method", "Amount", "Note"],
                          rows: rows.map((p) => [
                            fmtDateTime(p.paidAt),
                            p.party || "Supplier",
                            p.purchaseRef ?? "",
                            p.referenceNo,
                            paymentLabel(p.method),
                            p.amount,
                            p.note,
                          ]),
                        }}
                      />
                      <DataTable ariaLabel="Purchase Payment Report" minWidth={980}>
                        <thead>
                          <tr>
                            <Th>Date</Th>
                            <Th>Supplier</Th>
                            <Th>Purchase Reference</Th>
                            <Th>Reference No</Th>
                            <Th>Payment Method</Th>
                            <Th numeric>Amount</Th>
                            <Th>Note</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((p) => (
                            <tr key={`${p.kind}-${p.id}`}>
                              <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(p.paidAt)}</Td>
                              <Td className="min-w-44 font-semibold">{p.party || "Supplier"}</Td>
                              <Td className="whitespace-nowrap">{p.purchaseRef || "—"}</Td>
                              <Td className="whitespace-nowrap tabular-nums">{p.referenceNo || "—"}</Td>
                              <Td className="whitespace-nowrap">
                                {paymentLabel(p.method)}
                                {p.kind === "supplier" && (
                                  <span className="block text-xs text-[var(--dim)]">Supplier payment</span>
                                )}
                              </Td>
                              <Td numeric className="font-bold">{ks(p.amount)}</Td>
                              <Td className="min-w-36 text-[13px] text-[var(--dim)]">{p.note || "—"}</Td>
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                    </>
                  );
                })()
              )}
            </>
          )}
        </>
      )}

      {/* ---------- Sell Payment Report ---------- */}
      {reportId === "sellPayment" && (
        <>
          {hub.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {h && (
            <>
              <DataTable ariaLabel="Sell Payment Summary" minWidth={420}>
                <thead>
                  <tr>
                    <Th>Item</Th>
                    <Th numeric>Amount</Th>
                  </tr>
                </thead>
                <tbody>
                  <SummaryRow
                    label="Customer တွေဆီက ရပြီး စုစုပေါင်း"
                    sub={`${num(h.sellPayments.count)} ကြိမ် (ရောင်းချိန် ပေးတာရော၊ Due နောက်မှ ပေးတာရော)`}
                    value={ks(h.sellPayments.total)}
                    strong
                  />
                </tbody>
              </DataTable>
              <MethodSummary rows={h.sellPayments.byMethod} />
              {h.sellPayments.rows.length === 0 ? (
                <EmptyNote text="ဒီကာလမှာ Sell payment မရှိသေးပါ" />
              ) : (
                (() => {
                  const rows = h.sellPayments.rows.filter((p) =>
                    match(
                      p.voucherNo,
                      p.referenceNo,
                      p.customerName,
                      paymentLabel(p.method),
                      p.note,
                      fmtDateTime(p.paidAt),
                    ),
                  );
                  if (rows.length === 0) return <EmptyNote text={t("common.noResults")} />;
                  return (
                    <>
                      <ExportButtons
                        data={{
                          label: "Sell Payment Report",
                          filename: "sell-payment-report",
                          headers: ["Date", "Invoice No", "Customer name", "Reference No", "Payment Method", "Amount", "Note"],
                          rows: rows.map((p) => [
                            fmtDateTime(p.paidAt),
                            p.voucherNo,
                            p.customerName,
                            p.referenceNo,
                            paymentLabel(p.method),
                            p.amount,
                            p.note,
                          ]),
                        }}
                      />
                      <DataTable ariaLabel="Sell Payment Report" minWidth={980}>
                        <thead>
                          <tr>
                            <Th>Date</Th>
                            <Th>Invoice No</Th>
                            <Th>Customer name</Th>
                            <Th>Reference No</Th>
                            <Th>Payment Method</Th>
                            <Th numeric>Amount</Th>
                            <Th>Note</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((p) => (
                            <tr key={`${p.kind}-${p.id}-${p.paidAt}`}>
                              <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(p.paidAt)}</Td>
                              <Td className="whitespace-nowrap font-semibold">{p.voucherNo || "—"}</Td>
                              <Td className="min-w-40">{p.customerName || "—"}</Td>
                              <Td className="whitespace-nowrap tabular-nums">{p.referenceNo || "—"}</Td>
                              <Td className="whitespace-nowrap">{paymentLabel(p.method)}</Td>
                              <Td numeric className="font-bold">{ks(p.amount)}</Td>
                              <Td className="min-w-36 text-[13px] text-[var(--dim)]">{p.note || "—"}</Td>
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                    </>
                  );
                })()
              )}
            </>
          )}
        </>
      )}

      {/* ---------- Supplier & Customer Report ---------- */}
      {reportId === "supplierCustomer" && (
        <>
          {hub.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {h && (
            <>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <Panel>
                  <p className="text-[13px] text-[var(--dim)]">Supplier ပေးရန် ကျန် (Due)</p>
                  <p className="mt-0.5 text-xl font-bold tabular-nums text-[var(--warn)]">
                    {ks(h.supplierCustomer.totalSupplierDue)}
                  </p>
                </Panel>
                <Panel>
                  <p className="text-[13px] text-[var(--dim)]">Customer ဆီက ရရန် ကျန် (Due)</p>
                  <p className="mt-0.5 text-xl font-bold tabular-nums text-[var(--warn)]">
                    {ks(h.supplierCustomer.totalCustomerDue)}
                  </p>
                </Panel>
              </div>

              <h2 className="mt-5 text-[15px] font-bold text-[var(--text)]">Supplier အလိုက်</h2>
              {h.supplierCustomer.suppliers.length === 0 ? (
                <EmptyNote text="Supplier မရှိသေးပါ" />
              ) : (
                (() => {
                  const rows = [...h.supplierCustomer.suppliers]
                    .sort((a, b) => b.due - a.due)
                    .filter((sup) => match(sup.businessName, sup.mobile));
                  if (rows.length === 0) return <EmptyNote text={t("common.noResults")} />;
                  return (
                    <>
                      <ExportButtons
                        data={{
                          label: "Supplier Report",
                          filename: "supplier-report",
                          headers: ["Supplier", "Mobile", "Purchases", "Total Purchased", "Total Paid", "Due", "Advance"],
                          rows: rows.map((sup) => [
                            sup.businessName,
                            sup.mobile,
                            sup.purchaseCount,
                            sup.totalPurchased,
                            sup.totalPaid,
                            sup.due,
                            sup.advance,
                          ]),
                        }}
                      />
                      <DataTable ariaLabel="Supplier အလိုက်" minWidth={900}>
                        <thead>
                          <tr>
                            <Th>Supplier</Th>
                            <Th>Mobile</Th>
                            <Th numeric>Purchases</Th>
                            <Th numeric>Total Purchased</Th>
                            <Th numeric>Total Paid</Th>
                            <Th numeric>Due</Th>
                            <Th numeric>Advance</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((sup) => (
                            <tr key={sup.id}>
                              <Td className="min-w-44 font-semibold">{sup.businessName}</Td>
                              <Td className="whitespace-nowrap tabular-nums">{sup.mobile}</Td>
                              <Td numeric>{num(sup.purchaseCount)} စောင်</Td>
                              <Td numeric>{ks(sup.totalPurchased)}</Td>
                              <Td numeric>{ks(sup.totalPaid)}</Td>
                              <Td numeric>
                                {sup.due > 0 ? (
                                  <span className="font-bold text-[var(--warn)]">Due {ks(sup.due)}</span>
                                ) : sup.advance > 0 ? (
                                  <span className="font-bold text-[var(--ok)]">Paid</span>
                                ) : (
                                  <span className="font-bold text-[var(--ok)]">Paid</span>
                                )}
                              </Td>
                              <Td numeric>
                                {sup.advance > 0 ? (
                                  <span className="font-bold text-[var(--ok)]">{ks(sup.advance)}</span>
                                ) : (
                                  ks(0)
                                )}
                              </Td>
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                    </>
                  );
                })()
              )}

              <h2 className="mt-5 text-[15px] font-bold text-[var(--text)]">Customer အလိုက်</h2>
              {(() => {
                const rows = h.supplierCustomer.customers
                  .filter((c) => c.totalSpent > 0 || c.due > 0)
                  .sort((a, b) => b.totalSpent - a.totalSpent)
                  .filter((c) => match(c.name, c.phone));
                if (rows.length === 0)
                  return (
                    <EmptyNote
                      text={rq ? t("common.noResults") : "Customer အရောင်း မရှိသေးပါ"}
                    />
                  );
                return (
                  <>
                    <ExportButtons
                      data={{
                        label: "Customer Report",
                        filename: "customer-report",
                        headers: ["Customer name", "Phone", "Vouchers", "Total Spent", "Due"],
                        rows: rows.map((c) => [c.name, c.phone, c.vouchers, c.totalSpent, c.due]),
                      }}
                    />
                    <DataTable ariaLabel="Customer အလိုက်" minWidth={760}>
                      <thead>
                        <tr>
                          <Th>Customer name</Th>
                          <Th>Phone</Th>
                          <Th numeric>Vouchers</Th>
                          <Th numeric>Total Spent</Th>
                          <Th numeric>Due</Th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((c) => (
                          <tr key={c.id}>
                            <Td className="min-w-44 font-semibold">{c.name}</Td>
                            <Td className="whitespace-nowrap tabular-nums">{c.phone || "—"}</Td>
                            <Td numeric>{num(c.vouchers)} စောင်</Td>
                            <Td numeric>{ks(c.totalSpent)}</Td>
                            <Td numeric>
                              {c.due > 0 ? (
                                <span className="font-bold text-[var(--warn)]">Due {ks(c.due)}</span>
                              ) : (
                                ks(0)
                              )}
                            </Td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  </>
                );
              })()}
            </>
          )}
        </>
      )}

      {/* ---------- Expense Report ---------- */}
      {reportId === "expense" && (
        <>
          {hub.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {h && (
            <>
              <DataTable ariaLabel="Expense Summary" minWidth={420}>
                <thead>
                  <tr>
                    <Th>Item</Th>
                    <Th numeric>Amount</Th>
                  </tr>
                </thead>
                <tbody>
                  <SummaryRow
                    label={lang === "en" ? "Total Expense" : "စုစုပေါင်း Expense"}
                    sub={
                      lang === "en"
                        ? `${num(h.expenses.count)} items`
                        : `${num(h.expenses.count)} ခု`
                    }
                    value={ks(h.expenses.total)}
                    strong
                  />
                </tbody>
              </DataTable>
              {h.expenses.byCategory.filter((c) =>
                match(EXPENSE_LABELS[c.category] ?? c.category),
              ).length > 0 && (
                <>
                  <ExportButtons
                    data={{
                      label: "Expense by Category",
                      filename: "expense-by-category",
                      headers: ["Category", "Count", "Amount"],
                      rows: h.expenses.byCategory
                        .filter((c) => match(EXPENSE_LABELS[c.category] ?? c.category))
                        .map((c) => [EXPENSE_LABELS[c.category] ?? c.category, c.count, c.amount]),
                    }}
                  />
                  <DataTable ariaLabel="Expense by Category" minWidth={480}>
                    <thead>
                      <tr>
                        <Th>Category</Th>
                        <Th numeric>Count</Th>
                        <Th numeric>Amount</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {h.expenses.byCategory
                        .filter((c) => match(EXPENSE_LABELS[c.category] ?? c.category))
                        .map((c) => (
                          <tr key={c.category}>
                            <Td>{EXPENSE_LABELS[c.category] ?? c.category}</Td>
                            <Td numeric>
                              {num(c.count)} {lang === "en" ? "items" : "ခု"}
                            </Td>
                            <Td numeric className="font-bold">{ks(c.amount)}</Td>
                          </tr>
                        ))}
                    </tbody>
                  </DataTable>
                </>
              )}
              {h.expenses.rows.length === 0 ? (
                <EmptyNote text={t("exp.empty")} />
              ) : (
                (() => {
                  const rows = h.expenses.rows.filter((e) =>
                    match(
                      EXPENSE_LABELS[e.category] ?? e.category,
                      e.transferRef,
                      paymentLabel(e.method),
                      e.note,
                      fmtDate(e.date),
                    ),
                  );
                  if (rows.length === 0) return <EmptyNote text={t("common.noResults")} />;
                  return (
                    <>
                      <ExportButtons
                        data={{
                          label: "Expense Report",
                          filename: "expense-report",
                          headers: ["Date", "Category", "Transfer Reference", "Payment Method", "Amount", "Note"],
                          rows: rows.map((e) => [
                            fmtDate(e.date),
                            EXPENSE_LABELS[e.category] ?? e.category,
                            e.transferRef ?? "",
                            paymentLabel(e.method),
                            e.amount,
                            e.note,
                          ]),
                        }}
                      />
                      <DataTable ariaLabel="Expense Report" minWidth={860}>
                        <thead>
                          <tr>
                            <Th>Date</Th>
                            <Th>Category</Th>
                            <Th>Transfer Reference</Th>
                            <Th>Payment Method</Th>
                            <Th numeric>Amount</Th>
                            <Th>Note</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((e) => (
                            <tr key={e.id}>
                              <Td className="whitespace-nowrap tabular-nums">{fmtDate(e.date)}</Td>
                              <Td className="min-w-36 font-semibold">
                                {EXPENSE_LABELS[e.category] ?? e.category}
                              </Td>
                              <Td className="whitespace-nowrap">{e.transferRef || "—"}</Td>
                              <Td className="whitespace-nowrap">{paymentLabel(e.method)}</Td>
                              <Td numeric className="font-bold">{ks(e.amount)}</Td>
                              <Td className="min-w-36 text-[13px] text-[var(--dim)]">{e.note || "—"}</Td>
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                    </>
                  );
                })()
              )}
            </>
          )}
        </>
      )}

      {/* ---------- Activity Log ---------- */}
      {reportId === "activity" && (
        <>
          {/* Activity type filter (Pyae, 2026-12-11): all activities,
              or voucher edits only. */}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-[var(--dim)]">Activity အမျိုးအစား</span>
            <div className="flex rounded-lg bg-[var(--surface-alt)] p-0.5" role="group" aria-label="Activity အမျိုးအစား ရွေးရန်">
              {(
                [
                  ["all", "အားလုံး"],
                  ["edited", "Voucher edit (ဘောင်ချာ ပြင်)"],
                ] as ["all" | "edited", string][]
              ).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setActivityType(v)}
                  aria-pressed={activityType === v}
                  className={`rounded-md px-3.5 py-1.5 text-sm font-semibold ${activityType === v ? "bg-[var(--surface)] text-[var(--text)]" : "text-[var(--dim)]"}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {hub.isPending && <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>}
          {h &&
            (() => {
              const rows = h.activities.filter(
                (a) =>
                  (activityType === "all" || a.action === "edited") &&
                  match(
                    ACTIVITY_LABELS[a.action] ?? a.action,
                    a.voucherNo,
                    a.customerName,
                    a.byWhom,
                    a.requestedByName,
                    a.editReason,
                    a.note,
                    fmtDateTime(a.createdAt),
                  ),
              );
              if (rows.length === 0)
                return (
                  <EmptyNote
                    text={
                      activityType === "edited"
                        ? "ဒီကာလမှာ voucher edit မရှိသေးပါ"
                        : h.activities.length === 0
                          ? "ဒီကာလမှာ activity မရှိသေးပါ"
                          : t("common.noResults")
                    }
                  />
                );
              return (
                <>
                  <ExportButtons
                    data={{
                      label: "Activity Log",
                      filename: "activity-log",
                      headers: ["Date", "Action", "Invoice No", "Customer name", "By", "Requested by (လုပ်ခိုင်းသူ)", "Reason (အကြောင်းရင်း)", "Status Change", "Note"],
                      rows: rows.map((a) => [
                        fmtDateTime(a.createdAt),
                        ACTIVITY_LABELS[a.action] ?? a.action,
                        a.voucherNo,
                        a.customerName,
                        a.byWhom,
                        a.requestedByName,
                        a.editReason,
                        a.statusFrom && a.statusTo ? `${a.statusFrom} → ${a.statusTo}` : "",
                        a.note,
                      ]),
                    }}
                  />
                  <DataTable ariaLabel="Activity Log" minWidth={1240}>
                    <thead>
                      <tr>
                        <Th>Date</Th>
                        <Th>Action</Th>
                        <Th>Invoice No</Th>
                        <Th>Customer name</Th>
                        <Th>By</Th>
                        <Th>လုပ်ခိုင်းသူ</Th>
                        <Th>အကြောင်းရင်း</Th>
                        <Th>Status Change</Th>
                        <Th>Note</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((a) => (
                        <tr key={a.id}>
                          <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(a.createdAt)}</Td>
                          <Td className="min-w-44 font-semibold">
                            {ACTIVITY_LABELS[a.action] ?? a.action}
                          </Td>
                          <Td className="whitespace-nowrap">{a.voucherNo || "—"}</Td>
                          <Td className="min-w-36">{a.customerName || "—"}</Td>
                          <Td className="whitespace-nowrap">{a.byWhom || "—"}</Td>
                          <Td className="whitespace-nowrap">{a.requestedByName || "—"}</Td>
                          <Td className="min-w-36 text-[13px]">{a.editReason || "—"}</Td>
                          <Td className="whitespace-nowrap">
                            {a.statusFrom && a.statusTo
                              ? `${a.statusFrom} → ${a.statusTo}`
                              : "—"}
                          </Td>
                          <Td className="min-w-64 whitespace-pre-line break-words text-[13px] text-[var(--dim)]">{a.note || "—"}</Td>
                        </tr>
                      ))}
                    </tbody>
                  </DataTable>
                </>
              );
            })()}
        </>
      )}

      {/* ---------- Voucher Edit History (view-only, own toggle) ---------- */}
      {reportId === "voucherEditHistory" && (
        <>
          {voucherHistory.isPending && (
            <p className="py-10 text-center text-[var(--dim)]">{t("reports.loading")}</p>
          )}
          {voucherHistory.data &&
            (() => {
              const rows = voucherHistory.data.rows.filter((a) =>
                match(
                  a.voucherNo,
                  a.customerName,
                  a.editedBy,
                  a.requestedByName,
                  a.editReason,
                  a.detail,
                  fmtDateTime(a.createdAt),
                ),
              );
              if (rows.length === 0)
                return (
                  <EmptyNote
                    text={
                      voucherHistory.data.rows.length === 0
                        ? "ဒီကာလမှာ voucher edit မရှိသေးပါ"
                        : t("common.noResults")
                    }
                  />
                );
              return (
                <>
                  <ExportButtons
                    data={{
                      label: "Voucher Edit History",
                      filename: "voucher-edit-history",
                      headers: ["Date", "Invoice No", "Customer name", "Location", "Edited by (ပြင်တဲ့သူ)", "Requested by (လုပ်ခိုင်းသူ)", "Reason (အကြောင်းရင်း)", "Item changes"],
                      rows: rows.map((a) => [
                        fmtDateTime(a.createdAt),
                        a.voucherNo,
                        a.customerName,
                        a.location ? locLabel(a.location) : "",
                        a.editedBy,
                        a.requestedByName,
                        a.editReason,
                        a.detail,
                      ]),
                    }}
                  />
                  <DataTable ariaLabel="Voucher Edit History" minWidth={1180}>
                    <thead>
                      <tr>
                        <Th>Date</Th>
                        <Th>Invoice No</Th>
                        <Th>Customer name</Th>
                        <Th>ပြင်တဲ့သူ</Th>
                        <Th>လုပ်ခိုင်းသူ</Th>
                        <Th>အကြောင်းရင်း</Th>
                        <Th>Item ပြောင်းလဲမှု အသေးစိတ်</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((a) => (
                        <tr key={a.id}>
                          <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(a.createdAt)}</Td>
                          <Td className="whitespace-nowrap font-semibold">
                            {a.voucherNo || "—"}
                            {a.location && (
                              <span className="block text-xs font-normal text-[var(--dim)]">
                                {locLabel(a.location)}
                              </span>
                            )}
                          </Td>
                          <Td className="min-w-36">{a.customerName || "—"}</Td>
                          <Td className="whitespace-nowrap">{a.editedBy || "—"}</Td>
                          <Td className="whitespace-nowrap">{a.requestedByName || "—"}</Td>
                          <Td className="min-w-40 text-[13px]">{a.editReason || "—"}</Td>
                          <Td className="min-w-72 whitespace-pre-line break-words text-[13px] text-[var(--dim)]">
                            {a.detail || "—"}
                          </Td>
                        </tr>
                      ))}
                    </tbody>
                  </DataTable>
                </>
              );
            })()}
        </>
      )}

      {detailPurchaseId !== null && (
        <PurchaseReportDetailModal
          purchaseId={detailPurchaseId}
          onClose={() => setDetailPurchaseId(null)}
        />
      )}
    </div>
  );
}
