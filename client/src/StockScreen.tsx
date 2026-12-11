import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { expiryBadge, flattenOptions, fmtDate, fmtDateTime, ks, num, optionLabel, stockAtLoc, todayStr, type FlatOption, type StockLocation, type ApiTransfer } from "./lib";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import { DateRangeFilter, presetRangeMs, type DateRange } from "./DateRangeFilter";
import { TRANSFER_STATUS_LABELS, TransferPrintModal } from "./TransferPrint";
import {
ActionsMenu,
DataTable,
ExpiryCell,
ExportButtons,
Td,
Th,
tableActionCls,
} from "./DataTable";

const FIELDS = actionFields<typeof Actions>();

type LocFilter = StockLocation | "all";

const inputCls =
  "w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";


// ---------- Stock Transfer: batch picking + camera scan ----------

/** One line = one product + one expiry batch + one quantity (Pyae,
 * 2026-12-01). Moving units from a second batch of the same product is
 * a second line for that product — never a sub-row under the first. */
type TransferLine = {
  key: number;
  optionId: number | "";
  batchId: number | "";
  qty: number | "";
  // Unit weight in kg for THIS line's product (prefilled from the
  // product; typed here when the product has none yet — it saves back
  // to the product with the transfer). Drives the by-kg allocation of
  // the trip's shipping into item cost.
  weightKg: number | "";
};

/** kg display: up to 3 decimals, no trailing zeros (0.25, 1.5, 12). */
function kgFmt(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

/** Money that may be fractional (the per-kg rate): up to 2 decimals. */
function ksRate(n: number): string {
  return `${n.toLocaleString("en-US", { maximumFractionDigits: 2 })} Ks`;
}

/** One transfer line: the product is already chosen (via the unified
 * search field above the lines — see TransferPicker). Kept clean like
 * the UltimatePOS sample (Pyae 2026-12-01): the line shows ONLY the
 * product description, SKU, current stock at the From location, an
 * EXP Date selector and the quantity input right beside it on the SAME
 * line — picking an expiry never opens another row underneath. No cost
 * price, no selling price, no subtotal/total anywhere (batch cost still
 * moves internally, it is just never shown). The EXP Date dropdown
 * lists this product's batches at the From location — expiry date and
 * available qty, earliest expiry first. Batches already picked on
 * another line of the same product are disabled in the dropdown, so
 * one batch is never picked twice; moving from a second batch means
 * adding the product again as a new line. */
function TransferLineEditor({
  line,
  flat,
  fromLocation,
  today,
  usedBatchIds,
  showWeight,
  onChange,
  onRemove,
}: {
  line: TransferLine;
  flat: FlatOption[];
  fromLocation: StockLocation;
  today: string;
  usedBatchIds: ReadonlySet<number>;
  // Kg belongs to MLM transfers ONLY (Pyae, 2026-12-04): the normal
  // (Yangon internal) transfer form never shows a weight field.
  showWeight: boolean;
  onChange: (patch: Partial<TransferLine>) => void;
  onRemove: () => void;
}) {
  const { label: locLabel } = useLocations();
  const { viewerAuth, isAdmin } = useAuth();
  const batchesQ = useQuery({
    queryKey: ["optionBatches", line.optionId, fromLocation, today, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.getOptionBatches({
        optionId: Number(line.optionId),
        location: fromLocation,
        today,
        viewerAuth,
      }),
    enabled: line.optionId !== "",
  });
  const batches = batchesQ.data?.batches ?? [];
  const selected = flat.find((f) => f.option.id === line.optionId);
  const chosenBatch = batches.find((b) => b.id === line.batchId);
  const badge = chosenBatch ? expiryBadge(chosenBatch.daysToExpiry) : null;

  // A lot is identified by its expiry date (the batches table has no
  // separate lot number); when two lots share one expiry, the received
  // date is appended so staff can still tell them apart.
  function lotLabel(b: (typeof batches)[number]): string {
    const sameExpiry = batches.filter((x) => x.expiryDate === b.expiryDate).length > 1;
    const received = sameExpiry
      ? ` · ဝယ်ယူ ${fmtDateTime(new Date(b.receivedAt).toISOString())}`
      : "";
    return `${b.expiryDate ? `EXP Date: ${fmtDate(b.expiryDate)}` : "Expiry မရှိ"}${received} · ကျန် ${num(b.qtyRemaining)} ခု`;
  }

  return (
    <tr>
      <Td className="min-w-56">
        <span className="block text-sm font-semibold text-[var(--text)]">{selected ? optionLabel(selected) : "ပစ္စည်း"}</span>
        {selected?.product.description && <span className="mt-0.5 line-clamp-2 block text-[13px] text-[var(--dim)]">{selected.product.description}</span>}
        {selected?.option.sku && <span className="block text-xs font-medium text-[var(--dim)]">SKU {selected.option.sku}</span>}
        {selected && (
          <span className="mt-0.5 block text-[13px] text-[var(--dim)]">
            Current stock ({locLabel(fromLocation)}): <span className="font-bold tabular-nums text-[var(--text)]">{num(stockAtLoc(selected.option, fromLocation))} ခု</span>
          </span>
        )}
        {line.optionId !== "" && batchesQ.isPending && <span className="block text-[13px] text-[var(--dim)]">EXP Date တွေ ဖွင့်နေပါတယ်…</span>}
        {line.optionId !== "" && batchesQ.data && batches.length === 0 && (
          <span className="block text-[13px] font-semibold text-[var(--warn)]">{locLabel(fromLocation)} မှာ ဒီပစ္စည်း stock မရှိပါ</span>
        )}
        {badge && <span className={`block text-[13px] font-semibold ${badge.cls}`}>{badge.text}</span>}
      </Td>
      <Td>
        {batches.length > 0 ? (
          <select value={line.batchId === "" ? "" : String(line.batchId)} onChange={(e) => onChange({ batchId: e.target.value === "" ? "" : Number(e.target.value) })} aria-label="EXP Date ရွေးရန်" className={`w-72 ${inputCls}`}>
            <option value="">— EXP Date ရွေးပါ —</option>
            {batches.map((b) => { const used = usedBatchIds.has(b.id); return (<option key={b.id} value={b.id} disabled={used}>{lotLabel(b)}{used ? " · ရွေးပြီး" : ""}</option>); })}
          </select>
        ) : "—"}
      </Td>
      <Td numeric>
        <input {...FIELDS.createTransfer.items.batches.qty} type="number" inputMode="numeric" value={line.qty} onChange={(e) => { if (e.target.value === "") { onChange({ qty: "" }); return; } const n = Number(e.target.value); onChange({ qty: chosenBatch && n > chosenBatch.qtyRemaining ? chosenBatch.qtyRemaining : n }); }} aria-label="ရွှေ့မည့် အရေအတွက်" className="w-24 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-right tabular-nums text-[var(--text)]" />
      </Td>
      {showWeight && (
        <Td numeric>
          <input {...FIELDS.createTransfer.items.weightKg} type="number" inputMode="decimal" step="0.01" value={line.weightKg} onChange={(e) => onChange({ weightKg: e.target.value === "" ? "" : Number(e.target.value) })} placeholder="ဥပမာ 0.25" aria-label="အလေးချိန် kg" className="w-28 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-right tabular-nums text-[var(--text)]" />
          {!(Number(line.weightKg) > 0) && <span className="mt-0.5 block text-left text-[13px] font-semibold text-[var(--warn)]">အလေးချိန် မရှိသေးပါ — ပို့ခ ကို kg နဲ့ ခွဲဖို့ လိုပါတယ် (ထည့်လိုက်ရင် product မှာ သိမ်းသွားပါမယ်)</span>}
        </Td>
      )}
      <Td>
        <button type="button" onClick={onRemove} aria-label="ဒီလိုင်း ဖယ်မယ်" className="shrink-0 rounded-md bg-[var(--danger-bg)] px-2.5 py-2 text-sm font-bold text-[var(--danger)]">✕</button>
      </Td>
    </tr>
  );
}

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => {
  detect: (source: HTMLVideoElement) => Promise<{ rawValue?: string }[]>;
};

/** Phone-camera barcode scan (BarcodeDetector). Where the browser has no
 * BarcodeDetector or camera, it says so plainly — typing the barcode /
 * SKU still works. */
function CameraScanner({
  onCode,
  onClose,
}: {
  /** Returns true when the code matched and was added — the scan stops.
   * False keeps the camera scanning (unknown code: try another). */
  onCode: (code: string) => boolean;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState("");
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    (async () => {
      const BD = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor })
        .BarcodeDetector;
      if (!BD || !navigator.mediaDevices?.getUserMedia) {
        setError("ဒီ browser မှာ camera scan မရပါ — barcode နံပါတ် ရိုက်ထည့်ပါ");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
        });
      } catch {
        setError("Camera ဖွင့်လို့ မရပါ — camera permission စစ်ပေးပါ");
        return;
      }
      const video = videoRef.current;
      if (!video || stopped) return;
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      const detector = new BD({
        formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "qr_code"],
      });
      const tick = async () => {
        if (stopped) return;
        try {
          const codes = await detector.detect(video);
          const code = codes[0]?.rawValue;
          if (code && onCodeRef.current(code)) {
            return; // matched + added — stop scanning
          }
          // No code yet, or an unknown code: keep scanning.
        } catch {
          // frame not ready — keep trying
        }
        timer = setTimeout(() => void tick(), 250);
      };
      void tick();
    })();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div className="mt-2 rounded-lg bg-[var(--surface-alt)] p-2.5">
      {error ? (
        <p role="alert" className="text-[13px] font-semibold text-[var(--warn)]">{error}</p>
      ) : (
        <>
          <video
            ref={videoRef}
            playsInline
            muted
            aria-label="Barcode scan camera"
            className="aspect-[4/3] w-full rounded-md bg-black object-cover"
          />
          <p className="mt-1.5 text-center text-[13px] text-[var(--dim)]">
            Barcode ကို camera ရှေ့မှာ ပြပါ — ဖတ်မိရင် ပစ္စည်း အလိုအလျောက် ထည့်ပေးပါမယ်
          </p>
        </>
      )}
      <button
        type="button"
        onClick={onClose}
        className="mt-2 w-full rounded-md bg-[var(--surface)] py-2 text-sm font-semibold text-[var(--text)]"
      >
        Camera ပိတ်မယ်
      </button>
    </div>
  );
}

/** Search the catalog for the transfer picker: an exact barcode / SKU hit
 * ranks first, then anything whose product name, option name, brand,
 * description, SKU or barcode contains the typed text. */
function matchTransferOptions(flat: FlatOption[], rawQuery: string): FlatOption[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const exact: FlatOption[] = [];
  const partial: FlatOption[] = [];
  for (const f of flat) {
    const sku = f.option.sku.toLowerCase();
    const barcode = f.option.barcode.toLowerCase();
    if ((sku !== "" && sku === q) || (barcode !== "" && barcode === q)) {
      exact.push(f);
      continue;
    }
    if (
      f.product.name.toLowerCase().includes(q) ||
      f.option.name.toLowerCase().includes(q) ||
      f.product.brand.toLowerCase().includes(q) ||
      f.product.description.toLowerCase().includes(q) ||
      (sku !== "" && sku.includes(q)) ||
      (barcode !== "" && barcode.includes(q))
    ) {
      partial.push(f);
    }
  }
  return [...exact, ...partial];
}

/** The ONE product field of the transfer form (Pyae, 2026-12-01): no
 * separate "choose a product" dropdown — staff type a barcode, SKU,
 * product name or description text into this single box and the matches
 * drop down as a popup list to pick from (same idea as the Sell screen's
 * search). An exact barcode/SKU + Enter — or a single match + Enter —
 * adds straight away; the phone-camera scan feeds the same add path.
 * Out-of-stock at the From location (Pyae, 2026-12-11): the row stays
 * visible greyed-out with a ကုန်ပြီ label but cannot be picked — click,
 * Enter and camera scan are all blocked (the Sell picker already worked
 * this way; the server also refuses a pick beyond the batch's remaining
 * qty on create / edit / approve). The product name wraps to two lines
 * instead of truncating, so similar names stay distinguishable. */
