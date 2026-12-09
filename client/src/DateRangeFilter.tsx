import { useState } from "react";
import { todayStr } from "./lib";
import { useLang } from "./i18n";

export type DateRange = { fromMs: number; toMs: number };

export type DatePreset =
  | "today"
  | "yesterday"
  | "last7"
  | "last30"
  | "thisMonth"
  | "lastMonth"
  | "thisYear"
  | "lastYear"
  | "custom";

const PRESETS: { id: DatePreset; labelKey: string }[] = [
  { id: "today", labelKey: "date.today" },
  { id: "yesterday", labelKey: "date.yesterday" },
  { id: "last7", labelKey: "date.last7" },
  { id: "last30", labelKey: "date.last30" },
  { id: "thisMonth", labelKey: "date.thisMonth" },
  { id: "lastMonth", labelKey: "date.lastMonth" },
  { id: "thisYear", labelKey: "date.thisYear" },
  { id: "lastYear", labelKey: "date.lastYear" },
  { id: "custom", labelKey: "date.custom" },
];

function dayStartMs(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
function dayEndMs(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}
function shiftDays(d: Date, days: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
}
/** The ms range of a quick preset, in local day boundaries. Last 7 /
 * Last 30 Days include today (UltimatePOS semantics); This Month /
 * This Year run from their first day to today; Last Month / Last Year
 * are the whole previous calendar month / year. */
export function presetRangeMs(preset: Exclude<DatePreset, "custom">, now = new Date()): DateRange {
  switch (preset) {
    case "today":
      return { fromMs: dayStartMs(now), toMs: dayEndMs(now) };
    case "yesterday": {
      const y = shiftDays(now, -1);
      return { fromMs: dayStartMs(y), toMs: dayEndMs(y) };
    }
    case "last7":
      return { fromMs: dayStartMs(shiftDays(now, -6)), toMs: dayEndMs(now) };
    case "last30":
      return { fromMs: dayStartMs(shiftDays(now, -29)), toMs: dayEndMs(now) };
    case "thisMonth": {
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      return { fromMs: dayStartMs(first), toMs: dayEndMs(now) };
    }
    case "lastMonth": {
      const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const last = new Date(now.getFullYear(), now.getMonth(), 0);
      return { fromMs: dayStartMs(first), toMs: dayEndMs(last) };
    }
    case "thisYear": {
      const first = new Date(now.getFullYear(), 0, 1);
      return { fromMs: dayStartMs(first), toMs: dayEndMs(now) };
    }
    case "lastYear": {
      const first = new Date(now.getFullYear() - 1, 0, 1);
      const last = new Date(now.getFullYear() - 1, 11, 31);
      return { fromMs: dayStartMs(first), toMs: dayEndMs(last) };
    }
  }
}

/** Custom range from two YYYY-MM-DD day strings (start of the first
 * day to end of the second; swapped when entered backwards). */
export function customRangeMs(fromDay: string, toDay: string): DateRange {
  const [a, b] = fromDay <= toDay ? [fromDay, toDay] : [toDay, fromDay];
  const from = new Date(`${a}T00:00:00`);
  const to = new Date(`${b}T00:00:00`);
  return { fromMs: dayStartMs(from), toMs: dayEndMs(to) };
}

/**
 * The ONE date filter pattern for every list in the POS (Pyae,
 * 2026-12-01 — the UltimatePOS Sales Filters sample, minus its
 * financial-year options): the quick picks (Today / Yesterday /
 * Last 7 Days / Last 30 Days / This Month / Last Month / This Year /
 * Last Year) plus a Custom Range with two date inputs, all inside ONE
 * dropdown — the chip row took up too much space on the phone (Pyae,
 * 2026-12-01: "နေရာရှုပ်တယ် filter ကို drop down လေးပဲလုပ်ပါ"). The
 * custom date inputs appear only while Custom is picked. The parent
 * owns the resulting {fromMs, toMs} (initialise it with presetRangeMs
 * of the same defaultPreset); this component emits a new range on
 * every pick.
 */
export function DateRangeFilter({
  defaultPreset = "today",
  onChange,
  ariaLabel,
}: {
  defaultPreset?: DatePreset;
  onChange: (range: DateRange) => void;
  ariaLabel?: string;
}) {
  const { t, lang } = useLang();
  const [preset, setPreset] = useState<DatePreset>(defaultPreset);
  const [customFrom, setCustomFrom] = useState(todayStr());
  const [customTo, setCustomTo] = useState(todayStr());

  const pick = (p: DatePreset) => {
    setPreset(p);
    if (p === "custom") onChange(customRangeMs(customFrom, customTo));
    else onChange(presetRangeMs(p));
  };
  const pickCustom = (from: string, to: string) => {
    setCustomFrom(from);
    setCustomTo(to);
    if (from && to) onChange(customRangeMs(from, to));
  };

  return (
    <div>
      <select
        value={preset}
        onChange={(e) => pick(e.target.value as DatePreset)}
        aria-label={ariaLabel ?? t("date.aria")}
        className="w-full max-w-xs rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
      >
        {PRESETS.map((p) => (
          <option key={p.id} value={p.id}>
            {t(p.labelKey)}
          </option>
        ))}
      </select>
      {preset === "custom" && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1">
            <span className="text-xs font-semibold text-[var(--dim)]">
              {lang === "en" ? "From date" : "စရက်စွဲ (From)"}
            </span>
            <input
              type="date"
              value={customFrom}
              onChange={(e) => pickCustom(e.target.value || customFrom, customTo)}
              aria-label={lang === "en" ? "Custom range start date" : "Custom range စရက်စွဲ"}
              className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-sm text-[var(--text)]"
            />
          </label>
          <label className="min-w-0 flex-1">
            <span className="text-xs font-semibold text-[var(--dim)]">
              {lang === "en" ? "To date" : "ဆုံးရက်စွဲ (To)"}
            </span>
            <input
              type="date"
              value={customTo}
              onChange={(e) => pickCustom(customFrom, e.target.value || customTo)}
              aria-label={lang === "en" ? "Custom range end date" : "Custom range ဆုံးရက်စွဲ"}
              className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-sm text-[var(--text)]"
            />
          </label>
        </div>
      )}
    </div>
  );
}
