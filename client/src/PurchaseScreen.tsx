import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { flattenOptions, fmtDate, fmtDateTime, ks, num, optionLabel, type FlatOption, type StockInRequest, type StockLocation } from "./lib";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import { DateRangeFilter, presetRangeMs, type DateRange } from "./DateRangeFilter";
import { PayStatusBadge, PaymentsList, PaymentFormModal, todayPaidAt, type PaymentRecord, type PaymentFormValues } from "./Payments";
import {
ActionsMenu,
DataTable,
ExportButtons,
Td,
Th,
} from "./DataTable";


const FIELDS = actionFields<typeof Actions>();

type PurchaseLine = {
  // Set only in the Edit form: the purchase_items row this line came
  // from, so updatePurchase can reverse + re-apply that exact batch.
  // Lines added while editing have no itemId (fresh batch on save).
  itemId?: number;
  optionId: number;
  qty: number | "";
  // In the Edit form a kept line's costPrice stays "" when the login
  // cannot view costs (listPurchases returns null) — "" + itemId means
  // "keep the batch's existing cost" on save.
  costPrice: number | "";
  // Retail selling price, prefilled with the option's CURRENT price when
  // the product is picked (0 = the product has no price yet — type the
  // new one). Sent with the purchase; the server updates the option's
  // retail price on save (the one selling price — no wholesale price).
  sellingPrice: number | "";
  expiryDate: string;
  // Unit weight in kg, prefilled with the option's saved weightKg (the
  // same field the Products form and the transfer line use). Sent with
  // the purchase; a positive value saves back to the product option, so
  // the weight is recorded once here and later transfers pick it up
  // automatically. "" = not entered — the purchase still saves.
  weightKg: number | "";
};

type PurchaseRow = ApiResponse<typeof api, "listPurchases">["purchases"][number];

const inputCls =
  "w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

// ---------- Excel / CSV purchase import ----------
//
// Columns (header row, case-insensitive; extra columns are ignored):
//   sku*, qty*, cost_price*, exp_date, selling_price
// SKU is the key — every row must name an EXISTING catalog SKU.
// ALL-OR-NOTHING (Pyae's standing rule, same as the product import and
// the price update): if ANY row is flagged (unknown SKU, duplicate SKU
// in the file, bad qty / cost / date), the WHOLE file is refused and
// nothing is imported; the preview lists every problem so the file can
// be fixed and re-uploaded. A clean file becomes ONE purchase under the
// Add Purchase form's supplier + location, and a row's selling_price
// (when filled) replaces that option's retail price.

type PurchaseImportRow = {
  rowNo: number; // spreadsheet row number (header = 1)
  sku: string;
  productLabel: string; // "" when the SKU is unknown
  currentPrice: number | null;
  qty: number | null;
  costPrice: number | null;
  expiryDate: string; // normalized YYYY-MM-DD, "" = none
  sellingPrice: number | null; // null = column blank → keep current price
  error: string | null;
};

const PURCHASE_TEMPLATE_CSV = [
  "sku,qty,cost_price,exp_date,selling_price",
  "EXAMPLE-SKU,10,25000,2027-06-30,32000",
].join("\n");

const PURCHASE_COLUMN_ALIASES: Record<string, string[]> = {
  sku: ["sku"],
  qty: ["qty", "quantity", "purchase quantity"],
  costPrice: ["cost price", "cost", "unit cost", "costprice", "buy price"],
  expiryDate: ["exp date", "exp", "expiry", "expiry date", "expdate"],
  sellingPrice: ["selling price", "sellingprice", "price", "retail price", "sell price"],
};

function normalizeHeader(h: unknown): string {
  return String(h ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, " ");
}

/** Minimal RFC-4180 CSV parser: quotes, escaped quotes, CRLF, BOM. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i] ?? "";
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (c !== "\r") {
      field += c;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

function parseMoneyCell(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v ?? "").replace(/[,\s]/g, "");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Normalize an expiry cell to YYYY-MM-DD. Accepts a Date (xlsx date
 * cell), an Excel serial number, "YYYY-MM-DD", or "DD-MM-YYYY" /
 * "DD/MM/YYYY". Returns "" for a blank cell, null for garbage. */
