import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import {
ADJUSTMENT_REASONS,
adjustmentReasonLabel,
flattenOptions,
fmtDate,
fmtDateTime,
ks,
num,
optionLabel,
stockAtLoc,
todayStr,
type FlatOption,
type StockLocation,
} from "./lib";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import { DateRangeFilter, presetRangeMs, type DateRange } from "./DateRangeFilter";
import { ActionsMenu, DataTable, ExportButtons, Td, Th } from "./DataTable";

const FIELDS = actionFields<typeof Actions>();

const inputCls =
  "w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

function signed(n: number): string {
  if (n > 0) return `+${num(n)}`;
  if (n < 0) return `−${num(-n)}`;
  return "0";
}

function signedKs(n: number): string {
  if (n > 0) return `+${ks(n)}`;
  if (n < 0) return `−${ks(-n)}`;
  return ks(0);
}

// ---------- camera barcode scan (same pattern as Stock Transfer) ----------

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => {
  detect: (source: HTMLVideoElement) => Promise<{ rawValue?: string }[]>;
};

function CameraScanner({
  onCode,
  onClose,
}: {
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
          if (code && onCodeRef.current(code)) return;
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

// ---------- unified product picker (barcode / SKU / name / description) ----------

function matchOptions(flat: FlatOption[], rawQuery: string): FlatOption[] {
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

function AdjustmentPicker({
  flat,
  location,
  onPick,
}: {
  flat: FlatOption[];
  location: StockLocation;
  onPick: (optionId: number) => void;
}) {
  const { label: locLabel } = useLocations();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const results = useMemo(() => matchOptions(flat, query), [flat, query]);
  const showPopup = open && query.trim() !== "";

  function pick(f: FlatOption) {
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
          aria-label="Adjust လုပ်မည့် ပစ္စည်း ရှာရန် — Barcode, SKU, နာမည် သို့မဟုတ် Description"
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
          {results.slice(0, 12).map((f) => (
            <li key={f.option.id}>
              <button
                type="button"
                onClick={() => pick(f)}
                aria-label={`${optionLabel(f)} adjustment ထဲ ထည့်မယ်`}
                className="flex w-full items-start gap-2 px-3 py-2 text-left"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-[var(--text)]">
                    {optionLabel(f)}
                  </span>
                  <span className="block text-xs text-[var(--dim)]">
                    {f.product.brand && <>{f.product.brand} · </>}
                    {f.option.sku && <>SKU {f.option.sku} · </>}
                    {f.option.barcode && <>{f.option.barcode} · </>}
                    {locLabel(location)} မှာ {num(stockAtLoc(f.option, location))} ရှိ
                  </span>
                </span>
                <span className="shrink-0 rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--accent)]">
                  + ထည့်မယ်
                </span>
              </button>
            </li>
          ))}
          {results.length > 12 && (
            <li className="px-3 py-2 text-xs text-[var(--dim)]">
              နောက်ထပ် {num(results.length - 12)} မျိုး ရှိသေးတယ် — စာလုံး ထပ်ရိုက်ပြီး ကျဉ်းရှာပါ
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

// ---------- one adjustment line: product + batch + count ----------

type AdjLine = {
  key: number;
  optionId: number | "";
  batchId: number | "";
  countedQty: number | "";
};

function AdjustmentLineEditor({
  line,
  flat,
  location,
  today,
  usedBatchIds,
  onChange,
  onRemove,
}: {
  line: AdjLine;
  flat: FlatOption[];
  location: StockLocation;
  today: string;
  usedBatchIds: ReadonlySet<number>;
  onChange: (patch: Partial<AdjLine>) => void;
  onRemove: () => void;
}) {
  const { label: locLabel } = useLocations();
  const { viewerAuth, isAdmin } = useAuth();
  const batchesQ = useQuery({
    queryKey: ["adjustmentBatches", line.optionId, location, today, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.getAdjustmentBatches({
        optionId: Number(line.optionId),
        location,
        today,
        viewerAuth,
      }),
    enabled: line.optionId !== "",
  });
  const batches = batchesQ.data?.batches ?? [];
  const selected = flat.find((f) => f.option.id === line.optionId);
  const chosenBatch = batches.find((b) => b.id === line.batchId);
  const diff =
    chosenBatch && line.countedQty !== ""
      ? Number(line.countedQty) - chosenBatch.qtyRemaining
      : null;

  function lotLabel(b: (typeof batches)[number]): string {
    const sameExpiry = batches.filter((x) => x.expiryDate === b.expiryDate).length > 1;
    const received = sameExpiry
      ? ` · ဝယ်ယူ ${fmtDateTime(new Date(b.receivedAt).toISOString())}`
      : "";
    return `${b.expiryDate ? `EXP Date: ${fmtDate(b.expiryDate)}` : "Expiry မရှိ"}${received} · System ${num(b.qtyRemaining)} ခု`;
  }

  return (
    <tr>
      <Td className="min-w-56">
        <span className="block text-sm font-semibold text-[var(--text)]">{selected ? optionLabel(selected) : "ပစ္စည်း"}</span>
        {selected?.option.sku && <span className="block text-xs font-medium text-[var(--dim)]">SKU {selected.option.sku}</span>}
        {selected && (
          <span className="mt-0.5 block text-[13px] text-[var(--dim)]">
            {locLabel(location)} stock စုစုပေါင်း: <span className="font-bold tabular-nums text-[var(--text)]">{num(stockAtLoc(selected.option, location))} ခု</span> (batch ရွေးပြီးမှ အဲ့ batch ရဲ့ System အရေအတွက်နဲ့ တွက်ပါမယ်)
          </span>
        )}
        {line.optionId !== "" && batchesQ.isPending && <span className="block text-[13px] text-[var(--dim)]">Batch တွေ ဖွင့်နေပါတယ်…</span>}
        {line.optionId !== "" && batchesQ.data && batches.length === 0 && (
          <span className="block text-[13px] font-semibold text-[var(--warn)]">{locLabel(location)} မှာ ဒီပစ္စည်းရဲ့ batch မရှိသေးပါ — batch မရှိရင် adjust လုပ်လို့ မရပါ</span>
        )}
        {diff === 0 && <span className="block text-[13px] font-semibold text-[var(--warn)]">System နဲ့ တူညီနေတယ် — adjust လုပ်စရာ မရှိပါ (ဒီလိုင်းကို ဖယ်ပါ)</span>}
      </Td>
      <Td>
        {batches.length > 0 ? (
          <select value={line.batchId === "" ? "" : String(line.batchId)} onChange={(e) => onChange({ batchId: e.target.value === "" ? "" : Number(e.target.value) })} aria-label="Batch / EXP Date ရွေးရန်" className={`w-72 ${inputCls}`}>
            <option value="">— Batch ရွေးပါ —</option>
            {batches.map((b) => { const used = usedBatchIds.has(b.id); return (<option key={b.id} value={b.id} disabled={used}>{lotLabel(b)}{used ? " · ရွေးပြီး" : ""}</option>); })}
          </select>
        ) : "—"}
      </Td>
      <Td numeric>
        <span className="block rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-2 text-right text-sm font-bold tabular-nums text-[var(--text)]">{chosenBatch ? num(chosenBatch.qtyRemaining) : "—"}</span>
      </Td>
      <Td numeric>
        <input {...FIELDS.createStockAdjustment.items.countedQty} type="number" inputMode="numeric" value={line.countedQty} onChange={(e) => { if (e.target.value === "") { onChange({ countedQty: "" }); return; } onChange({ countedQty: Math.max(0, Number(e.target.value)) }); }} aria-label="တကယ် ရေတွက်ရတဲ့ အရေအတွက်" className="w-28 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-right tabular-nums text-[var(--text)]" />
      </Td>
      <Td numeric>
        <span className={`text-base font-extrabold tabular-nums ${diff === null || diff === 0 ? "text-[var(--dim)]" : diff > 0 ? "text-[var(--ok)]" : "text-[var(--danger)]"}`}>{diff === null ? "—" : signed(diff)}</span>
      </Td>
      <Td>
        <button type="button" onClick={onRemove} aria-label="ဒီလိုင်း ဖယ်မယ်" className="shrink-0 rounded-md bg-[var(--danger-bg)] px-2.5 py-2 text-sm font-bold text-[var(--danger)]">✕</button>
      </Td>
    </tr>
  );
}

// ---------- main screen: List + Add ----------

export function AdjustmentScreen() {
  const queryClient = useQueryClient();
  const { stockLocs, label: locLabel } = useLocations();
  const { viewerAuth, isAdmin, can, session } = useAuth();
  const canAdjust = can("stock.adjustment");
  const today = todayStr();

  const [tab, setTab] = useState<"list" | "add">("list");
  const [aRange, setARange] = useState<DateRange>(() => presetRangeMs("thisYear"));
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [notice, setNotice] = useState("");

  const adjustments = useQuery({
    queryKey: ["stockAdjustments", aRange.fromMs, aRange.toMs, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.listStockAdjustments({
        limit: 500,
        fromMs: aRange.fromMs,
        toMs: aRange.toMs,
        viewerAuth,
      }),
  });
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: () => api.getCatalog({}) });
  const flat = useMemo(
    () => flattenOptions(catalog.data?.products ?? []),
    [catalog.data],
  );

  // ----- Add form state -----
  const lineKeyRef = useRef(1);
  const nextLineKey = () => lineKeyRef.current++;
  const [aLocation, setALocation] = useState<StockLocation>("retail");
  const [aReason, setAReason] = useState("");
  const [aNote, setANote] = useState("");
  const [aBy, setABy] = useState(session?.user.name ?? "");
  const [lines, setLines] = useState<AdjLine[]>([]);
  const [pickNote, setPickNote] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  const [aError, setAError] = useState("");

  const usedBatchIds = useMemo(() => {
    const s = new Set<number>();
    for (const l of lines) if (l.batchId !== "") s.add(Number(l.batchId));
    return s;
  }, [lines]);

  function resetForm() {
    setLines([]);
    setAReason("");
    setANote("");
    setPickNote("");
    setScanOpen(false);
    setAError("");
  }

  function addLineForOption(optionId: number) {
    setAError("");
    const f = flat.find((x) => x.option.id === optionId);
    setLines((prev) => [
      ...prev,
      { key: nextLineKey(), optionId, batchId: "", countedQty: "" },
    ]);
    setPickNote(
      `✓ «${f ? optionLabel(f) : "ပစ္စည်း"}» ထည့်ပြီးပြီ — Batch ရွေးပြီး ရေတွက်ရတဲ့ အရေအတွက် ထည့်ပါ`,
    );
  }

  function addByCode(code: string): boolean {
    const q = code.trim().toLowerCase();
    if (!q) return false;
    const f = flat.find(
      (x) => x.option.barcode.toLowerCase() === q || x.option.sku.toLowerCase() === q,
    );
    if (!f) {
      setAError(`Barcode / SKU "${code.trim()}" မတွေ့ပါ`);
      return false;
    }
    addLineForOption(f.option.id);
    setScanOpen(false);
    return true;
  }

  const saveMut = useMutation({
    mutationFn: async () =>
      await api.createStockAdjustment({
        location: aLocation,
        reason: aReason as "count_error" | "damaged" | "expired" | "lost" | "other",
        note: aNote.trim(),
        createdBy: aBy.trim(),
        items: lines
          .filter((l) => l.optionId !== "" && l.batchId !== "" && l.countedQty !== "")
          .map((l) => ({
            optionId: Number(l.optionId),
            batchId: Number(l.batchId),
            countedQty: Number(l.countedQty),
          })),
        viewerAuth,
      }),
    onSuccess: (res) => {
      setNotice(`✓ Adjustment ${res.referenceNo} သိမ်းပြီးပြီ — stock ပြင်ပြီးပါပြီ`);
      resetForm();
      setTab("list");
      queryClient.invalidateQueries();
    },
    onError: (e) => {
      setNotice("");
      setAError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ");
    },
  });

  function submit() {
    if (!canAdjust) {
      setAError("Stock Adjustment လုပ်ခွင့် မရှိပါ — stock.adjustment permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ်");
      return;
    }
    if (!aReason) {
      setAError("အကြောင်းရင်း (Reason) ရွေးပေးပါ — မဖြစ်မနေ လိုပါတယ်");
      return;
    }
    if (aReason === "other" && !aNote.trim()) {
      setAError("«အခြား» ရွေးထားရင် မှတ်ချက် ရေးပေးပါ");
      return;
    }
    const chosen = lines.filter((l) => l.optionId !== "");
    if (chosen.length === 0) {
      setAError("ပစ္စည်း အနည်းဆုံး တစ်ခု ရှာပြီး ထည့်ပါ");
      return;
    }
    const incomplete = chosen.find((l) => l.batchId === "" || l.countedQty === "");
    if (incomplete) {
      const f = flat.find((x) => x.option.id === incomplete.optionId);
      setAError(
        `${f ? optionLabel(f) : "ပစ္စည်း"} — Batch ရွေးပြီး ရေတွက်ရတဲ့ အရေအတွက် ထည့်ပါ`,
      );
      return;
    }
    setAError("");
    setNotice("");
    saveMut.mutate();
  }

  const rows = (adjustments.data?.adjustments ?? []).filter((a) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      a.referenceNo.toLowerCase().includes(q) ||
      a.reasonLabel.toLowerCase().includes(q) ||
      a.items.some(
        (it) =>
          it.productName.toLowerCase().includes(q) ||
          it.optionName.toLowerCase().includes(q),
      )
    );
  });

  // Cost impact is Admin-view only (null from the server for staff),
  // so its column and export field exist only when it arrived.
  const showCost = rows.some((a) => a.totalCostImpact !== null);

  const tabBtnCls = (active: boolean) =>
    `flex-1 rounded-md px-2 py-2 text-sm font-bold ${
      active ? "bg-[var(--accent)] text-[var(--accent-ink)]" : "text-[var(--dim)]"
    }`;

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      <div
        className="mb-3 flex gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
        role="group"
        aria-label="Stock Adjustment အပိုင်း ရွေးရန်"
      >
        <button
          type="button"
          onClick={() => setTab("list")}
          aria-pressed={tab === "list"}
          className={tabBtnCls(tab === "list")}
        >
          List Adjustment
          {adjustments.data && adjustments.data.adjustments.length > 0 && (
            <span className="ml-1.5 tabular-nums opacity-80">
              ({num(adjustments.data.adjustments.length)})
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setTab("add")}
          aria-pressed={tab === "add"}
          className={tabBtnCls(tab === "add")}
        >
          Add Adjustment
        </button>
      </div>

      {notice && tab === "list" && (
        <p className="mb-3 rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">
          {notice}
        </p>
      )}

      {tab === "list" && (
        <>
          <DateRangeFilter
            defaultPreset="thisYear"
            onChange={setARange}
            ariaLabel="Adjustment စာရင်း ရက်စွဲ နဲ့ စစ်ရန် (Date Range)"
          />
          <div className="mt-2.5">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Ref No / ပစ္စည်းနာမည် / အကြောင်းရင်း ရှာပါ…"
              aria-label="Adjustment ရှာရန်"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
          </div>

          {adjustments.isPending && (
            <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
          )}
          {adjustments.data && rows.length === 0 && (
            <p className="py-10 text-center text-[var(--dim)]">
              {search.trim()
                ? `«${search.trim()}» နဲ့ ကိုက်တဲ့ adjustment မတွေ့ပါ`
                : "Adjustment မရှိသေးပါ — stock ရေတွက်ပြီး ကွာခြားတာ ရှိရင် «Add Adjustment» နဲ့ ပြင်ပါ"}
            </p>
          )}
          {rows.length > 0 && (
            <>
              <ExportButtons
                data={{
                  label: "Stock Adjustment",
                  filename: "stock-adjustment",
                  headers: [
                    "Date",
                    "Reference No",
                    "Location",
                    "Reason",
                    "Product",
                    "Expiry",
                    "System Qty",
                    "Counted Qty",
                    "Change",
                    ...(showCost ? ["Cost Impact"] : []),
                    "Created By",
                    "Note",
                  ],
                  rows: rows.flatMap((a) =>
                    a.items.map((it) => [
                      fmtDateTime(a.createdAt),
                      a.referenceNo,
                      locLabel(a.location),
                      adjustmentReasonLabel(a.reason),
                      `${it.productName}${it.optionName ? ` (${it.optionName})` : ""}`,
                      it.expiryDate ? fmtDate(it.expiryDate) : "",
                      it.systemQty,
                      it.countedQty,
                      it.qtyChange,
                      ...(showCost ? [it.costImpact ?? ""] : []),
                      a.createdBy,
                      a.note,
                    ]),
                  ),
                }}
              />
              <DataTable ariaLabel="List Adjustment" minWidth={980}>
                <thead>
                  <tr>
                    <Th>Action</Th>
                    <Th>Date</Th>
                    <Th>Reference No</Th>
                    <Th>Location</Th>
                    <Th>Reason</Th>
                    <Th numeric>Items</Th>
                    <Th numeric>Total Change</Th>
                    {showCost && <Th numeric>Cost Impact</Th>}
                    <Th>Created By</Th>
                    <Th>Note</Th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((a) => {
                    const expanded = expandedId === a.id;
                    return (
                      <Fragment key={a.id}>
                        <tr>
                          <Td>
                            <ActionsMenu
                              ariaLabel={`${a.referenceNo} Actions`}
                              items={[
                                {
                                  label: expanded ? "Close" : "View",
                                  ariaLabel: `${a.referenceNo} အသေးစိတ် ${expanded ? "ပိတ်ရန်" : "ကြည့်ရန်"}`,
                                  onClick: () => setExpandedId(expanded ? null : a.id),
                                },
                              ]}
                            />
                          </Td>
                          <Td className="whitespace-nowrap text-[13px]">
                            {fmtDateTime(a.createdAt)}
                          </Td>
                          <Td className="whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setExpandedId(expanded ? null : a.id)}
                              aria-expanded={expanded}
                              aria-label={`${a.referenceNo} အသေးစိတ် ${expanded ? "ပိတ်ရန်" : "ကြည့်ရန်"}`}
                              className="font-extrabold tabular-nums text-[var(--accent)] underline underline-offset-2"
                            >
                              {a.referenceNo}
                            </button>
                          </Td>
                          <Td className="whitespace-nowrap">{locLabel(a.location)}</Td>
                          <Td>
                            <span className="rounded bg-[var(--warn-bg)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--warn)]">
                              {adjustmentReasonLabel(a.reason)}
                            </span>
                          </Td>
                          <Td numeric>{num(a.items.length)} မျိုး</Td>
                          <Td
                            numeric
                            className={`font-extrabold ${
                              a.totalChange > 0
                                ? "text-[var(--ok)]"
                                : a.totalChange < 0
                                  ? "text-[var(--danger)]"
                                  : "text-[var(--dim)]"
                            }`}
                          >
                            {signed(a.totalChange)} ခု
                          </Td>
                          {showCost && (
                            <Td numeric>
                              {a.totalCostImpact !== null
                                ? signedKs(a.totalCostImpact)
                                : "—"}
                            </Td>
                          )}
                          <Td className="whitespace-nowrap">{a.createdBy || "—"}</Td>
                          <Td className="min-w-36 text-[13px] text-[var(--dim)]">
                            {a.note || "—"}
                          </Td>
                        </tr>
                        {expanded && (
                          <tr>
                            <Td colSpan={showCost ? 10 : 9}>
                              <DataTable
                                ariaLabel={`${a.referenceNo} ပစ္စည်းစာရင်း`}
                                minWidth={640}
                              >
                                <thead>
                                  <tr>
                                    <Th>Product</Th>
                                    <Th>Expiry</Th>
                                    <Th numeric>System</Th>
                                    <Th numeric>Counted</Th>
                                    <Th numeric>Change</Th>
                                    {showCost && <Th numeric>Cost Impact</Th>}
                                  </tr>
                                </thead>
                                <tbody>
                                  {a.items.map((it, i) => (
                                    <tr key={`${it.batchId}-${i}`}>
                                      <Td className="font-semibold">
                                        {it.productName}
                                        {it.optionName && (
                                          <span className="text-[var(--dim)]">
                                            {" "}
                                            ({it.optionName})
                                          </span>
                                        )}
                                      </Td>
                                      <Td className="whitespace-nowrap">
                                        {it.expiryDate
                                          ? `EXP ${fmtDate(it.expiryDate)}`
                                          : "Expiry မရှိ"}
                                      </Td>
                                      <Td numeric>{num(it.systemQty)}</Td>
                                      <Td numeric>{num(it.countedQty)}</Td>
                                      <Td
                                        numeric
                                        className={`font-bold ${
                                          it.qtyChange > 0
                                            ? "text-[var(--ok)]"
                                            : it.qtyChange < 0
                                              ? "text-[var(--danger)]"
                                              : ""
                                        }`}
                                      >
                                        {signed(it.qtyChange)}
                                      </Td>
                                      {showCost && (
                                        <Td numeric>
                                          {it.costImpact !== null
                                            ? signedKs(it.costImpact)
                                            : "—"}
                                        </Td>
                                      )}
                                    </tr>
                                  ))}
                                </tbody>
                              </DataTable>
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

      {tab === "add" && (
        <>
          {!canAdjust ? (
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-center">
              <p className="text-base font-bold text-[var(--text)]">
                🔒 Stock Adjustment လုပ်ခွင့် မရှိပါ
              </p>
              <p className="mx-auto mt-1 max-w-md text-sm text-[var(--dim)]">
                Adjustment က stock ကို တိုက်ရိုက် ပြင်တာမို့ Role ထဲမှာ
                «Stock Adjustment လုပ်ရန်» permission ဖွင့်ထားတဲ့ သူပဲ လုပ်လို့ ရပါတယ်
                (Admin role မှာ အမြဲ ပါပါတယ်)။ Users tab → Roles မှာ ဖွင့်ပေးပါ။
                Adjustment စာရင်းကိုတော့ List မှာ ကြည့်လို့ ရပါတယ်။
              </p>
              <button
                type="button"
                onClick={() => setTab("list")}
                className="mt-3 rounded-md bg-[var(--surface-alt)] px-3 py-2 text-sm font-semibold text-[var(--text)]"
              >
                List ကြည့်မယ်
              </button>
            </div>
          ) : (
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5">
              <p className="text-sm text-[var(--dim)]">
                Stock ရေတွက်ပြီးလို့ System နဲ့ ကွာနေရင် ဒီမှာ ပြင်ပါ — Batch ရွေးရင်
                System အရေအတွက် ပေါ်လာမယ်၊ တကယ် ရေတွက်ရတာကို ထည့်ရုံနဲ့
                ကွာခြားချက် (+/−) အလိုအလျောက် တွက်ပေးပါမယ်။
              </p>

              <div className="mt-3 flex flex-wrap gap-2">
                <label className={`${labelCls} min-w-0 flex-1 basis-40`}>
                  နေရာ (Location)
                  <select
                    value={aLocation}
                    onChange={(e) => {
                      setALocation(e.target.value as StockLocation);
                      // Batches belong to a location — changing it clears
                      // every line's batch pick + count.
                      setLines((prev) =>
                        prev.map((l) => ({ ...l, batchId: "", countedQty: "" })),
                      );
                    }}
                    aria-label="Adjust လုပ်မည့် နေရာ"
                    className={`mt-0.5 ${inputCls}`}
                  >
                    {stockLocs.map((loc) => (
                      <option key={loc.code} value={loc.code}>
                        {locLabel(loc.code)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={`${labelCls} min-w-0 flex-1 basis-40`}>
                  အကြောင်းရင်း (Reason) *
                  <select
                    value={aReason}
                    onChange={(e) => setAReason(e.target.value)}
                    aria-label="Adjustment အကြောင်းရင်း"
                    className={`mt-0.5 ${inputCls}`}
                  >
                    <option value="">— အကြောင်းရင်း ရွေးပါ —</option>
                    {ADJUSTMENT_REASONS.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="mt-2 flex flex-wrap gap-2">
                <label className={`${labelCls} min-w-0 flex-1 basis-52`}>
                  မှတ်ချက်{aReason === "other" ? " *" : ""}
                  <input
                    {...FIELDS.createStockAdjustment.note}
                    value={aNote}
                    onChange={(e) => setANote(e.target.value)}
                    placeholder={
                      aReason === "other"
                        ? "ဘာကြောင့် adjust လုပ်တာလဲ ရေးပါ (မဖြစ်မနေ)"
                        : "လိုရင် ရေးပါ"
                    }
                    aria-label="Adjustment မှတ်ချက်"
                    className={`mt-0.5 ${inputCls}`}
                  />
                </label>
                <label className={`${labelCls} w-40 shrink-0`}>
                  လုပ်သူ (By)
                  <input
                    {...FIELDS.createStockAdjustment.createdBy}
                    value={aBy}
                    onChange={(e) => setABy(e.target.value)}
                    aria-label="Adjustment လုပ်သူ နာမည်"
                    className={`mt-0.5 ${inputCls}`}
                  />
                </label>
              </div>

              <div className="mt-3 flex items-end gap-2">
                <AdjustmentPicker flat={flat} location={aLocation} onPick={addLineForOption} />
                <button
                  type="button"
                  onClick={() => setScanOpen((v) => !v)}
                  aria-expanded={scanOpen}
                  className="shrink-0 rounded-md bg-[var(--surface-alt)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
                >
                  📷 Camera
                </button>
              </div>
              {scanOpen && <CameraScanner onCode={addByCode} onClose={() => setScanOpen(false)} />}
              {pickNote && (
                <p className="mt-1.5 text-[13px] font-medium text-[var(--dim)]">{pickNote}</p>
              )}

              {lines.length > 0 && (
                <DataTable ariaLabel="Adjustment ပစ္စည်းလိုင်းများ" minWidth={920}>
                  <thead><tr><Th>Product</Th><Th>Batch / EXP Date</Th><Th numeric>System qty</Th><Th numeric>ရေတွက်ရတာ (Counted)</Th><Th numeric>ကွာခြားချက်</Th><Th><span className="sr-only">ဖယ်မယ်</span></Th></tr></thead>
                  <tbody>
                  {lines.map((l) => (
                    <AdjustmentLineEditor
                      key={l.key}
                      line={l}
                      flat={flat}
                      location={aLocation}
                      today={today}
                      usedBatchIds={
                        new Set(
                          [...usedBatchIds].filter(
                            (id) => id !== (l.batchId === "" ? -1 : Number(l.batchId)),
                          ),
                        )
                      }
                      onChange={(patch) =>
                        setLines((prev) =>
                          prev.map((x) => (x.key === l.key ? { ...x, ...patch } : x)),
                        )
                      }
                      onRemove={() =>
                        setLines((prev) => prev.filter((x) => x.key !== l.key))
                      }
                    />
                  ))}
                  </tbody>
                </DataTable>
              )}

              {aError && (
                <p
                  role="alert"
                  className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]"
                >
                  {aError}
                </p>
              )}

              <button
                type="button"
                onClick={submit}
                disabled={saveMut.isPending}
                className="mt-3 w-full rounded-xl bg-[var(--accent)] py-3 text-base font-bold text-[var(--accent-ink)] disabled:opacity-50"
              >
                {saveMut.isPending ? "သိမ်းနေပါတယ်…" : "Adjustment သိမ်းမယ်"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
