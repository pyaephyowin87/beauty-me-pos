import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { fmtDate, fmtDateTime, ks, num, todayStr } from "./lib";
import { useAuth } from "./auth";
import { DateRangeFilter, presetRangeMs, type DateRange } from "./DateRangeFilter";
import {
ActionsMenu,
DataTable,
ExportButtons,
Td,
Th,
} from "./DataTable";

// Stationery control (Pyae, 2026-12-02): shop supplies in their OWN
// store, completely separate from selling stock — these items never
// appear in Sell / Products / Stock or any sales report. Five views:
//   ပစ္စည်းစာရင်း — every item, its stock, reorder level + low-stock alert
//   ထုတ်ပေးရန် — issue-out for countable items (who took it + purpose);
//               the batch cost posts to Expense automatically
//   အဝယ် — stationery purchases (buy = stock in, cost per batch)
//   လစဉ် ရေတွက် — monthly count for cheap consumables (count-based
//               adjustment, same pattern as Stock Adjustment)
//   Report — monthly: issued per item / per person, cost consumed,
//               remaining stock
// Lists are tables like the other POS lists (Pyae, 2026-12-09 —
// "အသုံးစရိတ်ရယ် stationery ရယ်ကိုလဲ table ပြောင်းပေး"): search +
// date filter (where the list has dates) + Export CSV/Excel over the
// filtered rows, horizontal scroll on the phone. The add / issue /
// count entry forms stay as they were.

const FIELDS = actionFields<typeof Actions>();

const inputCls =
  "w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

type StnItem = ApiResponse<typeof api, "listStationeryItems">["items"][number];
type View = "items" | "issue" | "purchase" | "count" | "report";

const STN_REASONS: { id: string; label: string }[] = [
  { id: "count_error", label: "ရေတွက်လွဲ (Count error)" },
  { id: "damaged", label: "ပျက်စီး (Damaged)" },
  { id: "expired", label: "သက်တမ်းကုန် (Expired)" },
  { id: "lost", label: "ပျောက် (Lost)" },
  { id: "other", label: "အခြား (Other)" },
];

function signed(n: number): string {
  if (n > 0) return `+${num(n)}`;
  if (n < 0) return `−${num(-n)}`;
  return "0";
}

function TrackBadge({ mode }: { mode: string }) {
  return mode === "issue" ? (
    <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-[11px] font-bold text-[var(--accent-ink)]">
      ထုတ်တိုင်း မှတ်
    </span>
  ) : (
    <span className="rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-[11px] font-bold text-[var(--dim)]">
      လစဉ် ရေတွက်
    </span>
  );
}

export function StationeryScreen() {
  const { viewerAuth } = useAuth();
  const [view, setView] = useState<View>("items");
  const itemsQ = useQuery({
    queryKey: ["stationeryItems", viewerAuth?.phone ?? ""],
    queryFn: () => api.listStationeryItems({ viewerAuth }),
  });
  const items = itemsQ.data?.items ?? [];
  const lowCount = itemsQ.data?.lowStockCount ?? 0;

  const VIEWS: { id: View; label: string }[] = [
    { id: "items", label: "ပစ္စည်းစာရင်း" },
    { id: "issue", label: "ထုတ်ပေးရန်" },
    { id: "purchase", label: "အဝယ်" },
    { id: "count", label: "လစဉ် ရေတွက်" },
    { id: "report", label: "Report" },
  ];

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-24 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 className="text-lg font-bold text-[var(--text)]">
          Stationery — ဆိုင်သုံး ပစ္စည်းများ
        </h1>
        <p className="text-[13px] text-[var(--dim)]">
          အရောင်း ပစ္စည်းတွေနဲ့ လုံးဝ သီးသန့် — Sell မှာ မပေါ်ပါ၊ ရောင်းလို့ မရပါ
        </p>
      </div>

      {lowCount > 0 && (
        <button
          type="button"
          onClick={() => setView("items")}
          className="mt-2 w-full rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-left text-sm font-semibold text-[var(--warn)]"
          aria-label="Stock နည်းနေတဲ့ stationery ပစ္စည်းများ ကြည့်မယ်"
        >
          ⚠ Stock နည်းနေပြီ — ပစ္စည်း {num(lowCount)} မျိုး reorder level ရောက်နေပါတယ်
          (ပြန်ဝယ်ဖို့ စစ်ပါ)
        </button>
      )}

      <div
        className="mt-3 flex flex-wrap gap-1.5"
        role="group"
        aria-label="Stationery အပိုင်းများ"
      >
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            onClick={() => setView(v.id)}
            aria-pressed={view === v.id}
            className={`rounded-full px-3 py-1.5 text-sm font-semibold ${
              view === v.id
                ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                : "bg-[var(--surface-alt)] text-[var(--dim)]"
            }`}
          >
            {v.label}
            {v.id === "items" && lowCount > 0 ? ` (${num(lowCount)})` : ""}
          </button>
        ))}
      </div>

      {itemsQ.isLoading && (
        <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
      )}
      {itemsQ.isError && (
        <p role="alert" className="py-10 text-center font-semibold text-[var(--danger)]">
          ဖွင့်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ
        </p>
      )}
      {itemsQ.data && view === "items" && (
        <ItemsView items={items} data={itemsQ.data} />
      )}
      {itemsQ.data && view === "issue" && (
        <IssueView items={items} canIssue={itemsQ.data.canIssue} />
      )}
      {itemsQ.data && view === "purchase" && (
        <PurchaseView items={items} canPurchase={itemsQ.data.canPurchase} />
      )}
      {itemsQ.data && view === "count" && (
        <CountView items={items} canAdjust={itemsQ.data.canAdjust} />
      )}
      {itemsQ.data && view === "report" && <ReportView />}
    </div>
  );
}

// ---------------- items list + add/edit ----------------