function parseExpiryCell(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const valid = (y: number, m: number, d: number) => {
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d
      ? `${y}-${pad(m)}-${pad(d)}`
      : null;
  };
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    return valid(v.getFullYear(), v.getMonth() + 1, v.getDate());
  }
  if (typeof v === "number") {
    // Excel serial date: days since 1899-12-30.
    if (!Number.isFinite(v) || v < 20000 || v > 80000) return null;
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return valid(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  const s = String(v).trim();
  if (!s) return "";
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (iso) return valid(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (dmy) return valid(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  return null;
}

function buildPurchaseImportRows(
  grid: unknown[][],
  flat: { product: { name: string }; option: { name: string; sku: string; price: number } }[],
): PurchaseImportRow[] {
  const headerRow = grid[0] ?? [];
  const colIndex = new Map<string, number>();
  headerRow.forEach((h, i) => {
    const norm = normalizeHeader(h);
    for (const [field, aliases] of Object.entries(PURCHASE_COLUMN_ALIASES)) {
      if (aliases.some((a) => normalizeHeader(a) === norm) && !colIndex.has(field)) {
        colIndex.set(field, i);
      }
    }
  });
  const get = (cells: unknown[], field: string): unknown => {
    const i = colIndex.get(field);
    return i === undefined ? "" : cells[i];
  };

  const bySku = new Map<string, (typeof flat)[number]>();
  for (const f of flat) {
    const key = f.option.sku.trim().toLowerCase();
    if (key) bySku.set(key, f);
  }

  const out: PurchaseImportRow[] = [];
  const seenSku = new Map<string, number>(); // sku → first row number
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    if (cells.every((c) => cellText(c) === "")) continue; // blank line
    const rowNo = r + 1;
    const sku = cellText(get(cells, "sku"));
    const qtyRaw = parseMoneyCell(get(cells, "qty"));
    const costRaw = parseMoneyCell(get(cells, "costPrice"));
    const sellRaw = parseMoneyCell(get(cells, "sellingPrice"));
    const expiry = parseExpiryCell(get(cells, "expiryDate"));
    const qty =
      qtyRaw === null ? null : Number.isInteger(qtyRaw) ? qtyRaw : null;
    const costPrice = costRaw === null ? null : Math.round(costRaw);
    const sellingPrice = sellRaw === null ? null : Math.round(sellRaw);
    const match = sku ? bySku.get(sku.toLowerCase()) : undefined;
    let error: string | null = null;
    if (!sku) {
      error = "SKU မပါပါ";
    } else if (!match) {
      error = "SKU မတွေ့ပါ — catalog မှာ မရှိတဲ့ SKU ပါ";
    } else if (seenSku.has(sku.toLowerCase())) {
      error = `SKU ထပ်နေပါတယ် — အတန်း ${seenSku.get(sku.toLowerCase())} နဲ့ တူနေပါတယ်`;
    } else if (qty === null || qty <= 0) {
      error = "အရေအတွက် မပါပါ / မမှန်ပါ";
    } else if (costPrice === null || costPrice < 0) {
      error = "ဝယ်ဈေး မပါပါ / မမှန်ပါ";
    } else if (expiry === null) {
      error = "EXP ရက် မမှန်ပါ — YYYY-MM-DD ပုံစံ ထည့်ပါ";
    } else if (sellingPrice !== null && sellingPrice < 0) {
      error = "ရောင်းဈေး မမှန်ပါ";
    }
    if (sku && match && !seenSku.has(sku.toLowerCase())) {
      seenSku.set(sku.toLowerCase(), rowNo);
    }
    out.push({
      rowNo,
      sku,
      productLabel: match
        ? match.option.name
          ? `${match.product.name} — ${match.option.name}`
          : match.product.name
        : "",
      currentPrice: match ? match.option.price : null,
      qty,
      costPrice,
      expiryDate: expiry ?? "",
      sellingPrice,
      error,
    });
  }
  return out;
}

/**
 * Purchase is its own section (Pyae, 2026-12-01 — split out of the Stock
 * tab, the same separation Stock Transfers got): two sub-views exactly
 * as named — **List Purchase** (the purchase record) and **Add Purchase**
 * (the stock-in form). A purchase stocks goods into ONE location; every
 * line becomes its own batch there with its own cost price + expiry, so
 * FIFO selling uses the real batch cost. Choosing a registered supplier
 * (from Contact) links the purchase to them and grows their Due.
 */
export function PurchaseScreen({
  purchaseRequest = null,
  onPurchaseHandled,
  scope = "general",
}: {
  purchaseRequest?: StockInRequest | null;
  onPurchaseHandled?: () => void;
  /** "general" = the Purchase tab (Yangon locations only — MLM
   * purchases live in the MLM tab since 2026-12-04); "mlm" = the MLM
   * tab's Purchase sub-view (MLM Warehouse only, location fixed). */
  scope?: "general" | "mlm";
}) {
  const queryClient = useQueryClient();
  const { stockLocs, label: locLabel, labelMM: locLabelMM, mlmLocation } = useLocations();
  const isMlmScope = scope === "mlm";
  const mlmCode = mlmLocation?.code;
  const { viewerAuth, isAdmin, can } = useAuth();
  // Editing a purchase needs the purchase.edit role permission (the
  // Admin role always has it) — the Edit buttons hide without it and
  // updatePurchase enforces the same gate server-side.
  const canEditPurchase = can("purchase.edit");
  // Creating a purchase (manual form or Excel import, general or MLM
  // scope) needs the purchase.add role permission — the Add Purchase
  // tab hides without it and createPurchase / importPurchase enforce
  // the same gate server-side (Pyae's standing rule, 2026-12-04).
  const canAddPurchase = can("purchase.add");
  // The whole Purchase section exists only with purchase.view
  // (Pyae, 2026-12-09 — Manager has no purchase.* and must not see
  // the tab or List Purchase at all). The tab/sub-view are hidden
  // in App/MlmScreen; this guard is the belt-and-braces for any
  // other path in, and listPurchases refuses server-side too.
  const canViewPurchase = can("purchase.view");
  // List Purchase date filter — the ONE standard Date Range filter
  // (default: This Year), applied server-side via listPurchases.
  const [pRange, setPRange] = useState<DateRange>(() => presetRangeMs("thisYear"));
  const purchases = useQuery({
    queryKey: ["purchases", pRange.fromMs, pRange.toMs, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.listPurchases({
        limit: 500,
        fromMs: pRange.fromMs,
        toMs: pRange.toMs,
        viewerAuth,
      }),
    enabled: canViewPurchase,
  });
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: () => api.getCatalog({}) });
  const suppliers = useQuery({
    queryKey: ["suppliers"],
    queryFn: () => api.listSuppliers({}),
  });

  const [view, setView] = useState<"list" | "add" | "edit">("list");
  const [notice, setNotice] = useState("");
  // Purchase Edit (Pyae, 2026-12-04 — both the general list and the
  // MLM list): the SAME form as Add Purchase, pre-filled from the
  // purchase; saving reverses the original batches and re-applies.
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingRef, setEditingRef] = useState("");
  // The purchase's existing voucher photos while editing (up to three
  // slots — an invoice is sometimes 2–3 pages, Pyae 2026-12-10): shown
  // in the form; "ဖယ်မယ်" on one records its slot for clearing on
  // save, and fresh picks are ADDED alongside the kept ones.
  const [existingPhotos, setExistingPhotos] = useState<
    { slot: number; url: string }[]
  >([]);
  const [removedPhotoSlots, setRemovedPhotoSlots] = useState<number[]>([]);
  const [note, setNote] = useState("");

  // List Purchase filters — text / location / payment, applied within
  // the date range above.
  const [pFilter, setPFilter] = useState("");
  const [fLocation, setFLocation] = useState<string>("all");
  const [fPay, setFPay] = useState<"all" | "paid" | "due">("all");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  // View Payments popup (per purchase) — opened from the Paid/Due badge.
  const [paymentsFor, setPaymentsFor] = useState<number | null>(null);

  // Add Purchase (stock-in) form. Lines exist only for products picked
  // in the unified search field — there is no empty placeholder line.
  const [supplier, setSupplier] = useState("");
  const [supplierId, setSupplierId] = useState<number | "">("");
  const [inLocation, setInLocation] = useState<StockLocation>("warehouse");
  const [lines, setLines] = useState<PurchaseLine[]>([]);
  const [inError, setInError] = useState("");

  // Supplier invoice / voucher photos (Pyae, 2026-12-03; up to THREE
  // since 2026-12-10 — an invoice is sometimes 2–3 pages; same pattern
  // as the Stationery item photo and the Expense photo): picked locally
  // first, uploaded right after createPurchase returns the new purchase
  // id. The camera input carries capture="environment" so the rear
  // camera opens and the snapped photo attaches immediately (one page
  // per snap); the gallery input can pick several pages at once. A new
  // pick is ADDED — it never replaces a photo already attached.
  const photoCameraRef = useRef<HTMLInputElement>(null);
  const photoGalleryRef = useRef<HTMLInputElement>(null);
  const [pickedPhotos, setPickedPhotos] = useState<
    { dataBase64: string; mimeType: string; previewUrl: string }[]
  >([]);
  const photoCount = existingPhotos.length + pickedPhotos.length;

  async function onPickPurchasePhotos(files: FileList | null) {
    if (!files || files.length === 0) return;
    const room = 3 - photoCount;
    if (room <= 0) {
      setInError("ဘောင်ချာ ပုံ ၃ ပုံအထိပဲ တွဲလို့ရပါတယ် — အသစ် ထည့်ချင်ရင် ရှိပြီးသား ပုံတစ်ပုံ အရင် ဖယ်ပါ");
      return;
    }
    const chosen = Array.from(files).slice(0, room);
    for (const file of chosen) {
      if (file.type !== "image/jpeg" && file.type !== "image/png") {
        setInError("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
        return;
      }
      if (file.size > 5 * 1024 * 1024) {
        setInError("ပုံက 5MB ထက် ကြီးနေပါတယ် — ပိုသေးတဲ့ ပုံ ရွေးပါ");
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
      setInError(
        files.length > room
          ? "ဘောင်ချာ ပုံ ၃ ပုံအထိပဲ တွဲလို့ရပါတယ် — ပိုတဲ့ ပုံ မထည့်လိုက်ပါ"
          : "",
      );
    } catch {
      setInError("ပုံကို ဖတ်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ");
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

  /** Upload every picked voucher photo onto a saved purchase — each
   * appends into the next empty slot server-side (max three). */
  async function attachPickedPhotos(purchaseId: number) {
    for (const ph of pickedPhotos) {
      await api.setPurchaseImage({
        purchaseId,
        image: { dataBase64: ph.dataBase64, mimeType: ph.mimeType },
        viewerAuth,
      });
    }
  }

  // Excel / CSV purchase import (inside Add Purchase)
  const [importOpen, setImportOpen] = useState(false);
  const [impRows, setImpRows] = useState<PurchaseImportRow[] | null>(null);
  const [impFileName, setImpFileName] = useState("");
  const [impError, setImpError] = useState("");

  // "New Purchase" from a supplier's detail page (Contact): open Add
  // Purchase with that supplier preselected, then consume the request.
  useEffect(() => {
    if (!purchaseRequest) return;
    setView("add");
    setEditingId(null);
    setNotice("");
    setSupplierId(purchaseRequest.supplierId);
    setSupplier("");
    onPurchaseHandled?.();
  }, [purchaseRequest, onPurchaseHandled]);

  // MLM scope: the purchase location is FIXED to MLM Warehouse (Korea
  // → MLM leg) — the form never offers another destination.
  useEffect(() => {
    if (isMlmScope && mlmCode) setInLocation(mlmCode);
  }, [isMlmScope, mlmCode]);

  const flat = useMemo(
    () => flattenOptions(catalog.data?.products ?? []),
    [catalog.data],
  );

  const create = useMutation({
    mutationFn: async () => {
      const res = await api.createPurchase({
        supplier: supplier.trim(),
        supplierId: supplierId === "" ? undefined : supplierId,
        note: note.trim(),
        location: inLocation,
        viewerAuth,
        items: lines.map((l) => ({
          optionId: l.optionId,
          qty: Number(l.qty),
          costPrice: Number(l.costPrice),
          expiryDate: l.expiryDate || undefined,
          sellingPrice: l.sellingPrice === "" ? undefined : Number(l.sellingPrice),
          weightKg: l.weightKg === "" ? undefined : Number(l.weightKg),
        })),
      });
      // Attach the picked voucher photos (up to three) to the
      // just-created purchase.
      await attachPickedPhotos(res.id);
      return res;
    },
    onSuccess: (res) => {
      setSupplier("");
      setSupplierId("");
      setLines([]);
      setNote("");
      clearPickedPhotos();
      setInError("");
      setNotice(
        `✓ ဝယ်ယူမှု သိမ်းပြီးပြီ — ${locLabel(inLocation)} ကို Stock ဝင်ပြီ · စုစုပေါင်း ${ks(res.totalCost)}`,
      );
      // Land on the list so the saved purchase is visible in the record.
      setView("list");
      queryClient.invalidateQueries();
    },
    onError: (e) => setInError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  /** Back to a blank Add Purchase form (the switcher's Add tab, and
   * after an edit is cancelled / saved). */
  function resetForm() {
    setSupplier("");
    setSupplierId("");
    setLines([]);
    setNote("");
    clearPickedPhotos();
    setInError("");
    setEditingId(null);
    setEditingRef("");
    setExistingPhotos([]);
    setRemovedPhotoSlots([]);
  }

  /** Open the Edit form pre-filled from one purchase row: supplier,
   * note, lines (each carrying its purchase-item id + batch values)
   * and the current voucher photos. The location is the purchase's own
   * and never changes — the form shows it as fixed text. */
  function startEdit(pur: PurchaseRow) {
    setEditingId(pur.id);
    setEditingRef(pur.referenceNo);
    setSupplierId(pur.supplierId ?? "");
    setSupplier(pur.supplierId ? "" : pur.supplier);
    setNote(pur.note);
    setInLocation(pur.location as StockLocation);
    setLines(
      pur.items.map((it) => {
        const opt = flat.find((f) => f.option.id === it.optionId)?.option;
        return {
          itemId: it.id,
          optionId: it.optionId,
          qty: it.qty,
          costPrice: it.costPrice ?? "",
          sellingPrice: opt?.price ?? "",
          expiryDate: it.expiryDate ?? "",
          weightKg: opt && opt.weightKg > 0 ? opt.weightKg : "",
        };
      }),
    );
    clearPickedPhotos();
    setExistingPhotos(
      pur.imageUrls.flatMap((url, i) => (url ? [{ slot: i + 1, url }] : [])),
    );
    setRemovedPhotoSlots([]);
    setInError("");
    setNotice("");
    setView("edit");
  }

  const editPurchase = useMutation({
    mutationFn: async () => {
      if (editingId === null) throw new Error("Purchase မရွေးရသေးပါ");
      const res = await api.updatePurchase({
        purchaseId: editingId,
        supplier: supplier.trim(),
        supplierId: supplierId === "" ? undefined : supplierId,
        note: note.trim(),
        items: lines.map((l) => ({
          itemId: l.itemId,
          optionId: l.optionId,
          qty: Number(l.qty),
          costPrice: l.costPrice === "" ? undefined : Number(l.costPrice),
          expiryDate: l.expiryDate || undefined,
          sellingPrice: l.sellingPrice === "" ? undefined : Number(l.sellingPrice),
          weightKg: l.weightKg === "" ? undefined : Number(l.weightKg),
        })),
        viewerAuth,
      });
      // The voucher photos follow the same save: each "ဖယ်မယ်" clears
      // that exact slot first (freeing it), then fresh picks append
      // alongside the kept photos — untouched photos stay.
      for (const slot of removedPhotoSlots) {
        await api.setPurchaseImage({ purchaseId: res.id, slot, viewerAuth });
      }
      await attachPickedPhotos(res.id);
      return res;
    },
    onSuccess: (res) => {
      const ref = editingRef;
      resetForm();
      setNotice(
        `✓ Purchase ပြင်ပြီးပြီ — ${ref} · စုစုပေါင်း ${ks(res.totalCost)} (ကျန်ငွေ Due လည်း အသစ် ပြန်တွက်ပြီးပါပြီ)`,
      );
      setView("list");
      queryClient.invalidateQueries();
    },
    onError: (e) => setInError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  function submitPurchase() {
    if (lines.length === 0) {
      setInError("ပစ္စည်း အရင် ရှာထည့်ပါ");
      return;
    }
    if (view === "edit") {
      // A kept line may leave its cost blank (keep the batch cost —
      // the login cannot view costs); a NEW line must name one.
      if (
        lines.some(
          (l) => Number(l.qty) <= 0 || (l.itemId === undefined && l.costPrice === ""),
        )
      ) {
        setInError("လိုင်းတိုင်းမှာ အရေအတွက် ထည့်ပါ — လိုင်းအသစ်တွေမှာ ဝယ်ဈေးပါ ထည့်ပါ");
        return;
      }
      setInError("");
      editPurchase.mutate();
      return;
    }
    if (lines.some((l) => Number(l.qty) <= 0 || l.costPrice === "")) {
      setInError("လိုင်းတိုင်းမှာ အရေအတွက် နဲ့ ဝယ်ဈေး ထည့်ပါ");
      return;
    }
    setInError("");
    create.mutate();
  }

  // ---------- Excel import handlers ----------

  function openImport() {
    setImportOpen(true);
    setImpRows(null);
    setImpFileName("");
    setImpError("");
  }

  function downloadPurchaseTemplate() {
    const blob = new Blob(["\uFEFF" + PURCHASE_TEMPLATE_CSV], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "purchase-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  async function onPickPurchaseFile(file: File | undefined) {
    if (!file) return;
    setImpError("");
    try {
      const lower = file.name.toLowerCase();
      let grid: unknown[][];
      if (lower.endsWith(".csv")) {
        grid = parseCsv(await file.text());
      } else if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
        const XLSX = await import("xlsx");
        const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), {
          type: "array",
          cellDates: true,
        });
        const sheetName = wb.SheetNames[0];
        const sheet = sheetName ? wb.Sheets[sheetName] : undefined;
        if (!sheet) {
          setImpError("ဖိုင်ထဲမှာ sheet မတွေ့ပါ");
          return;
        }
        grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
          header: 1,
          defval: "",
        });
      } else {
        setImpError(".xlsx သို့မဟုတ် .csv ဖိုင်ပဲ ရပါတယ်");
        return;
      }
      const rows = buildPurchaseImportRows(grid, flat);
      if (rows.length === 0) {
        setImpRows(null);
        setImpError(
          "ဖိုင်ထဲမှာ အတန်း မတွေ့ပါ — ပထမအတန်းမှာ sku, qty, cost_price စတဲ့ header တွေ ပါရဲ့လား စစ်ပေးပါ",
        );
        return;
      }
      if (rows.length > 500) {
        setImpRows(null);
        setImpError("အတန်း ၅၀၀ ထက် များနေပါတယ် — ခွဲပြီး တင်ပေးပါ");
        return;
      }
      setImpFileName(file.name);
      setImpRows(rows);
    } catch {
      setImpError("ဖိုင် ဖတ်လို့ မရပါ — .xlsx / .csv ဖိုင် မှန်ရဲ့လား စစ်ပေးပါ");
    }
  }

  const doImportPurchase = useMutation({
    mutationFn: async (rows: PurchaseImportRow[]) => {
      const res = await api.importPurchase({
        supplier: supplier.trim(),
        supplierId: supplierId === "" ? undefined : supplierId,
        location: inLocation,
        viewerAuth,
        rows: rows.map((r) => ({
          sku: r.sku,
          qty: r.qty ?? 0,
          costPrice: r.costPrice ?? 0,
          expiryDate: r.expiryDate || undefined,
          sellingPrice: r.sellingPrice ?? undefined,
        })),
      });
      // Voucher photos picked on the form attach to the imported
      // purchase too (up to three), same as a manual Add.
      await attachPickedPhotos(res.id);
      return res;
    },
    onSuccess: (res) => {
      setImportOpen(false);
      setImpRows(null);
      setImpFileName("");
      setSupplier("");
      setSupplierId("");
      clearPickedPhotos();
      setNotice(
        `✓ Excel နဲ့ Purchase သွင်းပြီးပြီ — ${num(res.importedRows)} လိုင်း · ${locLabel(inLocation)} ကို Stock ဝင်ပြီ · စုစုပေါင်း ${ks(res.totalCost)}`,
      );
      setView("list");
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setImpError(e instanceof Error ? e.message : "သွင်းလို့ မရပါ — ပြန်စမ်းပေးပါ"),
  });

  function submitImportPurchase() {
    if (!impRows) return;
    // All-or-nothing: any flagged row blocks the whole file — nothing is
    // sent to the server until the file is clean.
    if (impRows.some((r) => r.error !== null)) {
      setImpError(
        "အမှားပါတဲ့ အတန်း ရှိနေလို့ ဖိုင်တစ်ခုလုံး မသွင်းပါ — အပေါ်မှာ ပြထားတဲ့ အမှားတွေ ပြင်ပြီး ပြန်တင်ပေးပါ",
      );
      return;
    }
    setImpError("");
    doImportPurchase.mutate(impRows);
  }

  const formTotal = lines.reduce(
    (s, l) => s + (Number(l.qty) || 0) * (Number(l.costPrice) || 0),
    0,
  );

  // Location scope first (Pyae, 2026-12-04): the general Purchase list
  // shows Yangon locations only and the MLM tab's list shows MLM
  // purchases only, so the two legs never mix in one list.
  const scopedPurchases = (purchases.data?.purchases ?? []).filter((pur) =>
    isMlmScope
      ? pur.location === mlmCode
      : mlmCode === undefined || pur.location !== mlmCode,
  );

  const purchaseRows = scopedPurchases.filter((pur) => {
    if (fLocation !== "all" && pur.location !== fLocation) return false;
    if (fPay !== "all" && pur.paymentStatus !== fPay) return false;
    const q = pFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      pur.referenceNo.toLowerCase().includes(q) ||
      pur.supplier.toLowerCase().includes(q) ||
      pur.items.some(
        (it) =>
          it.productName.toLowerCase().includes(q) ||
          it.optionName.toLowerCase().includes(q),
      )
    );
  });

  if (!canViewPurchase) {
    return (
      <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
        <p className="rounded-lg border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-3 text-sm font-semibold text-[var(--warn)]">
          🔒 Purchase ကြည့်ခွင့် မရှိပါ — purchase.view permission ရှိတဲ့
          role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      {/* Sub-view switcher: List Purchase | Add Purchase */}
      <div
        className="flex gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
        role="group"
        aria-label="Purchase ပုံစံ ရွေးရန်"
      >
        <button
          type="button"
          onClick={() => setView("list")}
          aria-pressed={view === "list"}
          className={`flex-1 rounded-md px-2 py-2 text-sm font-bold ${
            view === "list"
              ? "bg-[var(--accent)] text-[var(--accent-ink)]"
              : "text-[var(--dim)]"
          }`}
        >
          List Purchase
          {scopedPurchases.length > 0 && (
            <span className="ml-1.5 tabular-nums opacity-80">
              ({num(scopedPurchases.length)})
            </span>
          )}
        </button>
        {canAddPurchase && (
          <button
            type="button"
            onClick={() => {
              resetForm();
              setView("add");
            }}
            aria-pressed={view === "add"}
            className={`flex-1 rounded-md px-2 py-2 text-sm font-bold ${
              view === "add"
                ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                : "text-[var(--dim)]"
            }`}
          >
            Add Purchase
          </button>
        )}
      </div>

      {view === "list" && (
        <section aria-label="List Purchase" className="mt-3">
          {notice && (
            <p className="mb-2 text-sm font-semibold text-[var(--ok)]">{notice}</p>
          )}
          <input
            value={pFilter}
            onChange={(e) => setPFilter(e.target.value)}
            placeholder="Reference No / Supplier / ပစ္စည်းနာမည် ရှာပါ…"
            aria-label="Purchase ရှာရန်"
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
          />
          {/* Filters: the standard Date Range + location */}
          <div className="mt-2">
            <DateRangeFilter defaultPreset="thisYear" onChange={setPRange} />
          </div>
          {!isMlmScope && (
            <div className="mt-2">
              <label className={labelCls}>
                သွင်းတဲ့နေရာ
                <select
                  value={fLocation}
                  onChange={(e) => setFLocation(e.target.value)}
                  aria-label="နေရာနဲ့ စစ်ရန်"
                  className={`mt-0.5 ${inputCls}`}
                >
                  <option value="all">အားလုံး</option>
                  {stockLocs
                    .filter((loc) => loc.code !== mlmCode)
                    .map((loc) => (
                      <option key={loc.code} value={loc.code}>
                        {locLabel(loc.code)}
                      </option>
                    ))}
                </select>
              </label>
            </div>
          )}
          {/* Payment status filter: အားလုံး / Paid / Due */}
          <div
            className="mt-2 flex gap-1.5"
            role="group"
            aria-label="Payment status နဲ့ စစ်ရန်"
          >
            {(
              [
                ["all", "အားလုံး"],
                ["paid", "Paid"],
                ["due", "Due"],
              ] as ["all" | "paid" | "due", string][]
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                onClick={() => setFPay(v)}
                aria-pressed={fPay === v}
                className={`rounded-full px-3 py-1 text-[13px] font-bold ${
                  fPay === v
                    ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {(fLocation !== "all" || fPay !== "all") && (
            <button
              type="button"
              onClick={() => {
                setFLocation("all");
                setFPay("all");
              }}
              className="mt-1.5 text-[13px] font-semibold text-[var(--accent)] underline underline-offset-2"
            >
              Filter တွေ ရှင်းမယ်
            </button>
          )}

          {purchases.isPending && (
            <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
          )}
          {purchases.data && scopedPurchases.length === 0 && (
            <p className="py-10 text-center text-[var(--dim)]">
              {isMlmScope
                ? "MLM Purchase မရှိသေးပါ — «Add Purchase» နဲ့ Korea က ရောက်တဲ့ ပစ္စည်းကို MLM Warehouse ထဲ သွင်းပါ"
                : "ဝယ်ယူမှုမှတ်တမ်း မရှိသေးပါ — «Add Purchase» နဲ့ စဝယ်ပါ"}
            </p>
          )}
          {purchases.data &&
            scopedPurchases.length > 0 &&
            purchaseRows.length === 0 && (
              <p className="py-10 text-center text-[var(--dim)]">ရှာတာ မတွေ့ပါ</p>
            )}
          {purchaseRows.length > 0 && (
            <>
              <ExportButtons
                data={{
                  label: isMlmScope ? "MLM Purchase" : "Purchase",
                  filename: isMlmScope ? "mlm-purchase" : "purchase",
                  headers: [
                    "Date",
                    "Reference No",
                    "Supplier",
                    "Location",
                    "Items",
                    "Total Qty",
                    "Total amount",
                    "Total paid",
                    "Due",
                    "Payment Status",
                    "Note",
                  ],
                  rows: purchaseRows.map((pur) => [
                    fmtDateTime(pur.createdAt),
                    pur.referenceNo,
                    pur.supplier,
                    locLabel(pur.location),
                    pur.items
                      .map(
                        (it) =>
                          `${it.productName}${it.optionName ? ` (${it.optionName})` : ""} x ${it.qty}`,
                      )
                      .join("; "),
                    pur.items.reduce((sum, it) => sum + it.qty, 0),
                    pur.totalCost,
                    pur.paidAmount,
                    pur.dueAmount,
                    pur.paymentStatus === "paid" ? "Paid" : "Due",
                    pur.note,
                  ]),
                }}
              />
              <DataTable
                ariaLabel={isMlmScope ? "MLM Purchase" : "List Purchase"}
                minWidth={1120}
              >
                <thead>
                  <tr>
                    <Th>Action</Th>
                    <Th>Date</Th>
                    <Th>Reference No</Th>
                    <Th>Supplier</Th>
                    <Th>Location</Th>
                    <Th>Items</Th>
                    <Th numeric>Qty</Th>
                    <Th numeric>Total amount</Th>
                    <Th numeric>Total paid</Th>
                    <Th numeric>Due</Th>
                    <Th>Payment Status</Th>
                    <Th>Note</Th>
                  </tr>
                </thead>
                <tbody>
                  {purchaseRows.map((pur) => {
                    const totalQty = pur.items.reduce((sum, it) => sum + it.qty, 0);
                    const firstItem = pur.items[0];
                    const expanded = expandedId === pur.id;
                    // Cost columns only when the server sent costs to
                    // this login (staff without cost view get null).
                    const showItemCost = pur.items.some(
                      (it) => it.costPrice !== null,
                    );
                    return (
                      <Fragment key={pur.id}>
                        <tr>
                          <Td>
                            <ActionsMenu
                              ariaLabel={`${pur.referenceNo} Actions`}
                              items={[
                                {
                                  label: expanded ? "Close" : "View",
                                  ariaLabel: `${pur.supplier || "Purchase"} အသေးစိတ် ${expanded ? "ပိတ်မယ်" : "ကြည့်မယ်"}`,
                                  onClick: () =>
                                    setExpandedId(expanded ? null : pur.id),
                                },
                                canEditPurchase && {
                                  label: "Edit",
                                  ariaLabel: `${pur.referenceNo} Purchase ပြင်မယ်`,
                                  accent: true,
                                  onClick: () => startEdit(pur),
                                },
                              ]}
                            />
                          </Td>
                          <Td className="whitespace-nowrap text-[13px]">
                            {fmtDateTime(pur.createdAt)}
                          </Td>
                          <Td className="whitespace-nowrap font-semibold">{pur.referenceNo}</Td>
                          <Td className="min-w-40">
                            <span className="flex items-center gap-2">
                              {pur.imageUrl && (
                                <span className="relative shrink-0">
                                  <img
                                    src={pur.imageUrl}
                                    alt="Purchase ဘောင်ချာ ပုံ"
                                    className="h-9 w-9 rounded-md border border-[var(--border)] object-cover"
                                  />
                                  {pur.imageUrls.filter(Boolean).length > 1 && (
                                    <span className="absolute -right-1.5 -top-1.5 rounded-full bg-[var(--accent)] px-1 text-[10px] font-bold leading-4 text-[var(--on-accent)]">
                                      {num(pur.imageUrls.filter(Boolean).length)}
                                    </span>
                                  )}
                                </span>
                              )}
                              <span className="font-semibold">
                                {pur.supplier || "Supplier မထည့်ထား"}
                              </span>
                            </span>
                          </Td>
                          <Td className="whitespace-nowrap">→ {locLabel(pur.location)}</Td>
                          <Td className="min-w-44 text-[13px]">
                            {firstItem
                              ? `${firstItem.productName}${firstItem.optionName ? ` (${firstItem.optionName})` : ""}`
                              : "—"}
                            {pur.items.length > 1 && (
                              <span className="text-[var(--dim)]">
                                {" "}
                                +{num(pur.items.length - 1)} မျိုး
                              </span>
                            )}
                          </Td>
                          <Td numeric>{num(totalQty)} ခု</Td>
                          <Td numeric className="font-bold">{ks(pur.totalCost)}</Td>
                          <Td numeric>{ks(pur.paidAmount)}</Td>
                          <Td numeric>
                            {pur.dueAmount > 0 ? (
                              <span className="font-bold text-[var(--warn)]">
                                {ks(pur.dueAmount)}
                              </span>
                            ) : (
                              ks(0)
                            )}
                          </Td>
                          <Td>
                            <PayStatusBadge
                              status={pur.paymentStatus}
                              onClick={() => setPaymentsFor(pur.id)}
                              ariaLabel={`${pur.referenceNo} payment တွေ ကြည့်မယ်`}
                            />
                          </Td>
                          <Td className="min-w-32 text-[13px] text-[var(--dim)]">
                            {pur.note || "—"}
                          </Td>
                        </tr>
                        {expanded && (
                          <tr>
                            <Td colSpan={12}>
                              {/* View detail as a table (Pyae, 2026-12-09):
                                  Product | Qty | ဈေး | စုစုပေါင်း | Exp,
                                  columns aligned; note / Edit / invoice
                                  photo stay below the table. */}
                              <DataTable
                                ariaLabel={`${pur.referenceNo} ပစ္စည်းစာရင်း`}
                                minWidth={showItemCost ? 720 : 480}
                              >
                                <thead>
                                  <tr>
                                    <Th>Product</Th>
                                    <Th numeric>Qty</Th>
                                    {showItemCost && <Th numeric>ဈေး</Th>}
                                    {showItemCost && <Th numeric>စုစုပေါင်း</Th>}
                                    <Th>Exp</Th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {pur.items.map((it, i) => (
                                    <tr key={i}>
                                      <Td className="min-w-52 font-semibold">
                                        {it.productName}
                                        {it.optionName && (
                                          <span className="font-normal text-[var(--dim)]">
                                            {" "}
                                            ({it.optionName})
                                          </span>
                                        )}
                                      </Td>
                                      <Td numeric>{num(it.qty)}</Td>
                                      {showItemCost && (
                                        <Td numeric>
                                          {it.costPrice !== null
                                            ? ks(it.costPrice)
                                            : "—"}
                                        </Td>
                                      )}
                                      {showItemCost && (
                                        <Td numeric className="font-bold">
                                          {it.costPrice !== null
                                            ? ks(it.qty * it.costPrice)
                                            : "—"}
                                        </Td>
                                      )}
                                      <Td className="whitespace-nowrap">
                                        {it.expiryDate
                                          ? fmtDate(it.expiryDate)
                                          : "Expiry မရှိ"}
                                      </Td>
                                    </tr>
                                  ))}
                                </tbody>
                              </DataTable>
                              {pur.note && (
                                <p className="mt-1.5 text-[13px] text-[var(--dim)]">
                                  မှတ်ချက်: {pur.note}
                                </p>
                              )}
                              {pur.createdBy && (
                                <p className="mt-1.5 text-[13px] text-[var(--dim)]">
                                  ထည့်ခဲ့သူ:{" "}
                                  <span className="font-semibold text-[var(--text)]">
                                    {pur.createdBy}
                                  </span>{" "}
                                  · {fmtDateTime(pur.createdAt)}
                                </p>
                              )}
                              {pur.editedAt && (
                                <p className="mt-1.5 text-[13px] text-[var(--dim)]">
                                  ပြင်ခဲ့သူ:{" "}
                                  <span className="font-semibold text-[var(--text)]">
                                    {pur.editedBy || "—"}
                                  </span>{" "}
                                  · {fmtDateTime(pur.editedAt)}
                                </p>
                              )}
                              {canEditPurchase && (
                                <button
                                  type="button"
                                  onClick={() => startEdit(pur)}
                                  aria-label={`${pur.referenceNo} Purchase ပြင်မယ်`}
                                  className="mt-2 rounded-md border border-[var(--accent)] px-3 py-1.5 text-[13px] font-bold text-[var(--accent)]"
                                >
                                  Edit — Purchase ပြင်မယ်
                                </button>
                              )}
                              <PurchasePhotoEditor
                                purchaseId={pur.id}
                                imageUrls={pur.imageUrls}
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
        </section>
      )}

      {view !== "list" && (
        <section
          aria-label={view === "edit" ? "Purchase ပြင်ရန်" : "Add Purchase"}
          className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5"
        >
          <h2 className="text-[15px] font-bold text-[var(--text)]">
            {view === "edit" ? `Purchase ပြင်မယ် — ${editingRef}` : "Add Purchase"}
          </h2>
          <p className="mt-0.5 text-[13px] text-[var(--dim)]">
            {view === "edit"
              ? "ပြင်လိုက်ရင် မူလ batch တွေကို အရင် ပြန်ဖြုတ်ပြီး အသစ် ပြန်သွင်းပါမယ် — ရောင်းထွက်/ရွှေ့ပြီး ဖြစ်နေတဲ့ အရေအတွက်ထက် နည်းအောင် လျှော့လို့ မရပါ။ စုစုပေါင်း ပြောင်းရင် Supplier ကျန်ငွေ (Due) လည်း အလိုအလျောက် ပြန်တွက်ပါမယ်"
              : isMlmScope
                ? "Korea က ရောက်တဲ့ ပစ္စည်းကို MLM Warehouse ထဲ သွင်းပါတယ် — ဝယ်ဈေးက Korea → MLM အထိ ကုန်ကျစရိတ် ဖြစ်ပါတယ်။ ရန်ကုန် ပို့ခက Transfer မှာ kg နဲ့ ခွဲပြီး အရင်းထဲ ထည့်ပါမယ်"
                : "ဝယ်ဝင်တဲ့ ပစ္စည်းကို နေရာတစ်ခုထဲ သွင်းပါတယ် — Batch တိုင်းမှာ ဝယ်ဈေး + expiry သီးသန့် မှတ်ပါတယ်၊ ရောင်းရင် expiry အနီးဆုံး batch က အရင် လျော့ပါတယ် (FIFO)"}
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {isMlmScope || view === "edit" ? (
              <div>
                <span className={labelCls}>ဘယ်နေရာကို သွင်းမလဲ</span>
                <p className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-2 font-semibold text-[var(--text)]">
                  {locLabelMM(inLocation)}{" "}
                  <span className="text-xs font-medium text-[var(--dim)]">
                    {view === "edit"
                      ? "— Purchase ရဲ့ နေရာ (ပြောင်းလို့ မရပါ)"
                      : "— MLM Purchase မို့ နေရာ သတ်မှတ်ထားပြီး"}
                  </span>
                </p>
              </div>
            ) : (
              <label className={labelCls}>
                ဘယ်နေရာကို သွင်းမလဲ
                <select
                  value={inLocation}
                  onChange={(e) => setInLocation(e.target.value as StockLocation)}
                  aria-label="Stock သွင်းမည့်နေရာ"
                  className={`mt-0.5 ${inputCls}`}
                >
                  {stockLocs
                    .filter((loc) => loc.code !== mlmCode)
                    .map((loc) => (
                      <option key={loc.code} value={loc.code}>
                        {locLabelMM(loc.code)}
                      </option>
                    ))}
                </select>
              </label>
            )}
            <label className={labelCls}>
              Supplier (Contact မှာ မှတ်ထားသူ)
              <select
                value={supplierId}
                onChange={(e) =>
                  setSupplierId(e.target.value === "" ? "" : Number(e.target.value))
                }
                aria-label="မှတ်ထားတဲ့ Supplier ရွေးရန်"
                className={`mt-0.5 ${inputCls}`}
              >
                <option value="">— မရွေးထား —</option>
                {(suppliers.data?.suppliers ?? []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.businessName}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelCls}>
              Supplier နာမည် အလွတ် (စာရင်းမရှိရင် ဒီမှာ ရိုက်ပါ)
              <input
                {...FIELDS.createPurchase.supplier}
                value={supplier}
                onChange={(e) => setSupplier(e.target.value)}
                disabled={supplierId !== ""}
                aria-label="Supplier နာမည် အလွတ်"
                className={`mt-0.5 disabled:opacity-50 ${inputCls}`}
              />
            </label>
            <p className="text-xs text-[var(--dim)] sm:col-span-2">
              Contact က supplier ကို ရွေးရင် ဒီဝယ်ယူမှုက သူ့ရဲ့ ပေးရန်ကျန် (Due) ထဲ ဝင်သွားပါမယ် —
              အလွတ်နာမည်က မှတ်တမ်းအတွက်ပဲ ဖြစ်ပြီး Due မတက်ပါ
            </p>
            <label className={`${labelCls} sm:col-span-2`}>
              မှတ်ချက် (Note)
              <input
                {...FIELDS.createPurchase.note}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                aria-label="Purchase မှတ်ချက်"
                className={`mt-0.5 ${inputCls}`}
              />
            </label>
          </div>
          {/* Supplier invoice / voucher photos — up to three pages
              (Pyae, 2026-12-10), camera capture or gallery pick. Each
              photo removes on its own; a new pick is added, never a
              replacement. */}
          <div className="mt-3">
            <span className={labelCls}>
              Supplier ဘောင်ချာ / Invoice ပုံ ({num(photoCount)}/3) — invoice
              ၃ ရွက်အထိ တွဲလို့ရပါတယ်
            </span>
            <input
              ref={photoCameraRef}
              type="file"
              accept="image/jpeg,image/png"
              capture="environment"
              className="hidden"
              aria-label="Camera နဲ့ ဘောင်ချာ ပုံ ရိုက်မယ်"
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
              aria-label="Gallery က ဘောင်ချာ ပုံ ရွေးမယ်"
              onChange={(e) => {
                void onPickPurchasePhotos(e.target.files);
                e.target.value = "";
              }}
            />
            {photoCount > 0 && (
              <div className="mt-1.5 grid grid-cols-3 gap-2">
                {existingPhotos.map((ph, i) => (
                  <div key={`existing-${ph.slot}`}>
                    <img
                      src={ph.url}
                      alt={`Purchase ဘောင်ချာ ပုံ ${num(i + 1)}`}
                      className="h-28 w-full rounded-xl border border-[var(--border)] object-cover sm:h-36"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setExistingPhotos((prev) =>
                          prev.filter((x) => x.slot !== ph.slot),
                        );
                        setRemovedPhotoSlots((prev) => [...prev, ph.slot]);
                      }}
                      aria-label={`ဘောင်ချာ ပုံ ${num(i + 1)} ဖယ်မယ်`}
                      className="mt-1 w-full rounded-md px-2 py-1 text-[13px] font-bold text-[var(--danger)]"
                    >
                      ဖယ်မယ်
                    </button>
                  </div>
                ))}
                {pickedPhotos.map((ph, i) => (
                  <div key={`picked-${i}`}>
                    <img
                      src={ph.previewUrl}
                      alt={`Purchase ဘောင်ချာ ပုံ ${num(existingPhotos.length + i + 1)}`}
                      className="h-28 w-full rounded-xl border border-[var(--border)] object-cover sm:h-36"
                    />
                    <button
                      type="button"
                      onClick={() => removePickedPhoto(i)}
                      aria-label={`ဘောင်ချာ ပုံ ${num(existingPhotos.length + i + 1)} ဖယ်မယ်`}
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
          {view === "add" && (
            <>
              <button
                type="button"
                onClick={openImport}
                className="mt-3 w-full rounded-lg border border-[var(--accent)] py-2 font-bold text-[var(--accent)]"
              >
                Excel နဲ့ Purchase သွင်းမယ်
              </button>
              <p className="mt-1 text-xs text-[var(--dim)]">
                Excel / CSV ဖိုင်နဲ့ သွင်းရင်လည်း အပေါ်က Supplier နဲ့ သွင်းမယ့်နေရာကိုပဲ
                သုံးပါတယ်
              </p>
            </>
          )}
          <div className="mt-3">
            <PurchasePicker
              flat={flat}
              onPick={(f) =>
                setLines((prev) => [
                  ...prev,
                  {
                    optionId: f.option.id,
                    qty: "",
                    costPrice: "",
                    sellingPrice: f.option.price,
                    expiryDate: "",
                    weightKg: f.option.weightKg > 0 ? f.option.weightKg : "",
                  },
                ])
              }
            />
          </div>
          {lines.length > 0 && (
            <DataTable ariaLabel="Purchase ပစ္စည်းလိုင်းများ" minWidth={1080}>
              <thead>
                <tr>
                  <Th>Product</Th>
                  <Th numeric>အရေအတွက်</Th>
                  <Th numeric>ဝယ်ဈေး (1 ခု)</Th>
                  <Th numeric>အမြတ် %</Th>
                  <Th numeric>ရောင်းဈေး (1 ခု)</Th>
                  <Th>Expiry ရက်</Th>
                  <Th numeric>အလေးချိန် (၁ ခု · kg)</Th>
                  <Th numeric>စုစုပေါင်း</Th>
                  <Th><span className="sr-only">ဖယ်မယ်</span></Th>
                </tr>
              </thead>
              <tbody>
              {lines.map((l, i) => {
                const f = flat.find((x) => x.option.id === l.optionId);
                return (
                  <tr key={i}>
                    <Td className="min-w-56">
                      <span className="block text-sm font-semibold text-[var(--text)]">
                        {f ? optionLabel(f) : "—"}
                      </span>
                      <span className="block text-xs text-[var(--dim)]">
                        {f?.option.sku && <>SKU {f.option.sku}</>}
                        {f?.option.barcode && <> · {f.option.barcode}</>}
                      </span>
                      {l.itemId !== undefined && l.costPrice === "" && (
                        <span className="mt-0.5 block text-xs text-[var(--dim)]">
                          ဝယ်ဈေး မပြပါ — ချန်ထားရင် မူလ ဝယ်ဈေးအတိုင်း ထားပါမယ်
                        </span>
                      )}
                      {f && f.option.price === 0 && (
                        <span className="mt-0.5 block text-xs text-[var(--dim)]">
                          ရောင်းဈေး မရှိသေးပါ — အသစ် ထည့်ပါ
                        </span>
                      )}
                      {!(Number(l.weightKg) > 0) && (
                        <span className="mt-0.5 block text-xs text-[var(--dim)]">
                          အလေးချိန် ထည့်လိုက်ရင် product မှာ မှတ်သွားပါမယ် — transfer မှာ auto ပါလာမယ်
                        </span>
                      )}
                    </Td>
                    <Td numeric>
                      <input
                        {...FIELDS.createPurchase.items.qty}
                        type="number"
                        inputMode="numeric"
                        value={l.qty}
                        onChange={(e) =>
                          setLines((prev) =>
                            prev.map((x, xi) =>
                              xi === i
                                ? { ...x, qty: e.target.value === "" ? "" : Number(e.target.value) }
                                : x,
                            ),
                          )
                        }
                        aria-label={`လိုင်း ${i + 1} အရေအတွက်`}
                        className={`w-24 text-right tabular-nums ${inputCls}`}
                      />
                    </Td>
                    <Td numeric>
                      <input
                        {...FIELDS.createPurchase.items.costPrice}
                        type="number"
                        inputMode="numeric"
                        value={l.costPrice}
                        onChange={(e) =>
                          setLines((prev) =>
                            prev.map((x, xi) =>
                              xi === i
                                ? {
                                    ...x,
                                    costPrice: e.target.value === "" ? "" : Number(e.target.value),
                                  }
                                : x,
                            ),
                          )
                        }
                        aria-label={`လိုင်း ${i + 1} ဝယ်ဈေး`}
                        className={`w-32 text-right tabular-nums ${inputCls}`}
                      />
                    </Td>
                    <Td numeric>
                      <span
                        aria-label={`လိုင်း ${i + 1} အမြတ် ရာခိုင်နှုန်း`}
                        className="block rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-2 text-right tabular-nums text-[var(--text)]"
                      >
                        {l.costPrice !== "" &&
                        l.sellingPrice !== "" &&
                        Number(l.sellingPrice) > 0
                          ? `${(((Number(l.sellingPrice) - Number(l.costPrice)) / Number(l.sellingPrice)) * 100).toFixed(1)}%`
                          : "—"}
                      </span>
                    </Td>
                    <Td numeric>
                      <input
                        {...FIELDS.createPurchase.items.sellingPrice}
                        type="number"
                        inputMode="numeric"
                        value={l.sellingPrice}
                        onChange={(e) =>
                          setLines((prev) =>
                            prev.map((x, xi) =>
                              xi === i
                                ? {
                                    ...x,
                                    sellingPrice:
                                      e.target.value === "" ? "" : Number(e.target.value),
                                  }
                                : x,
                            ),
                          )
                        }
                        aria-label={`လိုင်း ${i + 1} ရောင်းဈေး`}
                        className={`w-32 text-right tabular-nums ${inputCls}`}
                      />
                    </Td>
                    <Td>
                      <input
                        type="date"
                        value={l.expiryDate}
                        onChange={(e) =>
                          setLines((prev) =>
                            prev.map((x, xi) => (xi === i ? { ...x, expiryDate: e.target.value } : x)),
                          )
                        }
                        aria-label={`လိုင်း ${i + 1} expiry ရက်`}
                        className={`w-40 ${inputCls}`}
                      />
                    </Td>
                    <Td numeric>
                      <input
                        {...FIELDS.createPurchase.items.weightKg}
                        type="number"
                        inputMode="decimal"
                        step="0.01"
                        value={l.weightKg}
                        onChange={(e) =>
                          setLines((prev) =>
                            prev.map((x, xi) =>
                              xi === i
                                ? {
                                    ...x,
                                    weightKg:
                                      e.target.value === "" ? "" : Number(e.target.value),
                                  }
                                : x,
                            ),
                          )
                        }
                        placeholder="ဥပမာ 0.25"
                        aria-label={`လိုင်း ${i + 1} အလေးချိန် kg`}
                        className={`w-28 text-right tabular-nums ${inputCls}`}
                      />
                    </Td>
                    <Td numeric className="font-bold">
                      {l.qty !== "" && l.costPrice !== ""
                        ? ks(Number(l.qty) * Number(l.costPrice))
                        : "—"}
                    </Td>
                    <Td>
                      <button
                        type="button"
                        onClick={() => setLines((prev) => prev.filter((_, xi) => xi !== i))}
                        aria-label={`လိုင်း ${i + 1} ဖယ်မယ်`}
                        className="shrink-0 rounded-md bg-[var(--danger-bg)] px-2.5 py-1 text-[13px] font-semibold text-[var(--danger)]"
                      >
                        ဖယ်မယ်
                      </button>
                    </Td>
                  </tr>
                );
              })}
              </tbody>
            </DataTable>
          )}
          {inError && (
            <p role="alert" className="mt-2 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]">
              {inError}
            </p>
          )}
          {formTotal > 0 && (
            <p className="mt-2 text-sm font-semibold text-[var(--text)]">
              စုစုပေါင်း ဝယ်ဈေး {ks(formTotal)}
            </p>
          )}
          <button
            type="button"
            onClick={submitPurchase}
            disabled={create.isPending || editPurchase.isPending}
            className="mt-3 w-full rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {view === "edit"
              ? editPurchase.isPending
                ? "သိမ်းနေပါတယ်…"
                : "ပြင်ဆင်ချက် သိမ်းမယ်"
              : create.isPending
                ? "သွင်းနေပါတယ်…"
                : `${locLabel(inLocation)} ကို Purchase သိမ်းမယ်`}
          </button>
          {view === "edit" && (
            <button
              type="button"
              onClick={() => {
                resetForm();
                setView("list");
              }}
              className="mt-2 w-full rounded-lg bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)]"
            >
              မပြင်တော့ပါ — စာရင်းကို ပြန်သွားမယ်
            </button>
          )}
          {flat.length === 0 && (
            <p className="mt-2 text-center text-sm text-[var(--warn)]">
              ပစ္စည်း မရှိသေးပါ — «ပစ္စည်းများ» tab မှာ အရင် ထည့်ပါ
            </p>
          )}
        </section>
      )}

      {importOpen && (
        <PurchaseImportModal
          fileName={impFileName}
          rows={impRows}
          error={impError}
          pending={doImportPurchase.isPending}
          locationLabel={locLabel(inLocation)}
          onDownloadTemplate={downloadPurchaseTemplate}
          onPickFile={(f) => void onPickPurchaseFile(f)}
          onImport={submitImportPurchase}
          onClose={() => setImportOpen(false)}
        />
      )}

      {paymentsFor !== null && (
        <PurchasePaymentsModal
          purchaseId={paymentsFor}
          onClose={() => setPaymentsFor(null)}
        />
      )}
    </div>
  );
}

/** Supplier invoice / voucher photos in the purchase detail (Pyae,
 * 2026-12-03; up to THREE pages since 2026-12-10 — an invoice is
 * sometimes 2–3 pages): shows every attached photo; with purchase.add
 * permission photos can also be added (camera capture with
 * capture="environment", rear camera, or gallery pick — several at
 * once) and each one removed on its own, uploaded immediately via
 * setPurchaseImage. A new photo is added alongside, never a
 * replacement. */
function PurchasePhotoEditor({
  purchaseId,
  imageUrls,
}: {
  purchaseId: number;
  imageUrls: (string | null)[];
}) {
  const { viewerAuth, can } = useAuth();
  const queryClient = useQueryClient();
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const canEdit = can("purchase.add");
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
        await api.setPurchaseImage({
          purchaseId,
          image: { dataBase64, mimeType },
          viewerAuth,
        });
      }
      queryClient.invalidateQueries();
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
      await api.setPurchaseImage({ purchaseId, slot, viewerAuth });
      queryClient.invalidateQueries();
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
        Supplier ဘောင်ချာ / Invoice ပုံ ({num(photos.length)}/3)
      </p>
      {canEdit && (
        <>
          <input
            ref={cameraRef}
            type="file"
            accept="image/jpeg,image/png"
            capture="environment"
            className="hidden"
            aria-label="Camera နဲ့ ဘောင်ချာ ပုံ ရိုက်မယ်"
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
            aria-label="Gallery က ဘောင်ချာ ပုံ ရွေးမယ်"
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
              <img
                src={ph.url}
                alt={`Purchase ဘောင်ချာ ပုံ ${num(i + 1)}`}
                className="max-h-64 w-full rounded-xl border border-[var(--border)] object-contain"
              />
              {canEdit && (
                <button
                  type="button"
                  onClick={() => void clearSlot(ph.slot)}
                  disabled={busy}
                  aria-label={`ဘောင်ချာ ပုံ ${num(i + 1)} ဖယ်မယ်`}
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
    </div>
  );
}

/** Search the catalog for the purchase picker: an exact barcode / SKU hit
 * ranks first, then anything whose product name, option name, brand,
 * description, SKU or barcode contains the typed text. (Same matching as
 * the Stock Transfer picker.) */
function matchCatalogOptions(flat: FlatOption[], rawQuery: string): FlatOption[] {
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

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => {
  detect: (source: HTMLVideoElement) => Promise<{ rawValue?: string }[]>;
};

/** Phone-camera barcode scan (BarcodeDetector) — the same scanner as the
 * Stock Transfer form. Where the browser has no BarcodeDetector or
 * camera, it says so plainly — typing the barcode / SKU still works. */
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

/** The ONE product field of Add Purchase (Pyae, 2026-12-01 — same unified
 * picker as Stock Transfers, replacing the "— ပစ္စည်း ရွေးပါ —" dropdown):
 * staff type a barcode, SKU, product name or description text and the
 * matches drop down as a popup list. An exact barcode/SKU + Enter — or a
 * single match + Enter — adds straight away; picking appends a purchase
 * line whose ရောင်းဈေး is prefilled with the option's current price. The
 * same product may be added again as another line (a second batch with a
 * different expiry / cost). The camera button beside the field opens the
 * phone-camera scan (Pyae, 2026-12-01 — same as the transfer form); a
 * scanned barcode / SKU feeds the same add path. */
function PurchasePicker({
  flat,
  onPick,
}: {
  flat: FlatOption[];
  onPick: (f: FlatOption) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanNote, setScanNote] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const results = useMemo(() => matchCatalogOptions(flat, query), [flat, query]);
  const showPopup = open && query.trim() !== "";

  function pick(f: FlatOption) {
    onPick(f);
    setQuery("");
    setOpen(false);
    setScanNote("");
    inputRef.current?.focus();
  }

  function addByCode(code: string): boolean {
    const q = code.trim().toLowerCase();
    if (!q) return false;
    const f = flat.find(
      (x) =>
        (x.option.barcode !== "" && x.option.barcode.toLowerCase() === q) ||
        (x.option.sku !== "" && x.option.sku.toLowerCase() === q),
    );
    if (!f) {
      setScanNote(`Barcode / SKU "${code.trim()}" မတွေ့ပါ`);
      return false; // scanner keeps running — staff can try another code
    }
    pick(f);
    setScanOpen(false);
    return true;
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
    <div>
      <div className="flex items-end gap-2">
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
              aria-label="ဝယ်မည့် ပစ္စည်း ရှာရန် — Barcode, SKU, နာမည် သို့မဟုတ် Description"
              aria-expanded={showPopup}
              className={`mt-0.5 ${inputCls}`}
            />
          </label>
          {showPopup && (
        <ul
          role="listbox"
          aria-label="ရှာတွေ့တဲ့ ပစ္စည်းများ"
          onMouseDown={(e) => e.preventDefault()}
          className="absolute left-0 top-full z-30 mt-1 max-h-72 w-full overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg"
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
                aria-label={`${optionLabel(f)} purchase ထဲ ထည့်မယ်`}
                className="flex w-full items-start gap-2 px-3 py-2 text-left"
              >
                <span className="min-w-0 flex-1">
                  {/* Name wraps to two lines (Pyae, 2026-12-11) —
                      same as the Transfer picker; the distinguishing
                      tail must stay visible, never "..." cut. */}
                  <span className="line-clamp-2 block break-words text-sm font-semibold leading-snug text-[var(--text)]">
                    {optionLabel(f)}
                  </span>
                  <span className="block truncate text-xs text-[var(--dim)]">
                    {f.product.brand && <>{f.product.brand} · </>}
                    {f.option.sku && <>SKU {f.option.sku} · </>}
                    {f.option.barcode && <>{f.option.barcode} · </>}
                    ရောင်းဈေး {f.option.price > 0 ? ks(f.option.price) : "မရှိသေး"}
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
              နောက်ထပ် {num(results.length - 12)} မျိုး ရှိသေးတယ် — စာလုံး ထပ်ရိုက်ပြီး
              ကျဉ်းရှာပါ
            </li>
          )}
          </ul>
          )}
        </div>
        <button
          type="button"
          onClick={() => setScanOpen(!scanOpen)}
          aria-pressed={scanOpen}
          aria-label="Camera နဲ့ Barcode ဖတ်မယ်"
          className="shrink-0 rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-sm font-bold text-[var(--text)]"
        >
          📷 Camera နဲ့ ဖတ်မယ်
        </button>
      </div>
      {scanNote && (
        <p role="alert" className="mt-1.5 text-[13px] font-semibold text-[var(--warn)]">
          {scanNote}
        </p>
      )}
      {scanOpen && (
        <CameraScanner onCode={addByCode} onClose={() => setScanOpen(false)} />
      )}
    </div>
  );
}

/** Excel / CSV purchase import popup (the UltimatePOS "Import Products"
 * idea, trimmed per clean & easy): the column list, a template download,
 * the file picker, then a preview of every row matched against the
 * catalog — product name, qty × cost, EXP, and the selling price
 * (current → new when the file changes it). Any flagged row disables the
 * import button: the file is all-or-nothing, so it must be fixed and
 * re-uploaded rather than partially imported. */
function PurchaseImportModal({
  fileName,
  rows,
  error,
  pending,
  locationLabel,
  onDownloadTemplate,
  onPickFile,
  onImport,
  onClose,
}: {
  fileName: string;
  rows: PurchaseImportRow[] | null;
  error: string;
  pending: boolean;
  locationLabel: string;
  onDownloadTemplate: () => void;
  onPickFile: (f: File | undefined) => void;
  onImport: () => void;
  onClose: () => void;
}) {
  const errorCount = rows?.filter((r) => r.error !== null).length ?? 0;
  const total =
    rows?.reduce((s, r) => s + (r.qty ?? 0) * (r.costPrice ?? 0), 0) ?? 0;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-lg font-bold text-[var(--text)]">
              Excel နဲ့ Purchase သွင်းမယ်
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

          <p className="text-[13px] text-[var(--dim)]">
            ဖိုင်ထဲက column တွေ — <strong>sku</strong> (ရှိပြီးသား SKU)၊{" "}
            <strong>qty</strong>၊ <strong>cost_price</strong> (ဝယ်ဈေး)၊{" "}
            <strong>exp_date</strong> (YYYY-MM-DD၊ မလိုရင် ချန်ထား)၊{" "}
            <strong>selling_price</strong> (ရောင်းဈေး ပြောင်းချင်မှ ဖြည့် —
            ချန်ထားရင် အရင်ဈေးအတိုင်း)။ သွင်းရင် {locationLabel} ကို
            Purchase တစ်ခု အဖြစ် ဝင်ပါမယ်။
          </p>
          <p className="mt-1 text-[13px] font-semibold text-[var(--warn)]">
            အမှား တစ်တန်း ပါရင် ဖိုင်တစ်ခုလုံး မသွင်းပါ — ပြင်ပြီး ပြန်တင်ပါ
          </p>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onDownloadTemplate}
              className="rounded-lg bg-[var(--ok)] px-3 py-2 text-sm font-bold text-white"
            >
              Template ဖိုင် ဒေါင်းမယ်
            </button>
            <label className="cursor-pointer rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-bold text-[var(--accent-ink)]">
              ဖိုင် ရွေးမယ် (.xlsx / .csv)
              <input
                type="file"
                accept=".xlsx,.xls,.csv"
                className="hidden"
                aria-label="Purchase Excel / CSV ဖိုင် ရွေးရန်"
                onChange={(e) => {
                  onPickFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </label>
          </div>
          {fileName && (
            <p className="mt-2 text-[13px] text-[var(--dim)]">ဖိုင်: {fileName}</p>
          )}

          {error && (
            <p
              role="alert"
              className="mt-2 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
            >
              {error}
            </p>
          )}

          {rows && rows.length > 0 && (
            <>
              <p className="mt-3 text-sm font-semibold text-[var(--text)]">
                {num(rows.length)} လိုင်း
                {errorCount > 0 ? (
                  <span className="text-[var(--danger)]">
                    {" "}
                    · အမှား {num(errorCount)} လိုင်း — ပြင်ပြီး ပြန်တင်ပါ
                  </span>
                ) : (
                  <span className="text-[var(--ok)]"> · အကုန် မှန်ပါတယ်</span>
                )}
              </p>
              <DataTable ariaLabel="Purchase import preview" minWidth={760}>
                <thead>
                  <tr>
                    <Th numeric>#</Th>
                    <Th>Product</Th>
                    <Th>SKU</Th>
                    <Th numeric>Qty</Th>
                    <Th numeric>ဝယ်ဈေး</Th>
                    <Th numeric>စုစုပေါင်း</Th>
                    <Th>Exp</Th>
                    <Th numeric>ရောင်းဈေး</Th>
                  </tr>
                </thead>
                <tbody>
                {rows.map((r) => (
                  <tr key={r.rowNo}>
                    <Td numeric className="text-[var(--dim)]">{r.rowNo}</Td>
                    <Td className="min-w-52 font-semibold">
                      {r.productLabel || r.sku || "—"}
                      {r.error && (
                        <span className="block text-xs font-semibold text-[var(--danger)]">{r.error}</span>
                      )}
                    </Td>
                    <Td className="whitespace-nowrap">{r.sku || "—"}</Td>
                    <Td numeric>{r.qty !== null ? num(r.qty) : "—"}</Td>
                    <Td numeric>{r.costPrice !== null ? ks(r.costPrice) : "—"}</Td>
                    <Td numeric className="font-bold">
                      {r.qty !== null && r.costPrice !== null ? ks(r.qty * r.costPrice) : "—"}
                    </Td>
                    <Td className="whitespace-nowrap">{r.expiryDate ? fmtDate(r.expiryDate) : "—"}</Td>
                    <Td numeric>
                      {r.currentPrice !== null ? (
                        r.sellingPrice !== null && r.sellingPrice !== r.currentPrice ? (
                          <>{ks(r.currentPrice)} → <span className="font-bold text-[var(--accent)]">{ks(r.sellingPrice)}</span></>
                        ) : (
                          <>{ks(r.currentPrice)} (မပြောင်း)</>
                        )
                      ) : "—"}
                    </Td>
                  </tr>
                ))}
                </tbody>
              </DataTable>
              {errorCount === 0 && (
                <p className="mt-2 text-sm font-semibold text-[var(--text)]">
                  စုစုပေါင်း ဝယ်ဈေး {ks(total)}
                </p>
              )}
            </>
          )}
        </div>
        <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onImport}
            disabled={!rows || rows.length === 0 || errorCount > 0 || pending}
            className="w-full rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {pending ? "သွင်းနေပါတယ်…" : "Purchase သွင်းမယ်"}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * View Payments for ONE purchase (the sample's first popup): purchase +
 * supplier summary, Paid/Due status, the payment records with edit /
 * delete, and "+ Add payment" while money is still due — which opens
 * the Add payment form (the sample's second popup) prefilled with the
 * remaining due. The add / edit / delete controls show only when the
 * logged-in role carries the purchase.payment permission (the server
 * enforces the same gate). Each payment can carry a screenshot /
 * receipt photo (Pyae, 2026-12-10). Skipped per the clean & easy
 * rule: Paid Notification, Payment Account, Print.
 */
function PurchasePaymentsModal({
  purchaseId,
  onClose,
}: {
  purchaseId: number;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { label: locLabel, visiblePaymentMethods } = useLocations();
  const { can, viewerAuth } = useAuth();
  /** Adding / editing / deleting a payment needs the purchase.payment
   * role permission (like Voucher Edit) — the server enforces it too. */
  const canPayment = can("purchase.payment");
  const q = useQuery({
    queryKey: ["purchasePayments", purchaseId],
    queryFn: () => api.getPurchasePayments({ purchaseId, viewerAuth }),
  });
  const [form, setForm] = useState<
    null | { mode: "add" } | { mode: "edit"; payment: PaymentRecord }
  >(null);
  const [formError, setFormError] = useState("");
  const [listError, setListError] = useState("");

  const done = () => {
    setForm(null);
    setFormError("");
    setListError("");
    queryClient.invalidateQueries();
  };
  const fail = (e: unknown) =>
    setFormError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ");

  const addMut = useMutation({
    mutationFn: async (v: PaymentFormValues) =>
      await api.addPurchasePayment({
        purchaseId,
        amount: v.amount,
        method: v.method,
        note: v.note,
        paidAt: v.paidAt || undefined,
        image: v.image,
        // Split transfer: every entered line in one save (server
        // checks the lines' total against the remaining due).
        lines: v.lines?.map((l) => ({
          amount: l.amount,
          method: l.method,
          note: l.note,
          paidAt: l.paidAt || undefined,
          image: l.image,
        })),
        viewerAuth,
      }),
    onSuccess: done,
    onError: fail,
  });
  const editMut = useMutation({
    mutationFn: async (v: PaymentFormValues & { paymentId: number }) =>
      await api.updatePurchasePayment({
        paymentId: v.paymentId,
        amount: v.amount,
        method: v.method,
        note: v.note,
        paidAt: v.paidAt || undefined,
        image: v.image,
        removeImage: v.removeImage,
        viewerAuth,
      }),
    onSuccess: done,
    onError: fail,
  });
  const delMut = useMutation({
    mutationFn: async (paymentId: number) =>
      await api.deletePurchasePayment({ paymentId, viewerAuth }),
    onSuccess: done,
    onError: (e) =>
      setListError(e instanceof Error ? e.message : "ဖျက်လို့ မရပါ"),
  });

  const pur = q.data?.purchase;
  const formHeader = pur && (
    <div className="rounded-lg bg-[var(--surface-alt)] px-3 py-2.5 text-sm text-[var(--text)]">
      <p>
        <span className="font-semibold text-[var(--dim)]">Supplier:</span>{" "}
        {pur.supplier || "Supplier မထည့်ထား"}
      </p>
      <p>
        <span className="font-semibold text-[var(--dim)]">Reference No:</span>{" "}
        {pur.referenceNo} · {locLabel(pur.location)}
      </p>
      <p>
        <span className="font-semibold text-[var(--dim)]">Total amount:</span>{" "}
        <span className="font-bold tabular-nums">{ks(pur.totalCost)}</span>
      </p>
      {pur.advanceBalance > 0 && (
        <p>
          <span className="font-semibold text-[var(--dim)]">Advance Balance:</span>{" "}
          <span className="tabular-nums">{ks(pur.advanceBalance)}</span>
        </p>
      )}
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-lg font-bold text-[var(--text)]">
              View Payments
              {pur && (
                <span className="ml-1.5 text-sm font-semibold text-[var(--dim)]">
                  ( {pur.referenceNo} )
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
          {pur && (
            <>
              <div className="text-sm text-[var(--text)]">
                <p>
                  <span className="font-semibold text-[var(--dim)]">Supplier:</span>{" "}
                  <span className="font-semibold">
                    {pur.supplier || "Supplier မထည့်ထား"}
                  </span>
                  {pur.supplierMobile && (
                    <span className="text-[var(--dim)]">
                      {" "}
                      · Mobile: {pur.supplierMobile}
                    </span>
                  )}
                </p>
                <p className="mt-0.5">
                  <span className="font-semibold text-[var(--dim)]">Date:</span>{" "}
                  {fmtDateTime(pur.createdAt)} ·{" "}
                  {locLabel(pur.location)}
                </p>
                <p className="mt-0.5">
                  <span className="font-semibold text-[var(--dim)]">
                    Purchase Status:
                  </span>{" "}
                  Received ·{" "}
                  <span className="font-semibold text-[var(--dim)]">
                    Payment Status:
                  </span>{" "}
                  <span
                    className={`font-bold ${
                      pur.paymentStatus === "paid"
                        ? "text-[var(--ok)]"
                        : "text-[var(--warn)]"
                    }`}
                  >
                    {pur.paymentStatus === "paid" ? "Paid" : "Due"}
                  </span>
                </p>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  Payment Status ကို တိုက်ရိုက် ပြောင်းလို့ မရပါ — payment
                  မှတ်တမ်းတွေ (ထည့် / ပြင် / ဖျက်) အတိုင်း အလိုအလျောက်
                  ပြောင်းပါတယ်။
                </p>
                {!canPayment && (
                  <p className="mt-0.5 text-xs font-semibold text-[var(--warn)]">
                    Payment ထည့်/ပြင်/ဖျက်ဖို့ permission လိုပါတယ် —
                    purchase.payment ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ်။
                  </p>
                )}
              </div>

              <div className="mt-3 space-y-1 rounded-lg bg-[var(--surface-alt)] px-3 py-2.5 text-sm">
                <div className="flex justify-between">
                  <span className="text-[var(--dim)]">Total amount</span>
                  <span className="font-bold tabular-nums text-[var(--text)]">
                    {ks(pur.totalCost)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[var(--dim)]">ပေးပြီးငွေ (Paid)</span>
                  <span className="font-bold tabular-nums text-[var(--text)]">
                    {ks(pur.paidAmount)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[var(--dim)]">ကျန်ငွေ (Due)</span>
                  <span
                    className={`font-bold tabular-nums ${
                      pur.dueAmount > 0 ? "text-[var(--warn)]" : "text-[var(--text)]"
                    }`}
                  >
                    {ks(pur.dueAmount)}
                  </span>
                </div>
                {pur.advanceBalance > 0 && (
                  <div className="flex justify-between">
                    <span className="text-[var(--dim)]">Advance Balance</span>
                    <span className="font-bold tabular-nums text-[var(--text)]">
                      {ks(pur.advanceBalance)}
                    </span>
                  </div>
                )}
              </div>

              {pur.dueAmount > 0 && canPayment && (
                <button
                  type="button"
                  onClick={() => {
                    setFormError("");
                    setForm({ mode: "add" });
                  }}
                  className="mt-3 w-full rounded-lg border border-[var(--accent)] py-2 font-bold text-[var(--accent)]"
                >
                  + Add payment
                </button>
              )}

              <h4 className="mt-4 text-sm font-bold text-[var(--text)]">
                Payment မှတ်တမ်း
              </h4>
              {listError && (
                <p
                  role="alert"
                  className="mt-1.5 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                >
                  {listError}
                </p>
              )}
              <PaymentsList
                payments={q.data?.payments ?? []}
                onEdit={(p) => {
                  setFormError("");
                  setForm({ mode: "edit", payment: p });
                }}
                onDelete={(p) => delMut.mutate(p.id)}
                deleting={delMut.isPending}
                canManage={canPayment}
              />
            </>
          )}
        </div>
        <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-lg bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)]"
          >
            Close
          </button>
        </div>
      </div>

      {form && pur && (
        <PaymentFormModal
          heading={form.mode === "add" ? "Add payment" : "Payment ပြင်မယ်"}
          header={formHeader}
          initial={
            form.mode === "add"
              ? {
                  amount: pur.dueAmount,
                  method: visiblePaymentMethods[0]?.code ?? "cash",
                  note: "",
                  paidAt: todayPaidAt(),
                }
              : {
                  amount: form.payment.amount,
                  method: form.payment.method,
                  note: form.payment.note,
                  paidAt: form.payment.paidAt.slice(0, 10),
                  imageUrl: form.payment.imageUrl,
                }
          }
          maxAmount={
            form.mode === "add"
              ? pur.dueAmount
              : pur.dueAmount + form.payment.amount
          }
          allowMultiple={form.mode === "add"}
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
  );
}
