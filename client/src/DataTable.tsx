// Shared table chrome for the POS list pages (Pyae, 2026-12-09 —
// "ခု table ပြောင်းပေး မင်းအကြံပေးသလိုမျိုး"): the UltimatePOS-style
// list table — one row per record, key columns first (date / voucher /
// name / total / due), horizontal scroll on the phone, and Export
// CSV / Export Excel buttons over exactly the rows the current
// search + date filter shows. The Sell counter stays cards and the
// detail popups stay popups; only the lists use this.
//
// Export is read-only over data already on screen (profit / cost
// columns are only built when the server sent them to this login),
// so it carries no Roles permission toggle of its own.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { daysToExpiry, expiryBadge, fmtDate, num, todayStr } from "./lib";
import { useLang } from "./i18n";

export type ExportCell = string | number | null | undefined;

export type ExportData = {
  /** Human label for the buttons' accessible names, e.g. "Sales". */
  label: string;
  /** File name stem, e.g. "sales" → sales-2026-12-09.csv / .xlsx. */
  filename: string;
  headers: string[];
  rows: ExportCell[][];
};

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function csvCell(v: ExportCell): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCsv(data: ExportData) {
  const lines = [data.headers, ...data.rows].map((r) => r.map(csvCell).join(","));
  // BOM so Excel reads the Myanmar text as UTF-8 instead of mojibake.
  const blob = new Blob(["\uFEFF" + lines.join("\r\n")], {
    type: "text/csv;charset=utf-8",
  });
  downloadBlob(blob, `${data.filename}-${todayStr()}.csv`);
}

async function exportExcel(data: ExportData) {
  const XLSX = await import("xlsx");
  const sheet = XLSX.utils.aoa_to_sheet([
    data.headers,
    ...data.rows.map((r) => r.map((c) => (c === undefined ? null : c))),
  ]);
  sheet["!cols"] = data.headers.map((h, i) => {
    let w = h.length;
    for (const r of data.rows.slice(0, 200)) {
      const len = String(r[i] ?? "").length;
      if (len > w) w = len;
    }
    return { wch: Math.min(42, Math.max(12, w + 2)) };
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, data.label.slice(0, 31) || "Sheet1");
  const buf = XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  downloadBlob(
    new Blob([buf], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }),
    `${data.filename}-${todayStr()}.xlsx`,
  );
}

/** Export CSV / Export Excel toolbar over one list's filtered rows,
 * with the row count — the UltimatePOS toolbar above the table. */
export function ExportButtons({ data }: { data: ExportData }) {
  const { lang } = useLang();
  const btnCls =
    "rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[13px] font-semibold text-[var(--text)] disabled:opacity-40";
  const empty = data.rows.length === 0;
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => exportCsv(data)}
        disabled={empty}
        aria-label={`Export CSV (${data.label})`}
        className={btnCls}
      >
        Export CSV
      </button>
      <button
        type="button"
        onClick={() => void exportExcel(data)}
        disabled={empty}
        aria-label={`Export Excel (${data.label})`}
        className={btnCls}
      >
        Export Excel
      </button>
      <span className="ml-auto text-[13px] tabular-nums text-[var(--dim)]">
        {lang === "en"
          ? `${num(data.rows.length)} entries`
          : `စာရင်း ${num(data.rows.length)} ခု`}
      </span>
    </div>
  );
}

/** Horizontally scrolling table shell. `minWidth` keeps the columns
 * readable on the phone — the table scrolls sideways instead of
 * squeezing, key columns first. On desktop (the counter's main
 * screen, Pyae 2026-12-09) the shell caps its height and scrolls
 * internally with a sticky header, so many more rows are on screen
 * and the column names never scroll away. */