function TransferPicker({
  flat,
  fromLocation,
  onPick,
}: {
  flat: FlatOption[];
  fromLocation: StockLocation;
  onPick: (optionId: number) => void;
}) {
  const { label: locLabel } = useLocations();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const results = useMemo(() => matchTransferOptions(flat, query), [flat, query]);
  const showPopup = open && query.trim() !== "";

  function pick(f: FlatOption) {
    // Out-of-stock at the From location cannot be picked (the row is
    // disabled too — this guard covers the Enter path). The popup
    // stays open showing the ကုန်ပြီ row so staff see why.
    if (stockAtLoc(f.option, fromLocation) <= 0) return;
    onPick(f.option.id);
    setQuery("");
    setOpen(false);
    inputRef.current?.focus();
  }

  function handleEnter() {
    const q = query.trim().toLowerCase();
    if (!q) return;
    const exact = results.find(
      (f) =>
        (f.option.sku !== "" && f.option.sku.toLowerCase() === q) ||
        (f.option.barcode !== "" && f.option.barcode.toLowerCase() === q),
    );
    if (exact) {
      pick(exact);
      return;
    }
    const only = results.length === 1 ? results[0] : undefined;
    if (only) pick(only);
    // Several matches: leave the popup open so staff pick the right one.
  }

  return (
    <div className="relative min-w-0 flex-1">
      <label className={labelCls}>
        ပစ္စည်း ရှာပြီး ထည့်မယ်
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              handleEnter();
            } else if (e.key === "Escape") {
              setOpen(false);
            }
          }}
          placeholder="Barcode / SKU / ပစ္စည်းနာမည် / Description ရိုက်ပါ…"
          aria-label="ရွှေ့မည့် ပစ္စည်း ရှာရန် — Barcode, SKU, နာမည် သို့မဟုတ် Description"
          aria-expanded={showPopup}
          className={`mt-0.5 ${inputCls}`}
        />
      </label>
      {showPopup && (
        <ul
          role="listbox"
          aria-label="ရှာတွေ့တဲ့ ပစ္စည်းများ"
          onMouseDown={(e) => e.preventDefault()}
          className="absolute left-0 top-full z-30 mt-1 max-h-72 w-96 max-w-[calc(100vw-2.5rem)] overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg"
        >
          {results.length === 0 && (
            <li className="px-3 py-2.5 text-[13px] text-[var(--dim)]">
              «{query.trim()}» နဲ့ ကိုက်တဲ့ ပစ္စည်း မတွေ့ပါ
            </li>
          )}
          {results.slice(0, 12).map((f) => {
            const fromStock = stockAtLoc(f.option, fromLocation);
            const out = fromStock <= 0;
            return (
              <li key={f.option.id}>
                <button
                  type="button"
                  disabled={out}
                  onClick={() => pick(f)}
                  aria-label={
                    out
                      ? `${optionLabel(f)} — ${locLabel(fromLocation)} မှာ ကုန်ပြီ၊ ရွေးလို့ မရပါ`
                      : `${optionLabel(f)} transfer ထဲ ထည့်မယ်`
                  }
                  className={`flex w-full items-start gap-2 px-3 py-2 text-left ${
                    out ? "cursor-not-allowed opacity-50" : "hover:bg-[var(--surface-alt)]"
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    {/* Name wraps to two lines (Pyae, 2026-12-11) —
                        the distinguishing tail (e.g. "Soothing Toner
                        250 ml") must stay visible, never "..." cut. */}
                    <span className="line-clamp-2 block break-words text-sm font-semibold leading-snug text-[var(--text)]">
                      {optionLabel(f)}
                    </span>
                    <span className="block truncate text-xs text-[var(--dim)]">
                      {f.product.brand && <>{f.product.brand} · </>}
                      {f.option.sku && <>SKU {f.option.sku} · </>}
                      {f.option.barcode && <>{f.option.barcode} · </>}
                      {out ? (
                        <span className="font-semibold text-[var(--danger)]">
                          {locLabel(fromLocation)} မှာ ကုန်ပြီ
                        </span>
                      ) : (
                        <>
                          {locLabel(fromLocation)} မှာ {num(fromStock)} ရှိ
                        </>
                      )}
                    </span>
                  </span>
                  {out ? (
                    <span className="shrink-0 rounded bg-[var(--danger-bg)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--danger)]">
                      ကုန်ပြီ
                    </span>
                  ) : (
                    <span className="shrink-0 rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--accent)]">
                      + ထည့်မယ်
                    </span>
                  )}
                </button>
              </li>
            );
          })}
          {results.length > 12 && (
            <li className="px-3 py-2 text-xs text-[var(--dim)]">
              နောက်ထပ် {num(results.length - 12)} မျိုး ရှိသေးတယ် — စာလုံး ထပ်ရိုက်ပြီး
              ကျဉ်းရှာပါ
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

type StockReport = ApiResponse<typeof api, "getStockReport">;
type StockBatch = StockReport["groups"][number]["batches"][number];

/** One stock-list row: ONE product option across ALL locations (Pyae,
 * 2026-12-01 — the old one-row-per-location list repeated the same
 * product three times and read as clutter). The row carries the total
 * and the per-location quantities; batch detail lives behind a tap. */
type ProductStockRow = {
  optionId: number;
  productId: number;
  productName: string;
  optionName: string;
  // The option's product brand/category — the Brand/Category filters
  // match on these (one row per option, brand/category live on the
  // product).
  brand: string;
  category: string;
  sku: string;
  price: number;
  imageUrl: string | null;
  total: number;
  perLoc: Record<StockLocation, number>;
  lowStock: boolean;
  // Nearest expiry across every location's live batches — the date
  // the Expiry column shows (null = no dated batch, shows "—").
  nearestExpiry: string | null;
  nearestDays: number | null;
  byLoc: { location: StockLocation; batches: StockBatch[] }[];
};

type HistoryKind = "purchase" | "sell" | "transfer_out" | "transfer_in" | "adjustment";

const HISTORY_KIND_LABELS: Record<HistoryKind, string> = {
  purchase: "ဝယ်ဝင်",
  sell: "ရောင်း",
  transfer_out: "Transfer Out",
  transfer_in: "Transfer In",
  adjustment: "Adjustment",
};

type HistoryFilter = "all" | "purchase" | "sell" | "transfer" | "adjustment";

/** Stock history for one product option (UltimatePOS-style, approved by
 * Pyae 2026-12-01): summary boxes on top (in / out / current stock),
 * then phone-friendly movement cards — type, signed quantity change,
 * running balance at that location, date, reference no and location
 * (transfers show From → To). Sale rows show the customer name;
 * purchase rows never show a supplier name. Type + date filters are
 * display-only: the balances come from the server already computed
 * over the full history, so filtering never breaks them. */
function StockHistoryPanel({ optionId, productLabel }: { optionId: number; productLabel: string }) {
  const { label: locLabel } = useLocations();
  const hist = useQuery({
    queryKey: ["stockHistory", optionId],
    queryFn: () => api.getStockHistory({ optionId }),
  });
  const [kindFilter, setKindFilter] = useState<HistoryFilter>("all");
  // Date filtering uses the ONE standard Date Range filter (default:
  // This Year) — converted to local day strings for the movement rows.
  const [hRange, setHRange] = useState<DateRange>(() => presetRangeMs("thisYear"));
  const dayOf = (ms: number) => {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const dateFrom = dayOf(hRange.fromMs);
  const dateTo = dayOf(hRange.toMs);

  if (hist.isPending)
    return <p className="mt-2 text-[13px] text-[var(--dim)]">မှတ်တမ်း ဖွင့်နေပါတယ်…</p>;
  if (hist.isError || !hist.data)
    return (
      <p className="mt-2 text-[13px] text-[var(--danger)]">
        မှတ်တမ်း ဖွင့်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ
      </p>
    );

  const s = hist.data.summary;
  const totalIn = s.totalPurchase + s.transferIn;
  const totalOut = s.totalSold + s.transferOut;
  const rows = hist.data.movements.filter((m) => {
    if (kindFilter === "purchase" && m.kind !== "purchase") return false;
    if (kindFilter === "sell" && m.kind !== "sell") return false;
    if (kindFilter === "transfer" && m.kind !== "transfer_out" && m.kind !== "transfer_in")
      return false;
    if (kindFilter === "adjustment" && m.kind !== "adjustment") return false;
    if (m.date < dateFrom) return false;
    if (m.date > dateTo) return false;
    return true;
  });
  const filtering = kindFilter !== "all";

  const chipCls = (active: boolean) =>
    `rounded-full px-2.5 py-1 text-xs font-semibold ${
      active
        ? "bg-[var(--accent)] text-[var(--accent-ink)]"
        : "bg-[var(--surface-alt)] text-[var(--dim)]"
    }`;

  const summaryBox = (label: string, value: number, detail: string, cls = "") => (
    <div className="flex-1 rounded-md bg-[var(--surface-alt)] px-2.5 py-2">
      <p className="text-[11px] font-semibold text-[var(--dim)]">{label}</p>
      <p className={`text-base font-bold tabular-nums ${cls || "text-[var(--text)]"}`}>
        {num(value)} ခု
      </p>
      <p className="text-[11px] text-[var(--dim)]">{detail}</p>
    </div>
  );

  return (
    <div className="mt-2">
      <div className="flex gap-2">
        {summaryBox(
          "ဝင်တာ (In)",
          totalIn,
          `ဝယ်ဝင် ${num(s.totalPurchase)} · Transfer In ${num(s.transferIn)}`,
          "text-[var(--ok)]",
        )}
        {summaryBox(
          "ထွက်တာ (Out)",
          totalOut,
          `ရောင်း ${num(s.totalSold)} · Transfer Out ${num(s.transferOut)}`,
          "text-[var(--danger)]",
        )}
        {summaryBox("လက်ရှိ Stock", s.currentStock, "နေရာ အားလုံး ပေါင်း")}
      </div>
      {s.adjustmentNet !== 0 && (
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          Adjustment အသားတင်:{" "}
          <span
            className={`font-bold tabular-nums ${
              s.adjustmentNet > 0 ? "text-[var(--ok)]" : "text-[var(--danger)]"
            }`}
          >
            {s.adjustmentNet > 0 ? `+${num(s.adjustmentNet)}` : `−${num(-s.adjustmentNet)}`} ခု
          </span>{" "}
          (ရေတွက်ပြီး ပြင်ထားတာ)
        </p>
      )}

      <div
        className="mt-2.5 flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label={`${productLabel} မှတ်တမ်း အမျိုးအစား စစ်ရန်`}
      >
        <button type="button" onClick={() => setKindFilter("all")} aria-pressed={kindFilter === "all"} className={chipCls(kindFilter === "all")}>
          အားလုံး
        </button>
        <button type="button" onClick={() => setKindFilter("purchase")} aria-pressed={kindFilter === "purchase"} className={chipCls(kindFilter === "purchase")}>
          ဝယ်ဝင်
        </button>
        <button type="button" onClick={() => setKindFilter("sell")} aria-pressed={kindFilter === "sell"} className={chipCls(kindFilter === "sell")}>
          ရောင်း
        </button>
        <button type="button" onClick={() => setKindFilter("transfer")} aria-pressed={kindFilter === "transfer"} className={chipCls(kindFilter === "transfer")}>
          Transfer
        </button>
        <button type="button" onClick={() => setKindFilter("adjustment")} aria-pressed={kindFilter === "adjustment"} className={chipCls(kindFilter === "adjustment")}>
          Adjustment
        </button>
      </div>
      <div className="mt-2">
        <DateRangeFilter
          defaultPreset="thisYear"
          onChange={setHRange}
          ariaLabel={`${productLabel} မှတ်တမ်း ရက်စွဲ နဲ့ စစ်ရန် (Date Range)`}
        />
        {filtering && (
          <button
            type="button"
            onClick={() => setKindFilter("all")}
            className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-2.5 py-2 text-xs font-semibold text-[var(--text)]"
          >
            Filter ရှင်းမယ်
          </button>
        )}
      </div>

      {rows.length === 0 ? (
        <p className="mt-2.5 text-[13px] text-[var(--dim)]">
          {hist.data.movements.length === 0
            ? "မှတ်တမ်း မရှိသေးပါ — ဝယ်ဝင်၊ အရောင်းနဲ့ transfer တွေ ဒီမှာ ပြပါမယ်"
            : "ဒီ filter နဲ့ ကိုက်တဲ့ မှတ်တမ်း မရှိပါ"}
        </p>
      ) : (
        <>
          <ExportButtons
            data={{
              label: "Stock History",
              filename: "stock-history",
              headers: ["Date", "Type", "Qty Change", "Balance", "Reference No", "Location", "Party"],
              rows: rows.map((m) => {
                const kind = m.kind as HistoryKind;
                const isTransfer = kind === "transfer_out" || kind === "transfer_in";
                return [
                  fmtDateTime(m.at),
                  HISTORY_KIND_LABELS[kind],
                  m.qtyChange,
                  m.balance,
                  m.refNo,
                  isTransfer && m.fromLocation && m.toLocation
                    ? `${locLabel(m.fromLocation)} → ${locLabel(m.toLocation)}`
                    : locLabel(m.location),
                  kind === "sell" || kind === "adjustment" ? m.party : "",
                ];
              }),
            }}
          />
          <DataTable ariaLabel={`${productLabel} stock မှတ်တမ်း`} minWidth={720}>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Type</Th>
                <Th numeric>Qty Change</Th>
                <Th numeric>Balance</Th>
                <Th>Reference No</Th>
                <Th>Location</Th>
                <Th>Party</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((m, i) => {
                const kind = m.kind as HistoryKind;
                const isTransfer = kind === "transfer_out" || kind === "transfer_in";
                const locText =
                  isTransfer && m.fromLocation && m.toLocation
                    ? `${locLabel(m.fromLocation)} → ${locLabel(m.toLocation)}`
                    : locLabel(m.location);
                return (
                  <tr key={`${m.at}-${m.kind}-${m.refNo}-${i}`}>
                    <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(m.at)}</Td>
                    <Td className="whitespace-nowrap font-bold">{HISTORY_KIND_LABELS[kind]}</Td>
                    <Td
                      numeric
                      className={`font-bold ${
                        m.qtyChange > 0 ? "text-[var(--ok)]" : "text-[var(--danger)]"
                      }`}
                    >
                      {m.qtyChange > 0 ? `+${num(m.qtyChange)}` : `−${num(-m.qtyChange)}`}
                    </Td>
                    <Td numeric className="font-semibold">{num(m.balance)}</Td>
                    <Td className="whitespace-nowrap tabular-nums">{m.refNo || "—"}</Td>
                    <Td className="whitespace-nowrap">{locText}</Td>
                    {/* Sale rows show the customer name; adjustment rows
                        show the reason; purchase rows carry no party at
                        all (no supplier names). */}
                    <Td className="min-w-32">
                      {(kind === "sell" || kind === "adjustment") && m.party ? m.party : "—"}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        </>
      )}
    </div>
  );
}

/** One active staff member from listTransferStaff (mover/checker
 * picker source). Location membership = primary location or an
 * access location (Users tab) — mirroring the server rule. */
type TransferStaff = ApiResponse<typeof api, "listTransferStaff">["staff"][number];

function staffBelongsTo(
  u: { accessLocations: string[]; primaryLocation: string },
  location: string,
): boolean {
  return u.primaryLocation === location || u.accessLocations.includes(location);
}

/** Picker options for one location: its own staff + Admins (Admin
 * can do everything). When nobody belongs to the location yet (e.g.
 * MLM Warehouse before anyone is assigned there), every active
 * staff member is offered so the flow is not deadlocked — the
 * server applies the identical fallback. */
function staffOptionsFor(staff: TransferStaff[], location: string): TransferStaff[] {
  const atLocation = staff.filter((u) => staffBelongsTo(u, location));
  if (atLocation.length === 0) return staff;
  const seen = new Set(atLocation.map((u) => u.id));
  return [...atLocation, ...staff.filter((u) => u.isAdmin && !seen.has(u.id))];
}

/** A freshly picked receive-evidence photo, ready to send. */
type PickedPhoto = { dataBase64: string; mimeType: string; previewUrl: string };

/** Receive-evidence photo attach (Pyae, 2026-12-11): Camera
 * (capture="environment" — rear camera on a phone) or Gallery,
 * exactly the Purchase photo pattern. `max` 1 = the transfer sheet
 * photo; up to 3 = the received-goods photos. Required before
 * Received can be tapped — the parent enforces that. */
function ReceivePhotoField({
  label,
  hint,
  photos,
  max,
  onChange,
  onError,
}: {
  label: string;
  hint: string;
  photos: PickedPhoto[];
  max: number;
  onChange: (photos: PickedPhoto[]) => void;
  onError: (msg: string) => void;
}) {
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);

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
      const picked = { dataBase64, mimeType, previewUrl: URL.createObjectURL(file) };
      // Single-photo field replaces; multi-photo appends up to max.
      if (max === 1) {
        for (const old of photos) URL.revokeObjectURL(old.previewUrl);
        onChange([picked]);
      } else {
        onChange([...photos, picked].slice(0, max));
      }
      onError("");
    } catch {
      onError("ပုံ ဖတ်လို့ မရပါ — နောက်တစ်ပုံ စမ်းကြည့်ပါ");
    }
  }

  return (
    <div>
      <span className={labelCls}>
        {label} <span className="text-[var(--danger)]">*</span>
      </span>
      <span className="block text-xs font-normal text-[var(--dim)]">{hint}</span>
      <input
        ref={cameraRef}
        type="file"
        accept="image/jpeg,image/png"
        capture="environment"
        className="hidden"
        aria-label={`Camera နဲ့ ${label} ရိုက်မယ်`}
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
        aria-label={`Gallery က ${label} ရွေးမယ်`}
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {photos.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-2">
          {photos.map((ph, i) => (
            <div key={ph.previewUrl} className="relative">
              <img
                src={ph.previewUrl}
                alt={`${label} ${i + 1}`}
                className="h-24 w-24 rounded-xl border border-[var(--border)] object-cover"
              />
              <button
                type="button"
                aria-label={`${label} ${i + 1} ဖယ်မယ်`}
                onClick={() => {
                  URL.revokeObjectURL(ph.previewUrl);
                  onChange(photos.filter((_, j) => j !== i));
                }}
                className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--danger)] text-xs font-bold text-white"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      {photos.length < max && (
        <div className="mt-1.5 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => cameraRef.current?.click()}
            className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-4 text-[var(--dim)]"
          >
            <span className="text-sm font-semibold">📷 Camera နဲ့ ရိုက်မယ်</span>
            <span className="text-xs">{photos.length > 0 ? "နောက်တစ်ပုံ ထပ်ရိုက်မယ်" : "ဖုန်း camera နဲ့ တန်းရိုက်မယ်"}</span>
          </button>
          <button
            type="button"
            onClick={() => galleryRef.current?.click()}
            className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-4 text-[var(--dim)]"
          >
            <span className="text-sm font-semibold">🖼 Gallery က ရွေးမယ်</span>
            <span className="text-xs">{photos.length > 0 ? "နောက်တစ်ပုံ ထပ်ရွေးမယ်" : "ရိုက်ပြီးသား ပုံ ရွေးမယ်"}</span>
          </button>
        </div>
      )}
      {max === 1 && photos.length === 1 && (
        <div className="mt-1.5 flex gap-2">
          <button
            type="button"
            onClick={() => cameraRef.current?.click()}
            className="rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold text-[var(--text)]"
          >
            Camera နဲ့ ပြန်ရိုက်မယ်
          </button>
          <button
            type="button"
            onClick={() => galleryRef.current?.click()}
            className="rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold text-[var(--text)]"
          >
            ပြောင်းမယ်
          </button>
        </div>
      )}
    </div>
  );
}

export function StockScreen({
  onEditProduct,
  mode = "full",
  approvalQueueRequest = 0,
  onApprovalQueueHandled,
}: {
  onEditProduct?: (productId: number) => void;
  /** Header badge handoff: each new nonce opens the awaiting-approval
   * transfer queue (owner-approval gate). */
  approvalQueueRequest?: number;
  onApprovalQueueHandled?: () => void;
  /** "full" = the Stock tab (stock levels + Yangon internal transfers;
   * MLM transfers live in the MLM tab since 2026-12-04). "mlm" = the
   * MLM tab's Transfers sub-view only: transfers involving MLM
   * Warehouse, From fixed to MLM, To = Yangon locations only. */
  mode?: "full" | "mlm";
}) {
  const queryClient = useQueryClient();
  const { stockLocs, label: locLabel, labelMM: locLabelMM, mlmLocation } = useLocations();
  const stockLocCodes = stockLocs.map((l) => l.code);
  const isMlmMode = mode === "mlm";
  const mlmCode = mlmLocation?.code;
  // Yangon locations = every stock location except MLM Warehouse.
  const yangonCodes = stockLocCodes.filter((c) => c !== mlmCode);
  const { session, viewerAuth, isAdmin, can } = useAuth();
  // Transfer writes follow the Roles toggles (Pyae's standing rule,
  // 2026-12-04): creating / editing / status-moving a transfer needs
  // stock.transfer, and confirming receipt needs
  // stock.transfer_receive — the buttons hide without them and the
  // server enforces the same gates. (Moving a Received transfer back
  // stays on the Admin-approval dialog, which is its own gate.)
  // Edit/Delete rules (Pyae, 2026-12-11): a non-Admin may Edit only
  // while the transfer is Pending (before the Admin approves the
  // send) — once approved the Edit option disappears entirely
  // instead of opening a locked form that only explains itself;
  // Admin keeps Edit at every status. Delete is Admin-only at every
  // status (the creator cannot delete even a Pending transfer) and
  // stays Pending-only mechanically, so an Admin reverts a sent /
  // received transfer to Pending first. The server enforces both
  // rules in updateTransfer / deleteTransfer regardless.
  const canTransfer = can("stock.transfer");
  const canReceiveTransfer = can("stock.transfer_receive");
  // The logged-in account is the actor for every stamp (creator,
  // receiver) — the server re-verifies and stamps it; nobody types
  // a name anywhere in the transfer flow (Pyae, 2026-12-11).
  const myName = session?.user.name ?? "";
  // Active staff for the mover/checker pickers + my own membership
  // for the destination-only receive control (server-enforced too).
  const transferStaff = useQuery({
    queryKey: ["transferStaff", session?.user.id ?? 0],
    queryFn: () => api.listTransferStaff({ viewerAuth }),
    enabled: canTransfer || canReceiveTransfer,
  });
  const staffList = transferStaff.data?.staff ?? [];
  const me = transferStaff.data?.me ?? (session
    ? {
        id: session.user.id,
        name: session.user.name,
        isAdmin,
        accessLocations: session.user.accessLocations,
        primaryLocation: session.user.primaryLocation,
      }
    : null);
  /** Destination-only receive control (client mirror — the server
   * refuses regardless): Admin always; otherwise destination-side
   * staff who are neither the creator nor the mover. */
  function canReceiveThis(t: ApiTransfer): boolean {
    if (!canReceiveTransfer) return false;
    if (isAdmin) return true;
    if (!me) return staffList.length === 0; // setup mode stays open
    if (!staffBelongsTo(me, t.toLocation)) return false;
    if (t.createdByUserId !== null && t.createdByUserId === me.id) return false;
    if (t.moverUserId !== null && t.moverUserId === me.id) return false;
    if (t.createdByUserId === null && t.createdBy !== "" && t.createdBy === me.name) return false;
    if (t.moverUserId === null && t.moverName !== "" && t.moverName === me.name) return false;
    return true;
  }
  // Transfer list date filter: the ONE standard Date Range filter
  // (default: This Year), applied server-side via listTransfers.
  const [tRange, setTRange] = useState<DateRange>(() => presetRangeMs("thisYear"));
  const today = todayStr();
  const stock = useQuery({
    queryKey: ["stock", today, isAdmin ? "admin" : "staff"],
    queryFn: () => api.getStockReport({ today, viewerAuth }),
  });
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: () => api.getCatalog({}) });
  const transfers = useQuery({
    queryKey: ["transfers", tRange.fromMs, tRange.toMs, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.listTransfers({
        limit: 500,
        fromMs: tRange.fromMs,
        toMs: tRange.toMs,
        viewerAuth,
      }),
  });

  const [locFilter, setLocFilter] = useState<LocFilter>("all");
  const [filter, setFilter] = useState("");
  // Expiry filter (Pyae, 2026-12-10): သက်တမ်းနီးနေတာ = a batch expiring
  // within 90 days (same window as the alerts above the table),
  // သက်တမ်းကုန်ပြီးသား = a batch already past expiry.
  const [expiryFilter, setExpiryFilter] = useState<"all" | "soon" | "expired">("all");
  // Brand + Category filters (Pyae, 2026-12-10) — same plain
  // dropdowns as the Products screen, combined with the search,
  // location tabs and Expiry filter above.
  const [brandFilter, setBrandFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  // Stock list expansion: one row open at a time, showing either its
  // batch detail (View) or its recent movement history (မှတ်တမ်း).
  const [expandedStock, setExpandedStock] = useState<{
    optionId: number;
    mode: "batches" | "history";
  } | null>(null);
  // Stock Transfers is its own section (separate from stock levels),
  // with two sub-views: List Stock Transfer and Add Stock Transfer.
  // Purchases live in their own Purchase tab (PurchaseScreen). In MLM
  // mode only the transfers section exists, opened on it directly.
  const [section, setSection] = useState<"stock" | "transfers">(
    isMlmMode ? "transfers" : "stock",
  );
  const [transferTab, setTransferTab] = useState<"list" | "add">("list");
  const [tFilter, setTFilter] = useState("");

  // Transfer form (Add + Edit share this state; `editing` is the transfer
  // being edited, null = creating a new one). Lines only ever hold CHOSEN
  // products — they are added one by one from the unified search field
  // (TransferPicker) or by barcode / camera scan; there is no empty
  // placeholder line with a product dropdown any more.
  const lineKeyRef = useRef(1);
  const nextLineKey = () => lineKeyRef.current++;
  const [tLines, setTLines] = useState<TransferLine[]>([]);
  const [tFrom, setTFrom] = useState<StockLocation>("warehouse");
  const [tTo, setTTo] = useState<StockLocation>("retail");
  const [tStatus, setTStatus] = useState<"pending" | "in_transit" | "completed">("pending");
  const [tShipping, setTShipping] = useState<number | "">("");
  // Per-kg transport rate (Pyae, 2026-12-04): he thinks in Ks/kg, so
  // the form takes the rate next to the total — typing the rate fills
  // the total (rate × the lines' total kg), typing the total shows the
  // rate. shipMode remembers which field he drove last: in "rate" mode
  // a line qty / weight change recomputes the total from the rate.
  const [tRatePerKg, setTRatePerKg] = useState<number | "">("");
  const [shipMode, setShipMode] = useState<"rate" | "total">("total");
  // ပို့ခ ဘယ်သူ ပေးလဲ default (Pyae, 2026-12-11): a normal Yangon
  // transfer is an in-shop move with no delivery fee, so it starts on
  // "Company မပေး" and staff switch to "Company ပေး" only when a fee
  // was really paid. MLM → Yangon keeps "Company ပေး" — that trip's
  // transport is real money allocated by kg into item cost, and
  // defaulting it away would silently drop the allocation.
  const [tPaidBy, setTPaidBy] = useState<"company" | "other">(
    isMlmMode ? "company" : "other",
  );
  const [tNote, setTNote] = useState("");
  // Mover / issuer pick (ရွှေ့သူ) — staff user id from the source
  // location's dropdown; "" = not picked yet.
  const [tMoverId, setTMoverId] = useState<number | "">("");
  const [pickNote, setPickNote] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  const [editing, setEditing] = useState<ApiTransfer | null>(null);
  const [tError, setTError] = useState("");
  const [tNotice, setTNotice] = useState("");
  // List view: filters, detail expansion, print/view target, delete confirm
  const [fStatus, setFStatus] = useState<string>("all");
  const [fFrom, setFFrom] = useState<string>("all");
  const [fTo, setFTo] = useState<string>("all");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [viewTransfer, setViewTransfer] = useState<ApiTransfer | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [listError, setListError] = useState("");
  // Admin gate: moving a Completed transfer back (to Pending / In Transit)
  // is Admin-only. The gate collects an Admin-role user's phone + PIN and
  // sends it with the status change; the server verifies it — this dialog
  // is only the entry point, never the enforcement.
  const [adminGate, setAdminGate] = useState<{
    transfer: ApiTransfer;
    target: "pending" | "in_transit";
    via: "list" | "edit";
  } | null>(null);
  const [adminPhone, setAdminPhone] = useState("");
  const [adminPin, setAdminPin] = useState("");
  const [adminError, setAdminError] = useState("");
  // Owner-approval gate (Pyae, 2026-12-09): a Pending transfer is sent
  // only when a logged-in Admin account approves it — no phone+PIN
  // re-entry, the login IS the identity check (server re-verifies).
  // This dialog is just the confirm step (with an optional reject
  // reason); the buttons show only on an Admin login.
  const [approvalGate, setApprovalGate] = useState<{
    transfer: ApiTransfer;
    kind: "approve" | "reject";
  } | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [approvalError, setApprovalError] = useState("");
  // Receive-confirm sheet (In Transit → Received): one row per picked
  // batch, the received qty prefilled with the sent qty and editable;
  // receiveQtys is keyed by pick id.
  const [receiveTarget, setReceiveTarget] = useState<ApiTransfer | null>(null);
  const [receiveQtys, setReceiveQtys] = useState<Record<number, number | "">>({});
  // Checker pick (လက်ခံစစ်ဆေးသူ) + evidence photos — both required
  // before Received can be tapped (Pyae, 2026-12-11).
  const [checkerId, setCheckerId] = useState<number | "">("");
  const [sheetPhotos, setSheetPhotos] = useState<PickedPhoto[]>([]);
  const [goodsPhotos, setGoodsPhotos] = useState<PickedPhoto[]>([]);
  const [receiveNote, setReceiveNote] = useState("");
  const [receiveError, setReceiveError] = useState("");
  // Detail photo viewer (tap a receive photo to enlarge).
  const [viewPhoto, setViewPhoto] = useState<{ url: string; label: string } | null>(null);
  // List view mode: everything, or the Incoming view — only transfers on
  // the way (In Transit), i.e. what each destination is waiting to count.
  const [tView, setTView] = useState<"all" | "approval" | "incoming">("all");

  useEffect(() => {
    if (approvalQueueRequest > 0) {
      setSection("transfers");
      setTransferTab("list");
      setTView("approval");
      onApprovalQueueHandled?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalQueueRequest]);

  const flat = useMemo(
    () => flattenOptions(catalog.data?.products ?? []),
    [catalog.data],
  );

  function payloadItems() {
    // One line = one batch; group the lines back by product so the
    // payload keeps the item → batches shape the actions expect. The
    // item also carries the line's unit weight (kg) when one was typed
    // or shown — the server saves it back to the product.
    const byOption = new Map<
      number,
      { batches: { batchId: number; qty: number }[]; weightKg?: number }
    >();
    for (const l of tLines) {
      if (l.optionId === "" || l.batchId === "" || Number(l.qty) <= 0) continue;
      const entry = byOption.get(Number(l.optionId)) ?? { batches: [] };
      entry.batches.push({ batchId: Number(l.batchId), qty: Number(l.qty) });
      if (Number(l.weightKg) > 0) entry.weightKg = Number(l.weightKg);
      byOption.set(Number(l.optionId), entry);
    }
    return [...byOption.entries()].map(([optionId, v]) => ({
      optionId,
      batches: v.batches,
      ...(v.weightKg !== undefined ? { weightKg: v.weightKg } : {}),
    }));
  }

  function resetTransferForm() {
    setEditing(null);
    setTLines([]);
    // MLM mode: a new transfer always leaves from MLM Warehouse.
    setTFrom(isMlmMode && mlmCode ? mlmCode : "warehouse");
    setTTo("retail");
    setTStatus("pending");
    setTShipping("");
    setTRatePerKg("");
    setShipMode("total");
    // Fresh form: same default as first mount — Company မပေး for a
    // normal in-shop move, Company ပေး on the MLM trip.
    setTPaidBy(isMlmMode ? "company" : "other");
    setTNote("");
    setTMoverId("");
    setPickNote("");
    setScanOpen(false);
    setTError("");
  }

  // MLM mode: pin the form's From to MLM Warehouse as soon as the
  // registry resolves it (a fresh form never leaves from Yangon).
  useEffect(() => {
    if (isMlmMode && mlmCode && !editing) setTFrom(mlmCode);
  }, [isMlmMode, mlmCode, editing]);

  function startEdit(t: ApiTransfer) {
    setEditing(t);
    setTFrom(t.fromLocation as StockLocation);
    setTTo(t.toLocation as StockLocation);
    setTStatus(t.status as "pending" | "in_transit" | "completed");
    setTShipping(t.shippingCharges === 0 ? "" : t.shippingCharges);
    // The rate field shows the derived rate (total ÷ total kg) — the
    // total stays the source of truth until he types a rate himself.
    setTRatePerKg("");
    setShipMode("total");
    setTPaidBy(t.shippingPaidBy === "other" ? "other" : "company");
    setTNote(t.note);
    setTMoverId(t.moverUserId ?? "");
    // One line per picked batch — an item that moved from two batches
    // opens as two lines, matching the one-line-per-batch form.
    setTLines(
      t.items.flatMap((it) =>
        it.batches.map((b) => ({
          key: nextLineKey(),
          optionId: it.optionId,
          batchId: b.batchId,
          qty: b.qty,
          weightKg: it.weightKg > 0 ? it.weightKg : "",
        })),
      ),
    );
    setTError("");
    setTNotice("");
    setPickNote("");
    setTransferTab("add");
  }

  function addLineForOption(optionId: number): boolean {
    const f = flat.find((x) => x.option.id === optionId);
    const label = f ? optionLabel(f) : "ပစ္စည်း";
    // Out-of-stock at the From location is blocked here too (Pyae,
    // 2026-12-11) — the picker row is disabled, and this guard covers
    // the camera-scan path, which never touches the popup. Location-
    // aware: stock at another location does not unblock this From.
    if (f && stockAtLoc(f.option, tFrom) <= 0) {
      setPickNote("");
      setTError(
        `«${label}» — ${locLabel(tFrom)} မှာ stock ကုန်နေပါတယ် (ကုန်ပြီ) — ရွေးလို့ မရပါ`,
      );
      return false;
    }
    setTError("");
    // The same product may be added again as another line — one line
    // moves from one expiry batch, so a second batch = a second line.
    setTLines((prev) => [
      ...prev,
      {
        key: nextLineKey(),
        optionId,
        batchId: "",
        qty: "",
        weightKg: f && f.option.weightKg > 0 ? f.option.weightKg : "",
      },
    ]);
    setPickNote(`✓ «${label}» ထည့်ပြီးပြီ — EXP Date ရွေးပြီး အရေအတွက် ထည့်ပါ`);
    return true;
  }

  function addByCode(code: string): boolean {
    const q = code.trim().toLowerCase();
    if (!q) return false;
    const f = flat.find(
      (x) => x.option.barcode.toLowerCase() === q || x.option.sku.toLowerCase() === q,
    );
    if (!f) {
      setTError(`Barcode / SKU "${code.trim()}" မတွေ့ပါ`);
      return false; // scanner keeps running — staff can try another code
    }
    // Known product — stop scanning either way; when it is out of
    // stock at From, addLineForOption refuses and shows why.
    addLineForOption(f.option.id);
    setScanOpen(false);
    return true;
  }

  const saveTransfer = useMutation({
    mutationFn: async () => {
      if (editing) {
        if (editing.status !== "pending") {
          // Locked transfer: only note + forward status change.
          return await api.updateTransfer({
            transferId: editing.id,
            note: tNote.trim(),
            status: tStatus,
            viewerAuth,
          });
        }
        return await api.updateTransfer({
          transferId: editing.id,
          note: tNote.trim(),
          status: tStatus,
          fromLocation: tFrom,
          toLocation: tTo,
          shippingCharges: tShipping === "" ? 0 : Number(tShipping),
          shippingPaidBy: tPaidBy,
          moverUserId: tMoverId === "" ? undefined : tMoverId,
          items: payloadItems(),
          viewerAuth,
        });
      }
      return await api.createTransfer({
        fromLocation: tFrom,
        toLocation: tTo,
        status: tStatus,
        shippingCharges: tShipping === "" ? 0 : Number(tShipping),
        shippingPaidBy: tPaidBy,
        note: tNote.trim(),
        moverUserId: tMoverId === "" ? undefined : tMoverId,
        items: payloadItems(),
        viewerAuth,
      });
    },
    onSuccess: (res) => {
      const ref = "referenceNo" in res ? res.referenceNo : (editing?.referenceNo ?? "");
      setTNotice(
        editing
          ? `✓ Transfer ${ref} သိမ်းပြီးပြီ`
          : `✓ Transfer ${ref} တင်ပြီးပြီ — Admin ခွင့်ပြုမှ ပို့ပါမယ် (Pending · ခွင့်ပြုစောင့်)`,
      );
      resetTransferForm();
      // Land on the list so the saved transfer is visible in the record.
      setTransferTab("list");
      queryClient.invalidateQueries();
    },
    onError: (e) => {
      setTNotice("");
      setTError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ");
    },
  });

  function submitTransfer() {
    if (tFrom === tTo) {
      setTError("နေရာ အတူတူ ရွှေ့လို့ မရပါ");
      return;
    }
    if (!editing || editing.status === "pending") {
      if (staffList.length > 0 && tMoverId === "") {
        setTError("ရွှေ့သူ/ထုတ်ပေးသူ ကို ဝန်ထမ်း စာရင်းထဲက ရွေးပေးပါ — ပစ္စည်း စစ်/ထုတ်/ရွှေ့မယ့်သူ ဖြစ်ပါတယ်");
        return;
      }
      const chosen = tLines.filter((l) => l.optionId !== "");
      if (chosen.length === 0) {
        setTError("ပစ္စည်း အနည်းဆုံး တစ်ခု ရှာပြီး ထည့်ပါ");
        return;
      }
      const noPick = chosen.find((l) => l.batchId === "" || Number(l.qty) <= 0);
      if (noPick) {
        const f = flat.find((x) => x.option.id === noPick.optionId);
        setTError(
          `${f ? optionLabel(f) : "ပစ္စည်း"} — EXP Date ရွေးပြီး အရေအတွက် ထည့်ပါ`,
        );
        return;
      }
      // One batch may be picked on only one line (the dropdowns disable
      // it elsewhere too — this is the safety net).
      const seenBatch = new Set<number>();
      for (const l of chosen) {
        if (seenBatch.has(Number(l.batchId))) {
          const f = flat.find((x) => x.option.id === l.optionId);
          setTError(
            `${f ? optionLabel(f) : "ပစ္စည်း"} — EXP Date တစ်ခုတည်းကို နှစ်လိုင်း ရွေးထားပါတယ်`,
          );
          return;
        }
        seenBatch.add(Number(l.batchId));
      }
      // MLM only (allocActive is MLM-gated): a company-paid MLM trip
      // with shipping needs every line's weight — its shipping is
      // split by kg into the items' cost, never booked as a separate
      // Delivery expense. Normal transfers skip this entirely.
      if (allocActive) {
        const noWeight = chosen.find((l) => !(Number(l.weightKg) > 0));
        if (noWeight) {
          const f = flat.find((x) => x.option.id === noWeight.optionId);
          setTError(
            `${f ? optionLabel(f) : "ပစ္စည်း"} — အလေးချိန် (kg) ထည့်ပါ — ပို့ခ ကို kg နဲ့ ခွဲပြီး အရင်းထဲ ထည့်ဖို့ပါ`,
          );
          return;
        }
      }
    }
    // Completed → back is Admin-only: collect the Admin approval first;
    // the gated save goes through gateMut with the approval attached.
    if (editing && editing.status === "completed" && tStatus !== "completed") {
      setTError("");
      openAdminGate(editing, tStatus, "edit");
      return;
    }
    // In Transit → Received goes through the receive-confirm sheet (the
    // destination counts what arrived) — never a plain status save.
    if (editing && editing.status === "in_transit" && tStatus === "completed") {
      if (!canReceiveThis(editing)) {
        setTError(
          canReceiveTransfer
            ? `ဒီ transfer ကို ${locLabel(editing.toLocation)} ဘက်က ဝန်ထမ်းပဲ လက်ခံလို့ ရပါတယ် — create လုပ်တဲ့သူ/ရွှေ့သူက ကိုယ့်ဟာကိုယ် လက်ခံလို့ မရပါ (Admin ကတော့ လက်ခံလို့ ရပါတယ်)`
            : "Transfer လက်ခံခွင့် မရှိပါ — stock.transfer_receive permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ လက်ခံလို့ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
        );
        return;
      }
      if (!canReceiveTransfer) {
        setTError(
          "Transfer လက်ခံခွင့် မရှိပါ — stock.transfer_receive permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ လက်ခံလို့ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
        );
        return;
      }
      setTError("");
      openReceive(editing);
      return;
    }
    setTError("");
    saveTransfer.mutate();
  }

  const statusMut = useMutation({
    mutationFn: async (args: {
      transferId: number;
      status: "pending" | "in_transit" | "completed";
    }) => await api.updateTransferStatus({ ...args, viewerAuth }),
    onSuccess: () => {
      setListError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setListError(e instanceof Error ? e.message : "Status ပြောင်းလို့ မရပါ"),
  });

  // Opens the receive-confirm sheet for an In Transit transfer: every
  // picked batch starts at its sent qty (what should arrive); the
  // receiver lowers the ones that came short.
  function openReceive(t: ApiTransfer) {
    setReceiveTarget(t);
    const qtys: Record<number, number> = {};
    for (const it of t.items) for (const b of it.batches) qtys[b.pickId] = b.qty;
    setReceiveQtys(qtys);
    setCheckerId("");
    for (const ph of [...sheetPhotos, ...goodsPhotos])
      URL.revokeObjectURL(ph.previewUrl);
    setSheetPhotos([]);
    setGoodsPhotos([]);
    setReceiveNote("");
    setReceiveError("");
    setListError("");
  }

  const receiveMut = useMutation({
    mutationFn: async () => {
      if (!receiveTarget) throw new Error("Transfer မရွေးရသေးပါ");
      const sheet = sheetPhotos[0];
      if (!sheet) throw new Error("စာရွက်ပုံ တွဲပေးပါ");
      return await api.receiveTransfer({
        transferId: receiveTarget.id,
        checkerUserId: checkerId === "" ? undefined : checkerId,
        sheetImage: { dataBase64: sheet.dataBase64, mimeType: sheet.mimeType },
        goodsImages: goodsPhotos.map((ph) => ({
          dataBase64: ph.dataBase64,
          mimeType: ph.mimeType,
        })),
        note: receiveNote.trim(),
        viewerAuth,
        lines: receiveTarget.items.flatMap((it) =>
          it.batches.map((b) => ({
            pickId: b.pickId,
            receivedQty: Number(receiveQtys[b.pickId] ?? b.qty),
          })),
        ),
      });
    },
    onSuccess: (res) => {
      setReceiveTarget(null);
      setListError("");
      setTNotice(
        res.shortfallQty > 0
          ? `✓ ${res.referenceNo} လက်ခံပြီးပြီ — ${num(res.shortfallQty)} ခု လျော့လို့ Stock Adjustment ${res.adjustmentReferenceNo ?? ""} အလိုအလျောက် ဝင်သွားပါပြီ`
          : `✓ ${res.referenceNo} လက်ခံပြီးပြီ — ပို့သမျှ အပြည့် ရောက်ပါတယ်`,
      );
      // If the sheet was opened from the edit form, leave the form too.
      resetTransferForm();
      setTransferTab("list");
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setReceiveError(e instanceof Error ? e.message : "လက်ခံလို့ မရပါ"),
  });

  function submitReceive() {
    if (!receiveTarget) return;
    if (staffList.length > 0 && checkerId === "") {
      setReceiveError("လက်ခံစစ်ဆေးသူ ကို ဝန်ထမ်း စာရင်းထဲက ရွေးပေးပါ — ပစ္စည်း ကိုယ်တိုင် စစ်တဲ့သူ ဖြစ်ပါတယ်");
      return;
    }
    if (sheetPhotos.length === 0) {
      setReceiveError("စာရွက်ပုံ တွဲပေးပါ — ပစ္စည်းနဲ့ အတူ လိုက်လာတဲ့ transfer စာရွက်ကို ရိုက်ပြီး တွဲပါ");
      return;
    }
    if (goodsPhotos.length === 0) {
      setReceiveError("လက်ခံတဲ့ ပစ္စည်းပုံ တွဲပေးပါ — ရောက်လာတဲ့ ပစ္စည်းကို ရိုက်ပြီး တွဲပါ");
      return;
    }
    for (const it of receiveTarget.items) {
      for (const b of it.batches) {
        const v = receiveQtys[b.pickId];
        if (v === "" || v === undefined || Number(v) < 0 || Number(v) > b.qty) {
          setReceiveError(
            `${it.productName}${it.optionName ? ` (${it.optionName})` : ""} — လက်ခံအရေအတွက်ကို 0 ကနေ ပို့တဲ့ ${num(b.qty)} ကြား ထည့်ပါ`,
          );
          return;
        }
      }
    }
    setReceiveError("");
    receiveMut.mutate();
  }

  function openAdminGate(
    transfer: ApiTransfer,
    target: "pending" | "in_transit",
    via: "list" | "edit",
  ) {
    setAdminGate({ transfer, target, via });
    setAdminPhone("");
    setAdminPin("");
    setAdminError("");
  }

  function closeAdminGate() {
    setAdminGate(null);
    setAdminPhone("");
    setAdminPin("");
    setAdminError("");
  }

  // Confirms the gated status change with the Admin approval attached.
  // Works for both entry points: the list's quick status control and the
  // edit form's save on a locked (Completed) transfer.
  const gateMut = useMutation({
    mutationFn: async () => {
      if (!adminGate) throw new Error("Transfer မရွေးရသေးပါ");
      const approval = { phone: adminPhone.trim(), pin: adminPin };
      if (adminGate.via === "list") {
        return await api.updateTransferStatus({
          transferId: adminGate.transfer.id,
          status: adminGate.target,
          adminApproval: approval,
          viewerAuth,
        });
      }
      return await api.updateTransfer({
        transferId: adminGate.transfer.id,
        note: tNote.trim(),
        status: adminGate.target,
        adminApproval: approval,
        viewerAuth,
      });
    },
    onSuccess: () => {
      const gate = adminGate;
      closeAdminGate();
      setListError("");
      if (gate?.via === "edit") {
        setTNotice(
          `✓ Transfer ${gate.transfer.referenceNo} ကို ${TRANSFER_STATUS_LABELS[gate.target] ?? gate.target} ပြန်ပြောင်းပြီးပါပြီ`,
        );
        resetTransferForm();
        setTransferTab("list");
      }
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setAdminError(e instanceof Error ? e.message : "Admin အတည်ပြုချက် မအောင်မြင်ပါ"),
  });

  function openApprovalGate(transfer: ApiTransfer, kind: "approve" | "reject") {
    setApprovalGate({ transfer, kind });
    setRejectReason("");
    setApprovalError("");
  }

  function closeApprovalGate() {
    setApprovalGate(null);
    setRejectReason("");
    setApprovalError("");
  }

  // Approve sends the transfer (Pending → In Transit, stock leaves);
  // Reject leaves it Pending for staff to edit (delete is Admin-only).
  // Both ride the
  // logged-in Admin account — the server verifies the Admin role from
  // viewerAuth, so a staff login cannot approve from here.
  const approvalMut = useMutation({
    mutationFn: async () => {
      if (!approvalGate) throw new Error("Transfer မရွေးရသေးပါ");
      if (approvalGate.kind === "approve")
        return await api.approveTransfer({
          transferId: approvalGate.transfer.id,
          viewerAuth,
        });
      return await api.rejectTransfer({
        transferId: approvalGate.transfer.id,
        reason: rejectReason.trim(),
        viewerAuth,
      });
    },
    onSuccess: (res) => {
      const gate = approvalGate;
      closeApprovalGate();
      setListError("");
      setTNotice(
        gate?.kind === "approve"
          ? `✓ Transfer ${res.referenceNo} ခွင့်ပြုပြီးပြီ — In Transit ဖြစ်ပြီး stock ထွက်သွားပါပြီ`
          : `Transfer ${res.referenceNo} ကို Reject လုပ်ပြီးပြီ — Pending မှာပဲ ရှိနေပြီး ပြင်လို့ ရပါတယ် (ဖျက်တာက Admin ပဲ လုပ်လို့ ရပါတယ်)`,
      );
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setApprovalError(
        e instanceof Error ? e.message : "လုပ်လို့ မရပါ — ပြန်ကြိုးစားပါ",
      ),
  });

  const deleteMut = useMutation({
    mutationFn: async (transferId: number) =>
      await api.deleteTransfer({ transferId, viewerAuth }),
    onSuccess: () => {
      setConfirmDeleteId(null);
      setListError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setListError(e instanceof Error ? e.message : "ဖျက်လို့ မရပါ"),
  });

  const formTotalQty = tLines.reduce((s, l) => s + (Number(l.qty) || 0), 0);

  // By-kg transport allocation preview (MLM transfers only, Pyae,
  // 2026-12-03/04): when the company pays an MLM trip's shipping, the
  // TOTAL is split over the lines by weight — total kg, the per-kg
  // rate and each line's share (+ per-unit share) show on the form
  // before saving. The server settles the same math into the
  // destination batch costs when the goods land; the RECEIVED counts
  // decide the final split (a shortfall's share goes into the
  // adjustment loss instead). Normal transfers never allocate:
  // allocActive stays false there, so no preview, no rate field and
  // no missing-weight block — their shipping posts to Delivery
  // expense instead.
  const shipTotal = tShipping === "" ? 0 : Number(tShipping);
  const allocActive = isMlmMode && shipTotal > 0 && tPaidBy === "company";
  const allocLines = tLines
    .filter((l) => l.optionId !== "" && Number(l.qty) > 0)
    .map((l) => {
      const f = flat.find((x) => x.option.id === l.optionId);
      const w = Number(l.weightKg) || 0;
      return {
        key: l.key,
        label: f ? optionLabel(f) : "ပစ္စည်း",
        qty: Number(l.qty),
        weightKg: w,
        kg: Number(l.qty) * w,
      };
    });
  const allocTotalKg = allocLines.reduce((s, l) => s + l.kg, 0);
  const allocPerKg = allocTotalKg > 0 ? shipTotal / allocTotalKg : 0;
  const allocMissing = allocLines.filter((l) => !(l.weightKg > 0));
  // The rate the field shows while the TOTAL drives: total ÷ total kg
  // (2 decimals — the rate can be fractional even though totals are Ks).
  const derivedRatePerKg =
    allocTotalKg > 0 && shipTotal > 0
      ? Math.round((shipTotal / allocTotalKg) * 100) / 100
      : "";

  // Rate-driven mode: a line qty / weight change re-derives the total
  // from the typed rate, so the two fields never drift apart while he
  // is still building the transfer.
  useEffect(() => {
    if (shipMode === "rate" && tRatePerKg !== "" && allocTotalKg > 0) {
      setTShipping(Math.round(Number(tRatePerKg) * allocTotalKg));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allocTotalKg]);

  // Location scope (Pyae, 2026-12-04): MLM transfers (the kg-priced
  // Mawlamyine → Yangon leg) live ONLY in the MLM tab; the Stock tab's
  // transfer list shows Yangon internal moves only. A transfer counts
  // as MLM when either end is MLM Warehouse.
  const involvesMlm = (t: ApiTransfer) =>
    mlmCode !== undefined &&
    (t.fromLocation === mlmCode || t.toLocation === mlmCode);
  const scopedTransfers = (transfers.data?.transfers ?? []).filter((t) =>
    isMlmMode ? involvesMlm(t) : !involvesMlm(t),
  );

  // Transfers on the way right now — drives the in-transit reminder and
  // the Incoming view (what each destination is waiting to receive).
  const inTransitTransfers = scopedTransfers.filter(
    (t) => t.status === "in_transit",
  );
  // The awaiting-approval queue (owner-approval gate): Pending
  // transfers in this list's scope, waiting for an Admin to approve.
  const pendingApprovalTransfers = scopedTransfers.filter(
    (t) => t.status === "pending",
  );

  const transferRows = scopedTransfers.filter((t) => {
    if (tView === "incoming" && t.status !== "in_transit") return false;
    if (tView === "approval" && t.status !== "pending") return false;
    if (fStatus !== "all" && t.status !== fStatus) return false;
    if (fFrom !== "all" && t.fromLocation !== fFrom) return false;
    if (fTo !== "all" && t.toLocation !== fTo) return false;
    const q = tFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      t.referenceNo.toLowerCase().includes(q) ||
      t.items.some(
        (it) =>
          it.productName.toLowerCase().includes(q) ||
          it.optionName.toLowerCase().includes(q),
      )
    );
  });

  // Group the per-location stock groups into ONE row per product option:
  // total + per-location quantities on the row, batches grouped by
  // location for the expanded detail. SKU / selling price / photo come
  // from the catalog (the stock report carries none of them). The row's
  // ဝယ်ဈေး cell (Admin only, rowCostLabel below) is derived from these
  // batches' costs — a range when batches differ — with the exact
  // per-batch costs inside the expanded batch detail.
  const stockRows = useMemo<ProductStockRow[]>(() => {
    const flatByOption = new Map(flat.map((f) => [f.option.id, f]));
    const byOption = new Map<number, ProductStockRow>();
    for (const g of stock.data?.groups ?? []) {
      const loc = g.location as StockLocation;
      let row = byOption.get(g.optionId);
      if (!row) {
        const f = flatByOption.get(g.optionId);
        row = {
          optionId: g.optionId,
          productId: g.productId,
          productName: g.productName,
          optionName: g.optionName,
          brand: f?.product.brand ?? "",
          category: f?.product.category ?? "",
          sku: f?.option.sku ?? "",
          price: f?.option.price ?? 0,
          imageUrl: f?.product.imageUrl ?? null,
          total: 0,
          perLoc: Object.fromEntries(stockLocCodes.map((c) => [c, 0])),
          lowStock: false,
          nearestExpiry: null,
          nearestDays: null,
          byLoc: [],
        };
        byOption.set(g.optionId, row);
      }
      row.perLoc[loc] = g.totalStock;
      row.total += g.totalStock;
      if (g.lowStock) row.lowStock = true;
      if (g.batches.length > 0) row.byLoc.push({ location: loc, batches: g.batches });
      for (const b of g.batches) {
        if (
          b.daysToExpiry !== null &&
          (row.nearestDays === null || b.daysToExpiry < row.nearestDays)
        ) {
          row.nearestDays = b.daysToExpiry;
          row.nearestExpiry = b.expiryDate;
        }
      }
    }
    const q = filter.trim().toLowerCase();
    return [...byOption.values()].filter((r) => {
      // Location tabs filter the rows too (Pyae, 2026-12-10 — before
      // this they only switched the stock-value figure): a row shows
      // under a location only when that location holds some of it.
      if (locFilter !== "all" && (r.perLoc[locFilter] ?? 0) <= 0) return false;
      if (brandFilter && r.brand !== brandFilter) return false;
      if (categoryFilter && r.category !== categoryFilter) return false;
      if (expiryFilter !== "all") {
        // Judge expiry on the batches in scope: the selected
        // location's batches, or every location's under အားလုံး. Any
        // matching batch keeps the row (a row can hold both an
        // expired batch and a soon-to-expire one).
        const batches =
          locFilter === "all"
            ? r.byLoc.flatMap((g) => g.batches)
            : (r.byLoc.find((g) => g.location === locFilter)?.batches ?? []);
        const hit = batches.some((b) =>
          expiryFilter === "expired"
            ? b.daysToExpiry !== null && b.daysToExpiry < 0
            : b.daysToExpiry !== null && b.daysToExpiry >= 0 && b.daysToExpiry <= 90,
        );
        if (!hit) return false;
      }
      return (
        !q ||
        r.productName.toLowerCase().includes(q) ||
        r.optionName.toLowerCase().includes(q) ||
        r.sku.toLowerCase().includes(q)
      );
    });
  }, [stock.data, flat, filter, stockLocs, locFilter, expiryFilter, brandFilter, categoryFilter]);

  // Brand / Category dropdown choices — the existing brands and
  // categories from the catalog, same derivation as Products.
  const stockBrands = Array.from(
    new Set((catalog.data?.products ?? []).map((p) => p.brand).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));
  const stockCategories = Array.from(
    new Set((catalog.data?.products ?? []).map((p) => p.category).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));

  function toggleStockExpand(optionId: number, mode: "batches" | "history") {
    setExpandedStock((prev) =>
      prev && prev.optionId === optionId && prev.mode === mode
        ? null
        : { optionId, mode },
    );
  }

  /** Row action: open Add Stock Transfer with this product already
   * added, starting from the location that holds the most of it (or
   * the filtered location when one is selected and has stock). */
  function startTransferForRow(row: ProductStockRow) {
    let from: StockLocation | null = null;
    // MLM is never a From here (2026-12-04): MLM → Yangon moves are
    // made in the MLM tab, so this shortcut only considers Yangon
    // locations even when the row's biggest stock sits in MLM.
    if (
      locFilter !== "all" &&
      locFilter !== mlmCode &&
      (row.perLoc[locFilter] ?? 0) > 0
    )
      from = locFilter;
    if (!from) {
      let best = 0;
      for (const loc of yangonCodes) {
        if ((row.perLoc[loc] ?? 0) > best) {
          best = row.perLoc[loc] ?? 0;
          from = loc;
        }
      }
    }
    const fromLoc: StockLocation = from ?? "warehouse";
    resetTransferForm();
    setSection("transfers");
    setTransferTab("add");
    setTFrom(fromLoc);
    setTTo(fromLoc === "retail" ? "warehouse" : "retail");
    addLineForOption(row.optionId);
  }

  // Stock values are cost-based, so they are Admin-view only: the
  // server returns them as null for staff logins and the staff view
  // shows the lock note instead of a figure.
  const valueFor = (loc: LocFilter): string => {
    if (!stock.data) return "…";
    if (!stock.data.canViewCost) return "🔒 Admin view မှာပဲ ပြပါတယ်";
    const v =
      loc === "all"
        ? stock.data.stockValue
        : (stock.data.stockValueByLocation[loc] ?? 0);
    return v === null ? "🔒 Admin view မှာပဲ ပြပါတယ်" : ks(v);
  };

  // Row-level ဝယ်ဈေး (Pyae, 2026-12-11 — Admin could not see cost
  // on the Stock list without expanding every row): the column
  // exists only when the server sent costs (canViewCost = verified
  // Admin login; staff batches carry costPrice null). Batch costs
  // differ, so the cell is the live batches' cost — one figure
  // when they agree, a min–max range when they differ, "—" with
  // no live batch. Scope follows the location tab, like the
  // expiry filter; exact per-batch costs stay in the expanded
  // batch detail below.
  const showCost = stock.data?.canViewCost ?? false;
  const rowCostLabel = (r: ProductStockRow): string => {
    const batches =
      locFilter === "all"
        ? r.byLoc.flatMap((g) => g.batches)
        : (r.byLoc.find((g) => g.location === locFilter)?.batches ?? []);
    const costs = batches
      .map((b) => b.costPrice)
      .filter((c): c is number => c !== null);
    if (costs.length === 0) return "—";
    const lo = Math.min(...costs);
    const hi = Math.max(...costs);
    return lo === hi ? ks(lo) : `${num(lo)}–${num(hi)} Ks`;
  };

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      {/* Section switcher — Stock Transfers is its own section, separate
          from stock levels. Purchases have their own Purchase tab. In
          MLM mode there is no stock-levels section, so no switcher. */}
      {!isMlmMode && (
      <div
        className="mb-3 flex gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
        role="group"
        aria-label="Stock အပိုင်း ရွေးရန်"
      >
        <button
          type="button"
          onClick={() => setSection("stock")}
          aria-pressed={section === "stock"}
          className={`flex-1 rounded-md px-2 py-2 text-sm font-bold ${
            section === "stock"
              ? "bg-[var(--accent)] text-[var(--accent-ink)]"
              : "text-[var(--dim)]"
          }`}
        >
          Stock
        </button>
        <button
          type="button"
          onClick={() => setSection("transfers")}
          aria-pressed={section === "transfers"}
          className={`flex-1 rounded-md px-2 py-2 text-sm font-bold ${
            section === "transfers"
              ? "bg-[var(--accent)] text-[var(--accent-ink)]"
              : "text-[var(--dim)]"
          }`}
        >
          Stock Transfers
          {scopedTransfers.length > 0 && (
            <span className="ml-1.5 tabular-nums opacity-80">
              ({num(scopedTransfers.length)})
            </span>
          )}
          {inTransitTransfers.length > 0 && (
            <span className="ml-1.5 rounded-full bg-[var(--warn-bg)] px-1.5 py-0.5 text-[11px] font-bold tabular-nums text-[var(--warn)]">
              🚚 {num(inTransitTransfers.length)} လမ်းမှာ
            </span>
          )}
        </button>
      </div>
      )}

      {/* In-transit reminder: goods have left a source and are waiting to
          be counted in at their destination. Tapping it jumps straight
          to the Incoming view of the transfer list. */}
      {inTransitTransfers.length > 0 && (
        <button
          type="button"
          onClick={() => {
            setSection("transfers");
            setTransferTab("list");
            setTView("incoming");
          }}
          aria-label="လမ်းမှာ ရှိနေတဲ့ transfer တွေ ကြည့်မယ်"
          className="mb-3 flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-2 text-left"
        >
          <span className="text-sm font-bold text-[var(--warn)]">
            🚚 လမ်းမှာ {num(inTransitTransfers.length)} ခု ရှိနေပါတယ် — လက်ခံဖို့ စောင့်နေတယ်
          </span>
          <span className="text-[13px] text-[var(--text)]">
            {stockLocCodes.filter((loc) =>
              inTransitTransfers.some((t) => t.toLocation === loc),
            )
              .map(
                (loc) =>
                  `${locLabel(loc)} သို့ ${num(inTransitTransfers.filter((t) => t.toLocation === loc).length)} ခု`,
              )
              .join(" · ")}
          </span>
          <span className="ml-auto text-[13px] font-semibold text-[var(--accent)] underline underline-offset-2">
            ဝင်လာမှာတွေ ကြည့်မယ်
          </span>
        </button>
      )}

      {!isMlmMode && section === "stock" && (
        <>
      {/* Location tabs */}
      <div
        className="flex flex-wrap gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
        role="group"
        aria-label="Stock နေရာ ရွေးရန်"
      >
        {(["all", ...stockLocCodes] as LocFilter[]).map((loc) => (
          <button
            key={loc}
            type="button"
            onClick={() => setLocFilter(loc)}
            aria-pressed={locFilter === loc}
            className={`flex-1 rounded-md px-2 py-1.5 text-sm font-semibold ${
              locFilter === loc
                ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                : "text-[var(--dim)]"
            }`}
          >
            {loc === "all" ? "အားလုံး" : locLabel(loc)}
            <span className="block text-xs font-medium tabular-nums opacity-80">
              {valueFor(loc)}
            </span>
          </button>
        ))}
      </div>

      {stock.data && (
        <p className="mt-2 text-[13px] text-[var(--dim)]">
          Stock နည်းနေသော option {num(stock.data.lowStockCount)} မျိုး · Exp 90 ရက်အတွင်း{" "}
          {num(stock.data.expiringSoonCount)} ခု · Expiry လွန်နေသော {num(stock.data.expiredCount)}{" "}
          ခု
        </p>
      )}

      <div className="mt-2.5 flex flex-wrap gap-2">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Stock ရှာပါ…"
          aria-label="Stock ရှာရန်"
          className="min-w-[160px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
        {/* Expiry filter — plain dropdown above the table, like the
            Sales date filter (Pyae, 2026-12-10). Location filtering
            is the tab row above. */}
        <select
          value={expiryFilter}
          onChange={(e) => setExpiryFilter(e.target.value as "all" | "soon" | "expired")}
          aria-label="Expiry filter"
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          <option value="all">Expiry အားလုံး</option>
          <option value="soon">သက်တမ်းနီးနေတာ</option>
          <option value="expired">သက်တမ်းကုန်ပြီးသား</option>
        </select>
        {/* Brand / Category filters — plain dropdowns above the
            table, same style as the Products screen (Pyae,
            2026-12-10). */}
        <select
          value={brandFilter}
          onChange={(e) => setBrandFilter(e.target.value)}
          aria-label="Brand filter"
          className="min-w-[104px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          <option value="">Brand အားလုံး</option>
          {stockBrands.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          aria-label="Category filter"
          className="min-w-[104px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          <option value="">Category အားလုံး</option>
          {stockCategories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </div>

      {/* Stock list — table (Pyae, 2026-12-09), ONE row per product
          option across all locations: Action, photo + name, SKU,
          selling price, the total, expiry, per-location quantities.
          Expiry sits right after Total Stock (Pyae, 2026-12-11 — it
          used to be the LAST column, so on a phone staff had to
          scroll sideways past every location to see it); batch
          detail (with batch cost) and movement history expand under
          the row. Admin logins also get a ဝယ်ဈေး column after
          Selling Price (Pyae, 2026-12-11 — Admin could not see cost
          on this list): live-batch cost, a min–max range when
          batches differ; the column does not exist for staff
          logins (server sends them null batch costs). */}
      {stock.isPending && <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
      {stock.data && stockRows.length === 0 && (
        <p className="py-10 text-center text-[var(--dim)]">
          {filter.trim()
            ? `«${filter.trim()}» နဲ့ ကိုက်တဲ့ ပစ္စည်း မတွေ့ပါ`
            : locFilter !== "all" || expiryFilter !== "all" || brandFilter !== "" || categoryFilter !== ""
              ? "ဒီ filter နဲ့ ကိုက်တဲ့ ပစ္စည်း မတွေ့ပါ"
              : "Stock မရှိသေးပါ — Purchase tab မှာ «Add Purchase» နဲ့ စသွင်းပါ"}
        </p>
      )}
      {stockRows.length > 0 && (
        <>
          <ExportButtons
            data={{
              label: "Stock",
              filename: "stock",
              headers: [
                "Product",
                "Option",
                "SKU",
                "Selling Price",
                ...(showCost ? ["Purchase Price"] : []),
                "Total Stock",
                "Expiry",
                ...stockLocCodes.map((loc) => locLabel(loc)),
              ],
              rows: stockRows.map((r) => [
                r.productName,
                r.optionName,
                r.sku,
                r.price,
                ...(showCost ? [rowCostLabel(r)] : []),
                r.total,
                r.nearestExpiry ? fmtDate(r.nearestExpiry) : "",
                ...stockLocCodes.map((loc) => r.perLoc[loc] ?? 0),
              ]),
            }}
          />
          <DataTable ariaLabel="Stock" minWidth={showCost ? 1040 : 920}>
            <thead>
              <tr>
                <Th>Action</Th>
                <Th>Product</Th>
                <Th>SKU</Th>
                <Th numeric>Selling Price</Th>
                {showCost && <Th numeric>ဝယ်ဈေး</Th>}
                <Th numeric>Total Stock</Th>
                <Th>Expiry</Th>
                {stockLocCodes.map((loc) => (
                  <Th key={loc} numeric>
                    {locLabel(loc)}
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {stockRows.map((r) => {
                const expanded =
                  expandedStock && expandedStock.optionId === r.optionId ? expandedStock : null;
                return (
                  <Fragment key={r.optionId}>
                    <tr>
                      <Td>
                        <ActionsMenu
                          ariaLabel={`${r.productName} Actions`}
                          items={[
                            {
                              label: expanded?.mode === "batches" ? "Close" : "View",
                              ariaLabel: `${r.productName} batch အသေးစိတ် ${expanded?.mode === "batches" ? "Close" : "View"}`,
                              onClick: () => toggleStockExpand(r.optionId, "batches"),
                            },
                            // Edit jumps to the Products tab — only
                            // offered with products.edit (a photo-only
                            // login sees the list read-only, no form).
                            onEditProduct && {
                              label: "Edit",
                              ariaLabel: `${r.productName} ပြင်မယ်`,
                              onClick: () => onEditProduct(r.productId),
                            },
                            canTransfer && {
                              label: "Stock Transfer",
                              ariaLabel: `${r.productName} Stock Transfer လုပ်မယ်`,
                              onClick: () => startTransferForRow(r),
                            },
                            {
                              label: expanded?.mode === "history" ? "Close History" : "History",
                              ariaLabel: `${r.productName} stock မှတ်တမ်း ${expanded?.mode === "history" ? "ပိတ်မယ်" : "ကြည့်မယ်"}`,
                              onClick: () => toggleStockExpand(r.optionId, "history"),
                            },
                          ]}
                        />
                      </Td>
                      <Td className="min-w-52">
                        <span className="flex items-center gap-2.5">
                          {r.imageUrl && (
                            <img
                              src={r.imageUrl}
                              alt=""
                              className="h-10 w-10 shrink-0 rounded-md object-cover"
                            />
                          )}
                          <button
                            type="button"
                            onClick={() => toggleStockExpand(r.optionId, "batches")}
                            aria-expanded={expanded?.mode === "batches"}
                            aria-label={`${r.productName}${r.optionName ? ` (${r.optionName})` : ""} batch အသေးစိတ် ကြည့်ရန်`}
                            className="text-left font-medium text-[var(--text)]"
                          >
                            {r.productName}
                            {r.optionName && (
                              <span className="text-[var(--dim)]"> ({r.optionName})</span>
                            )}
                          </button>
                        </span>
                      </Td>
                      <Td className="whitespace-nowrap tabular-nums">{r.sku || "—"}</Td>
                      <Td numeric>{ks(r.price)}</Td>
                      {showCost && (
                        <Td numeric className="whitespace-nowrap">
                          {rowCostLabel(r)}
                        </Td>
                      )}
                      <Td
                        numeric
                        className={`text-base font-bold ${
                          r.total === 0
                            ? "text-[var(--danger)]"
                            : r.lowStock
                              ? "text-[var(--warn)]"
                              : ""
                        }`}
                      >
                        {num(r.total)} ခု
                      </Td>
                      <ExpiryCell expiryDate={r.nearestExpiry} days={r.nearestDays} />
                      {stockLocCodes.map((loc) => (
                        <Td
                          key={loc}
                          numeric
                          className={locFilter === loc ? "font-bold text-[var(--accent)]" : ""}
                        >
                          {num(r.perLoc[loc] ?? 0)}
                        </Td>
                      ))}
                    </tr>
                    {expanded && (
                      <tr>
                        <Td colSpan={(showCost ? 7 : 6) + stockLocCodes.length}>
            {expanded?.mode === "batches" && (
              <div className="mt-2 space-y-2.5">
                {r.byLoc.length === 0 && (
                  <p className="text-[13px] text-[var(--dim)]">Batch မရှိသေးပါ</p>
                )}
                {r.byLoc.map(({ location, batches }) => {
                  // Cost column only when the server sent costs to
                  // this login; computed across locations so every
                  // location's table lines up the same way.
                  const showCost = r.byLoc.some((g) =>
                    g.batches.some((b) => b.costPrice !== null),
                  );
                  return (
                    <div key={location}>
                      <p className="text-xs font-bold text-[var(--dim)]">
                        {locLabel(location)} — {num(r.perLoc[location] ?? 0)} ခု
                      </p>
                      {/* Batch detail as a table, like the Purchase
                          View (Pyae, 2026-12-09). */}
                      <DataTable
                        ariaLabel={`${r.productName} ${locLabel(location)} batch စာရင်း`}
                        minWidth={showCost ? 640 : 480}
                      >
                        <thead>
                          <tr>
                            <Th>Batch</Th>
                            <Th numeric>ကျန်</Th>
                            <Th numeric>မူလ</Th>
                            {showCost && <Th numeric>ဝယ်ဈေး</Th>}
                            <Th>Exp</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {batches.map((b, bi) => {
                            const bBadge = expiryBadge(b.daysToExpiry);
                            return (
                              <tr key={b.id}>
                                <Td className="whitespace-nowrap font-semibold">
                                  Batch {bi + 1}
                                </Td>
                                <Td numeric className="font-bold">
                                  {num(b.qtyRemaining)}
                                </Td>
                                <Td numeric>{num(b.qtyIn)}</Td>
                                {showCost && (
                                  <Td numeric>
                                    {b.costPrice !== null
                                      ? ks(b.costPrice)
                                      : "—"}
                                  </Td>
                                )}
                                <Td className="whitespace-nowrap">
                                  {b.expiryDate
                                    ? fmtDate(b.expiryDate)
                                    : "Expiry မရှိ"}
                                  {bBadge && (
                                    <span
                                      className={`block text-xs font-semibold ${bBadge.cls}`}
                                    >
                                      {bBadge.text}
                                    </span>
                                  )}
                                </Td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </DataTable>
                    </div>
                  );
                })}
              </div>
            )}

            {expanded?.mode === "history" && (
              <StockHistoryPanel
                optionId={r.optionId}
                productLabel={`${r.productName}${r.optionName ? ` (${r.optionName})` : ""}`}
              />
            )}
                        </Td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </DataTable>
        </>
      )}

        </>
      )}

      {(isMlmMode || section === "transfers") && (
        <section aria-label="Stock Transfers">
          {/* Sub-view switcher: List Stock Transfer | Add Stock Transfer */}
          <div
            className="flex gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
            role="group"
            aria-label="Stock Transfer ပုံစံ ရွေးရန်"
          >
            <button
              type="button"
              onClick={() => setTransferTab("list")}
              aria-pressed={transferTab === "list"}
              className={`flex-1 rounded-md px-2 py-1.5 text-sm font-semibold ${
                transferTab === "list"
                  ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                  : "text-[var(--dim)]"
              }`}
            >
              {isMlmMode ? "List MLM Transfer" : "List Stock Transfer"}
            </button>
            {canTransfer && (
              <button
                type="button"
                onClick={() => setTransferTab("add")}
                aria-pressed={transferTab === "add"}
                className={`flex-1 rounded-md px-2 py-1.5 text-sm font-semibold ${
                  transferTab === "add"
                    ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                    : "text-[var(--dim)]"
                }`}
              >
                {editing
                  ? isMlmMode
                    ? "Edit MLM Transfer"
                    : "Edit Stock Transfer"
                  : isMlmMode
                    ? "Add MLM Transfer"
                    : "Add Stock Transfer"}
              </button>
            )}
          </div>

          {transferTab === "list" && (
            <div className="mt-3">
              {tNotice && (
                <p className="mb-2 text-sm font-semibold text-[var(--ok)]">{tNotice}</p>
              )}
              {listError && (
                <p
                  role="alert"
                  className="mb-2 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                >
                  {listError}
                </p>
              )}
              {/* View toggle: All, or Incoming — only what is on the way
                  (In Transit) and waiting to be received somewhere. */}
              <div
                className="mb-2 flex gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
                role="group"
                aria-label="Transfer မြင်ကွင်း ရွေးရန်"
              >
                <button
                  type="button"
                  onClick={() => setTView("all")}
                  aria-pressed={tView === "all"}
                  className={`flex-1 rounded-md px-2 py-1.5 text-sm font-semibold ${
                    tView === "all"
                      ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                      : "text-[var(--dim)]"
                  }`}
                >
                  အားလုံး
                </button>
                <button
                  type="button"
                  onClick={() => setTView("approval")}
                  aria-pressed={tView === "approval"}
                  className={`flex-1 rounded-md px-2 py-1.5 text-sm font-semibold ${
                    tView === "approval"
                      ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                      : "text-[var(--dim)]"
                  }`}
                >
                  ခွင့်ပြုစောင့်
                  {pendingApprovalTransfers.length > 0 && (
                    <span className="ml-1.5 tabular-nums opacity-80">
                      ({num(pendingApprovalTransfers.length)})
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setTView("incoming")}
                  aria-pressed={tView === "incoming"}
                  className={`flex-1 rounded-md px-2 py-1.5 text-sm font-semibold ${
                    tView === "incoming"
                      ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                      : "text-[var(--dim)]"
                  }`}
                >
                  ဝင်လာမှာ (Incoming)
                  {inTransitTransfers.length > 0 && (
                    <span className="ml-1.5 tabular-nums opacity-80">
                      ({num(inTransitTransfers.length)})
                    </span>
                  )}
                </button>
              </div>
              {tView === "approval" && (
                <p className="mb-2 text-[13px] text-[var(--dim)]">
                  {pendingApprovalTransfers.length === 0
                    ? "ခွင့်ပြုစောင့်နေတာ မရှိပါ — အကုန် ခွင့်ပြုပြီးပါပြီ"
                    : isAdmin
                      ? `Admin ခွင့်ပြုချက် စောင့်နေတာ ${num(pendingApprovalTransfers.length)} ခု — «ခွင့်ပြုမယ်» နှိပ်မှ In Transit ဖြစ်ပြီး stock ထွက်ပါမယ်။ မပို့ချင်ရင် Reject လုပ်ပါ (Pending မှာပဲ ကျန်ပြီး ဝန်ထမ်းက ပြင်လို့ ရပါတယ်၊ ဖျက်တာက Admin ပဲ လုပ်လို့ ရပါတယ်)။`
                      : `Admin ခွင့်ပြုချက် စောင့်နေတာ ${num(pendingApprovalTransfers.length)} ခု — Admin account နဲ့ login ဝင်ပြီး ခွင့်ပြုမှ ပို့လို့ ရပါမယ်။`}
                </p>
              )}
              {tView === "incoming" && (
                <p className="mb-2 text-[13px] text-[var(--dim)]">
                  {inTransitTransfers.length === 0
                    ? "လမ်းမှာ ရှိနေတာ မရှိပါ — အကုန် လက်ခံပြီးပါပြီ"
                    : `ပို့ပြီးသား၊ လက်ခံဖို့ စောင့်နေတာ ${num(inTransitTransfers.length)} ခု — ${stockLocCodes.filter((loc) => inTransitTransfers.some((t) => t.toLocation === loc)).map((loc) => `${locLabel(loc)} သို့ ${num(inTransitTransfers.filter((t) => t.toLocation === loc).length)} ခု`).join(" · ")}။ ပစ္စည်း ရောက်ရင် «လက်ခံမယ်» နှိပ်ပြီး ရေတွက်ထားတဲ့ အရေအတွက် ထည့်ပါ။`}
                </p>
              )}
              <input
                value={tFilter}
                onChange={(e) => setTFilter(e.target.value)}
                placeholder="Reference No / ပစ္စည်းနာမည် ရှာပါ…"
                aria-label="Stock Transfer ရှာရန်"
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
              />
              {/* Filters: the standard Date Range + status / from / to */}
              <div className="mt-2">
                <DateRangeFilter defaultPreset="thisYear" onChange={setTRange} />
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
                <label className={labelCls}>
                  Status
                  <select
                    value={fStatus}
                    onChange={(e) => setFStatus(e.target.value)}
                    aria-label="Status နဲ့ စစ်ရန်"
                    className={`mt-0.5 ${inputCls}`}
                  >
                    <option value="all">အားလုံး</option>
                    <option value="pending">Pending · ခွင့်ပြုစောင့်</option>
                    <option value="in_transit">In Transit</option>
                    <option value="completed">Received</option>
                  </select>
                </label>
                <label className={labelCls}>
                  From
                  <select
                    value={fFrom}
                    onChange={(e) => setFFrom(e.target.value)}
                    aria-label="From location နဲ့ စစ်ရန်"
                    className={`mt-0.5 ${inputCls}`}
                  >
                    <option value="all">အားလုံး</option>
                    {(isMlmMode && mlmCode ? [mlmCode] : yangonCodes).map((loc) => (
                      <option key={loc} value={loc}>
                        {locLabel(loc)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={labelCls}>
                  To
                  <select
                    value={fTo}
                    onChange={(e) => setFTo(e.target.value)}
                    aria-label="To location နဲ့ စစ်ရန်"
                    className={`mt-0.5 ${inputCls}`}
                  >
                    <option value="all">အားလုံး</option>
                    {yangonCodes.map((loc) => (
                      <option key={loc} value={loc}>
                        {locLabel(loc)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {(fStatus !== "all" || fFrom !== "all" || fTo !== "all") && (
                <button
                  type="button"
                  onClick={() => {
                    setFStatus("all");
                    setFFrom("all");
                    setFTo("all");
                  }}
                  className="mt-1.5 text-[13px] font-semibold text-[var(--accent)] underline underline-offset-2"
                >
                  Filter တွေ ရှင်းမယ်
                </button>
              )}

              {transfers.isPending && (
                <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
              )}
              {transfers.data && scopedTransfers.length === 0 && (
                <p className="py-10 text-center text-[var(--dim)]">
                  {isMlmMode
                    ? "MLM Transfer မရှိသေးပါ — «Add MLM Transfer» နဲ့ MLM Warehouse ကနေ ရန်ကုန် ပို့ပါ"
                    : "Transfer မှတ်တမ်း မရှိသေးပါ — «Add Stock Transfer» နဲ့ စရွှေ့ပါ"}
                </p>
              )}
              {transfers.data &&
                scopedTransfers.length > 0 &&
                transferRows.length === 0 && (
                  <p className="py-10 text-center text-[var(--dim)]">ရှာတာ မတွေ့ပါ</p>
                )}
              {transferRows.length > 0 && (
                <>
                  <ExportButtons
                    data={{
                      label: isMlmMode ? "MLM Transfers" : "Stock Transfers",
                      filename: isMlmMode ? "mlm-transfers" : "stock-transfers",
                      headers: [
                        "Date",
                        "Reference No",
                        "From",
                        "To",
                        "Items",
                        "Total Qty",
                        "Received Qty",
                        "Status",
                        "Shipping Charges",
                        "Created By",
                        "Mover",
                        "Approved By",
                        "Checker",
                        "Received By",
                        "Note",
                      ],
                      rows: transferRows.map((t) => [
                        fmtDateTime(t.createdAt),
                        t.referenceNo,
                        locLabel(t.fromLocation),
                        locLabel(t.toLocation),
                        t.items
                          .map(
                            (it) =>
                              `${it.productName}${it.optionName ? ` (${it.optionName})` : ""} x ${it.qty}`,
                          )
                          .join("; "),
                        t.totalQty,
                        t.totalReceivedQty ?? "",
                        t.status === "completed"
                          ? "Received"
                          : t.status === "in_transit"
                            ? "In Transit"
                            : "Pending (awaiting approval)",
                        t.shippingCharges,
                        t.createdBy,
                        t.moverName,
                        t.approvedBy,
                        t.checkerName,
                        t.receivedBy,
                        t.note,
                      ]),
                    }}
                  />
                  <DataTable
                    ariaLabel={isMlmMode ? "MLM Transfers" : "Stock Transfers"}
                    minWidth={1420}
                  >
                    <thead>
                      <tr>
                        <Th>Action</Th>
                        <Th>Date</Th>
                        <Th>Reference No</Th>
                        <Th>From</Th>
                        <Th>To</Th>
                        <Th>Items</Th>
                        <Th numeric>Total Qty</Th>
                        <Th numeric>Received</Th>
                        <Th>Status</Th>
                        <Th numeric>Shipping</Th>
                        <Th>Create လုပ်သူ</Th>
                        <Th>ရွှေ့သူ</Th>
                        <Th>Approve</Th>
                        <Th>စစ်ဆေးသူ</Th>
                        <Th>Received နှိပ်သူ</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {transferRows.map((t) => {
                        const firstItem = t.items[0];
                        const statusCls =
                          t.status === "completed"
                            ? "bg-[var(--ok-bg)] text-[var(--ok)]"
                            : t.status === "in_transit"
                              ? "bg-[var(--surface-alt)] text-[var(--accent-deep)]"
                              : "bg-[var(--warn-bg)] text-[var(--warn)]";
                        return (
                          <Fragment key={t.id}>
                            <tr>
                              <Td>
                                {confirmDeleteId === t.id ? (
                                  <div className="flex flex-wrap gap-1">
                                    <button
                                      type="button"
                                      onClick={() => deleteMut.mutate(t.id)}
                                      disabled={deleteMut.isPending}
                                      className="whitespace-nowrap rounded-md bg-[var(--danger)] px-2.5 py-1 text-[13px] font-semibold text-white disabled:opacity-50"
                                    >
                                      တကယ် ဖျက်မယ်
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(null)}
                                      className={tableActionCls}
                                    >
                                      မလုပ်တော့ပါ
                                    </button>
                                  </div>
                                ) : (
                                  <ActionsMenu
                                    ariaLabel={`${t.referenceNo} Actions`}
                                    items={[
                                      t.status === "pending" &&
                                        isAdmin && {
                                          label: "✅ ခွင့်ပြုမယ်",
                                          ariaLabel: `${t.referenceNo} ခွင့်ပြုမယ်`,
                                          accent: true,
                                          onClick: () => openApprovalGate(t, "approve"),
                                        },
                                      t.status === "pending" &&
                                        isAdmin && {
                                          label: "❌ Reject လုပ်မယ်",
                                          ariaLabel: `${t.referenceNo} Reject လုပ်မယ်`,
                                          danger: true,
                                          onClick: () => openApprovalGate(t, "reject"),
                                        },
                                      t.status === "in_transit" &&
                                        canReceiveThis(t) && {
                                          label: "📦 လက်ခံမယ်",
                                          ariaLabel: `${t.referenceNo} လက်ခံမယ်`,
                                          accent: true,
                                          onClick: () => openReceive(t),
                                        },
                                      {
                                        label: expandedId === t.id ? "Close" : "View",
                                        ariaLabel: `${t.referenceNo} အသေးစိတ် ${expandedId === t.id ? "ပိတ်မယ်" : "ကြည့်မယ်"}`,
                                        onClick: () =>
                                          setExpandedId(expandedId === t.id ? null : t.id),
                                      },
                                      {
                                        label: "Print",
                                        ariaLabel: `${t.referenceNo} Print ထုတ်မယ်`,
                                        onClick: () => setViewTransfer(t),
                                      },
                                      // Edit: non-Admin only while Pending
                                      // (before approval); Admin always.
                                      // Delete: Admin only, Pending only.
                                      canTransfer &&
                                        (t.status === "pending" || isAdmin) && {
                                          label: "Edit",
                                          ariaLabel: `${t.referenceNo} ပြင်မယ်`,
                                          onClick: () => startEdit(t),
                                        },
                                      isAdmin &&
                                        t.status === "pending" && {
                                          label: "Delete",
                                          ariaLabel: `${t.referenceNo} ဖျက်မယ်`,
                                          danger: true,
                                          onClick: () => setConfirmDeleteId(t.id),
                                        },
                                    ]}
                                  />
                                )}
                              </Td>
                              <Td className="whitespace-nowrap text-[13px]">
                                {fmtDateTime(t.createdAt)}
                              </Td>
                              <Td className="whitespace-nowrap font-bold">{t.referenceNo || "—"}</Td>
                              <Td className="whitespace-nowrap">{locLabel(t.fromLocation)}</Td>
                              <Td className="whitespace-nowrap">{locLabel(t.toLocation)}</Td>
                              <Td className="min-w-44 text-[13px]">
                                {firstItem
                                  ? `${firstItem.productName}${firstItem.optionName ? ` (${firstItem.optionName})` : ""}`
                                  : "—"}
                                {t.items.length > 1 && (
                                  <span className="text-[var(--dim)]">
                                    {" "}
                                    +{num(t.items.length - 1)} မျိုး
                                  </span>
                                )}
                              </Td>
                              <Td numeric className="font-semibold">{num(t.totalQty)} ခု</Td>
                              <Td numeric>
                                {t.status === "completed" && t.totalReceivedQty !== null ? (
                                  <>
                                    {num(t.totalReceivedQty)} ခု
                                    {t.totalReceivedQty < t.totalQty && (
                                      <span className="block text-xs font-bold text-[var(--danger)]">
                                        လျော့ {num(t.totalQty - t.totalReceivedQty)} ခု
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  "—"
                                )}
                              </Td>
                              <Td>
                {t.status === "pending" && !isAdmin ? (
                  <span
                    className={`rounded-full px-2.5 py-1 text-xs font-bold ${statusCls}`}
                  >
                    Pending · ခွင့်ပြုစောင့်
                  </span>
                ) : canTransfer || (t.status === "pending" && isAdmin) ? (
                  <select
                    value={t.status}
                    onChange={(e) => {
                      const target = e.target.value as
                        | "pending"
                        | "in_transit"
                        | "completed";
                      // Pending → forward is the owner-approval gate:
                      // only a logged-in Admin account approves the
                      // send (no phone+PIN — the login is the check).
                      if (t.status === "pending" && target !== "pending") {
                        openApprovalGate(t, "approve");
                        return;
                      }
                      // Received → back is Admin-only: open the
                      // Admin approval gate instead of changing
                      // directly (the select snaps back until the
                      // change is approved and saved).
                      if (t.status === "completed" && target !== "completed") {
                        openAdminGate(
                          t,
                          target as "pending" | "in_transit",
                          "list",
                        );
                        return;
                      }
                      // In Transit → Received opens the
                      // receive-confirm sheet: the destination
                      // counts what actually arrived first.
                      if (t.status === "in_transit" && target === "completed") {
                        if (!canReceiveTransfer) {
                          setListError(
                            "Transfer လက်ခံခွင့် မရှိပါ — stock.transfer_receive permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ လက်ခံလို့ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
                          );
                          return;
                        }
                        if (!canReceiveThis(t)) {
                          setListError(
                            `ဒီ transfer ကို ${locLabel(t.toLocation)} ဘက်က ဝန်ထမ်းပဲ လက်ခံလို့ ရပါတယ် — create လုပ်တဲ့သူ/ရွှေ့သူက ကိုယ့်ဟာကိုယ် လက်ခံလို့ မရပါ (Admin ကတော့ လက်ခံလို့ ရပါတယ်)`,
                          );
                          return;
                        }
                        openReceive(t);
                        return;
                      }
                      statusMut.mutate({
                        transferId: t.id,
                        status: target,
                      });
                    }}
                    disabled={statusMut.isPending}
                    aria-label={`${t.referenceNo} status ပြောင်းရန်`}
                    className={`rounded-full border-0 px-2.5 py-1 text-xs font-bold ${statusCls}`}
                  >
                    <option value="pending">
                      {t.status === "pending" ? "Pending · ခွင့်ပြုစောင့်" : "Pending"}
                    </option>
                    <option value="in_transit">
                      {t.status === "pending" ? "ခွင့်ပြုပြီး ပို့မယ်" : "In Transit"}
                    </option>
                    {t.status !== "pending" && (
                      <option value="completed">Received</option>
                    )}
                  </select>
                ) : (
                  <span
                    className={`rounded-full px-2.5 py-1 text-xs font-bold ${statusCls}`}
                  >
                    {t.status === "completed"
                      ? "Received"
                      : t.status === "in_transit"
                        ? "In Transit"
                        : "Pending · ခွင့်ပြုစောင့်"}
                  </span>
                )}
                              </Td>
                              <Td numeric>
                                {t.shippingCharges > 0 ? (
                                  <>
                                    {ks(t.shippingCharges)}
                                    {t.shippingPaidBy === "company" && (
                                      <span className="block text-xs text-[var(--dim)]">
                                        {involvesMlm(t)
                                          ? "Company · kg နဲ့ အရင်းထဲ ခွဲပြီး"
                                          : "Company · Delivery expense"}
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  "—"
                                )}
                              </Td>
                              <Td className="whitespace-nowrap">{t.createdBy || "—"}</Td>
                              <Td className="whitespace-nowrap">{t.moverName || "—"}</Td>
                              <Td className="whitespace-nowrap">{t.approvedBy || "—"}</Td>
                              <Td className="whitespace-nowrap">{t.checkerName || "—"}</Td>
                              <Td className="whitespace-nowrap">{t.receivedBy || "—"}</Td>
                            </tr>
                            {expandedId === t.id && (
                              <tr>
                                <Td colSpan={15}>
                                  <div className="mt-2 border-t border-[var(--border)] pt-2">
                    {/* Item detail as a table, like the Purchase View
                        (Pyae, 2026-12-09): one row per batch so Exp /
                        sent / received line up in columns. The kg and
                        transport-share columns only exist on MLM
                        transfers (transport only with cost view, as
                        before); the received column only once a
                        receipt exists. */}
                    {(() => {
                      const showReceived = t.items.some((it) =>
                        it.batches.some(
                          (b) =>
                            (b.receivedQty ??
                              (t.status === "completed" ? b.qty : null)) !==
                            null,
                        ),
                      );
                      const showWeight =
                        involvesMlm(t) && t.items.some((it) => it.weightKg > 0);
                      const showTransport =
                        involvesMlm(t) &&
                        !!transfers.data?.canViewCost &&
                        t.items.some((it) =>
                          it.batches.some(
                            (b) => (b.transportPerUnit ?? 0) > 0,
                          ),
                        );
                      return (
                        <DataTable
                          ariaLabel={`${t.referenceNo} ပစ္စည်းစာရင်း`}
                          minWidth={
                            560 +
                            (showReceived ? 110 : 0) +
                            (showWeight ? 120 : 0) +
                            (showTransport ? 150 : 0)
                          }
                        >
                          <thead>
                            <tr>
                              <Th>Product</Th>
                              <Th>Exp</Th>
                              <Th numeric>ပို့ Qty</Th>
                              {showReceived && <Th numeric>ရောက်</Th>}
                              {showWeight && <Th numeric>အလေးချိန်</Th>}
                              {showTransport && <Th numeric>ပို့ခ ဝေစု/ခု</Th>}
                            </tr>
                          </thead>
                          <tbody>
                            {t.items.flatMap((it, i) => {
                              const tu = it.batches.find(
                                (b) => (b.transportPerUnit ?? 0) > 0,
                              )?.transportPerUnit;
                              const rows =
                                it.batches.length > 0 ? it.batches : [null];
                              return rows.map((b, bi) => {
                                const received = b
                                  ? (b.receivedQty ??
                                    (t.status === "completed" ? b.qty : null))
                                  : null;
                                const sentQty = b ? b.qty : it.qty;
                                return (
                                  <tr key={`${i}-${bi}`}>
                                    <Td className="min-w-52 font-semibold">
                                      {it.productName}
                                      {it.optionName && (
                                        <span className="font-normal text-[var(--dim)]">
                                          {" "}
                                          ({it.optionName})
                                        </span>
                                      )}
                                    </Td>
                                    <Td className="whitespace-nowrap">
                                      {b?.expiryDate
                                        ? fmtDate(b.expiryDate)
                                        : "Expiry မရှိ"}
                                    </Td>
                                    <Td numeric>{num(sentQty)}</Td>
                                    {showReceived && (
                                      <Td numeric>
                                        {received !== null ? (
                                          <>
                                            {num(received)}
                                            {received < sentQty && (
                                              <span className="block text-xs font-bold text-[var(--danger)]">
                                                လျော့ {num(sentQty - received)}
                                              </span>
                                            )}
                                          </>
                                        ) : (
                                          "—"
                                        )}
                                      </Td>
                                    )}
                                    {showWeight && (
                                      <Td numeric>
                                        {it.weightKg > 0
                                          ? `${kgFmt(it.weightKg)} kg/ခု`
                                          : "—"}
                                      </Td>
                                    )}
                                    {showTransport && (
                                      <Td numeric>
                                        {tu ? `+${ks(tu)}` : "—"}
                                      </Td>
                                    )}
                                  </tr>
                                );
                              });
                            })}
                          </tbody>
                        </DataTable>
                      );
                    })()}
                    {t.perKgCost !== null && (
                      <p className="mt-1.5 text-[13px] tabular-nums text-[var(--dim)]">
                        🚚 ပို့ခ ခွဲဝေမှု: စုစုပေါင်း {kgFmt(t.totalWeightKg)}{" "}
                        kg · 1 kg = {ksRate(t.perKgCost)} — ပို့ခ{" "}
                        {ks(t.shippingCharges)} ကို ပစ္စည်း အရင်းထဲ
                        ခွဲထည့်ထားပါတယ် (Delivery expense သီးသန့် မဝင်ပါ)
                      </p>
                    )}
                    {t.note && (
                      <p className="mt-1.5 text-[13px] text-[var(--dim)]">
                        မှတ်ချက်: {t.note}
                      </p>
                    )}
                    {t.status === "pending" && t.rejectedAt && (
                      <p className="mt-1.5 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]">
                        ❌ Admin Reject လုပ်ထားပါတယ် — {t.rejectedBy || "Admin"} ·{" "}
                        {fmtDateTime(t.rejectedAt)}
                        {t.rejectReason && ` · အကြောင်းပြချက်: ${t.rejectReason}`}
                        {" "}— ပြင်ပြီး ပြန်တင်ပါ၊ ဒါမှမဟုတ် ဖျက်ပါ။
                      </p>
                    )}
                    {t.status === "pending" && !t.rejectedAt && (
                      <p className="mt-1.5 rounded-md bg-[var(--warn-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--warn)]">
                        ⏳ Admin ခွင့်ပြုချက် စောင့်နေပါတယ် — ခွင့်ပြုမှ In Transit
                        ဖြစ်ပြီး stock ထွက်ပါမယ်။
                      </p>
                    )}
                    {/* Step log: who did each step of the handover
                        and when — created, approved/rejected, sent,
                        received. */}
                    <div className="mt-1.5 space-y-0.5 text-[13px] text-[var(--dim)]">
                      <p>
                        📝 Create လုပ်သူ: {t.createdBy || "—"} · {fmtDateTime(t.createdAt)}
                      </p>
                      <p>
                        🚚 ရွှေ့သူ/ထုတ်ပေးသူ: {t.moverName || t.sentBy || "—"}
                        {t.sentAt && ` · ပို့ပြီး ${fmtDateTime(t.sentAt)}`}
                      </p>
                      {t.approvalLog.map((l, li) => (
                        <p key={li}>
                          {l.action === "approved" ? "✅ Approve လုပ်သူ" : "❌ Reject လုပ်သူ"}:{" "}
                          {l.actorName || "Admin"} · {fmtDateTime(l.createdAt)}
                          {l.reason && ` · ${l.reason}`}
                        </p>
                      ))}
                      {t.approvalLog.length === 0 && t.approvedBy && (
                        <p>
                          ✅ Approve လုပ်သူ: {t.approvedBy}
                          {t.approvedAt && ` · ${fmtDateTime(t.approvedAt)}`}
                        </p>
                      )}
                      {(t.checkerName || t.receivedAt) && (
                        <p>🔍 လက်ခံစစ်ဆေးသူ: {t.checkerName || "—"}</p>
                      )}
                      {t.receivedAt && (
                        <p>
                          📦 Received နှိပ်သူ: {t.receivedBy || "—"} · {fmtDateTime(t.receivedAt)}
                        </p>
                      )}
                      {(t.receiveSheetImageUrl ||
                        t.receiveGoodsImageUrls.some(Boolean)) && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {t.receiveSheetImageUrl && (
                            <button
                              type="button"
                              onClick={() =>
                                setViewPhoto({
                                  url: t.receiveSheetImageUrl as string,
                                  label: `${t.referenceNo} စာရွက်ပုံ`,
                                })
                              }
                              aria-label={`${t.referenceNo} စာရွက်ပုံ ကြည့်မယ်`}
                              className="text-left"
                            >
                              <img
                                src={t.receiveSheetImageUrl}
                                alt={`${t.referenceNo} စာရွက်ပုံ`}
                                className="h-24 w-24 rounded-lg border border-[var(--border)] object-cover"
                              />
                              <span className="mt-0.5 block text-xs font-semibold">စာရွက်ပုံ</span>
                            </button>
                          )}
                          {t.receiveGoodsImageUrls.map((url, gi) =>
                            url ? (
                              <button
                                key={gi}
                                type="button"
                                onClick={() =>
                                  setViewPhoto({
                                    url,
                                    label: `${t.referenceNo} ပစ္စည်းပုံ ${gi + 1}`,
                                  })
                                }
                                aria-label={`${t.referenceNo} ပစ္စည်းပုံ ${gi + 1} ကြည့်မယ်`}
                                className="text-left"
                              >
                                <img
                                  src={url}
                                  alt={`${t.referenceNo} လက်ခံတဲ့ ပစ္စည်းပုံ ${gi + 1}`}
                                  className="h-24 w-24 rounded-lg border border-[var(--border)] object-cover"
                                />
                                <span className="mt-0.5 block text-xs font-semibold">
                                  ပစ္စည်းပုံ {gi + 1}
                                </span>
                              </button>
                            ) : null,
                          )}
                        </div>
                      )}
                      {t.status === "completed" &&
                        t.totalReceivedQty !== null &&
                        t.totalReceivedQty < t.totalQty && (
                          <p className="font-semibold text-[var(--danger)]">
                            လျော့ {num(t.totalQty - t.totalReceivedQty)} ခု —
                            Stock Adjustment (Transfer လမ်းမှာ လျော့) အလိုအလျောက်
                            ဝင်ပြီးပါပြီ · Adjustment tab မှာ ကြည့်လို့ ရပါတယ်
                          </p>
                        )}
                    </div>
                    {t.status !== "pending" && (
                      <p className="mt-1.5 text-[13px] text-[var(--dim)]">
                        {t.status === "completed"
                          ? "ဖျက်ချင်ရင် Admin က Status ကို Pending ပြန်ပြောင်းပေးရပါမယ် (Received ကနေ ပြန်ပြောင်းတာကို Admin role ရှိတဲ့ user ပဲ လုပ်လို့ ရပါတယ် — လက်ခံထားတဲ့ အရေအတွက်ပဲ ပြန်ထွက်ပါမယ်) — ဖျက်တာကို Admin ပဲ လုပ်လို့ ရပါတယ်"
                          : "ဖျက်ချင်ရင် Admin က အရင် Status ကို Pending ပြန်ပြောင်းပြီး ဖျက်ပေးရပါမယ် — ဖျက်တာကို Admin ပဲ လုပ်လို့ ရပါတယ်"}
                      </p>
                    )}
                                  </div>
                                </Td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </DataTable>
                </>
              )}
            </div>
          )}

          {transferTab === "add" && (
            <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5">
              <h2 className="text-[15px] font-bold text-[var(--text)]">
                {editing
                  ? `${isMlmMode ? "Edit MLM Transfer" : "Edit Stock Transfer"} — ${editing.referenceNo}`
                  : isMlmMode
                    ? "Add MLM Transfer — MLM Warehouse → ရန်ကုန်"
                    : "Add Stock Transfer"}
              </h2>
              <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                {isMlmMode
                  ? "မော်လမြိုင်ကနေ ရန်ကုန် ပို့တာပါ — ပို့ခ စုစုပေါင်း ထည့်ရင် kg နဲ့ ခွဲပြီး ပစ္စည်း အရင်းထဲ ထည့်ပါမယ် (အောက်မှာ ခွဲဝေမှု preview ပြပါတယ်)။ ရန်ကုန် ရောက်ရင် လက်ခံ အတည်ပြုမှ stock ဝင်ပါမယ်။"
                  : "Reference No က အလိုအလျောက် ထွက်ပါမယ်။ Barcode / SKU / ပစ္စည်းနာမည် ရိုက်ရှာပြီး ရွေးပါ — ရွေးပြီးရင် EXP Date ရွေးပြီး အရေအတွက် ထည့်ပါ။ Batch တစ်ခုထက်ပို ရွှေ့ချင်ရင် ပစ္စည်းကို နောက်တစ်လိုင်း ထပ်ထည့်ပါ။ Company ပေးတဲ့ ပို့ခက Delivery expense အဖြစ် ဝင်ပါမယ် (kg နဲ့ မခွဲပါ)။"}
              </p>
              {editing && editing.status !== "pending" && (
                <p className="mt-2 rounded-md bg-[var(--warn-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--warn)]">
                  ဒီ transfer က {TRANSFER_STATUS_LABELS[editing.status] ?? editing.status}{" "}
                  ဖြစ်နေလို့ ပစ္စည်းစာရင်း ပြင်လို့ မရပါ — Status ကို Pending
                  ပြန်ပြောင်းပြီး သိမ်းပြီးမှ Edit ပြန်လုပ်ပါ။ အခုတော့ Status နဲ့
                  မှတ်ချက်ပဲ ပြင်လို့ ရပါတယ်။
                  {editing.status === "completed" &&
                    " Received ကနေ Pending ပြန်ပြောင်းတာကို Admin role ရှိတဲ့ user ပဲ လုပ်လို့ ရပါတယ် — သိမ်းတဲ့အခါ Admin ရဲ့ ဖုန်းနံပါတ် နဲ့ PIN နဲ့ အတည်ပြုရပါမယ်။"}
                  {editing.status === "in_transit" &&
                    " လက်ခံဖို့ Status မှာ Received ရွေးပြီး သိမ်းရင် လက်ခံ အတည်ပြုတဲ့ မျက်နှာပြင် ပွင့်လာပါမယ် (ရောက်တဲ့ အရေအတွက် ရေတွက်ထည့်ရပါမယ်)။"}
                </p>
              )}

              {(!editing || editing.status === "pending") && (
                <>
                  <div className="mt-3 grid grid-cols-[1fr_auto_1fr] items-end gap-2">
                    <label className={labelCls}>
                      ဘယ်ကနေ (From)
                      <select
                        value={tFrom}
                        onChange={(e) => {
                          setTFrom(e.target.value as StockLocation);
                          setTMoverId("");
                          // Batches belong to a location — changing From
                          // clears each line's EXP pick so nothing stale
                          // is sent.
                          setTLines((prev) =>
                            prev.map((l) => ({ ...l, batchId: "", qty: "" })),
                          );
                        }}
                        disabled={isMlmMode}
                        aria-label="ရွှေ့ထုတ်မည့်နေရာ"
                        className={`mt-0.5 disabled:opacity-70 ${inputCls}`}
                      >
                        {(isMlmMode && mlmCode ? [mlmCode] : yangonCodes).map((loc) => (
                          <option key={loc} value={loc}>
                            {locLabelMM(loc)}
                          </option>
                        ))}
                      </select>
                      {isMlmMode && (
                        <span className="mt-0.5 block text-xs font-medium text-[var(--dim)]">
                          MLM Transfer မို့ From သတ်မှတ်ထားပြီး
                        </span>
                      )}
                    </label>
                    <span className="pb-2.5 text-lg text-[var(--dim)]" aria-hidden="true">
                      →
                    </span>
                    <label className={labelCls}>
                      ဘယ်ကို (To)
                      <select
                        value={tTo}
                        onChange={(e) => setTTo(e.target.value as StockLocation)}
                        aria-label="ရွှေ့သွင်းမည့်နေရာ"
                        className={`mt-0.5 ${inputCls}`}
                      >
                        {yangonCodes.map((loc) => (
                          <option key={loc} value={loc}>
                            {locLabelMM(loc)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {/* ONE product field: type barcode / SKU / name /
                      description and pick from the popup list — no
                      separate product dropdown. Camera scan feeds the
                      same add path. */}
                  <div className="mt-3 flex items-end gap-2">
                    <TransferPicker
                      flat={flat}
                      fromLocation={tFrom}
                      onPick={addLineForOption}
                    />
                    <button
                      type="button"
                      onClick={() => setScanOpen(!scanOpen)}
                      aria-pressed={scanOpen}
                      className="shrink-0 rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-sm font-bold text-[var(--text)]"
                    >
                      📷 Camera နဲ့ ဖတ်မယ်
                    </button>
                  </div>
                  {pickNote && (
                    <p className="mt-1.5 text-[13px] font-semibold text-[var(--ok)]">
                      {pickNote}
                    </p>
                  )}
                  {scanOpen && (
                    <CameraScanner
                      onCode={addByCode}
                      onClose={() => setScanOpen(false)}
                    />
                  )}

                  {tLines.length === 0 && (
                    <p className="mt-3 rounded-lg border border-dashed border-[var(--border)] px-3 py-4 text-center text-[13px] text-[var(--dim)]">
                      ပစ္စည်း မထည့်ရသေးပါ — အပေါ်က အကွက်မှာ ရိုက်ရှာပြီး ရွေးပါ၊
                      ဒါမှမဟုတ် Barcode ဖတ်ပါ
                    </p>
                  )}
                  {tLines.length > 0 && (
                  <DataTable ariaLabel="Transfer ပစ္စည်းလိုင်းများ" minWidth={isMlmMode ? 980 : 820}>
                    <thead><tr><Th>Product</Th><Th>EXP Date</Th><Th numeric>ရွှေ့မယ် (Qty)</Th>{isMlmMode && <Th numeric>အလေးချိန် (၁ ခု · kg)</Th>}<Th><span className="sr-only">ဖယ်မယ်</span></Th></tr></thead>
                    <tbody>
                    {tLines.map((line) => {
                      // Batches already picked on OTHER lines of the same
                      // product — disabled in this line's EXP dropdown so
                      // one batch is never picked on two lines.
                      const usedBatchIds = new Set<number>();
                      for (const other of tLines) {
                        if (
                          other.key !== line.key &&
                          other.optionId === line.optionId &&
                          other.batchId !== ""
                        ) {
                          usedBatchIds.add(Number(other.batchId));
                        }
                      }
                      return (
                        <TransferLineEditor
                          key={line.key}
                          line={line}
                          flat={flat}
                          fromLocation={tFrom}
                          today={today}
                          usedBatchIds={usedBatchIds}
                          showWeight={isMlmMode}
                          onChange={(patch) =>
                            setTLines((prev) =>
                              prev.map((l) =>
                                l.key === line.key ? { ...l, ...patch } : l,
                              ),
                            )
                          }
                          onRemove={() =>
                            setTLines((prev) => prev.filter((l) => l.key !== line.key))
                          }
                        />
                      );
                    })}
                    </tbody>
                  </DataTable>
                  )}

                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    <label className={labelCls}>
                      Shipping Charges (ပို့ခ — တစ်ခေါက်လုံး စုစုပေါင်း) — Ks
                      <input
                        {...FIELDS.createTransfer.shippingCharges}
                        type="number"
                        inputMode="numeric"
                        value={tShipping}
                        onChange={(e) => {
                          setShipMode("total");
                          setTShipping(
                            e.target.value === "" ? "" : Number(e.target.value),
                          );
                        }}
                        aria-label="Shipping charges"
                        className={`mt-0.5 text-right tabular-nums ${inputCls}`}
                      />
                    </label>
                    {/* The per-kg rate field is MLM-only — normal
                        transfers have no kg pricing at all. */}
                    {isMlmMode && (
                    <label className={labelCls}>
                      1 kg ပို့ခ (Ks/kg)
                      <input
                        type="number"
                        inputMode="decimal"
                        value={shipMode === "rate" ? tRatePerKg : derivedRatePerKg}
                        onChange={(e) => {
                          const v =
                            e.target.value === "" ? "" : Number(e.target.value);
                          setShipMode("rate");
                          setTRatePerKg(v);
                          if (v !== "" && allocTotalKg > 0)
                            setTShipping(Math.round(v * allocTotalKg));
                        }}
                        aria-label="1 kg ပို့ခ (Ks/kg)"
                        className={`mt-0.5 text-right tabular-nums ${inputCls}`}
                      />
                      <span className="mt-0.5 block font-normal">
                        {allocTotalKg > 0
                          ? `လိုင်းတွေ စုစုပေါင်း ${kgFmt(allocTotalKg)} kg — 1 kg ဈေး ရိုက်ရင် စုစုပေါင်း ပို့ခ အလိုအလျောက် တွက်ပေးပါမယ်`
                          : "1 kg ဈေး ရိုက်ရင် စုစုပေါင်း ပို့ခ အလိုအလျောက် တွက်ပေးပါမယ် (လိုင်းမှာ အလေးချိန် kg လိုပါတယ်)"}
                      </span>
                    </label>
                    )}
                    <label className={labelCls}>
                      ပို့ခ ဘယ်သူ ပေးလဲ
                      <select
                        value={tPaidBy}
                        onChange={(e) => setTPaidBy(e.target.value as "company" | "other")}
                        aria-label="ပို့ခ ပေးသူ"
                        className={`mt-0.5 ${inputCls}`}
                      >
                        <option value="company">
                          {isMlmMode
                            ? "Company ပေး (kg နဲ့ ခွဲပြီး အရင်းထဲ ထည့်မယ်)"
                            : "Company ပေး (Delivery expense အဖြစ် ဝင်မယ်)"}
                        </option>
                        <option value="other">Company မပေး</option>
                      </select>
                    </label>
                    <label className={labelCls}>
                      ရွှေ့သူ/ထုတ်ပေးသူ (Mover) *
                      <select
                        value={tMoverId === "" ? "" : String(tMoverId)}
                        onChange={(e) =>
                          setTMoverId(e.target.value === "" ? "" : Number(e.target.value))
                        }
                        aria-label="ရွှေ့သူ ရွေးရန်"
                        className={`mt-0.5 ${inputCls}`}
                      >
                        <option value="">— ဝန်ထမ်း ရွေးပါ —</option>
                        {staffOptionsFor(staffList, tFrom).map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name}
                            {u.isAdmin ? " (Admin)" : ""}
                          </option>
                        ))}
                      </select>
                      <span className="mt-0.5 block font-normal">
                        ပစ္စည်း စစ်/ထုတ်/ရွှေ့မယ့်သူ — {locLabel(tFrom)} ဘက်က ဝန်ထမ်း စာရင်းထဲက ရွေးပါ။
                        Create လုပ်သူက {myName || "login ဝင်ထားတဲ့ account"} (login ကနေ auto မှတ်ပါမယ်)။
                        စာရွက်မှာ နှစ်ယောက်လုံး နာမည် ပါပါမယ်။
                      </span>
                      {staffList.length > 0 &&
                        staffList.every((u) => !staffBelongsTo(u, tFrom)) && (
                          <span className="mt-0.5 block font-semibold text-[var(--warn)]">
                            {locLabel(tFrom)} ဘက်က ဝန်ထမ်း မသတ်မှတ်ရသေးလို့ ဝန်ထမ်း အားလုံး ပြထားပါတယ် — Users မှာ access location သတ်မှတ်ပေးပါ
                          </span>
                        )}
                    </label>
                  </div>

                  {/* By-kg allocation preview: the trip's shipping is
                      split over the lines by weight and lands in each
                      item's cost — shown before saving so the numbers
                      are no surprise at receipt time. */}
                  {allocActive && allocLines.length > 0 && (
                    <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
                      <p className="text-[13px] font-bold text-[var(--text)]">
                        ပို့ခ {ks(shipTotal)} ကို kg နဲ့ ခွဲပြီး ပစ္စည်း အရင်းထဲ
                        ထည့်ပါမယ် (Delivery expense သီးသန့် မဝင်ပါ)
                      </p>
                      {allocMissing.length > 0 ? (
                        <p className="mt-1 text-[13px] font-semibold text-[var(--warn)]">
                          အလေးချိန် မရှိသေးတဲ့ လိုင်း {num(allocMissing.length)}{" "}
                          လိုင်း ရှိပါတယ် — လိုင်းတစ်ခုချင်းမှာ kg ထည့်ပေးပါ
                        </p>
                      ) : (
                        <>
                          <p className="mt-1 text-[13px] tabular-nums text-[var(--dim)]">
                            စုစုပေါင်း အလေးချိန် {kgFmt(allocTotalKg)} kg · 1 kg ={" "}
                            {ksRate(allocPerKg)}
                          </p>
                          <DataTable ariaLabel="ပို့ခ kg ခွဲဝေမှု" minWidth={640}>
                            <thead><tr><Th>Product</Th><Th numeric>အလေးချိန်</Th><Th numeric>ပို့ခ ဝေစု</Th><Th numeric>၁ ခု +</Th></tr></thead>
                            <tbody>
                            {allocLines.map((l) => (
                              <tr key={l.key}>
                                <Td className="min-w-52 font-semibold">{l.label}</Td>
                                <Td numeric>{kgFmt(l.kg)} kg</Td>
                                <Td numeric>{ks(Math.round(allocPerKg * l.kg))}</Td>
                                <Td numeric>{ks(Math.round(allocPerKg * l.weightKg))}</Td>
                              </tr>
                            ))}
                            </tbody>
                          </DataTable>
                          <p className="mt-1.5 text-xs text-[var(--dim)]">
                            လက်ခံတဲ့ အရေအတွက်ပေါ် မူတည်ပြီး နောက်ဆုံး ခွဲဝေမှု
                            ပြောင်းနိုင်ပါတယ် — လမ်းမှာ လျော့တဲ့ ပစ္စည်းရဲ့ ပို့ခ
                            ဝေစုက Stock Adjustment loss ထဲ ပါသွားပါမယ်။
                          </p>
                        </>
                      )}
                    </div>
                  )}
                </>
              )}

              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <label className={labelCls}>
                  Status
                  <select
                    value={tStatus}
                    onChange={(e) =>
                      setTStatus(e.target.value as "pending" | "in_transit" | "completed")
                    }
                    aria-label="Transfer status"
                    className={`mt-0.5 ${inputCls}`}
                  >
                    {(!editing || editing.status === "pending") ? (
                      <option value="pending">
                        Pending — ခွင့်ပြုစောင့်၊ stock မရွေ့သေး
                      </option>
                    ) : (
                      <>
                        <option value="pending">Pending — စာရင်းပဲ၊ stock မရွေ့သေး</option>
                        <option value="in_transit">
                          In Transit — From က လျော့ပြီး လမ်းမှာ
                        </option>
                        <option value="completed">Received — To ကို ရောက်ပြီး လက်ခံပြီး</option>
                      </>
                    )}
                  </select>
                  {(!editing || editing.status === "pending") && (
                    <span className="mt-0.5 block font-normal">
                      တင်လိုက်ရင် Pending ဖြစ်ပြီး Admin ခွင့်ပြုမှ ပို့ပါမယ်
                    </span>
                  )}
                </label>
                <label className={labelCls}>
                  မှတ်ချက် (Notes)
                  <input
                    {...FIELDS.createTransfer.note}
                    value={tNote}
                    onChange={(e) => setTNote(e.target.value)}
                    aria-label="မှတ်ချက်"
                    className={`mt-0.5 ${inputCls}`}
                  />
                </label>
              </div>

              {tError && (
                <p
                  role="alert"
                  className="mt-2 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                >
                  {tError}
                </p>
              )}
              {(!editing || editing.status === "pending") && formTotalQty > 0 && (
                <p className="mt-2 text-sm font-semibold text-[var(--text)]">
                  စုစုပေါင်း {num(formTotalQty)} ခု ရွှေ့ပါမယ်
                </p>
              )}
              <button
                type="button"
                onClick={submitTransfer}
                disabled={saveTransfer.isPending}
                className="mt-3 w-full rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
              >
                {saveTransfer.isPending
                  ? "သိမ်းနေပါတယ်…"
                  : editing
                    ? "ပြင်ပြီး သိမ်းမယ်"
                    : "Transfer သိမ်းမယ်"}
              </button>
              {editing && (
                <button
                  type="button"
                  onClick={() => {
                    resetTransferForm();
                    setTransferTab("list");
                  }}
                  className="mt-2 w-full rounded-lg bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)]"
                >
                  မလုပ်တော့ပါ
                </button>
              )}
              {flat.length === 0 && (
                <p className="mt-2 text-center text-sm text-[var(--warn)]">
                  ပစ္စည်း မရှိသေးပါ — «ပစ္စည်းများ» tab မှာ အရင် ထည့်ပါ
                </p>
              )}
            </div>
          )}

          {receiveTarget && (
            <div
              className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4"
              role="dialog"
              aria-modal="true"
              aria-label="Transfer လက်ခံ အတည်ပြုရန်"
            >
              <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--surface)] shadow-xl sm:max-h-[92vh]">
                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  <h3 className="text-base font-bold text-[var(--text)]">
                    📦 လက်ခံ အတည်ပြုမယ် — {receiveTarget.referenceNo}
                  </h3>
                  <p className="mt-1 text-[13px] text-[var(--dim)]">
                    {locLabel(receiveTarget.fromLocation)} →{" "}
                    {locLabel(receiveTarget.toLocation)}
                    {receiveTarget.createdBy &&
                      ` · Create လုပ်သူ ${receiveTarget.createdBy}`}
                    {(receiveTarget.moverName || receiveTarget.sentBy) &&
                      ` · ရွှေ့သူ ${receiveTarget.moverName || receiveTarget.sentBy}`}
                    {receiveTarget.approvedBy &&
                      ` · Approve ${receiveTarget.approvedBy}`}
                  </p>
                  <p className="mt-1 text-[13px] text-[var(--dim)]">
                    ရောက်လာတဲ့ ပစ္စည်းကို ရေတွက်ပြီး လိုင်း တစ်ခုချင်း
                    အရေအတွက် ထည့်ပါ — ပို့တဲ့ အရေအတွက် အတိုင်း ကြိုဖြည့်ထားပါတယ်။
                    လျော့တဲ့ လိုင်းက Stock Adjustment (Transfer လမ်းမှာ လျော့)
                    အလိုအလျောက် ဝင်သွားပါမယ်။
                  </p>
                  {receiveTarget.perKgCost !== null && (
                    <p className="mt-2 rounded-md bg-[var(--surface-alt)] px-2.5 py-1.5 text-[13px] tabular-nums text-[var(--dim)]">
                      🚚 ပို့ခ {ks(receiveTarget.shippingCharges)} ကို kg နဲ့
                      ခွဲပါမယ် — စုစုပေါင်း {kgFmt(receiveTarget.totalWeightKg)}{" "}
                      kg · 1 kg = {ksRate(receiveTarget.perKgCost)}။ ရောက်တဲ့
                      ပစ္စည်းရဲ့ အရင်းထဲ သူ့ဝေစု ပါသွားပါမယ်၊ လျော့တဲ့
                      ပစ္စည်းရဲ့ ဝေစုက Adjustment loss ထဲ ပါသွားပါမယ်။
                    </p>
                  )}

                  <DataTable ariaLabel="လက်ခံမယ့် ပစ္စည်းများ" minWidth={720}>
                    <thead><tr><Th>Product</Th><Th>Exp</Th><Th numeric>ပို့</Th><Th numeric>ရောက်</Th><Th>အခြေအနေ</Th></tr></thead>
                    <tbody>
                    {receiveTarget.items.flatMap((it) =>
                      it.batches.map((b) => {
                        const v = receiveQtys[b.pickId];
                        const short = v !== "" && v !== undefined ? b.qty - Number(v) : 0;
                        return (
                          <tr key={b.pickId}>
                            <Td className="min-w-52 font-semibold">{it.productName}{it.optionName ? ` (${it.optionName})` : ""}</Td>
                            <Td className="whitespace-nowrap">{b.expiryDate ? `Exp ${fmtDate(b.expiryDate)}` : "Expiry မရှိ"}</Td>
                            <Td numeric className="font-bold">{num(b.qty)} ခု</Td>
                            <Td numeric>
                              <input {...FIELDS.receiveTransfer.lines.receivedQty} type="number" inputMode="numeric" value={v ?? ""} onChange={(e) => setReceiveQtys((prev) => ({ ...prev, [b.pickId]: e.target.value === "" ? "" : Number(e.target.value) }))} aria-label={`${it.productName} လက်ခံအရေအတွက်`} className="w-20 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-right tabular-nums text-[var(--text)]" />
                            </Td>
                            <Td>
                              {short > 0 && <span className="rounded-full bg-[var(--danger-bg)] px-2 py-0.5 text-xs font-bold tabular-nums text-[var(--danger)]">လျော့ {num(short)}</span>}
                              {short === 0 && v !== "" && v !== undefined && <span className="text-xs font-semibold text-[var(--ok)]">အပြည့် ✓</span>}
                            </Td>
                          </tr>
                        );
                      }),
                    )}
                    </tbody>
                  </DataTable>

                  {(() => {
                    const sentTotal = receiveTarget.items.reduce(
                      (s, it) => s + it.batches.reduce((x, b) => x + b.qty, 0),
                      0,
                    );
                    const recvTotal = receiveTarget.items.reduce(
                      (s, it) =>
                        s +
                        it.batches.reduce(
                          (x, b) => x + (Number(receiveQtys[b.pickId]) || 0),
                          0,
                        ),
                      0,
                    );
                    return (
                      <p className="mt-3 text-sm font-semibold tabular-nums text-[var(--text)]">
                        စုစုပေါင်း ပို့ {num(sentTotal)} · ရောက် {num(recvTotal)}
                        {sentTotal - recvTotal > 0 && (
                          <span className="text-[var(--danger)]">
                            {" "}· လျော့ {num(sentTotal - recvTotal)} ခု
                          </span>
                        )}
                      </p>
                    );
                  })()}

                  <label className={`${labelCls} mt-3 block`}>
                    လက်ခံစစ်ဆေးသူ (Checker) *
                    <select
                      value={checkerId === "" ? "" : String(checkerId)}
                      onChange={(e) =>
                        setCheckerId(e.target.value === "" ? "" : Number(e.target.value))
                      }
                      aria-label="လက်ခံစစ်ဆေးသူ ရွေးရန်"
                      className={`mt-0.5 ${inputCls}`}
                    >
                      <option value="">— ဝန်ထမ်း ရွေးပါ —</option>
                      {staffOptionsFor(staffList, receiveTarget.toLocation).map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                          {u.isAdmin ? " (Admin)" : ""}
                        </option>
                      ))}
                    </select>
                    <span className="mt-0.5 block font-normal">
                      ပစ္စည်း ကိုယ်တိုင် စစ်တဲ့သူ — {locLabel(receiveTarget.toLocation)} ဘက်က ဝန်ထမ်း စာရင်းထဲက ရွေးပါ။
                      လူကြီး ကိုယ်တိုင် စစ်ထားရင် လူကြီး နာမည်ကိုပဲ ရွေးပါ။
                      Received နှိပ်သူက {myName || "login ဝင်ထားတဲ့ account"} (login ကနေ auto မှတ်ပါမယ်)။
                    </span>
                    {staffList.length > 0 &&
                      staffList.every((u) => !staffBelongsTo(u, receiveTarget.toLocation)) && (
                        <span className="mt-0.5 block font-semibold text-[var(--warn)]">
                          {locLabel(receiveTarget.toLocation)} ဘက်က ဝန်ထမ်း မသတ်မှတ်ရသေးလို့ ဝန်ထမ်း အားလုံး ပြထားပါတယ် — Users မှာ access location သတ်မှတ်ပေးပါ
                        </span>
                      )}
                  </label>
                  <div className="mt-3 space-y-3">
                    <ReceivePhotoField
                      label="စာရွက်ပုံ"
                      hint="ပစ္စည်းနဲ့ အတူ လိုက်လာတဲ့ transfer စာရွက်ကို ရိုက်ပြီး တွဲပါ"
                      photos={sheetPhotos}
                      max={1}
                      onChange={setSheetPhotos}
                      onError={setReceiveError}
                    />
                    <ReceivePhotoField
                      label="လက်ခံတဲ့ ပစ္စည်းပုံ"
                      hint="ရောက်လာတဲ့ ပစ္စည်းကို ရိုက်ပြီး တွဲပါ (၃ ပုံအထိ ရပါတယ်)"
                      photos={goodsPhotos}
                      max={3}
                      onChange={setGoodsPhotos}
                      onError={setReceiveError}
                    />
                  </div>
                  <label className={`${labelCls} mt-2 block`}>
                    မှတ်ချက် (လျော့ရင် ဘာကြောင့်လဲ — Adjustment မှာ ပါပါမယ်)
                    <input
                      {...FIELDS.receiveTransfer.note}
                      value={receiveNote}
                      onChange={(e) => setReceiveNote(e.target.value)}
                      aria-label="လက်ခံ မှတ်ချက်"
                      className={`mt-0.5 ${inputCls}`}
                    />
                  </label>
                  {receiveError && (
                    <p
                      role="alert"
                      className="mt-2 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                    >
                      {receiveError}
                    </p>
                  )}
                </div>
                <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
                  {(() => {
                    const missing = [
                      ...(staffList.length > 0 && checkerId === "" ? ["လက်ခံစစ်ဆေးသူ ရွေးရန်"] : []),
                      ...(sheetPhotos.length === 0 ? ["စာရွက်ပုံ တွဲရန်"] : []),
                      ...(goodsPhotos.length === 0 ? ["ပစ္စည်းပုံ တွဲရန်"] : []),
                    ];
                    return missing.length > 0 ? (
                      <p className="mb-2 text-center text-[13px] font-semibold text-[var(--warn)]">
                        Received မလုပ်ခင် လိုသေးတာ: {missing.join(" · ")}
                      </p>
                    ) : null;
                  })()}
                  <button
                    type="button"
                    onClick={submitReceive}
                    disabled={
                      receiveMut.isPending ||
                      (staffList.length > 0 && checkerId === "") ||
                      sheetPhotos.length === 0 ||
                      goodsPhotos.length === 0
                    }
                    className="w-full rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
                  >
                    {receiveMut.isPending
                      ? "လက်ခံနေပါတယ်…"
                      : "✅ လက်ခံပြီး — Received လုပ်မယ်"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setReceiveTarget(null)}
                    disabled={receiveMut.isPending}
                    className="mt-2 w-full rounded-lg bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)] disabled:opacity-50"
                  >
                    မလုပ်တော့ပါ
                  </button>
                </div>
              </div>
            </div>
          )}

          {approvalGate && (
            <div
              className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-3 sm:items-center"
              role="dialog"
              aria-modal="true"
              aria-label={
                approvalGate.kind === "approve"
                  ? "Transfer ခွင့်ပြုရန်"
                  : "Transfer Reject လုပ်ရန်"
              }
            >
              <div className="w-full max-w-sm rounded-xl bg-[var(--surface)] p-4 shadow-xl">
                <h3 className="text-base font-bold text-[var(--text)]">
                  {approvalGate.kind === "approve"
                    ? `✅ ခွင့်ပြုမယ် — ${approvalGate.transfer.referenceNo}`
                    : `❌ Reject လုပ်မယ် — ${approvalGate.transfer.referenceNo}`}
                </h3>
                <p className="mt-1 text-[13px] text-[var(--dim)]">
                  {locLabel(approvalGate.transfer.fromLocation)} →{" "}
                  {locLabel(approvalGate.transfer.toLocation)} · စုစုပေါင်း{" "}
                  {num(approvalGate.transfer.totalQty)} ခု
                  {approvalGate.transfer.createdBy &&
                    ` · Create လုပ်သူ ${approvalGate.transfer.createdBy}`}
                  {approvalGate.transfer.moverName &&
                    ` · ရွှေ့သူ ${approvalGate.transfer.moverName}`}
                </p>
                <DataTable ariaLabel="Transfer ပစ္စည်းများ" minWidth={420}>
                  <thead><tr><Th>Product</Th><Th numeric>Qty</Th></tr></thead>
                  <tbody>
                  {approvalGate.transfer.items.map((it, i) => (
                    <tr key={i}>
                      <Td className="font-semibold">{it.productName}{it.optionName ? ` (${it.optionName})` : ""}</Td>
                      <Td numeric>{num(it.qty)} ခု</Td>
                    </tr>
                  ))}
                  </tbody>
                </DataTable>
                <p className="mt-2 text-[13px] text-[var(--dim)]">
                  {approvalGate.kind === "approve"
                    ? "ခွင့်ပြုလိုက်ရင် In Transit ဖြစ်ပြီး stock က From ကနေ ထွက်သွားပါမယ်။ လက်ခံသူက Received နှိပ်ရုံပါပဲ — ထပ် ခွင့်ပြုစရာ မလိုပါ။"
                    : "Reject လုပ်ရင် Pending မှာပဲ ကျန်ပြီး stock မရွေ့ပါ — ဝန်ထမ်းက ပြင်ပြီး ပြန်တင်လို့ ရပါတယ်၊ ဒါမှမဟုတ် ဖျက်လို့ ရပါတယ်။"}
                </p>
                {approvalGate.kind === "reject" && (
                  <label className={`${labelCls} mt-3 block`}>
                    အကြောင်းပြချက် (မထည့်လည်း ရပါတယ် — ဝန်ထမ်း မြင်ရပါမယ်)
                    <input
                      {...FIELDS.rejectTransfer.reason}
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      aria-label="Reject အကြောင်းပြချက်"
                      className={`mt-0.5 ${inputCls}`}
                    />
                  </label>
                )}
                {approvalError && (
                  <p
                    role="alert"
                    className="mt-2 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                  >
                    {approvalError}
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => approvalMut.mutate()}
                  disabled={approvalMut.isPending}
                  className={`mt-3 w-full rounded-lg py-2.5 font-bold disabled:opacity-50 ${
                    approvalGate.kind === "approve"
                      ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                      : "bg-[var(--danger)] text-white"
                  }`}
                >
                  {approvalMut.isPending
                    ? "လုပ်နေပါတယ်…"
                    : approvalGate.kind === "approve"
                      ? "✅ ခွင့်ပြုပြီး ပို့မယ်"
                      : "❌ Reject လုပ်မယ်"}
                </button>
                <button
                  type="button"
                  onClick={closeApprovalGate}
                  disabled={approvalMut.isPending}
                  className="mt-2 w-full rounded-lg bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)] disabled:opacity-50"
                >
                  မလုပ်တော့ပါ
                </button>
              </div>
            </div>
          )}

          {adminGate && (
            <div
              className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-3 sm:items-center"
              role="dialog"
              aria-modal="true"
              aria-label="Admin အတည်ပြုချက်"
            >
              <div className="w-full max-w-sm rounded-xl bg-[var(--surface)] p-4 shadow-xl">
                <h3 className="text-base font-bold text-[var(--text)]">
                  Admin အတည်ပြုချက် လိုပါတယ်
                </h3>
                <p className="mt-1 text-[13px] text-[var(--dim)]">
                  {adminGate.transfer.referenceNo} က Received ဖြစ်ပြီးသားပါ —{" "}
                  {TRANSFER_STATUS_LABELS[adminGate.target] ?? adminGate.target}{" "}
                  ပြန်ပြောင်းတာကို Admin role ရှိတဲ့ user ပဲ လုပ်လို့ ရပါတယ်။
                  Admin ရဲ့ ဖုန်းနံပါတ် နဲ့ PIN (ဂဏန်း ၄ လုံး) ထည့်ပါ။
                </p>
                <label className={`${labelCls} mt-3 block`}>
                  Admin ဖုန်းနံပါတ်
                  <input
                    value={adminPhone}
                    onChange={(e) => setAdminPhone(e.target.value)}
                    inputMode="tel"
                    autoComplete="off"
                    placeholder="ဥပမာ 09…"
                    aria-label="Admin ဖုန်းနံပါတ်"
                    className={`mt-0.5 ${inputCls}`}
                  />
                </label>
                <label className={`${labelCls} mt-2 block`}>
                  PIN (ဂဏန်း ၄ လုံး)
                  <input
                    type="password"
                    value={adminPin}
                    onChange={(e) =>
                      setAdminPin(e.target.value.replace(/\D/g, "").slice(0, 4))
                    }
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="••••"
                    aria-label="Admin PIN"
                    className={`mt-0.5 ${inputCls}`}
                  />
                </label>
                {adminError && (
                  <p
                    role="alert"
                    className="mt-2 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                  >
                    {adminError}
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => gateMut.mutate()}
                  disabled={
                    gateMut.isPending ||
                    adminPhone.trim().length < 3 ||
                    !/^\d{4}$/.test(adminPin)
                  }
                  className="mt-3 w-full rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
                >
                  {gateMut.isPending
                    ? "စစ်နေပါတယ်…"
                    : `အတည်ပြုပြီး ${TRANSFER_STATUS_LABELS[adminGate.target] ?? adminGate.target} ပြောင်းမယ်`}
                </button>
                <button
                  type="button"
                  onClick={closeAdminGate}
                  disabled={gateMut.isPending}
                  className="mt-2 w-full rounded-lg bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)] disabled:opacity-50"
                >
                  မလုပ်တော့ပါ
                </button>
              </div>
            </div>
          )}

          {viewPhoto && (
            <div
              className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 p-4"
              role="dialog"
              aria-modal="true"
              aria-label={viewPhoto.label}
              onClick={() => setViewPhoto(null)}
            >
              <div className="max-h-full w-full max-w-2xl">
                <img
                  src={viewPhoto.url}
                  alt={viewPhoto.label}
                  className="max-h-[80dvh] w-full rounded-xl object-contain"
                />
                <p className="mt-2 text-center text-sm font-semibold text-white">
                  {viewPhoto.label}
                </p>
                <button
                  type="button"
                  onClick={() => setViewPhoto(null)}
                  className="mx-auto mt-2 block rounded-lg bg-white px-5 py-2 font-bold text-black"
                >
                  ပိတ်မယ်
                </button>
              </div>
            </div>
          )}

          {viewTransfer && (
            <TransferPrintModal
              transfer={viewTransfer}
              onClose={() => setViewTransfer(null)}
            />
          )}
        </section>
      )}
    </div>
  );
}