function ItemsView({
  items,
  data,
}: {
  items: StnItem[];
  data: ApiResponse<typeof api, "listStationeryItems">;
}) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [onlyLow, setOnlyLow] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [editing, setEditing] = useState<StnItem | null>(null);
  const [adding, setAdding] = useState(false);

  const categories = useMemo(
    () => [...new Set(items.map((i) => i.category).filter(Boolean))].sort(),
    [items],
  );
  const shown = items.filter((i) => {
    if (category && i.category !== category) return false;
    if (onlyLow && !i.lowStock) return false;
    const q = search.trim().toLowerCase();
    if (q && !`${i.name} ${i.sku}`.toLowerCase().includes(q)) return false;
    return true;
  });

  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="ပစ္စည်း နာမည် / SKU ရှာပါ…"
          aria-label="Stationery ပစ္စည်း ရှာရန်"
          className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm text-[var(--text)]"
        />
        <select
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          aria-label="Category နဲ့ စစ်ရန်"
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          <option value="">Category အားလုံး</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => setOnlyLow((v) => !v)}
          aria-pressed={onlyLow}
          className={`rounded-full px-3 py-1.5 text-sm font-semibold ${
            onlyLow
              ? "bg-[var(--warn)] text-white"
              : "bg-[var(--surface-alt)] text-[var(--dim)]"
          }`}
        >
          နည်းနေတာပဲ
        </button>
        {data.canManage && (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-bold text-[var(--accent-ink)]"
          >
            + ပစ္စည်း အသစ်
          </button>
        )}
      </div>

      {data.totalStockValue !== null && (
        <p className="mt-2 text-[13px] text-[var(--dim)]">
          Stationery stock တန်ဖိုး (ဝယ်ဈေးနဲ့):{" "}
          <span className="font-semibold text-[var(--text)]">
            {ks(data.totalStockValue)}
          </span>{" "}
          · ပစ္စည်း {num(items.length)} မျိုး
        </p>
      )}

      {shown.length === 0 ? (
        <p className="mt-3 px-3 py-8 text-center text-[var(--dim)]">ရှာတာ မတွေ့ပါ</p>
      ) : (
        <>
          <ExportButtons
            data={{
              label: "Stationery Items",
              filename: "stationery-items",
              headers: [
                "Item",
                "SKU",
                "Category",
                "Track Mode",
                "Stock",
                "Unit",
                "Reorder Level",
                "Purchase Price",
                ...(data.canViewCost ? ["Last Cost", "Stock Value"] : []),
                "Status",
              ],
              rows: shown.map((i) => [
                i.name,
                i.sku,
                i.category,
                i.trackMode === "issue" ? "Issue" : "Count",
                i.stock,
                i.unit,
                i.reorderLevel,
                i.purchasePrice,
                ...(data.canViewCost ? [i.lastCost ?? "", i.stockValue ?? ""] : []),
                i.active ? "Active" : "Inactive",
              ]),
            }}
          />
          <DataTable ariaLabel="Stationery ပစ္စည်းစာရင်း" minWidth={920}>
            <thead>
              <tr>
                <Th>Action</Th>
                <Th>Item</Th>
                <Th>SKU</Th>
                <Th>Category</Th>
                <Th numeric>Stock</Th>
                <Th numeric>Reorder</Th>
                <Th>Track</Th>
                <Th numeric>ဝယ်ဈေး</Th>
                {data.canViewCost && <Th numeric>Stock Value</Th>}
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => {
                const expanded = expandedId === i.id;
                return (
                  <Fragment key={i.id}>
                    <tr>
                      <Td>
                        <ActionsMenu
                          ariaLabel={`${i.name} Actions`}
                          items={[
                            {
                              label: expanded ? "Close" : "View",
                              ariaLabel: `${i.name} အသေးစိတ် ${expanded ? "ပိတ်ရန်" : "ကြည့်ရန်"}`,
                              onClick: () => setExpandedId(expanded ? null : i.id),
                            },
                            data.canManage && {
                              label: "✎ ပြင်မယ်",
                              ariaLabel: `${i.name} ပြင်မယ်`,
                              accent: true,
                              onClick: () => setEditing(i),
                            },
                          ]}
                        />
                      </Td>
                      <Td className="min-w-48">
                        <span className="flex items-center gap-2">
                          {i.imageUrl && (
                            <img
                              src={i.imageUrl}
                              alt={`${i.name} ဘောင်ချာ ပုံ`}
                              className="h-9 w-9 shrink-0 rounded-md border border-[var(--border)] object-cover"
                            />
                          )}
                          <span className="font-bold">
                            {i.name}
                            {!i.active && (
                              <span className="ml-2 rounded bg-[var(--danger-bg)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--danger)]">
                                ပိတ်ထားတယ်
                              </span>
                            )}
                          </span>
                        </span>
                      </Td>
                      <Td className="whitespace-nowrap">{i.sku}</Td>
                      <Td className="whitespace-nowrap">{i.category}</Td>
                      <Td
                        numeric
                        className={`font-extrabold ${i.lowStock ? "text-[var(--warn)]" : ""}`}
                      >
                        {num(i.stock)} {i.unit}
                        {i.lowStock && <span className="block text-[11px] font-bold">⚠ နည်းနေပြီ</span>}
                      </Td>
                      <Td numeric>{num(i.reorderLevel)}</Td>
                      <Td>
                        <TrackBadge mode={i.trackMode} />
                      </Td>
                      <Td numeric>
                        {i.purchasePrice > 0 ? ks(i.purchasePrice) : "—"}
                      </Td>
                      {data.canViewCost && (
                        <Td numeric>
                          {i.stockValue !== null ? ks(i.stockValue) : "—"}
                        </Td>
                      )}
                    </tr>
                    {expanded && (
                      <tr>
                        <Td colSpan={data.canViewCost ? 9 : 8}>
                          <div className="rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-[13px] text-[var(--dim)]">
                            {i.stockValue !== null && (
                              <p>
                                Stock တန်ဖိုး:{" "}
                                <span className="font-semibold text-[var(--text)]">{ks(i.stockValue)}</span>
                                {i.lastCost !== null && i.lastCost > 0
                                  ? ` · နောက်ဆုံး ဝယ်ဈေး ${ks(i.lastCost)}`
                                  : " · ဝယ်ဈေး မှတ်တမ်း မရှိသေး (opening stock)"}
                              </p>
                            )}
                            <p className="mt-0.5">
                              သတ်မှတ် ဝယ်ဈေး:{" "}
                              <span className="font-semibold text-[var(--text)]">
                                {i.purchasePrice > 0 ? ks(i.purchasePrice) : "မထည့်ရသေး"}
                              </span>
                              {i.purchasePrice <= 0 &&
                                " — «ပြင်မယ်» မှာ ထည့်ပေးရင် opening stock ထုတ်တာတွေလည်း ဒီဈေးနဲ့ Expense ဝင်ပါမယ်"}
                            </p>
                            {i.imageUrl && (
                              <img
                                src={i.imageUrl}
                                alt={`${i.name} ဘောင်ချာ ပုံ`}
                                className="mt-2 max-h-56 w-full rounded-lg border border-[var(--border)] object-contain"
                              />
                            )}
                            <p className="mt-0.5">
                              {i.trackMode === "issue"
                                ? "ထုတ်ပေးတိုင်း မှတ်တမ်း တင်ရမယ် — «ထုတ်ပေးရန်» မှာ ထုတ်ပါ။ ထုတ်တဲ့ ဝယ်ဈေးက Expense ထဲ အလိုအလျောက် ဝင်မယ်။"
                                : "ဈေးပေါ ပစ္စည်း — ထုတ်တိုင်း မှတ်စရာ မလို၊ «လစဉ် ရေတွက်» မှာ ရေတွက်ပြီး adjust လုပ်ပါ။"}
                            </p>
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

      {(adding || editing) && (
        <ItemForm
          item={editing}
          categories={data.categories}
          onClose={() => {
            setAdding(false);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function ItemForm({
  item,
  categories,
  onClose,
}: {
  item: StnItem | null;
  categories: string[];
  onClose: () => void;
}) {
  const { viewerAuth } = useAuth();
  const qc = useQueryClient();
  const [name, setName] = useState(item?.name ?? "");
  const [category, setCategory] = useState(item?.category ?? categories[0] ?? "Packaging");
  const [customCategory, setCustomCategory] = useState("");
  const [unit, setUnit] = useState(item?.unit ?? "Pcs");
  const [reorder, setReorder] = useState(String(item?.reorderLevel ?? 10));
  const [price, setPrice] = useState(
    item && item.purchasePrice > 0 ? String(item.purchasePrice) : "",
  );
  const [trackMode, setTrackMode] = useState<"issue" | "count">(item?.trackMode === "issue" ? "issue" : "count");
  const [active, setActive] = useState(item?.active ?? true);
  const [error, setError] = useState("");

  // Voucher / receipt photo (same pattern as the Expense photo):
  // picked locally first, uploaded right after the item save returns
  // its id (new items need the id first). The camera input carries
  // capture="environment" so the rear camera opens and the snapped
  // photo attaches immediately; the gallery input is a plain pick.
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<{
    dataBase64: string;
    mimeType: string;
    previewUrl: string;
  } | null>(null);
  const [imageCleared, setImageCleared] = useState(false);
  const shownImageUrl = picked
    ? picked.previewUrl
    : imageCleared
      ? null
      : (item?.imageUrl ?? null);

  useEffect(() => {
    return () => {
      if (picked) URL.revokeObjectURL(picked.previewUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function onPickFile(file: File | undefined) {
    if (!file) return;
    if (file.type !== "image/jpeg" && file.type !== "image/png") {
      setError("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError("ပုံက 5MB ထက် ကြီးနေပါတယ် — ပိုသေးတဲ့ ပုံ ရွေးပါ");
      return;
    }
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      if (picked) URL.revokeObjectURL(picked.previewUrl);
      setPicked({ dataBase64, mimeType, previewUrl: URL.createObjectURL(file) });
      setImageCleared(false);
      setError("");
    } catch {
      setError("ပုံကို ဖတ်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ");
    }
  }

  function removeImage() {
    if (picked) URL.revokeObjectURL(picked.previewUrl);
    setPicked(null);
    setImageCleared(true);
  }

  const save = useMutation({
    mutationFn: async () => {
      const saved = await api.saveStationeryItem({
        id: item?.id,
        name: name.trim(),
        category: (category === "__new__" ? customCategory.trim() : category) || "Other",
        unit: unit.trim() || "Pcs",
        reorderLevel: Math.max(0, parseInt(reorder, 10) || 0),
        // Blank on an edit keeps the stored price (server-side); on a
        // new item blank means 0 (not filled in yet).
        purchasePrice:
          price.trim() === ""
            ? item
              ? undefined
              : 0
            : Math.max(0, parseInt(price, 10) || 0),
        trackMode,
        active,
        viewerAuth,
      });
      if (picked) {
        await api.setStationeryItemImage({
          itemId: saved.itemId,
          image: { dataBase64: picked.dataBase64, mimeType: picked.mimeType },
          viewerAuth,
        });
      } else if (imageCleared && item) {
        await api.setStationeryItemImage({ itemId: item.id, viewerAuth });
      }
      return saved;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["stationeryItems"] });
      onClose();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  const submit = () => {
    if (!name.trim()) {
      setError("ပစ္စည်း နာမည် ထည့်ပါ");
      return;
    }
    if (category === "__new__" && !customCategory.trim()) {
      setError("Category နာမည် အသစ် ထည့်ပါ");
      return;
    }
    setError("");
    save.mutate();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 px-3 pb-20 sm:items-center sm:pb-3">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--surface)] shadow-xl sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <h2 className="text-base font-bold text-[var(--text)]">
            {item ? `ပြင်မယ် — ${item.sku}` : "Stationery ပစ္စည်း အသစ်"}
          </h2>
          <div className="mt-3 space-y-3">
            <label className="block">
              <span className={labelCls}>ပစ္စည်း နာမည်</span>
              <input {...FIELDS.saveStationeryItem.name} value={name} onChange={(e) => setName(e.target.value)} className={inputCls} />
            </label>
            <label className="block">
              <span className={labelCls}>Category</span>
              <select
                {...FIELDS.saveStationeryItem.category}
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                aria-label="Stationery category"
                className={inputCls}
              >
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
                {item && !categories.includes(item.category) && (
                  <option value={item.category}>{item.category}</option>
                )}
                <option value="__new__">＋ Category အသစ်…</option>
              </select>
            </label>
            {category === "__new__" && (
              <label className="block">
                <span className={labelCls}>Category နာမည် အသစ်</span>
                <input {...FIELDS.saveStationeryItem.category} value={customCategory} onChange={(e) => setCustomCategory(e.target.value)} className={inputCls} />
              </label>
            )}
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className={labelCls}>Unit</span>
                <input {...FIELDS.saveStationeryItem.unit} value={unit} onChange={(e) => setUnit(e.target.value)} className={inputCls} />
              </label>
              <label className="block">
                <span className={labelCls}>Reorder level (ဒီအောက် နည်းရင် သတိပေး)</span>
                <input
                  {...FIELDS.saveStationeryItem.reorderLevel}
                  type="number"
                  inputMode="numeric"
                  value={reorder}
                  onChange={(e) => setReorder(e.target.value)}
                  className={inputCls}
                />
              </label>
            </div>
            <label className="block">
              <span className={labelCls}>ဝယ်ဈေး (၁ ခု Ks)</span>
              <input
                {...FIELDS.saveStationeryItem.purchasePrice}
                type="number"
                inputMode="numeric"
                value={price}
                onChange={(e) => setPrice(e.target.value.replace(/[^\d]/g, ""))}
                placeholder="0"
                className={inputCls}
              />
              <span className="mt-1 block text-xs font-normal text-[var(--dim)]">
                ထုတ်ပေးတဲ့ အခါ ဒီဈေးနဲ့ Expense ဝင်ပါမယ်။ Opening stock တွေအတွက်
                ဒီမှာ ဖြည့်ပေးရင် အရင် stock တွေပါ ဒီဈေး သက်ရောက်ပါမယ်။
              </span>
            </label>
            <fieldset>
              <legend className={labelCls}>ထိန်းချုပ်ပုံ</legend>
              <div className="mt-1 flex gap-1.5" role="group" aria-label="ထိန်းချုပ်ပုံ ရွေးရန်">
                <button
                  type="button"
                  onClick={() => setTrackMode("issue")}
                  aria-pressed={trackMode === "issue"}
                  className={`flex-1 rounded-lg px-2 py-2 text-sm font-semibold ${trackMode === "issue" ? "bg-[var(--accent)] text-[var(--accent-ink)]" : "bg-[var(--surface-alt)] text-[var(--dim)]"}`}
                >
                  ထုတ်တိုင်း မှတ် (Issue)
                </button>
                <button
                  type="button"
                  onClick={() => setTrackMode("count")}
                  aria-pressed={trackMode === "count"}
                  className={`flex-1 rounded-lg px-2 py-2 text-sm font-semibold ${trackMode === "count" ? "bg-[var(--accent)] text-[var(--accent-ink)]" : "bg-[var(--surface-alt)] text-[var(--dim)]"}`}
                >
                  လစဉ် ရေတွက် (Count)
                </button>
              </div>
              <p className="mt-1 text-xs text-[var(--dim)]">
                Issue = uniform / ကတ် / ဗူး / roll / အိတ် လို ရေတွက်လို့ရတဲ့ ပစ္စည်း။ Count = ဘောပင် / တိပ် / A4 လို ဈေးပေါ ပစ္စည်း။
              </p>
            </fieldset>
            {/* Voucher / receipt photo — camera capture or gallery pick. */}
            <div>
              <span className={labelCls}>ဘောင်ချာ / Voucher ပုံ</span>
              <input
                ref={cameraRef}
                type="file"
                accept="image/jpeg,image/png"
                capture="environment"
                className="hidden"
                aria-label="Camera နဲ့ ဘောင်ချာ ပုံ ရိုက်မယ်"
                onChange={(e) => {
                  void onPickFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <input
                ref={galleryRef}
                type="file"
                accept="image/jpeg,image/png"
                className="hidden"
                aria-label="Gallery က ဘောင်ချာ ပုံ ရွေးမယ်"
                onChange={(e) => {
                  void onPickFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              {shownImageUrl ? (
                <div className="mt-1.5">
                  <img
                    src={shownImageUrl}
                    alt="Stationery ဘောင်ချာ ပုံ"
                    className="max-h-56 w-full rounded-xl border border-[var(--border)] object-contain"
                  />
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => cameraRef.current?.click()}
                      className="rounded-md bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
                    >
                      Camera နဲ့ ပြန်ရိုက်မယ်
                    </button>
                    <button
                      type="button"
                      onClick={() => galleryRef.current?.click()}
                      className="rounded-md bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
                    >
                      ပြောင်းမယ်
                    </button>
                    <button
                      type="button"
                      onClick={removeImage}
                      className="rounded-md px-3.5 py-2 text-sm font-bold text-[var(--danger)]"
                    >
                      ဖယ်မယ်
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-1.5 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => cameraRef.current?.click()}
                    className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-5 text-[var(--dim)]"
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                      <circle cx="12" cy="13" r="3" />
                    </svg>
                    <span className="text-sm font-semibold">Camera နဲ့ ရိုက်မယ်</span>
                    <span className="text-xs">ဘောင်ချာကို တန်းရိုက်ပြီး တွဲမယ်</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => galleryRef.current?.click()}
                    className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-5 text-[var(--dim)]"
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <circle cx="9" cy="9" r="2" />
                      <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
                    </svg>
                    <span className="text-sm font-semibold">Gallery က ရွေးမယ်</span>
                    <span className="text-xs">ရိုက်ပြီးသား ပုံ ရွေးမယ်</span>
                  </button>
                </div>
              )}
            </div>
            {item && (
              <label className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]">
                <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} className="h-5 w-5" />
                ဖွင့်ထားတယ် (ပိတ်ရင် ထုတ်/ဝယ် လို့ မရ)
              </label>
            )}
            {error && (
              <p role="alert" className="text-sm font-semibold text-[var(--danger)]">{error}</p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 gap-2 border-t border-[var(--border)] p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button type="button" onClick={onClose} className="flex-1 rounded-lg bg-[var(--surface-alt)] py-2.5 font-semibold text-[var(--text)]">
            မလုပ်တော့ပါ
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={save.isPending}
            className="flex-1 rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {save.isPending ? "သိမ်းနေပါတယ်…" : "သိမ်းမယ်"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------- issue out ----------------

function IssueView({ items, canIssue }: { items: StnItem[]; canIssue: boolean }) {
  const { viewerAuth, session } = useAuth();
  const qc = useQueryClient();
  const [range, setRange] = useState<DateRange>(() => presetRangeMs("thisMonth"));
  const [query, setQuery] = useState("");
  const [listSearch, setListSearch] = useState("");
  const [picked, setPicked] = useState<StnItem | null>(null);
  const [qty, setQty] = useState("1");
  const [takenBy, setTakenBy] = useState(session?.user.name ?? "");
  const [purpose, setPurpose] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const active = items.filter((i) => i.active);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return active
      .filter((i) => `${i.name} ${i.sku}`.toLowerCase().includes(q))
      .slice(0, 8);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, items]);

  const issuesQ = useQuery({
    queryKey: ["stationeryIssues", range.fromMs, range.toMs],
    queryFn: () =>
      api.listStationeryIssues({ fromMs: range.fromMs, toMs: range.toMs, limit: 500 }),
  });

  const issueRows = (issuesQ.data?.issues ?? []).filter((r) => {
    const q = listSearch.trim().toLowerCase();
    if (!q) return true;
    return `${r.referenceNo} ${r.name} ${r.sku} ${r.takenBy} ${r.purpose}`
      .toLowerCase()
      .includes(q);
  });

  const issue = useMutation({
    mutationFn: async () => {
      if (!picked) throw new Error("ပစ္စည်း အရင် ရွေးပါ");
      return await api.issueStationeryItem({
        itemId: picked.id,
        qty: parseInt(qty, 10) || 0,
        takenBy: takenBy.trim(),
        purpose: purpose.trim(),
        createdBy: session?.user.name ?? "",
        today: todayStr(),
        viewerAuth,
      });
    },
    onSuccess: (r) => {
      setNotice(
        `✓ ${r.referenceNo} — ထုတ်ပေးပြီးပါပြီ။ ကျန် stock ${num(r.remainingStock)} ခု` +
          (r.expensePosted
            ? ` · ကုန်ကျစရိတ် ${ks(r.costTotal)} ကို Expense (Stationery) ထဲ ထည့်ပြီးပါပြီ`
            : " · ဝယ်ဈေး မှတ်တမ်း မရှိတဲ့ opening stock မို့ Expense မထည့်ပါ"),
      );
      setError("");
      setPicked(null);
      setQuery("");
      setQty("1");
      setPurpose("");
      void qc.invalidateQueries({ queryKey: ["stationeryItems"] });
      void qc.invalidateQueries({ queryKey: ["stationeryIssues"] });
      void qc.invalidateQueries({ queryKey: ["stationeryReport"] });
    },
    onError: (e) => {
      setNotice("");
      setError(e instanceof Error ? e.message : "ထုတ်ပေးလို့ မရပါ");
    },
  });

  const submit = () => {
    if (!picked) {
      setError("ထုတ်ပေးမယ့် ပစ္စည်း အရင် ရွေးပါ");
      return;
    }
    if (!takenBy.trim()) {
      setError("ယူသွားတဲ့သူ နာမည် ထည့်ပါ — ဘယ်သူ ယူသွားတယ် ဆိုတာ မှတ်တမ်း ရှိရပါမယ်");
      return;
    }
    const q = parseInt(qty, 10) || 0;
    if (q <= 0) {
      setError("အရေအတွက် ထည့်ပါ");
      return;
    }
    if (q > picked.stock) {
      setError(`${picked.name} — stock ${num(picked.stock)} ခုပဲ ကျန်ပါတယ်`);
      return;
    }
    setError("");
    issue.mutate();
  };

  return (
    <div className="mt-3">
      {!canIssue ? (
        <p className="rounded-lg bg-[var(--surface-alt)] px-3 py-3 text-sm font-semibold text-[var(--dim)]">
          🔒 Stationery ထုတ်ပေးခွင့် မရှိပါ — Roles မှာ stationery.issue permission
          ဖွင့်ထားတဲ့ login နဲ့ ဝင်ပါ (Admin မှာ အမြဲ ပါတယ်)။ အောက်မှာ မှတ်တမ်းတော့
          ကြည့်လို့ ရပါတယ်။
        </p>
      ) : (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <h2 className="text-sm font-bold text-[var(--text)]">ပစ္စည်း ထုတ်ပေးမယ်</h2>
          <div className="relative mt-2">
            <input
              value={picked ? `${picked.name} (${picked.sku})` : query}
              onChange={(e) => {
                setPicked(null);
                setQuery(e.target.value);
              }}
              placeholder="ပစ္စည်း နာမည် / SKU ရှာပြီး ရွေးပါ…"
              aria-label="ထုတ်ပေးမယ့် stationery ပစ္စည်း ရှာရန်"
              className={inputCls}
            />
            {!picked && query.trim() !== "" && (
              <div className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg">
                {matches.length === 0 && (
                  <p className="px-3 py-2 text-sm text-[var(--dim)]">ရှာတာ မတွေ့ပါ</p>
                )}
                {matches.map((i) => (
                  <button
                    key={i.id}
                    type="button"
                    onClick={() => setPicked(i)}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[var(--surface-alt)]"
                    aria-label={`${i.name} ရွေးမယ်`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold text-[var(--text)]">{i.name}</span>
                      <span className="block text-xs text-[var(--dim)]">{i.sku} · {i.category}</span>
                    </span>
                    <TrackBadge mode={i.trackMode} />
                    <span className="text-sm font-bold tabular-nums text-[var(--text)]">
                      {num(i.stock)} ကျန်
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {picked && (
            <p className="mt-1.5 text-[13px] text-[var(--dim)]">
              ✓ {picked.name} — stock <span className="font-bold text-[var(--text)]">{num(picked.stock)} {picked.unit}</span> ကျန်ပါတယ်
              {picked.trackMode === "count" &&
                " · ဒါက လစဉ် ရေတွက် ပစ္စည်းပါ — ထုတ်တိုင်း မှတ်စရာ မလိုပေမယ့် မှတ်ချင်ရင် မှတ်လို့ ရပါတယ်"}
            </p>
          )}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <label className="block">
              <span className={labelCls}>အရေအတွက်</span>
              <input
                {...FIELDS.issueStationeryItem.qty}
                type="number"
                inputMode="numeric"
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                className={inputCls}
              />
            </label>
            <label className="block">
              <span className={labelCls}>ယူသွားတဲ့သူ (ဝန်ထမ်း နာမည်) *</span>
              <input
                {...FIELDS.issueStationeryItem.takenBy}
                value={takenBy}
                onChange={(e) => setTakenBy(e.target.value)}
                placeholder="ဥပမာ Charlotte"
                className={inputCls}
              />
            </label>
          </div>
          <label className="mt-2 block">
            <span className={labelCls}>ဘာအတွက် လဲ (မထည့်လည်း ရတယ်)</span>
            <input
              {...FIELDS.issueStationeryItem.purpose}
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="ဥပမာ Retail counter မှာ သုံးဖို့"
              className={inputCls}
            />
          </label>
          {error && (
            <p role="alert" className="mt-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
          )}
          {notice && (
            <p role="status" className="mt-2 rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">{notice}</p>
          )}
          <button
            type="button"
            onClick={submit}
            disabled={issue.isPending}
            className="mt-3 w-full rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {issue.isPending ? "ထုတ်ပေးနေပါတယ်…" : "ထုတ်ပေးမယ်"}
          </button>
        </div>
      )}

      <div className="mt-4">
        <DateRangeFilter defaultPreset="thisMonth" onChange={setRange} ariaLabel="Issue မှတ်တမ်း ရက်စွဲ ရွေးရန်" />
        <input
          value={listSearch}
          onChange={(e) => setListSearch(e.target.value)}
          placeholder="Ref No / ပစ္စည်း / ယူသူ ရှာပါ…"
          aria-label="Stationery issue မှတ်တမ်း ရှာရန်"
          className={`${inputCls} mt-2`}
        />
        {issuesQ.isLoading && <p className="py-6 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
        {issuesQ.data && issueRows.length === 0 && (
          <p className="py-6 text-center text-[var(--dim)]">
            {listSearch.trim()
              ? `«${listSearch.trim()}» နဲ့ ကိုက်တာ မတွေ့ပါ`
              : "ဒီကာလမှာ ထုတ်ပေးထားတာ မရှိသေးပါ"}
          </p>
        )}
        {issueRows.length > 0 && (
          <>
            <p className="mt-2 text-[13px] text-[var(--dim)]">
              ထုတ်ပေးတာ {num(issueRows.length)} ကြိမ် · ပစ္စည်း{" "}
              {num(issueRows.reduce((sum, r) => sum + r.qty, 0))} ခု · ကုန်ကျစရိတ်{" "}
              <span className="font-semibold text-[var(--text)]">
                {ks(issueRows.reduce((sum, r) => sum + r.costTotal, 0))}
              </span>
            </p>
            <ExportButtons
              data={{
                label: "Stationery Issues",
                filename: "stationery-issues",
                headers: [
                  "Date",
                  "Reference No",
                  "Item",
                  "SKU",
                  "Qty",
                  "Cost",
                  "Taken By",
                  "Purpose",
                  "Expense Posted",
                  "Created By",
                ],
                rows: issueRows.map((r) => [
                  fmtDateTime(r.createdAt),
                  r.referenceNo,
                  r.name,
                  r.sku,
                  r.qty,
                  r.costTotal,
                  r.takenBy,
                  r.purpose,
                  r.expensePosted ? "Yes" : "No",
                  r.createdBy,
                ]),
              }}
            />
            <DataTable ariaLabel="Stationery ထုတ်ပေးမှု မှတ်တမ်း" minWidth={980}>
              <thead>
                <tr>
                  <Th>Date</Th>
                  <Th>Reference No</Th>
                  <Th>Item</Th>
                  <Th>SKU</Th>
                  <Th numeric>Qty</Th>
                  <Th numeric>Cost</Th>
                  <Th>ယူသူ</Th>
                  <Th>Purpose</Th>
                  <Th>Expense</Th>
                </tr>
              </thead>
              <tbody>
                {issueRows.map((r) => (
                  <tr key={r.id}>
                    <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(r.createdAt)}</Td>
                    <Td className="whitespace-nowrap font-bold">{r.referenceNo}</Td>
                    <Td className="min-w-44 font-bold">{r.name}</Td>
                    <Td className="whitespace-nowrap">{r.sku}</Td>
                    <Td numeric className="font-bold">{num(r.qty)} ခု</Td>
                    <Td numeric>{ks(r.costTotal)}</Td>
                    <Td className="whitespace-nowrap font-semibold">{r.takenBy}</Td>
                    <Td className="min-w-36 text-[13px] text-[var(--dim)]">{r.purpose || "—"}</Td>
                    <Td className="whitespace-nowrap text-[13px]">
                      {r.expensePosted ? "ဝင်ပြီး" : "မဝင် (opening)"}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------- stationery purchases ----------------

type PurchaseLine = { item: StnItem; qty: string; cost: string };

function PurchaseView({ items, canPurchase }: { items: StnItem[]; canPurchase: boolean }) {
  const { viewerAuth, session } = useAuth();
  const qc = useQueryClient();
  const [mode, setMode] = useState<"list" | "add">("list");
  const [supplier, setSupplier] = useState("");
  const [note, setNote] = useState("");
  const [query, setQuery] = useState("");
  const [lines, setLines] = useState<PurchaseLine[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [range, setRange] = useState<DateRange>(() => presetRangeMs("thisYear"));
  const [listSearch, setListSearch] = useState("");

  const purchasesQ = useQuery({
    queryKey: ["stationeryPurchases", viewerAuth?.phone ?? ""],
    queryFn: () => api.listStationeryPurchases({ limit: 500, viewerAuth }),
  });
  const purchaseRows = (purchasesQ.data?.purchases ?? []).filter((pur) => {
    const at = new Date(pur.createdAt).getTime();
    if (at < range.fromMs || at > range.toMs) return false;
    const q = listSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      `${pur.supplier} ${pur.note} ${pur.createdBy}`.toLowerCase().includes(q) ||
      pur.items.some((l) => `${l.name} ${l.sku}`.toLowerCase().includes(q))
    );
  });

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return items
      .filter((i) => i.active && `${i.name} ${i.sku}`.toLowerCase().includes(q))
      .slice(0, 8);
  }, [query, items]);

  const total = lines.reduce(
    (s, l) => s + (parseInt(l.qty, 10) || 0) * (parseInt(l.cost, 10) || 0),
    0,
  );

  // Purchase voucher / receipt photos (Pyae, 2026-12-10 — exactly the
  // main Purchase invoice-photo pattern: up to THREE, a receipt is
  // sometimes 2–3 pages): picked locally first, uploaded right after
  // createStationeryPurchase returns the new purchase id. The camera
  // input carries capture="environment" so the rear camera opens and
  // the snapped photo attaches immediately (one page per snap); the
  // gallery input can pick several pages at once. A new pick is
  // ADDED — it never replaces a photo already attached.
  const photoCameraRef = useRef<HTMLInputElement>(null);
  const photoGalleryRef = useRef<HTMLInputElement>(null);
  const [pickedPhotos, setPickedPhotos] = useState<
    { dataBase64: string; mimeType: string; previewUrl: string }[]
  >([]);
  const photoCount = pickedPhotos.length;

  async function onPickPurchasePhotos(files: FileList | null) {
    if (!files || files.length === 0) return;
    const room = 3 - photoCount;
    if (room <= 0) {
      setError("ဘောင်ချာ ပုံ ၃ ပုံအထိပဲ တွဲလို့ရပါတယ် — အသစ် ထည့်ချင်ရင် ရှိပြီးသား ပုံတစ်ပုံ အရင် ဖယ်ပါ");
      return;
    }
    const chosen = Array.from(files).slice(0, room);
    for (const file of chosen) {
      if (file.type !== "image/jpeg" && file.type !== "image/png") {
        setError("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
        return;
      }
      if (file.size > 5 * 1024 * 1024) {
        setError("ပုံက 5MB ထက် ကြီးနေပါတယ် — ပိုသေးတဲ့ ပုံ ရွေးပါ");
        return;
      }
    }
    try {
      const picked = await Promise.all(
        chosen.map(async (file) => {
          const { dataBase64, mimeType } = await fileToBase64(file);
          return { dataBase64, mimeType, previewUrl: URL.createObjectURL(file) };
        }),
      );
      setPickedPhotos((prev) => [...prev, ...picked].slice(0, 3));
      setError(
        files.length > room
          ? "ဘောင်ချာ ပုံ ၃ ပုံအထိပဲ တွဲလို့ရပါတယ် — ပိုတဲ့ ပုံ မထည့်လိုက်ပါ"
          : "",
      );
    } catch {
      setError("ပုံကို ဖတ်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ");
    }
  }

  function removePickedPhoto(index: number) {
    setPickedPhotos((prev) => {
      const target = prev[index];
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
  }

  function clearPickedPhotos() {
    for (const ph of pickedPhotos) URL.revokeObjectURL(ph.previewUrl);
    setPickedPhotos([]);
  }

  const save = useMutation({
    mutationFn: async () => {
      const res = await api.createStationeryPurchase({
        supplier: supplier.trim(),
        note: note.trim(),
        createdBy: session?.user.name ?? "",
        items: lines.map((l) => ({
          itemId: l.item.id,
          qty: parseInt(l.qty, 10) || 0,
          costPrice: parseInt(l.cost, 10) || 0,
        })),
        viewerAuth,
      });
      // Attach the picked voucher photos (up to three) to the
      // just-created purchase — each appends into the next empty
      // slot server-side. The purchase itself is already saved, so a
      // photo failure must NOT fail the whole save (retrying would
      // duplicate the purchase + stock): count the failures and
      // report them separately; the photos can be re-attached from
      // the List Purchase detail.
      let photoFailed = 0;
      for (const ph of pickedPhotos) {
        try {
          await api.setStationeryPurchaseImage({
            purchaseId: res.purchaseId,
            image: { dataBase64: ph.dataBase64, mimeType: ph.mimeType },
            viewerAuth,
          });
        } catch {
          photoFailed += 1;
        }
      }
      return { ...res, photoFailed };
    },
    onSuccess: (r) => {
      setNotice(
        `✓ Stationery အဝယ် သိမ်းပြီးပါပြီ — စုစုပေါင်း ${ks(r.totalCost)} (stock ထဲ ဝင်သွားပါပြီ၊ Expense မဟုတ်ပါ)` +
          (r.photoFailed > 0
            ? ` ⚠ ဘောင်ချာ ပုံ ${num(r.photoFailed)} ပုံ တင်လို့ မရပါ — List Purchase မှာ ဒီအဝယ်ကို ဖွင့်ပြီး ပုံ ပြန်တွဲပါ (အဝယ် ထပ်မသွင်းပါနဲ့)`
            : ""),
      );
      setError("");
      setLines([]);
      setSupplier("");
      setNote("");
      clearPickedPhotos();
      setMode("list");
      void qc.invalidateQueries({ queryKey: ["stationeryItems"] });
      void qc.invalidateQueries({ queryKey: ["stationeryPurchases"] });
      void qc.invalidateQueries({ queryKey: ["stationeryReport"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  const submit = () => {
    if (lines.length === 0) {
      setError("ဝယ်မယ့် ပစ္စည်း အရင် ထည့်ပါ");
      return;
    }
    for (const l of lines) {
      if ((parseInt(l.qty, 10) || 0) <= 0) {
        setError(`${l.item.name} — အရေအတွက် ထည့်ပါ`);
        return;
      }
    }
    setError("");
    save.mutate();
  };

  return (
    <div className="mt-3">
      <div className="flex gap-1.5" role="group" aria-label="Stationery အဝယ် အပိုင်းများ">
        {(
          [
            ["list", "List Purchase"],
            ["add", "Add Purchase"],
          ] as ["list" | "add", string][]
        ).map(([m, label]) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            aria-pressed={mode === m}
            className={`rounded-full px-3 py-1.5 text-sm font-semibold ${mode === m ? "bg-[var(--accent)] text-[var(--accent-ink)]" : "bg-[var(--surface-alt)] text-[var(--dim)]"}`}
          >
            {label}
          </button>
        ))}
      </div>

      {notice && (
        <p role="status" className="mt-2 rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">{notice}</p>
      )}

      {mode === "add" &&
        (!canPurchase ? (
          <p className="mt-3 rounded-lg bg-[var(--surface-alt)] px-3 py-3 text-sm font-semibold text-[var(--dim)]">
            🔒 Stationery ဝယ်သွင်းခွင့် မရှိပါ — Roles မှာ stationery.purchase permission
            ဖွင့်ထားတဲ့ login နဲ့ ဝင်ပါ (Admin မှာ အမြဲ ပါတယ်)။
          </p>
        ) : (
          <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="block">
                <span className={labelCls}>ဝယ်ခဲ့တဲ့ ဆိုင် / Supplier (မထည့်လည်း ရ)</span>
                <input {...FIELDS.createStationeryPurchase.supplier} value={supplier} onChange={(e) => setSupplier(e.target.value)} className={inputCls} />
              </label>
              <label className="block">
                <span className={labelCls}>မှတ်ချက်</span>
                <input {...FIELDS.createStationeryPurchase.note} value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} />
              </label>
            </div>
            {/* Purchase voucher / receipt photos — up to three pages
                (Pyae, 2026-12-10, same as main Purchase), camera
                capture or gallery pick. Each photo removes on its
                own; a new pick is added, never a replacement. */}
            <div className="mt-3">
              <span className={labelCls}>
                အဝယ် ဘောင်ချာ / ပြေစာ ပုံ ({num(photoCount)}/3) — ပြေစာ
                ၃ ရွက်အထိ တွဲလို့ရပါတယ်
              </span>
              <input
                ref={photoCameraRef}
                type="file"
                accept="image/jpeg,image/png"
                capture="environment"
                className="hidden"
                aria-label="Camera နဲ့ Stationery အဝယ် ဘောင်ချာ ပုံ ရိုက်မယ်"
                onChange={(e) => {
                  void onPickPurchasePhotos(e.target.files);
                  e.target.value = "";
                }}
              />
              <input
                ref={photoGalleryRef}
                type="file"
                accept="image/jpeg,image/png"
                multiple
                className="hidden"
                aria-label="Gallery က Stationery အဝယ် ဘောင်ချာ ပုံ ရွေးမယ်"
                onChange={(e) => {
                  void onPickPurchasePhotos(e.target.files);
                  e.target.value = "";
                }}
              />
              {photoCount > 0 && (
                <div className="mt-1.5 grid grid-cols-3 gap-2">
                  {pickedPhotos.map((ph, i) => (
                    <div key={`picked-${i}`}>
                      <img
                        src={ph.previewUrl}
                        alt={`Stationery အဝယ် ဘောင်ချာ ပုံ ${num(i + 1)}`}
                        className="h-28 w-full rounded-xl border border-[var(--border)] object-cover sm:h-36"
                      />
                      <button
                        type="button"
                        onClick={() => removePickedPhoto(i)}
                        aria-label={`Stationery အဝယ် ဘောင်ချာ ပုံ ${num(i + 1)} ဖယ်မယ်`}
                        className="mt-1 w-full rounded-md px-2 py-1 text-[13px] font-bold text-[var(--danger)]"
                      >
                        ဖယ်မယ်
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {photoCount < 3 && (
                <div className="mt-1.5 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => photoCameraRef.current?.click()}
                    className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-5 text-[var(--dim)]"
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                      <circle cx="12" cy="13" r="3" />
                    </svg>
                    <span className="text-sm font-semibold">
                      {photoCount > 0 ? "Camera နဲ့ နောက်တစ်ရွက် ရိုက်မယ်" : "Camera နဲ့ ရိုက်မယ်"}
                    </span>
                    <span className="text-xs">ဘောင်ချာကို တန်းရိုက်ပြီး တွဲမယ်</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => photoGalleryRef.current?.click()}
                    className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-5 text-[var(--dim)]"
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <circle cx="9" cy="9" r="2" />
                      <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
                    </svg>
                    <span className="text-sm font-semibold">
                      {photoCount > 0 ? "Gallery က နောက်တစ်ရွက် ရွေးမယ်" : "Gallery က ရွေးမယ်"}
                    </span>
                    <span className="text-xs">ရိုက်ပြီးသား ပုံ ရွေးမယ် (၃ ပုံအထိ)</span>
                  </button>
                </div>
              )}
            </div>
            <div className="relative mt-3">
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="ဝယ်မယ့် ပစ္စည်း နာမည် / SKU ရှာပြီး ထည့်ပါ…"
                aria-label="Stationery အဝယ် ပစ္စည်း ရှာရန်"
                className={inputCls}
              />
              {query.trim() !== "" && (
                <div className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg">
                  {matches.length === 0 && <p className="px-3 py-2 text-sm text-[var(--dim)]">ရှာတာ မတွေ့ပါ</p>}
                  {matches.map((i) => (
                    <button
                      key={i.id}
                      type="button"
                      onClick={() => {
                        setLines((ls) => [...ls, { item: i, qty: "", cost: i.lastCost ? String(i.lastCost) : i.purchasePrice ? String(i.purchasePrice) : "" }]);
                        setQuery("");
                      }}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[var(--surface-alt)]"
                      aria-label={`${i.name} ကို အဝယ် လိုင်း ထည့်မယ်`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold text-[var(--text)]">{i.name}</span>
                        <span className="block text-xs text-[var(--dim)]">{i.sku} · လက်ကျန် {num(i.stock)}</span>
                      </span>
                      <span className="text-sm font-bold text-[var(--accent)]">+ ထည့်မယ်</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {lines.length > 0 ? (
              <DataTable ariaLabel="Stationery အဝယ် လိုင်းများ" minWidth={720}>
                <thead><tr><Th>Item</Th><Th>SKU</Th><Th numeric>အရေအတွက်</Th><Th numeric>ဝယ်ဈေး (၁ ခု Ks)</Th><Th numeric>စုစုပေါင်း</Th><Th><span className="sr-only">ဖယ်မယ်</span></Th></tr></thead>
                <tbody>
                {lines.map((l, idx) => (
                  <tr key={`${l.item.id}-${idx}`}>
                    <Td className="min-w-44 font-semibold">{l.item.name}</Td>
                    <Td className="whitespace-nowrap">{l.item.sku}</Td>
                    <Td numeric>
                      <input type="number" inputMode="numeric" value={l.qty} onChange={(e) => setLines((ls) => ls.map((x, j) => (j === idx ? { ...x, qty: e.target.value } : x)))} aria-label={`${l.item.name} အရေအတွက်`} className={`w-28 text-right tabular-nums ${inputCls}`} />
                    </Td>
                    <Td numeric>
                      <input type="number" inputMode="numeric" value={l.cost} onChange={(e) => setLines((ls) => ls.map((x, j) => (j === idx ? { ...x, cost: e.target.value } : x)))} aria-label={`${l.item.name} ဝယ်ဈေး`} className={`w-32 text-right tabular-nums ${inputCls}`} />
                    </Td>
                    <Td numeric className="font-bold">{ks((parseInt(l.qty, 10) || 0) * (parseInt(l.cost, 10) || 0))}</Td>
                    <Td>
                      <button type="button" onClick={() => setLines((ls) => ls.filter((_, j) => j !== idx))} aria-label={`${l.item.name} လိုင်း ဖယ်မယ်`} className="rounded-md bg-[var(--danger-bg)] px-2 py-1 text-sm font-bold text-[var(--danger)]">✕</button>
                    </Td>
                  </tr>
                ))}
                </tbody>
              </DataTable>
            ) : (
              <p className="py-2 text-center text-sm text-[var(--dim)]">လိုင်း မရှိသေးပါ — အပေါ်က ရှာပြီး ထည့်ပါ</p>
            )}
            {error && (
              <p role="alert" className="mt-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
            )}
            <div className="mt-3 flex items-center gap-2">
              <p className="flex-1 text-sm text-[var(--dim)]">
                စုစုပေါင်း ဝယ်ဈေး: <span className="text-base font-bold text-[var(--text)]">{ks(total)}</span>
              </p>
              <button
                type="button"
                onClick={submit}
                disabled={save.isPending}
                className="rounded-lg bg-[var(--accent)] px-5 py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
              >
                {save.isPending ? "သိမ်းနေပါတယ်…" : "ဝယ်သွင်းမယ်"}
              </button>
            </div>
            <p className="mt-2 text-xs text-[var(--dim)]">
              ဝယ်တာ = stock ပဲ ဝင်ပါတယ် (Expense မဟုတ်ပါ၊ product COGS နဲ့ လုံးဝ မဆိုင်ပါ)။ ထုတ်ပေးတဲ့ အခါမှ ဝယ်ဈေးနဲ့ Expense ဖြစ်ပါမယ်။
            </p>
          </div>
        ))}

      {mode === "list" && (
        <div className="mt-3">
          <DateRangeFilter defaultPreset="thisYear" onChange={setRange} ariaLabel="Stationery အဝယ် ရက်စွဲ ရွေးရန်" />
          <input
            value={listSearch}
            onChange={(e) => setListSearch(e.target.value)}
            placeholder="Supplier / ပစ္စည်း / မှတ်ချက် ရှာပါ…"
            aria-label="Stationery အဝယ် မှတ်တမ်း ရှာရန်"
            className={`${inputCls} mt-2`}
          />
          {purchasesQ.isLoading && <p className="py-6 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
          {purchasesQ.data && purchaseRows.length === 0 && (
            <p className="py-6 text-center text-[var(--dim)]">
              {listSearch.trim()
                ? `«${listSearch.trim()}» နဲ့ ကိုက်တာ မတွေ့ပါ`
                : "ဒီကာလမှာ Stationery အဝယ် မရှိသေးပါ — Add Purchase ကနေ သွင်းပါ"}
            </p>
          )}
          {purchaseRows.length > 0 && (
            <>
              <ExportButtons
                data={{
                  label: "Stationery Purchases",
                  filename: "stationery-purchases",
                  headers: [
                    "Date",
                    "Supplier",
                    "Item",
                    "SKU",
                    "Qty",
                    ...(purchasesQ.data?.canViewCost
                      ? ["Unit Cost", "Line Total"]
                      : []),
                    "Created By",
                    "Note",
                  ],
                  rows: purchaseRows.flatMap((pur) =>
                    pur.items.map((l) => [
                      fmtDateTime(pur.createdAt),
                      pur.supplier,
                      l.name,
                      l.sku,
                      l.qty,
                      ...(purchasesQ.data?.canViewCost
                        ? [l.costPrice ?? "", l.costPrice !== null ? l.costPrice * l.qty : ""]
                        : []),
                      pur.createdBy,
                      pur.note,
                    ]),
                  ),
                }}
              />
              <DataTable ariaLabel="Stationery အဝယ် စာရင်း" minWidth={860}>
                <thead>
                  <tr>
                    <Th>Action</Th>
                    <Th>Date</Th>
                    <Th>Supplier</Th>
                    <Th numeric>Items</Th>
                    <Th numeric>Total Qty</Th>
                    {purchasesQ.data?.canViewCost && <Th numeric>Total Cost</Th>}
                    <Th>သွင်းသူ</Th>
                    <Th>Note</Th>
                  </tr>
                </thead>
                <tbody>
                  {purchaseRows.map((pur) => {
                    const expanded = expandedId === pur.id;
                    return (
                      <Fragment key={pur.id}>
                        <tr>
                          <Td>
                            <ActionsMenu
                              ariaLabel={`Stationery အဝယ် ${fmtDateTime(pur.createdAt)} Actions`}
                              items={[
                                {
                                  label: expanded ? "Close" : "View",
                                  ariaLabel: `Stationery အဝယ် ${fmtDateTime(pur.createdAt)} အသေးစိတ် ${expanded ? "ပိတ်ရန်" : "ကြည့်ရန်"}`,
                                  onClick: () =>
                                    setExpandedId(expanded ? null : pur.id),
                                },
                              ]}
                            />
                          </Td>
                          <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(pur.createdAt)}</Td>
                          <Td className="min-w-40 font-bold">{pur.supplier || "Supplier မထည့်ထား"}</Td>
                          <Td numeric>{num(pur.items.length)} မျိုး</Td>
                          <Td numeric className="font-bold">{num(pur.totalQty)} ခု</Td>
                          {purchasesQ.data?.canViewCost && (
                            <Td numeric className="font-bold">
                              {pur.totalCost !== null ? ks(pur.totalCost) : "—"}
                            </Td>
                          )}
                          <Td className="whitespace-nowrap">{pur.createdBy || "—"}</Td>
                          <Td className="min-w-36 text-[13px] text-[var(--dim)]">{pur.note || "—"}</Td>
                        </tr>
                        {expanded && (
                          <tr>
                            <Td colSpan={purchasesQ.data?.canViewCost ? 8 : 7}>
                              <DataTable ariaLabel="Stationery အဝယ် ပစ္စည်းလိုင်းများ" minWidth={560}>
                                <thead>
                                  <tr>
                                    <Th>Item</Th>
                                    <Th>SKU</Th>
                                    <Th numeric>Qty</Th>
                                    {purchasesQ.data?.canViewCost && <Th numeric>Unit Cost</Th>}
                                    {purchasesQ.data?.canViewCost && <Th numeric>Line Total</Th>}
                                  </tr>
                                </thead>
                                <tbody>
                                  {pur.items.map((l, k) => (
                                    <tr key={`${l.itemId}-${k}`}>
                                      <Td className="font-semibold">{l.name}</Td>
                                      <Td className="whitespace-nowrap">{l.sku}</Td>
                                      <Td numeric>{num(l.qty)}</Td>
                                      {purchasesQ.data?.canViewCost && (
                                        <Td numeric>{l.costPrice !== null ? ks(l.costPrice) : "—"}</Td>
                                      )}
                                      {purchasesQ.data?.canViewCost && (
                                        <Td numeric>
                                          {l.costPrice !== null ? ks(l.costPrice * l.qty) : "—"}
                                        </Td>
                                      )}
                                    </tr>
                                  ))}
                                </tbody>
                              </DataTable>
                              <StationeryPurchasePhotoEditor
                                purchaseId={pur.id}
                                imageUrls={pur.imageUrls}
                                canEdit={canPurchase}
                              />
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
    </div>
  );
}

/** Purchase voucher / receipt photos in the List Purchase detail
 * (Pyae, 2026-12-10 — same as the main Purchase detail editor): shows
 * every attached photo, tap one to view it large; with
 * stationery.purchase permission photos can also be added (camera
 * capture with capture="environment", rear camera, or gallery pick —
 * several at once) and each one removed on its own, uploaded
 * immediately via setStationeryPurchaseImage. A new photo is added
 * alongside, never a replacement. */
function StationeryPurchasePhotoEditor({
  purchaseId,
  imageUrls,
  canEdit,
}: {
  purchaseId: number;
  imageUrls: (string | null)[];
  canEdit: boolean;
}) {
  const { viewerAuth } = useAuth();
  const qc = useQueryClient();
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [viewPhoto, setViewPhoto] = useState<string | null>(null);
  const photos = imageUrls.flatMap((url, i) =>
    url ? [{ slot: i + 1, url }] : [],
  );

  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return;
    const room = 3 - photos.length;
    if (room <= 0) {
      setError("ဘောင်ချာ ပုံ ၃ ပုံအထိပဲ တွဲလို့ရပါတယ် — အသစ် ထည့်ချင်ရင် ရှိပြီးသား ပုံတစ်ပုံ အရင် ဖယ်ပါ");
      return;
    }
    const chosen = Array.from(files).slice(0, room);
    for (const file of chosen) {
      if (file.type !== "image/jpeg" && file.type !== "image/png") {
        setError("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
        return;
      }
      if (file.size > 5 * 1024 * 1024) {
        setError("ပုံက 5MB ထက် ကြီးနေပါတယ် — ပိုသေးတဲ့ ပုံ ရွေးပါ");
        return;
      }
    }
    setBusy(true);
    setError("");
    try {
      for (const file of chosen) {
        const { dataBase64, mimeType } = await fileToBase64(file);
        await api.setStationeryPurchaseImage({
          purchaseId,
          image: { dataBase64, mimeType },
          viewerAuth,
        });
      }
      void qc.invalidateQueries({ queryKey: ["stationeryPurchases"] });
      if (files.length > room)
        setError("ဘောင်ချာ ပုံ ၃ ပုံအထိပဲ တွဲလို့ရပါတယ် — ပိုတဲ့ ပုံ မထည့်လိုက်ပါ");
    } catch (e) {
      setError(e instanceof Error ? e.message : "ပုံ တင်လို့ မရပါ");
    } finally {
      setBusy(false);
    }
  }

  async function clearSlot(slot: number) {
    setBusy(true);
    setError("");
    try {
      await api.setStationeryPurchaseImage({ purchaseId, slot, viewerAuth });
      void qc.invalidateQueries({ queryKey: ["stationeryPurchases"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "ပုံ ဖယ်လို့ မရပါ");
    } finally {
      setBusy(false);
    }
  }

  if (photos.length === 0 && !canEdit) return null;

  return (
    <div className="mt-2">
      <p className={labelCls}>
        အဝယ် ဘောင်ချာ / ပြေစာ ပုံ ({num(photos.length)}/3)
      </p>
      {canEdit && (
        <>
          <input
            ref={cameraRef}
            type="file"
            accept="image/jpeg,image/png"
            capture="environment"
            className="hidden"
            aria-label="Camera နဲ့ Stationery အဝယ် ဘောင်ချာ ပုံ ရိုက်မယ်"
            onChange={(e) => {
              void upload(e.target.files);
              e.target.value = "";
            }}
          />
          <input
            ref={galleryRef}
            type="file"
            accept="image/jpeg,image/png"
            multiple
            className="hidden"
            aria-label="Gallery က Stationery အဝယ် ဘောင်ချာ ပုံ ရွေးမယ်"
            onChange={(e) => {
              void upload(e.target.files);
              e.target.value = "";
            }}
          />
        </>
      )}
      {photos.length > 0 && (
        <div className="mt-1.5 grid gap-2 sm:grid-cols-3">
          {photos.map((ph, i) => (
            <div key={ph.slot}>
              <button
                type="button"
                onClick={() => setViewPhoto(ph.url)}
                aria-label={`Stationery အဝယ် ဘောင်ချာ ပုံ ${num(i + 1)} အကြီးကြည့်မယ်`}
                className="block w-full"
              >
                <img
                  src={ph.url}
                  alt={`Stationery အဝယ် ဘောင်ချာ ပုံ ${num(i + 1)}`}
                  className="max-h-64 w-full rounded-xl border border-[var(--border)] object-contain"
                />
              </button>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => void clearSlot(ph.slot)}
                  disabled={busy}
                  aria-label={`Stationery အဝယ် ဘောင်ချာ ပုံ ${num(i + 1)} ဖယ်မယ်`}
                  className="mt-1 w-full rounded-md px-2 py-1 text-[13px] font-bold text-[var(--danger)] disabled:opacity-50"
                >
                  ဖယ်မယ်
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {canEdit && photos.length < 3 && (
        <div className="mt-1.5 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => cameraRef.current?.click()}
            disabled={busy}
            className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-4 text-[var(--dim)] disabled:opacity-50"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
              <circle cx="12" cy="13" r="3" />
            </svg>
            <span className="text-sm font-semibold">
              {photos.length > 0 ? "Camera နဲ့ နောက်တစ်ရွက် ရိုက်မယ်" : "Camera နဲ့ ရိုက်မယ်"}
            </span>
          </button>
          <button
            type="button"
            onClick={() => galleryRef.current?.click()}
            disabled={busy}
            className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-4 text-[var(--dim)] disabled:opacity-50"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="9" cy="9" r="2" />
              <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
            </svg>
            <span className="text-sm font-semibold">
              {photos.length > 0 ? "Gallery က နောက်တစ်ရွက် ရွေးမယ်" : "Gallery က ရွေးမယ်"}
            </span>
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-1.5 text-[13px] font-semibold text-[var(--danger)]">
          {error}
        </p>
      )}
      {viewPhoto && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 px-3 py-6">
          <div className="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)]">
            <div className="flex items-center justify-between p-3">
              <h3 className="text-base font-bold text-[var(--text)]">
                အဝယ် ဘောင်ချာ / ပြေစာ ပုံ
              </h3>
              <button
                type="button"
                onClick={() => setViewPhoto(null)}
                aria-label="ပိတ်မယ်"
                className="rounded-full bg-[var(--surface-alt)] px-4 py-1 text-sm font-semibold text-[var(--text)]"
              >
                ပိတ်မယ်
              </button>
            </div>
            <img
              src={viewPhoto}
              alt="Stationery အဝယ် ဘောင်ချာ ပုံ"
              className="min-h-0 w-full flex-1 object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- monthly count (stationery adjustment) ----------------

function CountView({ items, canAdjust }: { items: StnItem[]; canAdjust: boolean }) {
  const { viewerAuth, session } = useAuth();
  const qc = useQueryClient();
  const [range, setRange] = useState<DateRange>(() => presetRangeMs("thisYear"));
  const [search, setSearch] = useState("");
  const [reason, setReason] = useState("count_error");
  const [note, setNote] = useState("");
  const [counts, setCounts] = useState<Record<number, string>>({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [listSearch, setListSearch] = useState("");

  const adjQ = useQuery({
    queryKey: ["stationeryAdjustments", range.fromMs, range.toMs, viewerAuth?.phone ?? ""],
    queryFn: () =>
      api.listStationeryAdjustments({
        limit: 500,
        fromMs: range.fromMs,
        toMs: range.toMs,
        viewerAuth,
      }),
  });

  const adjRows = (adjQ.data?.adjustments ?? []).filter((a) => {
    const q = listSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      `${a.referenceNo} ${a.reasonLabel} ${a.createdBy} ${a.note}`
        .toLowerCase()
        .includes(q) ||
      a.items.some((l) => `${l.name} ${l.sku}`.toLowerCase().includes(q))
    );
  });

  const save = useMutation({
    mutationFn: async (lines: { itemId: number; countedQty: number }[]) =>
      await api.createStationeryAdjustment({
        reason: reason as "count_error" | "damaged" | "expired" | "lost" | "other",
        note: note.trim(),
        createdBy: session?.user.name ?? "",
        items: lines,
        viewerAuth,
      }),
    onSuccess: (r) => {
      setNotice(`✓ ${r.referenceNo} — ရေတွက် adjustment သိမ်းပြီးပါပြီ`);
      setError("");
      setCounts({});
      setNote("");
      void qc.invalidateQueries({ queryKey: ["stationeryItems"] });
      void qc.invalidateQueries({ queryKey: ["stationeryAdjustments"] });
      void qc.invalidateQueries({ queryKey: ["stationeryReport"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  const changedLines = items
    .filter((i) => counts[i.id] !== undefined && counts[i.id] !== "")
    .map((i) => ({ item: i, counted: parseInt(counts[i.id] ?? "", 10) || 0 }))
    .filter((l) => l.counted !== l.item.stock);

  const submit = () => {
    if (changedLines.length === 0) {
      setError("System နဲ့ မတူတဲ့ ရေတွက်ချက် တစ်ခုမှ မရှိပါ — အရင် ရေတွက်ပြီး ထည့်ပါ");
      return;
    }
    if (reason === "other" && !note.trim()) {
      setError("အကြောင်းရင်း «အခြား» ဆိုရင် မှတ်ချက် ရေးပေးပါ");
      return;
    }
    setError("");
    save.mutate(changedLines.map((l) => ({ itemId: l.item.id, countedQty: l.counted })));
  };

  const shown = items.filter((i) => {
    const q = search.trim().toLowerCase();
    return !q || `${i.name} ${i.sku}`.toLowerCase().includes(q);
  });

  return (
    <div className="mt-3">
      <p className="rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-[13px] text-[var(--dim)]">
        ဈေးပေါ ပစ္စည်းတွေ (ဘောပင်၊ တိပ်၊ A4…) က ထုတ်တိုင်း မှတ်စရာ မလိုပါ — တစ်လ တစ်ခါ
        လက်တွေ့ ရေတွက်ပြီး ဒီမှာ ထည့်ရုံပဲ။ System အရေအတွက်နဲ့ မတူတာတွေပဲ adjustment
        ဖြစ်ပါမယ်။
      </p>

      {!canAdjust ? (
        <p className="mt-3 rounded-lg bg-[var(--surface-alt)] px-3 py-3 text-sm font-semibold text-[var(--dim)]">
          🔒 Stationery ရေတွက် / Adjustment လုပ်ခွင့် မရှိပါ — Roles မှာ
          stationery.adjust permission ဖွင့်ထားတဲ့ login နဲ့ ဝင်ပါ (Admin မှာ အမြဲ ပါတယ်)။
        </p>
      ) : (
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block">
              <span className={labelCls}>အကြောင်းရင်း *</span>
              <select value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Stationery adjustment အကြောင်းရင်း" className={inputCls}>
                {STN_REASONS.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className={labelCls}>မှတ်ချက် {reason === "other" ? "*" : "(မထည့်လည်း ရ)"}</span>
              <input {...FIELDS.createStationeryAdjustment.note} value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} />
            </label>
          </div>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="ရေတွက်မယ့် ပစ္စည်း ရှာပါ…"
            aria-label="ရေတွက်ရန် stationery ပစ္စည်း ရှာရန်"
            className={`${inputCls} mt-2`}
          />
          <div className="mt-2 max-h-96 overflow-y-auto">
            <DataTable ariaLabel="Stationery ရေတွက် စာရင်း" minWidth={640}>
              <thead><tr><Th>Item</Th><Th>SKU</Th><Th numeric>System</Th><Th numeric>ကွာခြားချက်</Th><Th numeric>ရေတွက်ရတာ</Th></tr></thead>
              <tbody>
              {shown.map((i) => {
                const raw = counts[i.id] ?? "";
                const counted = raw === "" ? null : parseInt(raw, 10) || 0;
                const diff = counted === null ? 0 : counted - i.stock;
                return (
                  <tr key={i.id}>
                    <Td className="min-w-44 font-semibold">{i.name}</Td>
                    <Td className="whitespace-nowrap">{i.sku}</Td>
                    <Td numeric>{num(i.stock)} {i.unit}</Td>
                    <Td numeric>
                      {diff !== 0 ? <span className={`font-bold ${diff > 0 ? "text-[var(--ok)]" : "text-[var(--danger)]"}`}>{signed(diff)}</span> : "—"}
                    </Td>
                    <Td numeric>
                      <input type="number" inputMode="numeric" value={raw} onChange={(e) => setCounts((c) => ({ ...c, [i.id]: e.target.value }))} placeholder={String(i.stock)} aria-label={`${i.name} ရေတွက်ရတဲ့ အရေအတွက်`} className="w-24 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-right text-sm tabular-nums text-[var(--text)]" />
                    </Td>
                  </tr>
                );
              })}
              {shown.length === 0 && (
                <tr><Td colSpan={5} className="text-center text-[var(--dim)]">ရှာတာ မတွေ့ပါ</Td></tr>
              )}
              </tbody>
            </DataTable>
          </div>
          {error && (
            <p role="alert" className="mt-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
          )}
          {notice && (
            <p role="status" className="mt-2 rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">{notice}</p>
          )}
          <button
            type="button"
            onClick={submit}
            disabled={save.isPending}
            className="mt-3 w-full rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {save.isPending
              ? "သိမ်းနေပါတယ်…"
              : `ရေတွက် သိမ်းမယ်${changedLines.length > 0 ? ` (ပြောင်းလဲချက် ${num(changedLines.length)} ခု)` : ""}`}
          </button>
        </div>
      )}

      <div className="mt-4">
        <DateRangeFilter defaultPreset="thisYear" onChange={setRange} ariaLabel="Stationery adjustment မှတ်တမ်း ရက်စွဲ ရွေးရန်" />
        <input
          value={listSearch}
          onChange={(e) => setListSearch(e.target.value)}
          placeholder="Ref No / ပစ္စည်း / အကြောင်းရင်း ရှာပါ…"
          aria-label="Stationery adjustment မှတ်တမ်း ရှာရန်"
          className={`${inputCls} mt-2`}
        />
        {adjQ.isLoading && <p className="py-6 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
        {adjQ.data && adjRows.length === 0 && (
          <p className="py-6 text-center text-[var(--dim)]">
            {listSearch.trim()
              ? `«${listSearch.trim()}» နဲ့ ကိုက်တာ မတွေ့ပါ`
              : "ဒီကာလမှာ stationery adjustment မရှိသေးပါ"}
          </p>
        )}
        {adjRows.length > 0 && (
          <>
            <ExportButtons
              data={{
                label: "Stationery Adjustments",
                filename: "stationery-adjustments",
                headers: [
                  "Date",
                  "Reference No",
                  "Reason",
                  "Item",
                  "SKU",
                  "System Qty",
                  "Counted Qty",
                  "Change",
                  ...(adjQ.data?.canViewCost ? ["Cost Impact"] : []),
                  "Created By",
                  "Note",
                ],
                rows: adjRows.flatMap((a) =>
                  a.items.map((l) => [
                    fmtDateTime(a.createdAt),
                    a.referenceNo,
                    a.reasonLabel,
                    l.name,
                    l.sku,
                    l.systemQty,
                    l.countedQty,
                    l.qtyChange,
                    ...(adjQ.data?.canViewCost ? [l.costImpact ?? ""] : []),
                    a.createdBy,
                    a.note,
                  ]),
                ),
              }}
            />
            <DataTable ariaLabel="Stationery adjustment မှတ်တမ်း" minWidth={900}>
              <thead>
                <tr>
                  <Th>Action</Th>
                  <Th>Date</Th>
                  <Th>Reference No</Th>
                  <Th>Reason</Th>
                  <Th numeric>Items</Th>
                  <Th numeric>Total Change</Th>
                  {adjQ.data?.canViewCost && <Th numeric>Cost Impact</Th>}
                  <Th>Created By</Th>
                  <Th>Note</Th>
                </tr>
              </thead>
              <tbody>
                {adjRows.map((a) => {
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
                                onClick: () =>
                                  setExpandedId(expanded ? null : a.id),
                              },
                            ]}
                          />
                        </Td>
                        <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(a.createdAt)}</Td>
                        <Td className="whitespace-nowrap font-bold">{a.referenceNo}</Td>
                        <Td className="whitespace-nowrap">{a.reasonLabel}</Td>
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
                        {adjQ.data?.canViewCost && (
                          <Td numeric>
                            {a.totalCostImpact !== null ? ks(a.totalCostImpact) : "—"}
                          </Td>
                        )}
                        <Td className="whitespace-nowrap">{a.createdBy || "—"}</Td>
                        <Td className="min-w-36 text-[13px] text-[var(--dim)]">{a.note || "—"}</Td>
                      </tr>
                      {expanded && (
                        <tr>
                          <Td colSpan={adjQ.data?.canViewCost ? 9 : 8}>
                            <DataTable ariaLabel={`${a.referenceNo} ပစ္စည်းလိုင်းများ`} minWidth={620}>
                              <thead>
                                <tr>
                                  <Th>Item</Th>
                                  <Th>SKU</Th>
                                  <Th numeric>System</Th>
                                  <Th numeric>Counted</Th>
                                  <Th numeric>Change</Th>
                                  {adjQ.data?.canViewCost && <Th numeric>Cost Impact</Th>}
                                </tr>
                              </thead>
                              <tbody>
                                {a.items.map((l, k) => (
                                  <tr key={`${l.itemId}-${k}`}>
                                    <Td className="font-semibold">{l.name}</Td>
                                    <Td className="whitespace-nowrap">{l.sku}</Td>
                                    <Td numeric>{num(l.systemQty)}</Td>
                                    <Td numeric>{num(l.countedQty)}</Td>
                                    <Td
                                      numeric
                                      className={`font-bold ${
                                        l.qtyChange > 0
                                          ? "text-[var(--ok)]"
                                          : l.qtyChange < 0
                                            ? "text-[var(--danger)]"
                                            : ""
                                      }`}
                                    >
                                      {signed(l.qtyChange)}
                                    </Td>
                                    {adjQ.data?.canViewCost && (
                                      <Td numeric>
                                        {l.costImpact !== null && l.costImpact !== 0
                                          ? ks(l.costImpact)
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
      </div>
    </div>
  );
}

// ---------------- monthly report ----------------

function ReportView() {
  const { viewerAuth } = useAuth();
  const [range, setRange] = useState<DateRange>(() => presetRangeMs("thisMonth"));
  const [search, setSearch] = useState("");
  const reportQ = useQuery({
    queryKey: ["stationeryReport", range.fromMs, range.toMs, viewerAuth?.phone ?? ""],
    queryFn: () =>
      api.getStationeryReport({ fromMs: range.fromMs, toMs: range.toMs, viewerAuth }),
  });
  const r = reportQ.data;
  const q = search.trim().toLowerCase();
  const byItemRows = (r?.byItem ?? []).filter(
    (i) => !q || `${i.name} ${i.sku} ${i.category}`.toLowerCase().includes(q),
  );
  const byPersonRows = (r?.byPerson ?? []).filter(
    (person) => !q || person.takenBy.toLowerCase().includes(q),
  );

  const card = (label: string, value: string, sub?: string) => (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
      <p className="text-xs font-semibold text-[var(--dim)]">{label}</p>
      <p className="mt-0.5 text-lg font-bold tabular-nums text-[var(--text)]">{value}</p>
      {sub && <p className="text-xs text-[var(--dim)]">{sub}</p>}
    </div>
  );

  return (
    <div className="mt-3">
      <DateRangeFilter defaultPreset="thisMonth" onChange={setRange} ariaLabel="Stationery report ရက်စွဲ ရွေးရန်" />
      {reportQ.isLoading && <p className="py-8 text-center text-[var(--dim)]">တွက်နေပါတယ်…</p>}
      {r && (
        <>
          {!r.canViewCost && (
            <p className="mt-2 rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-semibold text-[var(--dim)]">
              🔒 ကုန်ကျစရိတ် တန်ဖိုးတွေကို Admin view မှာပဲ ပြပါတယ် — အရေအတွက်တွေတော့ မြင်ရပါတယ်။
            </p>
          )}
          <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
            {card(
              "ထုတ်ပေးပြီး (Issued)",
              `${num(r.totals.issuedQty)} ခု`,
              r.totals.issuedCost !== null ? `ကုန်ကျစရိတ် ${ks(r.totals.issuedCost)}` : undefined,
            )}
            {card(
              "ဝယ်သွင်းပြီး (Purchased)",
              `${num(r.totals.purchasedQty)} ခု`,
              r.totals.purchasedCost !== null ? ks(r.totals.purchasedCost) : undefined,
            )}
            {card(
              "ရေတွက် အတိုးအလျော့ (Adjustment)",
              `${signed(r.totals.adjustmentNetQty)} ခု`,
              r.totals.adjustmentCostImpact !== null && r.totals.adjustmentCostImpact !== 0
                ? ks(r.totals.adjustmentCostImpact)
                : undefined,
            )}
            {card(
              "လက်ကျန် Stock (Remaining)",
              `${num(r.totals.remainingQty)} ခု`,
              r.totals.remainingValue !== null ? `တန်ဖိုး ${ks(r.totals.remainingValue)}` : undefined,
            )}
          </div>

          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="ပစ္စည်း / လူ ရှာပါ…"
            aria-label="Stationery report ရှာရန်"
            className={`${inputCls} mt-3`}
          />

          <h2 className="mt-4 text-sm font-bold text-[var(--text)]">ပစ္စည်း အလိုက် ထုတ်ပေးမှု</h2>
          {byItemRows.length === 0 ? (
            <p className="py-6 text-center text-[var(--dim)]">
              {q ? `«${search.trim()}» နဲ့ ကိုက်တာ မတွေ့ပါ` : "ဒီကာလမှာ မှတ်တမ်း မရှိသေးပါ"}
            </p>
          ) : (
            <>
              <ExportButtons
                data={{
                  label: "Stationery Report by Item",
                  filename: "stationery-report-by-item",
                  headers: [
                    "Item",
                    "SKU",
                    "Category",
                    "Issued Qty",
                    ...(r.canViewCost ? ["Issued Cost"] : []),
                    "Adjusted Qty",
                    "Remaining Stock",
                  ],
                  rows: byItemRows.map((i) => [
                    i.name,
                    i.sku,
                    i.category,
                    i.issuedQty,
                    ...(r.canViewCost ? [i.issuedCost ?? ""] : []),
                    i.adjustedQty,
                    i.remainingStock,
                  ]),
                }}
              />
              <DataTable ariaLabel="Stationery ပစ္စည်း အလိုက် ထုတ်ပေးမှု" minWidth={760}>
                <thead>
                  <tr>
                    <Th>Item</Th>
                    <Th>SKU</Th>
                    <Th>Category</Th>
                    <Th numeric>ထုတ်</Th>
                    {r.canViewCost && <Th numeric>ကုန်ကျစရိတ်</Th>}
                    <Th numeric>Adjust</Th>
                    <Th numeric>ကျန်</Th>
                  </tr>
                </thead>
                <tbody>
                  {byItemRows.map((i) => (
                    <tr key={i.itemId}>
                      <Td className="min-w-44 font-bold">{i.name}</Td>
                      <Td className="whitespace-nowrap">{i.sku}</Td>
                      <Td className="whitespace-nowrap">{i.category}</Td>
                      <Td numeric>{num(i.issuedQty)}</Td>
                      {r.canViewCost && (
                        <Td numeric>
                          {i.issuedCost !== null && i.issuedCost > 0 ? ks(i.issuedCost) : "—"}
                        </Td>
                      )}
                      <Td numeric>{i.adjustedQty !== 0 ? signed(i.adjustedQty) : "—"}</Td>
                      <Td numeric className="font-extrabold">{num(i.remainingStock)}</Td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </>
          )}

          <h2 className="mt-4 text-sm font-bold text-[var(--text)]">လူ အလိုက် ယူသွားမှု</h2>
          {byPersonRows.length === 0 ? (
            <p className="py-6 text-center text-[var(--dim)]">
              {q ? `«${search.trim()}» နဲ့ ကိုက်တာ မတွေ့ပါ` : "ဒီကာလမှာ ထုတ်ပေးထားတာ မရှိသေးပါ"}
            </p>
          ) : (
            <>
              <ExportButtons
                data={{
                  label: "Stationery Report by Person",
                  filename: "stationery-report-by-person",
                  headers: [
                    "Taken By",
                    "Issue Count",
                    "Qty",
                    ...(r.canViewCost ? ["Cost"] : []),
                  ],
                  rows: byPersonRows.map((person) => [
                    person.takenBy,
                    person.issueCount,
                    person.qty,
                    ...(r.canViewCost ? [person.cost ?? ""] : []),
                  ]),
                }}
              />
              <DataTable ariaLabel="Stationery လူ အလိုက် ယူသွားမှု" minWidth={520}>
                <thead>
                  <tr>
                    <Th>ယူသူ</Th>
                    <Th numeric>အကြိမ်</Th>
                    <Th numeric>Qty</Th>
                    {r.canViewCost && <Th numeric>ကုန်ကျစရိတ်</Th>}
                  </tr>
                </thead>
                <tbody>
                  {byPersonRows.map((person) => (
                    <tr key={person.takenBy}>
                      <Td className="min-w-44 font-bold">{person.takenBy}</Td>
                      <Td numeric>{num(person.issueCount)} ကြိမ်</Td>
                      <Td numeric>{num(person.qty)} ခု</Td>
                      {r.canViewCost && (
                        <Td numeric>
                          {person.cost !== null && person.cost > 0 ? ks(person.cost) : "—"}
                        </Td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </>
          )}
          <p className="mt-3 text-xs text-[var(--dim)]">
            ရက်စွဲ အစ: {fmtDate(new Date(range.fromMs).toISOString().slice(0, 10))} — ဒီ report က
            stationery သီးသန့်ပါ။ အရောင်း / Profit report တွေထဲ stationery လုံးဝ မပါပါ။
          </p>
        </>
      )}
    </div>
  );
}