export function DataTable({
  ariaLabel,
  minWidth,
  children,
}: {
  ariaLabel: string;
  minWidth: number;
  children: ReactNode;
}) {
  return (
    <div className="mt-2 overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] lg:max-h-[calc(100dvh-14rem)] lg:overflow-auto">
      <table
        aria-label={ariaLabel}
        className="pos-table w-full border-collapse text-sm"
        style={{ minWidth }}
      >
        {children}
      </table>
    </div>
  );
}

export function Th({
  children,
  numeric,
  className = "",
}: {
  children?: ReactNode;
  numeric?: boolean;
  className?: string;
}) {
  return (
    <th
      scope="col"
      className={`whitespace-nowrap bg-[var(--surface-alt)] px-3 py-2.5 text-xs font-bold text-[var(--dim)] lg:sticky lg:top-0 lg:z-10 lg:py-2 ${
        numeric ? "text-right" : "text-left"
      } ${className}`}
    >
      {children}
    </th>
  );
}

export function Td({
  children,
  numeric,
  className = "",
  colSpan,
}: {
  children?: ReactNode;
  numeric?: boolean;
  className?: string;
  colSpan?: number;
}) {
  return (
    <td
      colSpan={colSpan}
      className={`px-3 py-2.5 align-top text-[var(--text)] lg:py-1.5 ${
        numeric ? "whitespace-nowrap text-right tabular-nums" : ""
      } ${className}`}
    >
      {children}
    </td>
  );
}

/** The Expiry column cell shared by the Stock and Products lists
 * (Pyae, 2026-12-11): the option's NEAREST expiry date, with the
 * urgency badge under it once expired / within 90 days; "—" when no
 * live batch carries a date. `days` lets Stock pass the server's
 * days-to-expiry; Products omits it and it is derived from the date. */
export function ExpiryCell({
  expiryDate,
  days,
}: {
  expiryDate: string | null;
  days?: number | null;
}) {
  const badge = expiryBadge(days === undefined ? daysToExpiry(expiryDate) : days);
  return (
    <Td className="whitespace-nowrap">
      {expiryDate ? (
        <>
          <span className={badge ? `font-semibold ${badge.cls}` : "tabular-nums"}>
            {fmtDate(expiryDate)}
          </span>
          {badge && (
            <span className={`block text-xs font-semibold ${badge.cls}`}>
              {badge.text}
            </span>
          )}
        </>
      ) : (
        "—"
      )}
    </Td>
  );
}

/** Compact action button inside a table's Action column. */
export const tableActionCls =
  "whitespace-nowrap rounded-md bg-[var(--surface-alt)] px-2.5 py-1 text-[13px] font-semibold text-[var(--text)]";
export const tableActionAccentCls =
  "whitespace-nowrap rounded-md bg-[var(--surface-alt)] px-2.5 py-1 text-[13px] font-semibold text-[var(--accent)]";
export const tableActionDangerCls =
  "whitespace-nowrap rounded-md bg-[var(--danger-bg)] px-2.5 py-1 text-[13px] font-semibold text-[var(--danger)]";

export type RowAction = {
  label: string;
  ariaLabel?: string;
  onClick: () => void;
  danger?: boolean;
  accent?: boolean;
  disabled?: boolean;
};

type MenuPos = {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  /** False until the real menu height is measured and the final
   * top/maxHeight are set — the menu stays invisible meanwhile so
   * it never flashes in the wrong place. */
  ready: boolean;
};

/** One "Actions ▾" dropdown per table row (Pyae, 2026-12-09 — the
 * UltimatePOS All sales pattern): every action the row used to show
 * as stacked buttons lives in this menu, so rows stay single-height.
 *
 * Placement (Pyae, 2026-12-10 — List Purchase first row: the top
 * item "View" was clipped away and untappable): the menu's real
 * height is measured after it mounts, then it opens downward when
 * it fits below the button, upward when it only fits above, and
 * toward whichever side has more room when it fits neither way —
 * capped to that room with internal scrolling, and always clamped
 * fully inside the viewport. The menu is portalled to <body> and
 * fixed-positioned from the button's rect, so the table's scroll
 * box can never clip it. Closes on an outside tap, Escape, page
 * scroll (not the menu's own scroll) or resize. */
