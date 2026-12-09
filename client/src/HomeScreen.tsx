import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
CartesianGrid,
Legend,
Line,
LineChart,
ResponsiveContainer,
Tooltip,
XAxis,
YAxis,
} from "recharts";
import { api } from "./api";
import { useAuth } from "./auth";
import {
DateRangeFilter,
presetRangeMs,
type DateRange,
} from "./DateRangeFilter";
import { fmtDate, ks, num, todayStr, type SaleLocation } from "./lib";
import { useLang } from "./i18n";
import { useLocations } from "./locations";

/** Compact axis tick for MMK amounts (158K, 17.4M) — the tooltip
 * still shows the exact figure. */
function compactKs(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

const iconProps = {
  width: 20,
  height: 20,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

/**
 * Home (Pyae, 2026-12-01 — the UltimatePOS dashboard sample, trimmed
 * to his clean & easy rule): greeting, the ONE standard Date Range
 * filter + location picker, summary cards, the Sales Last 30 Days
 * chart (Retail vs Wholesale), quick buttons, and — added later the
 * same day at Pyae's request — a Sales Current Financial Year chart:
 * monthly Retail vs Wholesale totals for one calendar year with a
 * year picker (‹ ›), so months can be compared and past years
 * revisited. Deliberately NOT included: Sell Return / Purchase
 * Return cards. Admin view cards: Total Sales, အမြတ် (Net),
 * Customer Due, Purchase Due, Expense. Staff view: Total Sales +
 * Customer Due only — the server returns Net as null for staff
 * logins, so the profit figure never reaches this client.
 */

const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;
export function HomeScreen({
  onGoSell,
  onGoPurchase,
  onGoStock,
}: {
  onGoSell: () => void;
  onGoPurchase: () => void;
  onGoStock: () => void;
}) {
  const { saleLocs, label: locLabel } = useLocations();
  const { session, viewerAuth, isAdmin, can } = useAuth();
  const { t, lang } = useLang();
  const [range, setRange] = useState<DateRange>(() => presetRangeMs("today"));
  const [locFilter, setLocFilter] = useState<"all" | SaleLocation>("all");
  // The chart always covers the last 30 days ending today, counted
  // from the local start of the day 29 days ago.
  const chartFromMs = useMemo(() => presetRangeMs("last30").fromMs, []);
  // Financial Year chart: one calendar year at a time (default the
  // current year). fyStartsMs holds the 13 local month-start instants
  // bounding the year's 12 months; the server buckets sales by them,
  // so the months match the viewer's calendar exactly.
  const currentYear = new Date().getFullYear();
  const [fyYear, setFyYear] = useState(currentYear);
  const fyStartsMs = useMemo(
    () =>
      Array.from({ length: 13 }, (_, i) =>
        new Date(fyYear, i, 1).getTime(),
      ),
    [fyYear],
  );

  const q = useQuery({
    queryKey: [
      "homeSummary",
      range.fromMs,
      range.toMs,
      locFilter,
      chartFromMs,
      fyYear,
      isAdmin ? "admin" : "staff",
    ],
    queryFn: () =>
      api.getHomeSummary({
        fromMs: range.fromMs,
        toMs: range.toMs,
        location: locFilter === "all" ? undefined : locFilter,
        chartFromMs,
        fyStartsMs,
        viewerAuth,
      }),
    refetchInterval: 30000,
  });
  const d = q.data;
  const showProfit = (d?.canViewProfit ?? false) && d?.netProfit !== null;
  const quickCount =
    (can("sell.add") ? 1 : 0) +
    (can("purchase.view") ? 1 : 0) +
    (can("stock.view") ? 1 : 0);

  const chartData = (d?.chart ?? []).map((b) => {
    const dt = new Date(chartFromMs + b.offset * 86400000);
    return {
      day: `${String(dt.getDate()).padStart(2, "0")}-${String(dt.getMonth() + 1).padStart(2, "0")}`,
      fullDay: fmtDate(todayStr(dt)),
      retail: b.retail,
      wholesale: b.wholesale,
    };
  });

  const fyData = (d?.fyMonths ?? []).map((b) => ({
    month: MONTH_SHORT[b.month - 1] ?? "",
    monthLabel: `${MONTH_SHORT[b.month - 1] ?? ""} ${fyYear}`,
    retail: b.retail,
    wholesale: b.wholesale,
    total: b.retail + b.wholesale,
  }));
  const fyYearTotal = fyData.reduce((sum, b) => sum + b.total, 0);

  const cards: {
    label: string;
    value: string;
    sub?: string;
    tone?: "warn" | "ok";
  }[] = d
    ? [
        {
          label: t("home.totalSales"),
          value: ks(d.totalSales),
          sub:
            lang === "en"
              ? `${num(d.vouchers)} vouchers`
              : `ဘောင်ချာ ${num(d.vouchers)} စောင်`,
        },
        ...(showProfit && d.netProfit !== null
          ? [
              {
                label: t("home.netProfit"),
                value: ks(d.netProfit),
                tone: "ok" as const,
              },
            ]
          : []),
        {
          label: t("home.customerDue"),
          value: ks(d.customerDue),
          tone: d.customerDue > 0 ? ("warn" as const) : undefined,
        },
        ...(showProfit
          ? [
              {
                label: t("home.purchaseDue"),
                value: ks(d.purchaseDue),
                tone: d.purchaseDue > 0 ? ("warn" as const) : undefined,
              },
              { label: t("home.expense"), value: ks(d.expense) },
            ]
          : []),
      ]
    : [];

  return (
    <div className="mx-auto max-w-[1400px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      <h1 className="text-xl font-extrabold text-[var(--text)]">
        {t("home.greeting")}
        {session ? `, ${session.user.name}` : ""}
      </h1>
      <p className="mt-0.5 text-sm text-[var(--dim)]">
        {t("shell.today")} {fmtDate(todayStr())}
        {session
          ? ` · ${session.user.roleName || t("shell.roleNone")}${isAdmin ? ` · ${t("shell.adminView")}` : ` · ${t("shell.staffView")}`}`
          : ""}
      </p>

      {/* The ONE standard date filter + location picker, same as
          every other screen. */}
      <div className="mt-3">
        <DateRangeFilter defaultPreset="today" onChange={setRange} />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <div
            className="flex rounded-lg bg-[var(--surface-alt)] p-0.5"
            role="group"
            aria-label={t("home.locationAria")}
          >
            {(
              [
                ["all", t("home.allLocations")],
                ...saleLocs.map((l) => [l.code, locLabel(l.code)] as [string, string]),
              ] as ["all" | SaleLocation, string][]
            ).map(([l, label]) => (
              <button
                key={l}
                type="button"
                onClick={() => setLocFilter(l)}
                aria-pressed={locFilter === l}
                className={`rounded-md px-3.5 py-1.5 text-sm font-semibold ${
                  locFilter === l
                    ? "bg-[var(--surface)] text-[var(--text)]"
                    : "text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {q.isPending && (
        <p className="py-10 text-center text-[var(--dim)]">{t("shell.loading")}</p>
      )}
      {q.isError && (
        <div className="py-10 text-center">
          <p className="font-semibold text-[var(--danger)]">{t("home.loadError")}</p>
          <button
            type="button"
            onClick={() => q.refetch()}
            className="mt-2 rounded-lg bg-[var(--accent)] px-4 py-2 font-bold text-[var(--accent-ink)]"
          >
            {t("home.retry")}
          </button>
        </div>
      )}

      {d && (
        <>
          {/* Summary cards — Admin sees all five; staff sees Total
              Sales + Customer Due only. */}
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {cards.map((c) => (
              <div
                key={c.label}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5"
              >
                <p className="text-xs font-semibold text-[var(--dim)]">
                  {c.label}
                </p>
                <p
                  className={`mt-1 text-xl font-extrabold tabular-nums ${
                    c.tone === "warn"
                      ? "text-[var(--warn)]"
                      : c.tone === "ok"
                        ? "text-[var(--ok)]"
                        : "text-[var(--text)]"
                  }`}
                >
                  {c.value}
                </p>
                {c.sub && (
                  <p className="mt-0.5 text-xs text-[var(--dim)]">{c.sub}</p>
                )}
              </div>
            ))}
          </div>

          {/* Quick buttons — each only when its section tab is visible
              to this login (no Purchase button without purchase.view). */}
          <div
            className="mt-3 grid gap-2"
            style={{
              gridTemplateColumns: `repeat(${quickCount}, minmax(0, 1fr))`,
            }}
          >
            {can("sell.add") && (
            <button
              type="button"
              onClick={onGoSell}
              className="flex flex-col items-center gap-1 rounded-lg bg-[var(--accent)] px-2 py-3 font-bold text-[var(--accent-ink)]"
            >
              <svg {...iconProps}>
                <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z" />
                <path d="M3 6h18" />
                <path d="M16 10a4 4 0 0 1-8 0" />
              </svg>
              {t("home.goSell")}
            </button>
            )}
            {can("purchase.view") && (
            <button
              type="button"
              onClick={onGoPurchase}
              className="flex flex-col items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-3 font-bold text-[var(--text)]"
            >
              <svg {...iconProps}>
                <path d="M5 18H3c-.6 0-1-.4-1-1V7c0-.6.4-1 1-1h10c.6 0 1 .4 1 1v11" />
                <path d="M14 9h4l4 4v4c0 .6-.4 1-1 1h-2" />
                <circle cx="7" cy="18" r="2" />
                <path d="M9 18h6" />
                <circle cx="17" cy="18" r="2" />
              </svg>
              {t("home.goPurchase")}
            </button>
            )}
            {can("stock.view") && (
            <button
              type="button"
              onClick={onGoStock}
              className="flex flex-col items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-3 font-bold text-[var(--text)]"
            >
              <svg {...iconProps}>
                <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
                <path d="m3.3 7 8.7 5 8.7-5" />
                <path d="M12 22V12" />
              </svg>
              {t("home.goStock")}
            </button>
            )}
          </div>

          {/* ONE chart: Sales Last 30 Days — Retail vs Wholesale. */}
          <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5">
            <h2 className="text-sm font-extrabold text-[var(--text)]">
              {t("home.last30")}
            </h2>
            <div className="mt-2 h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={chartData}
                  margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
                >
                  <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
                  <XAxis
                    dataKey="day"
                    interval={4}
                    tick={{ fontSize: 10, fill: "var(--dim)" }}
                    tickLine={false}
                    axisLine={{ stroke: "var(--border)" }}
                  />
                  <YAxis
                    tickFormatter={compactKs}
                    tick={{ fontSize: 10, fill: "var(--dim)" }}
                    tickLine={false}
                    axisLine={false}
                    width={44}
                  />
                  <Tooltip
                    formatter={(value, name) => [
                      ks(Number(value ?? 0)),
                      locLabel(String(name)),
                    ]}
                    labelFormatter={(_label, payload) => {
                      const p = payload?.[0]?.payload as
                        | { fullDay?: string }
                        | undefined;
                      return p?.fullDay ?? "";
                    }}
                    contentStyle={{
                      backgroundColor: "var(--surface)",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      color: "var(--text)",
                      fontSize: 12,
                    }}
                  />
                  <Legend
                    formatter={(value) =>
                      locLabel(value)
                    }
                    wrapperStyle={{ fontSize: 12 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="retail"
                    stroke="var(--accent)"
                    strokeWidth={2}
                    dot={false}
                    activeDot={{ r: 3 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="wholesale"
                    stroke="var(--accent-deep)"
                    strokeWidth={2}
                    dot={false}
                    activeDot={{ r: 3 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Second chart: Sales Current Financial Year — monthly
              Retail vs Wholesale for one calendar year, with a year
              picker so past years can be compared too. */}
          <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-extrabold text-[var(--text)]">
                {t("home.financialYear")}
              </h2>
              <div
                className="ml-auto flex items-center gap-1"
                role="group"
                aria-label={t("home.yearAria")}
              >
                <button
                  type="button"
                  onClick={() => setFyYear((y) => y - 1)}
                  aria-label={t("home.prevYear")}
                  className="flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border)] text-base font-bold text-[var(--text)]"
                >
                  ‹
                </button>
                <span className="min-w-12 text-center text-sm font-extrabold tabular-nums text-[var(--text)]">
                  {fyYear}
                </span>
                <button
                  type="button"
                  onClick={() => setFyYear((y) => y + 1)}
                  disabled={fyYear >= currentYear}
                  aria-label={t("home.nextYear")}
                  className="flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border)] text-base font-bold text-[var(--text)] disabled:opacity-40"
                >
                  ›
                </button>
              </div>
            </div>
            <p className="mt-1 text-xs text-[var(--dim)]">
              {lang === "en" ? `${fyYear} total ` : `${fyYear} တစ်နှစ်လုံး စုစုပေါင်း `}
              <span className="font-bold tabular-nums text-[var(--text)]">
                {ks(fyYearTotal)}
              </span>
            </p>
            <div className="mt-2 h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={fyData}
                  margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
                >
                  <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
                  <XAxis
                    dataKey="month"
                    interval={0}
                    tick={{ fontSize: 10, fill: "var(--dim)" }}
                    tickLine={false}
                    axisLine={{ stroke: "var(--border)" }}
                  />
                  <YAxis
                    tickFormatter={compactKs}
                    tick={{ fontSize: 10, fill: "var(--dim)" }}
                    tickLine={false}
                    axisLine={false}
                    width={44}
                  />
                  <Tooltip
                    formatter={(value, name) => [
                      ks(Number(value ?? 0)),
                      locLabel(String(name)),
                    ]}
                    labelFormatter={(_label, payload) => {
                      const p = payload?.[0]?.payload as
                        | { monthLabel?: string }
                        | undefined;
                      return p?.monthLabel ?? "";
                    }}
                    contentStyle={{
                      backgroundColor: "var(--surface)",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      color: "var(--text)",
                      fontSize: 12,
                    }}
                  />
                  <Legend
                    formatter={(value) =>
                      locLabel(value)
                    }
                    wrapperStyle={{ fontSize: 12 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="retail"
                    stroke="var(--accent)"
                    strokeWidth={2}
                    dot={{ r: 2.5 }}
                    activeDot={{ r: 3 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="wholesale"
                    stroke="var(--accent-deep)"
                    strokeWidth={2}
                    dot={{ r: 2.5 }}
                    activeDot={{ r: 3 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
            {/* Compact month-by-month totals for a quick comparison
                without reading the chart. */}
            <div className="mt-2 grid grid-cols-3 gap-x-3 gap-y-1 sm:grid-cols-4 lg:grid-cols-6">
              {fyData.map((b) => (
                <p
                  key={b.monthLabel}
                  className="flex items-baseline justify-between gap-1 text-xs tabular-nums"
                >
                  <span className="font-semibold text-[var(--dim)]">
                    {b.month}
                  </span>
                  <span className="font-bold text-[var(--text)]">
                    {compactKs(b.total)}
                  </span>
                </p>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