export function ActionsMenu({
  ariaLabel,
  items,
}: {
  ariaLabel: string;
  items: (RowAction | false | null | undefined)[];
}) {
  const actions = items.filter((i): i is RowAction => Boolean(i));
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPos | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<DOMRect | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onScroll = (e: Event) => {
      // Scrolling inside a tall menu is fine; any other scroll
      // (page, table box) moves the button away from the menu.
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const close = () => setOpen(false);
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  // Measure the mounted menu and settle its final position before
  // paint: direction by real available space, height capped to
  // that space (the menu scrolls internally past it), top clamped
  // so no item ever sits outside the viewport.
  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const rect = anchorRef.current;
    if (!menu || !rect) return;
    const margin = 8;
    const gap = 4;
    const vv = window.visualViewport;
    const viewTop = vv?.offsetTop ?? 0;
    const viewBottom = viewTop + (vv?.height ?? window.innerHeight);
    // scrollHeight is the full content height (padding included)
    // even when maxHeight caps the box; add the border back.
    const fullHeight = menu.scrollHeight + (menu.offsetHeight - menu.clientHeight);
    const spaceBelow = viewBottom - margin - (rect.bottom + gap);
    const spaceAbove = rect.top - gap - (viewTop + margin);
    let top: number;
    let maxHeight: number;
    if (fullHeight <= spaceBelow) {
      top = rect.bottom + gap;
      maxHeight = fullHeight;
    } else if (fullHeight <= spaceAbove) {
      top = rect.top - gap - fullHeight;
      maxHeight = fullHeight;
    } else if (spaceBelow >= spaceAbove) {
      top = rect.bottom + gap;
      maxHeight = Math.max(0, spaceBelow);
    } else {
      maxHeight = Math.max(0, spaceAbove);
      top = rect.top - gap - maxHeight;
    }
    maxHeight = Math.min(maxHeight, viewBottom - viewTop - margin * 2);
    top = Math.max(viewTop + margin, Math.min(top, viewBottom - margin - maxHeight));
    setPos((prev) => (prev ? { ...prev, top, maxHeight, ready: true } : prev));
  }, [open, actions.length]);

  if (actions.length === 0) return null;

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = btnRef.current?.getBoundingClientRect();
    if (!rect) return;
    anchorRef.current = rect;
    const width = Math.min(224, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    // Provisional spot below the button, hidden until measured.
    setPos({
      left,
      top: rect.bottom + 4,
      width,
      maxHeight: window.innerHeight - 16,
      ready: false,
    });
    setOpen(true);
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={toggle}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        className="whitespace-nowrap rounded-md border border-[var(--accent)] bg-[var(--surface)] px-2.5 py-1 text-[13px] font-bold text-[var(--accent)]"
      >
        Actions ▾
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={ariaLabel}
            className="fixed z-[60] overflow-y-auto overscroll-contain rounded-xl border border-[var(--border)] bg-[var(--surface)] py-1 shadow-xl"
            style={{
              left: pos.left,
              top: pos.top,
              width: pos.width,
              maxHeight: pos.maxHeight,
              visibility: pos.ready ? "visible" : "hidden",
            }}
          >
            {actions.map((a, i) => (
              <button
                key={`${a.label}-${i}`}
                type="button"
                role="menuitem"
                disabled={a.disabled}
                aria-label={a.ariaLabel ?? a.label}
                onClick={() => {
                  setOpen(false);
                  a.onClick();
                }}
                className={`block w-full px-3.5 py-2.5 text-left text-sm font-semibold disabled:opacity-50 ${
                  a.danger
                    ? "text-[var(--danger)]"
                    : a.accent
                      ? "text-[var(--accent)]"
                      : "text-[var(--text)]"
                }`}
              >
                {a.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
