import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { fileToBase64 } from "@hatch/space-sdk/client";
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { useAuth } from "./auth";
import { fmtDate, ks, num, type EditProductRequest, type Product } from "./lib";
import {
ActionsMenu,
DataTable,
ExpiryCell,
ExportButtons,
Td,
Th,
} from "./DataTable";

const FIELDS = actionFields<typeof Actions>();

type OptionDraft = {
  id?: number;
  name: string;
  sku: string;
  barcode: string;
  price: number | "";
  wholesalePrice: number | "";
  // Unit weight in kg — transfer shipping is allocated into item cost
  // by weight, so every option needs one (0/blank = not entered yet).
  weightKg: number | "";
};

type Draft = {
  id?: number;
  name: string;
  brand: string;
  category: string;
  description: string;
  imageUrl: string | null;
  lowStockThreshold: number | "";
  active: boolean;
  // Website paused flag — pushed to the website by the sync.
  paused: boolean;
  options: OptionDraft[];
};

type PickedImage = { dataBase64: string; mimeType: string; previewUrl: string };

const emptyDraft = (): Draft => ({
  name: "",
  brand: "",
  category: "",
  description: "",
  imageUrl: null,
  lowStockThreshold: 5,
  active: true,
  paused: false,
  options: [{ name: "", sku: "", barcode: "", price: "", wholesalePrice: "", weightKg: "" }],
});

function toDraft(p: Product): Draft {
  return {
    id: p.id,
    name: p.name,
    brand: p.brand,
    category: p.category,
    description: p.description,
    imageUrl: p.imageUrl,
    lowStockThreshold: p.lowStockThreshold,
    active: p.active,
    paused: p.paused,
    options: p.options.map((o) => ({
      id: o.id,
      name: o.name,
      sku: o.sku,
      barcode: o.barcode,
      price: o.price,
      wholesalePrice: o.wholesalePrice || "",
      weightKg: o.weightKg || "",
    })),
  };
}

// ---------- Excel / CSV bulk import ----------
//
// Columns (header row, case-insensitive; extra columns are ignored):
//   name*, brand, category, option, sku, barcode, price*, wholesale_price,
//   description
// Rows sharing a product name become options of ONE product.
// ALL-OR-NOTHING (Pyae's rule): if ANY row is flagged — name missing,
// price missing/invalid, SKU repeated inside the file, or SKU already in
// the catalog — the WHOLE file is refused and nothing is imported; a
// notification lists the duplicate SKUs so the file can be fixed and
// re-uploaded. Existing products are never updated by an import.
// (The price-update mode below follows the same all-or-nothing rule.)

type ImportRow = {
  rowNo: number; // spreadsheet row number (header = 1)
  name: string;
  brand: string;
  category: string;
  option: string;
  sku: string;
  barcode: string;
  price: number | null;
  wholesalePrice: number;
  description: string;
  error: string | null;
};

type ImportResult = {
  importedProducts: number;
  importedOptions: number;
};

// Sample rows: sku = barcode (the shop's rule, Pyae 2026-12-10) so
// staff copying the template fill both columns with the real barcode
// number instead of inventing a code.
const TEMPLATE_CSV = [
  "name,brand,category,option,sku,barcode,price,wholesale_price,description",
  'Anua Heartleaf 77 Soothing Toner 250ml,Anua,Toner,,8809640731433,8809640731433,45000,39000,"Soothing toner with 77% heartleaf extract — for sensitive skin"',
  "Kundal Honey & Macadamia Shampoo 500ml,Kundal,Shampoo,White Musk,8809560230011,8809560230011,32000,27000,Nature shampoo with honey and macadamia",
  "Kundal Honey & Macadamia Shampoo 500ml,Kundal,Shampoo,Cherry Blossom,8809560230028,8809560230028,32000,27000,Nature shampoo with honey and macadamia",
].join("\n");

const COLUMN_ALIASES: Record<string, string[]> = {
  name: ["name", "product", "product name"],
  brand: ["brand"],
  category: ["category"],
  option: ["option", "option name", "variation", "variant"],
  sku: ["sku"],
  barcode: ["barcode"],
  price: ["price", "retail", "retail price"],
  wholesalePrice: ["wholesale", "wholesale price", "wholesaleprice"],
  description: ["description", "desc"],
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

function parseMoney(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v ?? "").replace(/[,\s]/g, "");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function buildImportRows(grid: unknown[][], catalogProducts: Product[]): ImportRow[] {
  const headerRow = grid[0] ?? [];
  const colIndex = new Map<string, number>();
  headerRow.forEach((h, i) => {
    const norm = normalizeHeader(h);
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (aliases.some((a) => normalizeHeader(a) === norm) && !colIndex.has(field)) {
        colIndex.set(field, i);
      }
    }
  });
  const get = (cells: unknown[], field: string): unknown => {
    const i = colIndex.get(field);
    return i === undefined ? "" : cells[i];
  };

  // SKU (lowercased) → product name that already owns it in the catalog.
  const skuOwner = new Map<string, string>();
  for (const p of catalogProducts) {
    for (const o of p.options) {
      const key = o.sku.trim().toLowerCase();
      if (key) skuOwner.set(key, p.name);
    }
  }

  const out: ImportRow[] = [];
  const seenSku = new Map<string, number>(); // sku → first row number
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    if (cells.every((c) => cellText(c) === "")) continue; // blank line
    const rowNo = r + 1;
    const name = cellText(get(cells, "name"));
    const sku = cellText(get(cells, "sku"));
    const priceRaw = parseMoney(get(cells, "price"));
    const wholesaleRaw = parseMoney(get(cells, "wholesalePrice"));
    const price =
      priceRaw === null ? null : Math.round(priceRaw);
    let error: string | null = null;
    if (!name) {
      error = "ပစ္စည်းနာမည် မပါပါ";
    } else if (price === null || price < 0) {
      error = "ရောင်းဈေး မပါပါ / မမှန်ပါ";
    } else if (sku) {
      const key = sku.toLowerCase();
      const firstRow = seenSku.get(key);
      if (firstRow !== undefined) {
        error = `SKU ထပ်နေပါတယ် — အတန်း ${firstRow} နဲ့ တူနေပါတယ်`;
      } else {
        seenSku.set(key, rowNo);
        const owner = skuOwner.get(key);
        if (owner !== undefined) {
          error = `SKU ရှိပြီးသား — «${owner}» မှာ သုံးထားပါတယ်`;
        }
      }
    }
    out.push({
      rowNo,
      name,
      brand: cellText(get(cells, "brand")),
      category: cellText(get(cells, "category")),
      option: cellText(get(cells, "option")),
      sku,
      barcode: cellText(get(cells, "barcode")),
      price,
      wholesalePrice: wholesaleRaw === null || wholesaleRaw < 0 ? 0 : Math.round(wholesaleRaw),
      description: cellText(get(cells, "description")),
      error,
    });
  }
  return out;
}

// ---------- Price update: export → edit in Excel → re-import ----------
//
// Separate mode from the product import above: the export lists every
// option of one brand (or all brands) with its SKU, an option_id (so
// options without a SKU can still be matched), name/option for reading,
// and the current retail + wholesale prices. Pyae edits ONLY the price
// columns in Excel and re-imports; SKU is the key — rows are matched by
// option_id, then SKU, and only the two prices change.
// ALL-OR-NOTHING, NO SKIPPING (Pyae's final rule, same as the product
// import): if ANY row has an unknown SKU (not in the catalog) or a
// duplicate SKU in the file, the WHOLE file is refused — no price
// changes at all — and a notification lists the problem SKUs. Only SKUs
// in the list get their price changed; rows whose prices did not change
// are counted, not applied.

type PriceRow = {
  rowNo: number;
  sku: string;
  optionId: number | null;
  label: string; // "Product — Option" from the catalog match (or the file)
  oldPrice: number | null;
  newPrice: number | null;
  oldWholesalePrice: number | null;
  newWholesalePrice: number | null; // null = cell blank → keep current
  status: "changed" | "unchanged" | "error";
  error: string | null;
};

type PriceResult = {
  updated: number;
  unchanged: number;
  changes: {
    sku: string;
    name: string;
    oldPrice: number;
    newPrice: number;
    oldWholesalePrice: number;
    newWholesalePrice: number;
  }[];
};

const PRICE_COLUMN_ALIASES: Record<string, string[]> = {
  ...COLUMN_ALIASES,
  optionId: ["option id", "optionid", "id"],
};

function csvEscape(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildPriceExportCsv(products: Product[], brand: string): string {
  const lines = ["sku,option_id,name,brand,option,price,wholesale_price"];
  for (const p of products) {
    if (brand && p.brand !== brand) continue;
    for (const o of p.options) {
      lines.push(
        [
          csvEscape(o.sku),
          o.id,
          csvEscape(p.name),
          csvEscape(p.brand),
          csvEscape(o.name),
          o.price,
          o.wholesalePrice,
        ].join(","),
      );
    }
  }
  return lines.join("\n");
}

function buildPriceRows(grid: unknown[][], catalogProducts: Product[]): PriceRow[] {
  const headerRow = grid[0] ?? [];
  const colIndex = new Map<string, number>();
  headerRow.forEach((h, i) => {
    const norm = normalizeHeader(h);
    for (const [field, aliases] of Object.entries(PRICE_COLUMN_ALIASES)) {
      if (aliases.some((a) => normalizeHeader(a) === norm) && !colIndex.has(field)) {
        colIndex.set(field, i);
      }
    }
  });
  const get = (cells: unknown[], field: string): unknown => {
    const i = colIndex.get(field);
    return i === undefined ? "" : cells[i];
  };

  type Match = { product: Product; option: Product["options"][number] };
  const bySku = new Map<string, Match>();
  const byId = new Map<number, Match>();
  for (const p of catalogProducts) {
    for (const o of p.options) {
      byId.set(o.id, { product: p, option: o });
      const key = o.sku.trim().toLowerCase();
      if (key) bySku.set(key, { product: p, option: o });
    }
  }

  const out: PriceRow[] = [];
  const seenOptionIds = new Map<number, number>(); // option id → first row no
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    if (cells.every((c) => cellText(c) === "")) continue;
    const rowNo = r + 1;
    const sku = cellText(get(cells, "sku"));
    const idRaw = parseMoney(get(cells, "optionId"));
    const optionId = idRaw !== null && idRaw > 0 ? Math.round(idRaw) : null;
    const fileName = cellText(get(cells, "name"));
    const fileOption = cellText(get(cells, "option"));
    const newPriceRaw = parseMoney(get(cells, "price"));
    const newPrice = newPriceRaw === null ? null : Math.round(newPriceRaw);
    const wsText = cellText(get(cells, "wholesalePrice"));
    const wsRaw = wsText === "" ? null : parseMoney(wsText);
    const newWholesalePrice = wsRaw === null ? null : Math.round(wsRaw);

    const match =
      (optionId !== null ? byId.get(optionId) : undefined) ??
      (sku ? bySku.get(sku.toLowerCase()) : undefined);

    if (!match) {
      out.push({
        rowNo,
        sku,
        optionId,
        label: fileOption ? `${fileName} — ${fileOption}` : fileName || "—",
        oldPrice: null,
        newPrice,
        oldWholesalePrice: null,
        newWholesalePrice,
        status: "error",
        error: sku
          ? "SKU မတွေ့ပါ — catalog မှာ မရှိတဲ့ SKU ပါ"
          : "SKU မပါပါ — ဘယ် SKU ကို ဈေးပြောင်းရမလဲ မသိပါ",
      });
      continue;
    }

    const { product, option } = match;
    const label = option.name ? `${product.name} — ${option.name}` : product.name;
    const firstRow = seenOptionIds.get(option.id);
    let error: string | null = null;
    if (firstRow !== undefined) {
      error = `ဖိုင်ထဲမှာ ဒီ SKU ထပ်နေပါတယ် — အတန်း ${firstRow} နဲ့ တူနေပါတယ်`;
    } else {
      seenOptionIds.set(option.id, rowNo);
      if (newPrice === null || newPrice < 0) {
        error = "ရောင်းဈေး မပါပါ / မမှန်ပါ";
      } else if (wsText !== "" && (newWholesalePrice === null || newWholesalePrice < 0)) {
        error = "Wholesale ဈေး မမှန်ပါ";
      }
    }
    if (error) {
      out.push({
        rowNo,
        sku: option.sku || sku,
        optionId: option.id,
        label,
        oldPrice: option.price,
        newPrice,
        oldWholesalePrice: option.wholesalePrice,
        newWholesalePrice,
        status: "error",
        error,
      });
      continue;
    }
    const effWholesale = newWholesalePrice ?? option.wholesalePrice;
    const changed = newPrice !== option.price || effWholesale !== option.wholesalePrice;
    out.push({
      rowNo,
      sku: option.sku,
      optionId: option.id,
      label,
      oldPrice: option.price,
      newPrice,
      oldWholesalePrice: option.wholesalePrice,
      newWholesalePrice: effWholesale,
      status: changed ? "changed" : "unchanged",
      error: null,
    });
  }
  return out;
}

export function ProductsScreen({
  editProductRequest,
  onEditProductHandled,
}: {
  editProductRequest?: EditProductRequest | null;
  onEditProductHandled?: () => void;
}) {
  const queryClient = useQueryClient();
  const { can, viewerAuth, isAdmin } = useAuth();
  // Permission split (Pyae, 2026-12-11): photo-only staff
  // (products.photo) get this list read-only + a 📷 button per
  // product — no edit form, no create, no Excel import, no price
  // update. Each control below shows only with its own toggle; the
  // server refuses the same actions without it.
  const canView = can("products.view");
  const canAdd = can("products.add");
  const canEdit = can("products.edit");
  const canPhoto = can("products.photo");
  const canPriceUpdate = can("products.price_update");
  // Cost column (Pyae, 2026-12-11 — Admin could not see ဝယ်ဈေး
  // here at all): the catalog request carries viewerAuth so the
  // server can fill lastCost for an Admin login; every other login
  // gets null costs. The query key splits admin/staff (like the
  // Stock screen) so a cached Admin catalog can never be served to
  // a staff login on the same device after logout/login.
  const catalog = useQuery({
    queryKey: ["catalog", isAdmin ? "admin" : "staff"],
    queryFn: () => api.getCatalog({ viewerAuth }),
  });
  const showCost = isAdmin && (catalog.data?.canViewCost ?? false);
  const [search, setSearch] = useState("");
  // List filters (Pyae, 2026-12-10): Brand + Category + Stock
  // ရှိတယ်/ကုန်ပြီ dropdowns above the table, combined with search.
  // "" = all brands / all categories. ပုံမရှိ (2026-12-11) joins them
  // so photo-less products can be worked through in one pass.
  const [brandFilter, setBrandFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [stockFilter, setStockFilter] = useState<"all" | "in" | "out">("all");
  const [photoFilter, setPhotoFilter] = useState<"all" | "none">("all");
  // 📷 photo-only sheet: which product, the picked photo, its error,
  // and a one-line confirmation after a save.
  const [photoTarget, setPhotoTarget] = useState<Product | null>(null);
  const [photoPicked, setPhotoPicked] = useState<PickedImage | null>(null);
  const [photoError, setPhotoError] = useState("");
  const [photoNotice, setPhotoNotice] = useState("");
  const photoCameraRef = useRef<HTMLInputElement>(null);
  const photoGalleryRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [showOptions, setShowOptions] = useState(false);
  const [picked, setPicked] = useState<PickedImage | null>(null);
  const [imageCleared, setImageCleared] = useState(false);
  const [formError, setFormError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  // Excel / CSV bulk import state.
  const [importOpen, setImportOpen] = useState(false);
  const [importRows, setImportRows] = useState<ImportRow[] | null>(null);
  const [importFileName, setImportFileName] = useState("");
  const [importError, setImportError] = useState("");
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const importFileRef = useRef<HTMLInputElement>(null);

  // Price-update (export → edit → re-import) state.
  const [priceOpen, setPriceOpen] = useState(false);
  const [priceBrand, setPriceBrand] = useState("");
  const [priceRows, setPriceRows] = useState<PriceRow[] | null>(null);
  const [priceFileName, setPriceFileName] = useState("");
  const [priceError, setPriceError] = useState("");
  const [priceResult, setPriceResult] = useState<PriceResult | null>(null);
  const priceFileRef = useRef<HTMLInputElement>(null);

  // The quick price is just the first option's price — most products have a
  // single option, so the common path never opens the options section.
  const firstOption = draft?.options[0];
  const quickPrice: number | "" = firstOption ? firstOption.price : "";
  const hasVariations =
    !!draft && (draft.options.length > 1 || draft.options.some((o) => o.name.trim() !== ""));

  useEffect(() => {
    return () => {
      if (picked) URL.revokeObjectURL(picked.previewUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // "Edit" from a stock row: open that product's edit form once the
  // catalog has loaded, then consume the one-shot request.
  useEffect(() => {
    if (!editProductRequest || !catalog.data) return;
    // Photo-only logins never land in the edit form (server refuses
    // the save too) — consume the request and stay on the list.
    if (canEdit) {
      const p = catalog.data.products.find((x) => x.id === editProductRequest.productId);
      if (p) openEdit(p);
    }
    onEditProductHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editProductRequest, catalog.data]);

  function openNew() {
    setDraft(emptyDraft());
    setShowOptions(false);
    setPicked(null);
    setImageCleared(false);
    setFormError("");
  }

  function openEdit(p: Product) {
    const d = toDraft(p);
    setDraft(d);
    setShowOptions(d.options.length > 1 || d.options.some((o) => o.name.trim() !== ""));
    setPicked(null);
    setImageCleared(false);
    setFormError("");
  }

  function closeForm() {
    if (picked) URL.revokeObjectURL(picked.previewUrl);
    setPicked(null);
    setDraft(null);
    setFormError("");
  }

  async function onPickFile(file: File | undefined) {
    if (!file) return;
    if (file.type !== "image/jpeg" && file.type !== "image/png") {
      setFormError("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setFormError("ပုံက 5MB ထက် ကြီးနေပါတယ် — ပိုသေးတဲ့ ပုံ ရွေးပေးပါ");
      return;
    }
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      if (picked) URL.revokeObjectURL(picked.previewUrl);
      setPicked({ dataBase64, mimeType, previewUrl: URL.createObjectURL(file) });
      setImageCleared(false);
      setFormError("");
    } catch {
      setFormError("ပုံ ဖတ်လို့ မရပါ — နောက်တစ်ပုံ စမ်းကြည့်ပါ");
    }
  }

  function removeImage() {
    if (picked) URL.revokeObjectURL(picked.previewUrl);
    setPicked(null);
    setImageCleared(true);
  }

  // ---------- 📷 photo-only sheet (products.photo) ----------
  //
  // The whole flow is: tap 📷 on a row → camera or gallery → preview
  // → save. No edit form opens and no price/name/SKU field exists
  // here; setProductImage accepts the image and nothing else.

  function openPhotoSheet(p: Product) {
    setPhotoTarget(p);
    setPhotoPicked(null);
    setPhotoError("");
    setPhotoNotice("");
  }

  function closePhotoSheet() {
    if (photoPicked) URL.revokeObjectURL(photoPicked.previewUrl);
    setPhotoPicked(null);
    setPhotoTarget(null);
    setPhotoError("");
  }

  async function onPickPhotoFile(file: File | undefined) {
    if (!file) return;
    if (file.type !== "image/jpeg" && file.type !== "image/png") {
      setPhotoError("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setPhotoError("ပုံက 5MB ထက် ကြီးနေပါတယ် — ပိုသေးတဲ့ ပုံ ရွေးပေးပါ");
      return;
    }
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      if (photoPicked) URL.revokeObjectURL(photoPicked.previewUrl);
      setPhotoPicked({ dataBase64, mimeType, previewUrl: URL.createObjectURL(file) });
      setPhotoError("");
    } catch {
      setPhotoError("ပုံ ဖတ်လို့ မရပါ — နောက်တစ်ပုံ စမ်းကြည့်ပါ");
    }
  }

  const savePhoto = useMutation({
    mutationFn: async () => {
      if (!photoTarget || !photoPicked) throw new Error("ပုံ အရင် ရွေးပါ");
      return await api.setProductImage({
        productId: photoTarget.id,
        image: { dataBase64: photoPicked.dataBase64, mimeType: photoPicked.mimeType },
        viewerAuth,
      });
    },
    onSuccess: () => {
      const name = photoTarget?.name ?? "";
      closePhotoSheet();
      setPhotoNotice(`«${name}» ပုံ သိမ်းပြီးပြီ ✅`);
      queryClient.invalidateQueries({ queryKey: ["catalog"] });
    },
    onError: (e) =>
      setPhotoError(e instanceof Error ? e.message : "ပုံ သိမ်းလို့ မရပါ — ပြန်စမ်းပေးပါ"),
  });

  const save = useMutation({
    mutationFn: async (d: Draft) => {
      const saved = await api.saveProduct({
        id: d.id,
        name: d.name.trim(),
        brand: d.brand.trim(),
        category: d.category.trim(),
        description: d.description.trim(),
        lowStockThreshold: Number(d.lowStockThreshold) || 0,
        active: d.active,
        paused: d.paused,
        options: d.options.map((o) => ({
          id: o.id,
          name: o.name.trim(),
          sku: o.sku.trim(),
          barcode: o.barcode.trim(),
          price: Number(o.price) || 0,
          wholesalePrice: Number(o.wholesalePrice) || 0,
          weightKg: Number(o.weightKg) || 0,
        })),
        viewerAuth,
      });
      // Photo goes up right after the product exists (new products need
      // their id first). A cleared photo on an existing product is removed.
      // The picker only shows with products.photo, so this never fires
      // for a login the server would refuse.
      if (picked) {
        await api.setProductImage({
          productId: saved.id,
          image: { dataBase64: picked.dataBase64, mimeType: picked.mimeType },
          viewerAuth,
        });
      } else if (imageCleared && d.id) {
        await api.setProductImage({ productId: saved.id, viewerAuth });
      }
      return saved;
    },
    onSuccess: () => {
      closeForm();
      queryClient.invalidateQueries({ queryKey: ["catalog"] });
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  function submit() {
    if (!draft) return;
    if (!draft.name.trim()) {
      setFormError("ပစ္စည်းနာမည် ထည့်ပါ");
      return;
    }
    if (draft.options.some((o) => o.price === "" || Number(o.price) < 0)) {
      setFormError("ရောင်းဈေး ထည့်ပါ");
      return;
    }
    setFormError("");
    save.mutate(draft);
  }

  function openImport() {
    setImportOpen(true);
    setImportRows(null);
    setImportFileName("");
    setImportError("");
    setImportResult(null);
  }

  function closeImport() {
    setImportOpen(false);
    setImportRows(null);
    setImportResult(null);
    setImportError("");
  }

  function downloadTemplate() {
    const blob = new Blob(["\uFEFF" + TEMPLATE_CSV], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "products-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  async function onPickImportFile(file: File | undefined) {
    if (!file) return;
    setImportError("");
    setImportResult(null);
    try {
      const lower = file.name.toLowerCase();
      let grid: unknown[][];
      if (lower.endsWith(".csv")) {
        grid = parseCsv(await file.text());
      } else if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
        const XLSX = await import("xlsx");
        const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), {
          type: "array",
        });
        const sheetName = wb.SheetNames[0];
        const sheet = sheetName ? wb.Sheets[sheetName] : undefined;
        if (!sheet) {
          setImportError("ဖိုင်ထဲမှာ sheet မတွေ့ပါ");
          return;
        }
        grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
          header: 1,
          defval: "",
        });
      } else {
        setImportError(".xlsx သို့မဟုတ် .csv ဖိုင်ပဲ ရပါတယ်");
        return;
      }
      const rows = buildImportRows(grid, catalog.data?.products ?? []);
      if (rows.length === 0) {
        setImportRows(null);
        setImportError(
          "ဖိုင်ထဲမှာ အတန်း မတွေ့ပါ — ပထမအတန်းမှာ name, price စတဲ့ header တွေ ပါရဲ့လား စစ်ပေးပါ",
        );
        return;
      }
      if (rows.length > 2000) {
        setImportRows(null);
        setImportError("အတန်း ၂၀၀၀ ထက် များနေပါတယ် — ခွဲပြီး တင်ပေးပါ");
        return;
      }
      setImportFileName(file.name);
      setImportRows(rows);
    } catch {
      setImportError("ဖိုင် ဖတ်လို့ မရပါ — .xlsx / .csv ဖိုင် မှန်ရဲ့လား စစ်ပေးပါ");
    }
  }

  const doImport = useMutation({
    mutationFn: async (rows: ImportRow[]) =>
      await api.importProducts({
        rows: rows.map((r) => ({
          name: r.name,
          brand: r.brand,
          category: r.category,
          option: r.option,
          sku: r.sku,
          barcode: r.barcode,
          price: r.price ?? 0,
          wholesalePrice: r.wholesalePrice,
          description: r.description,
        })),
        viewerAuth,
      }),
    onSuccess: (res) => {
      setImportResult({
        importedProducts: res.importedProducts,
        importedOptions: res.importedOptions,
      });
      queryClient.invalidateQueries({ queryKey: ["catalog"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (e) =>
      setImportError(e instanceof Error ? e.message : "ထည့်လို့ မရပါ — ပြန်စမ်းပေးပါ"),
  });

  function submitImport() {
    if (!importRows) return;
    // All-or-nothing: any flagged row (above all a duplicate SKU) blocks
    // the whole file — nothing is sent to the server until the file is
    // clean, so it can never end up half-imported.
    if (importRows.some((r) => r.error !== null)) {
      setImportError(
        "အမှားပါတဲ့ အတန်း ရှိနေလို့ ဖိုင်တစ်ခုလုံး မထည့်ပါ — အပေါ်မှာ ပြထားတဲ့ အမှားတွေ ပြင်ပြီး ပြန်တင်ပေးပါ",
      );
      return;
    }
    setImportError("");
    doImport.mutate(importRows);
  }

  // ---------- price update handlers ----------

  function openPrice() {
    setPriceOpen(true);
    setPriceBrand("");
    setPriceRows(null);
    setPriceFileName("");
    setPriceError("");
    setPriceResult(null);
  }

  function closePrice() {
    setPriceOpen(false);
    setPriceRows(null);
    setPriceResult(null);
    setPriceError("");
  }

  function downloadPriceExport() {
    const all = catalog.data?.products ?? [];
    const csv = buildPriceExportCsv(all, priceBrand);
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = priceBrand
      ? `prices-${priceBrand.replace(/[^\w-]+/g, "_")}.csv`
      : "prices-all.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  async function onPickPriceFile(file: File | undefined) {
    if (!file) return;
    setPriceError("");
    setPriceResult(null);
    try {
      const lower = file.name.toLowerCase();
      let grid: unknown[][];
      if (lower.endsWith(".csv")) {
        grid = parseCsv(await file.text());
      } else if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
        const XLSX = await import("xlsx");
        const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), {
          type: "array",
        });
        const sheetName = wb.SheetNames[0];
        const sheet = sheetName ? wb.Sheets[sheetName] : undefined;
        if (!sheet) {
          setPriceError("ဖိုင်ထဲမှာ sheet မတွေ့ပါ");
          return;
        }
        grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
          header: 1,
          defval: "",
        });
      } else {
        setPriceError(".xlsx သို့မဟုတ် .csv ဖိုင်ပဲ ရပါတယ်");
        return;
      }
      const rows = buildPriceRows(grid, catalog.data?.products ?? []);
      if (rows.length === 0) {
        setPriceRows(null);
        setPriceError(
          "ဖိုင်ထဲမှာ အတန်း မတွေ့ပါ — export ထုတ်ထားတဲ့ ဖိုင်ကို ပြင်ပြီး ပြန်တင်တာ ဟုတ်ရဲ့လား စစ်ပေးပါ",
        );
        return;
      }
      if (rows.length > 2000) {
        setPriceRows(null);
        setPriceError("အတန်း ၂၀၀၀ ထက် များနေပါတယ် — ခွဲပြီး တင်ပေးပါ");
        return;
      }
      setPriceFileName(file.name);
      setPriceRows(rows);
    } catch {
      setPriceError("ဖိုင် ဖတ်လို့ မရပါ — .xlsx / .csv ဖိုင် မှန်ရဲ့လား စစ်ပေးပါ");
    }
  }

  const doPriceUpdate = useMutation({
    mutationFn: async (rows: PriceRow[]) =>
      await api.updatePrices({
        rows: rows.map((r) => ({
          sku: r.sku,
          optionId: r.optionId ?? undefined,
          price: r.newPrice ?? 0,
          wholesalePrice: r.newWholesalePrice ?? 0,
        })),
        viewerAuth,
      }),
    onSuccess: (res) => {
      setPriceResult({
        updated: res.updated,
        unchanged: res.unchanged,
        changes: res.changes,
      });
      queryClient.invalidateQueries({ queryKey: ["catalog"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (e) =>
      setPriceError(e instanceof Error ? e.message : "ဈေး update လုပ်လို့ မရပါ — ပြန်စမ်းပေးပါ"),
  });

  function submitPriceUpdate() {
    if (!priceRows) return;
    // All-or-nothing: any problem row (unknown SKU, duplicate SKU, bad
    // price) blocks the whole file — nothing is sent until the file is
    // clean, so prices can never end up half-updated.
    if (priceRows.some((r) => r.status === "error")) {
      setPriceError(
        "ပြဿနာရှိတဲ့ အတန်း ရှိနေလို့ ဖိုင်တစ်ခုလုံး update မလုပ်ပါ — အပေါ်မှာ ပြထားတဲ့ SKU တွေ ပြင်ပြီး ပြန်တင်ပေးပါ",
      );
      return;
    }
    // Send every row (changed + unchanged) so the server can re-validate
    // the whole file before applying anything.
    if (priceRows.every((r) => r.status !== "changed")) return;
    setPriceError("");
    doPriceUpdate.mutate(priceRows);
  }

  const priceBrands = Array.from(
    new Set((catalog.data?.products ?? []).map((p) => p.brand).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));
  const categories = Array.from(
    new Set((catalog.data?.products ?? []).map((p) => p.category).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));

  function setQuickPrice(value: number | "") {
    if (!draft) return;
    setDraft({
      ...draft,
      options: draft.options.map((o, i) => (i === 0 ? { ...o, price: value } : o)),
    });
  }

  function setQuickWeight(value: number | "") {
    if (!draft) return;
    setDraft({
      ...draft,
      options: draft.options.map((o, i) => (i === 0 ? { ...o, weightKg: value } : o)),
    });
  }

  const noPhotoCount = (catalog.data?.products ?? []).filter((p) => !p.imageUrl).length;
  const products = (catalog.data?.products ?? []).filter((p) => {
    if (brandFilter && p.brand !== brandFilter) return false;
    if (categoryFilter && p.category !== categoryFilter) return false;
    // ပုံမရှိ: only products with no photo yet — combines with the
    // search / brand / category / stock filters like the rest.
    if (photoFilter === "none" && p.imageUrl) return false;
    // Stock ရှိတယ် = any option still has stock; ကုန်ပြီ = none does.
    if (stockFilter === "in" && !p.options.some((o) => o.stock > 0)) return false;
    if (stockFilter === "out" && p.options.some((o) => o.stock > 0)) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      p.brand.toLowerCase().includes(q) ||
      p.category.toLowerCase().includes(q) ||
      p.options.some(
        (o) =>
          o.name.toLowerCase().includes(q) ||
          o.sku.toLowerCase().includes(q) ||
          o.barcode.toLowerCase().includes(q),
      )
    );
  });
  const productFiltering =
    search.trim() !== "" ||
    brandFilter !== "" ||
    categoryFilter !== "" ||
    stockFilter !== "all" ||
    photoFilter !== "all";

  const shownImageUrl = picked ? picked.previewUrl : imageCleared ? null : draft?.imageUrl;

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      {/* Search + action buttons: on phone/small screens the search
          takes its own line and the buttons wrap below it, so
          "+ ပစ္စည်းအသစ်" never runs off the right edge (Pyae,
          2026-12-10); desktop (lg) keeps the single row. */}
      <div className="flex flex-wrap items-center gap-2 lg:flex-nowrap">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="ပစ္စည်း / SKU / barcode ရှာပါ…"
          aria-label="ပစ္စည်းရှာရန်"
          className="w-full min-w-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)] lg:w-auto lg:flex-1"
        />
        {canAdd && (
          <button
            type="button"
            onClick={openImport}
            className="shrink-0 rounded-lg bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
          >
            Excel တင်မယ်
          </button>
        )}
        {canPriceUpdate && (
          <button
            type="button"
            onClick={openPrice}
            className="shrink-0 rounded-lg bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
          >
            ဈေး Update
          </button>
        )}
        {canAdd && (
          <button
            type="button"
            onClick={openNew}
            className="shrink-0 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--accent-ink)]"
          >
            + ပစ္စည်းအသစ်
          </button>
        )}
      </div>

      {/* Brand / Category / Stock filters — plain dropdowns above the
          table, like the Sales date filter (Pyae, 2026-12-10). */}
      <div className="mt-2 flex flex-wrap gap-2">
        <select
          value={brandFilter}
          onChange={(e) => setBrandFilter(e.target.value)}
          aria-label="Brand filter"
          className="min-w-[104px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          <option value="">Brand အားလုံး</option>
          {priceBrands.map((b) => (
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
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <select
          value={stockFilter}
          onChange={(e) => setStockFilter(e.target.value as "all" | "in" | "out")}
          aria-label="Stock filter"
          className="min-w-[104px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          <option value="all">Stock အားလုံး</option>
          <option value="in">Stock ရှိတယ်</option>
          <option value="out">Stock ကုန်ပြီ</option>
        </select>
        <select
          value={photoFilter}
          onChange={(e) => setPhotoFilter(e.target.value as "all" | "none")}
          aria-label="Photo filter"
          className="min-w-[104px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          <option value="all">ပုံ အားလုံး</option>
          <option value="none">ပုံမရှိ ({num(noPhotoCount)})</option>
        </select>
      </div>

      {photoNotice && (
        <p
          role="status"
          className="mt-2 rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]"
        >
          {photoNotice}
        </p>
      )}

      {/* Products list — table like Stock (Pyae, 2026-12-09): ONE row
          per product option — Action (Edit), photo thumb + name,
          SKU/barcode, brand, category, Retail price, Wholesale price,
          total stock (view-only; per-location detail lives in Stock),
          nearest expiry (Pyae, 2026-12-11 — same badge cell as Stock,
          right after Total Stock, so expiry is glanceable here too).
          Admin logins also get a ဝယ်ဈေး (နောက်ဆုံး) column after
          Wholesale Price (Pyae, 2026-12-11 — Admin could not see
          cost here at all): the latest batch's cost, server-filled
          only for Admin, so the column simply does not exist for
          Manager / Cashier / photo-only logins (export included).
          The edit form and option editing are unchanged; only the
          list became a table. Phone: horizontal scroll. */}
      {catalog.isPending && <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
      {catalog.data && products.length === 0 && (
        <p className="py-10 text-center text-[var(--dim)]">
          {search.trim()
            ? `«${search.trim()}» နဲ့ ကိုက်တဲ့ ပစ္စည်း မတွေ့ပါ`
            : productFiltering
              ? "ဒီ filter နဲ့ ကိုက်တဲ့ ပစ္စည်း မတွေ့ပါ"
              : canAdd
                ? "ပစ္စည်း မရှိသေးပါ — «+ ပစ္စည်းအသစ်» နှိပ်ပြီး စထည့်ပါ"
                : "ပစ္စည်း မရှိသေးပါ"}
        </p>
      )}
      {products.length > 0 && (
        <>
          {canView && (
          <ExportButtons
            data={{
              label: "Products",
              filename: "products",
              headers: [
                "Product",
                "Option",
                "SKU",
                "Barcode",
                "Brand",
                "Category",
                "Retail Price",
                "Wholesale Price",
                ...(showCost ? ["Purchase Price (Last Cost)"] : []),
                "Total Stock",
                "Expiry",
                "Active",
              ],
              rows: products.flatMap((p) =>
                p.options.map((o) => [
                  p.name,
                  o.name,
                  o.sku,
                  o.barcode,
                  p.brand,
                  p.category,
                  o.price,
                  o.wholesalePrice,
                  ...(showCost ? [o.lastCost ?? ""] : []),
                  o.stock,
                  o.nextExpiry ? fmtDate(o.nextExpiry) : "",
                  p.active ? "Yes" : "No",
                ]),
              ),
            }}
          />
          )}
          <DataTable ariaLabel="Products" minWidth={showCost ? 1240 : 1100}>
            <thead>
              <tr>
                <Th>Action</Th>
                <Th>Product</Th>
                <Th>SKU / Barcode</Th>
                <Th>Brand</Th>
                <Th>Category</Th>
                <Th numeric>Retail Price</Th>
                <Th numeric>Wholesale Price</Th>
                {showCost && <Th numeric>ဝယ်ဈေး (နောက်ဆုံး)</Th>}
                <Th numeric>Total Stock</Th>
                <Th>Expiry</Th>
              </tr>
            </thead>
            <tbody>
              {products.flatMap((p) =>
                p.options.map((o) => (
                  <tr key={o.id} className={p.active ? "" : "opacity-55"}>
                    <Td>
                      <span className="flex items-center gap-1.5">
                        <ActionsMenu
                          ariaLabel={`${p.name} Actions`}
                          items={[
                            canEdit && {
                              label: "Edit",
                              ariaLabel: `${p.name} ပြင်မယ်`,
                              onClick: () => openEdit(p),
                            },
                          ]}
                        />
                        {canPhoto && (
                          <button
                            type="button"
                            onClick={() => openPhotoSheet(p)}
                            aria-label={`${p.name} ပုံ ထည့်မယ်`}
                            title="ပုံ ထည့်မယ်"
                            className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[15px] leading-tight"
                          >
                            📷
                          </button>
                        )}
                      </span>
                    </Td>
                    <Td className="min-w-56">
                      <span className="flex items-center gap-2.5">
                        {p.imageUrl ? (
                          <img
                            src={p.imageUrl}
                            alt={`${p.name} ပုံ`}
                            className="h-10 w-10 shrink-0 rounded-md border border-[var(--border)] object-cover"
                            loading="lazy"
                          />
                        ) : (
                          <span
                            aria-hidden="true"
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-[var(--surface-alt)] text-[var(--dim)]"
                          >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                              <rect x="3" y="3" width="18" height="18" rx="2" />
                              <circle cx="9" cy="9" r="2" />
                              <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
                            </svg>
                          </span>
                        )}
                        <span className="font-medium">
                          {p.name}
                          {o.name && <span className="text-[var(--dim)]"> ({o.name})</span>}
                          {!p.active && (
                            <span className="ml-2 text-xs font-semibold text-[var(--danger)]">
                              ရပ်ထားသည်
                            </span>
                          )}
                        </span>
                      </span>
                    </Td>
                    <Td className="whitespace-nowrap tabular-nums">
                      {o.sku || o.barcode ? (
                        <>
                          {o.sku && <span className="block">{o.sku}</span>}
                          {o.barcode && (
                            <span className="block text-xs text-[var(--dim)]">{o.barcode}</span>
                          )}
                        </>
                      ) : (
                        "—"
                      )}
                    </Td>
                    <Td className="whitespace-nowrap">{p.brand || "—"}</Td>
                    <Td className="whitespace-nowrap">{p.category || "—"}</Td>
                    <Td numeric className="font-semibold">{ks(o.price)}</Td>
                    <Td numeric>{o.wholesalePrice > 0 ? ks(o.wholesalePrice) : "—"}</Td>
                    {showCost && (
                      <Td numeric>{o.lastCost !== null ? ks(o.lastCost) : "—"}</Td>
                    )}
                    <Td numeric className="font-semibold">{num(o.stock)} ခု</Td>
                    <ExpiryCell expiryDate={o.nextExpiry} />
                  </tr>
                )),
              )}
            </tbody>
          </DataTable>
        </>
      )}

      {draft && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <h2 className="text-lg font-extrabold text-[var(--text)]">
                {draft.id ? "ပစ္စည်း ပြင်မယ်" : "ပစ္စည်းအသစ် ထည့်မယ်"}
              </h2>
              <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                နာမည် နဲ့ ရောင်းဈေး ပဲ မဖြစ်မနေ လိုပါတယ် — ကျန်တာ နောက်မှ ဖြည့်လို့ရပါတယ်။
              </p>

              {/* Photo — website မှာ ပြမယ့် ပုံ */}
              <div className="mt-3">
                <span className="text-sm font-semibold text-[var(--text)]">
                  ပုံ <span className="font-normal text-[var(--dim)]">(website မှာ ပြမယ်)</span>
                </span>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/jpeg,image/png"
                  className="hidden"
                  aria-label="ပစ္စည်းပုံ ရွေးရန်"
                  onChange={(e) => {
                    void onPickFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                {!canPhoto ? (
                  shownImageUrl ? (
                    <img
                      src={shownImageUrl}
                      alt="ပစ္စည်းပုံ preview"
                      className="mt-1.5 h-44 w-full rounded-xl border border-[var(--border)] object-cover"
                    />
                  ) : (
                    <p className="mt-1.5 text-[13px] text-[var(--dim)]">
                      ပုံ ထည့်ခွင့် မရှိပါ — «Product ပုံ ထည့်ခွင့်» toggle ရှိတဲ့သူက စာရင်းထဲက 📷 နဲ့ ထည့်ပေးပါလိမ့်မယ်
                    </p>
                  )
                ) : shownImageUrl ? (
                  <div className="mt-1.5">
                    <img
                      src={shownImageUrl}
                      alt="ပစ္စည်းပုံ preview"
                      className="h-44 w-full rounded-xl border border-[var(--border)] object-cover"
                    />
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={() => fileRef.current?.click()}
                        className="rounded-md bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
                      >
                        ပုံ ပြောင်းမယ်
                      </button>
                      <button
                        type="button"
                        onClick={removeImage}
                        className="rounded-md px-3.5 py-2 text-sm font-bold text-[var(--danger)]"
                      >
                        ပုံ ဖယ်မယ်
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="mt-1.5 flex w-full flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-6 text-[var(--dim)]"
                  >
                    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <circle cx="9" cy="9" r="2" />
                      <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
                    </svg>
                    <span className="text-sm font-semibold">ပုံ ထည့်ရန် နှိပ်ပါ</span>
                    <span className="text-xs">JPG / PNG · 5MB အောက်</span>
                  </button>
                )}
              </div>

              <div className="mt-3 space-y-3">
                <div>
                  <label htmlFor="p-name" className="text-sm font-semibold text-[var(--text)]">ပစ္စည်းနာမည် *</label>
                  <input
                    {...FIELDS.saveProduct.name}
                    id="p-name"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    placeholder="ဥပမာ — Anua Heartleaf Toner 250ml"
                    className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]"
                  />
                </div>

                {!showOptions && (
                  <>
                    <div>
                      <label htmlFor="p-price" className="text-sm font-semibold text-[var(--text)]">ရောင်းဈေး (Ks) *</label>
                      <input
                        type="number"
                        inputMode="numeric"
                        min={0}
                        id="p-price"
                        value={quickPrice}
                        onChange={(e) =>
                          setQuickPrice(e.target.value === "" ? "" : Number(e.target.value))
                        }
                        placeholder="ဥပမာ — 67000"
                        aria-label="ရောင်းဈေး"
                        className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-right font-bold tabular-nums text-[var(--text)]"
                      />
                    </div>
                    <div>
                      <label htmlFor="p-weight" className="text-sm font-semibold text-[var(--text)]">
                        အလေးချိန် (၁ ခု · kg){" "}
                        <span className="font-normal text-[var(--dim)]">
                          — Transfer ပို့ခ ကို kg နဲ့ ခွဲပြီး အရင်းထဲ ထည့်ဖို့
                        </span>
                      </label>
                      <input
                        {...FIELDS.saveProduct.options.weightKg}
                        type="number"
                        inputMode="decimal"
                        step="0.01"
                        id="p-weight"
                        value={firstOption ? firstOption.weightKg : ""}
                        onChange={(e) =>
                          setQuickWeight(e.target.value === "" ? "" : Number(e.target.value))
                        }
                        placeholder="ဥပမာ — 0.25"
                        aria-label="အလေးချိန် kg"
                        className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-right tabular-nums text-[var(--text)]"
                      />
                    </div>
                  </>
                )}

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="p-brand" className="text-sm font-semibold text-[var(--text)]">Brand</label>
                    <input
                      {...FIELDS.saveProduct.brand}
                      id="p-brand"
                      value={draft.brand}
                      onChange={(e) => setDraft({ ...draft, brand: e.target.value })}
                      placeholder="Anua"
                      className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="p-cat" className="text-sm font-semibold text-[var(--text)]">Category</label>
                    <input
                      {...FIELDS.saveProduct.category}
                      id="p-cat"
                      value={draft.category}
                      onChange={(e) => setDraft({ ...draft, category: e.target.value })}
                      placeholder="Toner"
                      className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="p-desc" className="text-sm font-semibold text-[var(--text)]">
                    Description <span className="font-normal text-[var(--dim)]">(website မှာ ပြမယ်)</span>
                  </label>
                  <textarea
                    {...FIELDS.saveProduct.description}
                    id="p-desc"
                    value={draft.description}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                    placeholder="ပစ္စည်းအကြောင်း အကျဉ်းချုပ် ရေးပါ — ဘယ်လို အသားအရေအတွက်၊ ဘယ်လို သုံးရမယ်…"
                    rows={4}
                    className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]">
                    Stock သတိပေးချက် (အောက်ရောက်ရင်)
                    <input
                      {...FIELDS.saveProduct.lowStockThreshold}
                      type="number"
                      value={draft.lowStockThreshold}
                      aria-label="Stock သတိပေးချက် အရေအတွက်"
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          lowStockThreshold: e.target.value === "" ? "" : Number(e.target.value),
                        })
                      }
                      className="w-20 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-right tabular-nums text-[var(--text)]"
                    />
                  </label>
                  <label className="flex min-h-9 items-center gap-2 text-sm font-semibold text-[var(--text)]">
                    <input
                      type="checkbox"
                      checked={draft.active}
                      onChange={(e) => setDraft({ ...draft, active: e.target.checked })}
                      className="h-5 w-5 accent-[#d7427e]"
                    />
                    ရောင်းမယ် (Active)
                  </label>
                  <label className="flex min-h-9 items-center gap-2 text-sm font-semibold text-[var(--text)]">
                    <input
                      type="checkbox"
                      checked={draft.paused}
                      onChange={(e) => setDraft({ ...draft, paused: e.target.checked })}
                      className="h-5 w-5 accent-[#d7427e]"
                    />
                    Website မှာ ရပ်ထားမယ် (Paused)
                  </label>
                </div>

                {/* Options / SKU / barcode — collapsed by default; the quick
                    path above is all a single-option product needs. */}
                <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)]">
                  <button
                    type="button"
                    onClick={() => setShowOptions((v) => !v)}
                    aria-expanded={showOptions}
                    className="flex w-full items-center justify-between px-3.5 py-3 text-left"
                  >
                    <span className="text-sm font-semibold text-[var(--text)]">
                      Option / SKU / Barcode အသေးစိတ်
                      {hasVariations && (
                        <span className="ml-2 font-normal text-[var(--dim)]">
                          option {num(draft.options.length)} ခု
                        </span>
                      )}
                    </span>
                    <span aria-hidden="true" className="text-[var(--dim)]">{showOptions ? "▾" : "▸"}</span>
                  </button>
                  {showOptions && (
                    <div className="border-t border-[var(--border)] px-3.5 py-3">
                      <p className="text-[13px] text-[var(--dim)]">
                        Shade / အမျိုးအစား မရှိရင် option တစ်ခုပဲ ထားပါ — SKU နဲ့ barcode က stock control အတွက်ပါ။
                      </p>
                      <DataTable ariaLabel="Product options" minWidth={980}>
                        <thead>
                          <tr>
                            <Th>Option နာမည်</Th>
                            <Th numeric>Retail ဈေး Ks *</Th>
                            <Th numeric>Wholesale ဈေး</Th>
                            <Th numeric>အလေးချိန် kg (၁ ခု)</Th>
                            <Th>SKU</Th>
                            <Th>Barcode</Th>
                            <Th><span className="sr-only">ဖယ်မယ်</span></Th>
                          </tr>
                        </thead>
                        <tbody>
                        {draft.options.map((o, i) => (
                          <tr key={i}>
                            <Td>
                              <input value={o.name} onChange={(e) => setDraft({ ...draft, options: draft.options.map((x, xi) => xi === i ? { ...x, name: e.target.value } : x) })} placeholder="Option နာမည် (ဥပမာ White Musk)" aria-label={`Option ${i + 1} နာမည်`} className="w-44 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm text-[var(--text)]" />
                            </Td>
                            <Td numeric>
                              <input {...FIELDS.saveProduct.options.price} value={o.price} type="number" inputMode="numeric" onChange={(e) => setDraft({ ...draft, options: draft.options.map((x, xi) => xi === i ? { ...x, price: e.target.value === "" ? "" : Number(e.target.value) } : x) })} placeholder="Retail ဈေး Ks *" aria-label={`Option ${i + 1} Retail ရောင်းဈေး`} className="w-32 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-right text-sm font-bold tabular-nums text-[var(--text)]" />
                            </Td>
                            <Td numeric>
                              <input {...FIELDS.saveProduct.options.wholesalePrice} value={o.wholesalePrice} type="number" inputMode="numeric" onChange={(e) => setDraft({ ...draft, options: draft.options.map((x, xi) => xi === i ? { ...x, wholesalePrice: e.target.value === "" ? "" : Number(e.target.value) } : x) })} placeholder="Wholesale ဈေး (မရှိရင် Retail ဈေး)" aria-label={`Option ${i + 1} Wholesale ရောင်းဈေး`} className="w-36 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-right text-sm tabular-nums text-[var(--text)]" />
                            </Td>
                            <Td numeric>
                              <input {...FIELDS.saveProduct.options.weightKg} value={o.weightKg} type="number" inputMode="decimal" step="0.01" onChange={(e) => setDraft({ ...draft, options: draft.options.map((x, xi) => xi === i ? { ...x, weightKg: e.target.value === "" ? "" : Number(e.target.value) } : x) })} placeholder="အလေးချိန် kg (၁ ခု) — ပို့ခ ခွဲဖို့" aria-label={`Option ${i + 1} အလေးချိန် kg`} className="w-32 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-right text-sm tabular-nums text-[var(--text)]" />
                            </Td>
                            <Td>
                              <input value={o.sku} onChange={(e) => setDraft({ ...draft, options: draft.options.map((x, xi) => xi === i ? { ...x, sku: e.target.value } : x) })} placeholder="SKU" aria-label={`Option ${i + 1} SKU`} className="w-36 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm text-[var(--text)]" />
                            </Td>
                            <Td>
                              <input value={o.barcode} onChange={(e) => setDraft({ ...draft, options: draft.options.map((x, xi) => xi === i ? { ...x, barcode: e.target.value } : x) })} placeholder="Barcode နံပါတ်" aria-label={`Option ${i + 1} Barcode`} className="w-40 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm text-[var(--text)]" />
                            </Td>
                            <Td>
                              {draft.options.length > 1 && (
                                <button type="button" onClick={() => setDraft({ ...draft, options: draft.options.filter((_, xi) => xi !== i) })} aria-label={`Option ${i + 1} ဖယ်မယ်`} className="whitespace-nowrap text-sm font-semibold text-[var(--danger)]">ဒီ option ဖယ်မယ်</button>
                              )}
                            </Td>
                          </tr>
                        ))}
                        </tbody>
                      </DataTable>
                      <button
                        type="button"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            options: [
                              ...draft.options,
                              { name: "", sku: "", barcode: "", price: "", wholesalePrice: "", weightKg: "" },
                            ],
                          })
                        }
                        className="mt-2 rounded-md bg-[var(--surface-alt)] px-4 py-2 text-sm font-bold text-[var(--text)]"
                      >
                        + Option ထပ်ထည့်မယ်
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
            <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {formError && (
                <p role="alert" className="mb-2 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                  {formError}
                </p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={closeForm}
                  className="flex-1 rounded-lg bg-[var(--surface-alt)] py-3 font-bold text-[var(--text)]"
                >
                  မလုပ်တော့ပါ
                </button>
                <button
                  type="button"
                  onClick={submit}
                  disabled={save.isPending}
                  className="flex-1 rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--accent-ink)] disabled:opacity-50"
                >
                  {save.isPending ? "သိမ်းနေပါတယ်…" : "သိမ်းမယ်"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 📷 photo-only sheet — camera/gallery → preview → save.
          No other field exists here (products.photo, 2026-12-11). */}
      {photoTarget && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <h2 className="text-lg font-extrabold text-[var(--text)]">📷 ပုံ ထည့်မယ်</h2>
              <p className="mt-0.5 text-sm font-semibold text-[var(--text)]">
                {photoTarget.name}
                {photoTarget.brand && (
                  <span className="font-normal text-[var(--dim)]"> · {photoTarget.brand}</span>
                )}
              </p>
              <input
                ref={photoCameraRef}
                type="file"
                accept="image/jpeg,image/png"
                capture="environment"
                className="hidden"
                aria-label={`Camera နဲ့ ${photoTarget.name} ပုံ ရိုက်မယ်`}
                onChange={(e) => {
                  void onPickPhotoFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <input
                ref={photoGalleryRef}
                type="file"
                accept="image/jpeg,image/png"
                className="hidden"
                aria-label={`Gallery က ${photoTarget.name} ပုံ ရွေးမယ်`}
                onChange={(e) => {
                  void onPickPhotoFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              {(photoPicked || photoTarget.imageUrl) && (
                <img
                  src={photoPicked ? photoPicked.previewUrl : (photoTarget.imageUrl ?? "")}
                  alt={`${photoTarget.name} ပုံ preview`}
                  className="mt-3 h-56 w-full rounded-xl border border-[var(--border)] object-cover"
                />
              )}
              {!photoPicked && photoTarget.imageUrl && (
                <p className="mt-1.5 text-[13px] text-[var(--dim)]">
                  အခု ရှိတဲ့ ပုံပါ — အသစ် ရွေးရင် အစားထိုးသွားမယ်
                </p>
              )}
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => photoCameraRef.current?.click()}
                  className="flex flex-col items-center gap-1 rounded-xl border-2 border-dashed border-[var(--border)] bg-[var(--surface)] px-3 py-5 text-[var(--dim)]"
                >
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                    <circle cx="12" cy="13" r="3" />
                  </svg>
                  <span className="text-sm font-semibold">Camera နဲ့ ရိုက်မယ်</span>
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
                  <span className="text-sm font-semibold">Gallery က ရွေးမယ်</span>
                </button>
              </div>
              <p className="mt-1.5 text-xs text-[var(--dim)]">JPG / PNG · 5MB အောက်</p>
              {photoError && (
                <p
                  role="alert"
                  className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]"
                >
                  {photoError}
                </p>
              )}
              <div className="mt-4 flex gap-2">
                <button
                  type="button"
                  onClick={closePhotoSheet}
                  className="flex-1 rounded-xl bg-[var(--surface-alt)] py-3 text-base font-bold text-[var(--text)]"
                >
                  မလုပ်တော့ပါ
                </button>
                <button
                  type="button"
                  disabled={!photoPicked || savePhoto.isPending}
                  onClick={() => savePhoto.mutate()}
                  className="flex-1 rounded-xl bg-[var(--accent)] py-3 text-base font-bold text-[var(--accent-ink)] disabled:opacity-50"
                >
                  {savePhoto.isPending ? "သိမ်းနေပါတယ်…" : "ပုံ သိမ်းမယ်"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {importOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <h2 className="text-lg font-extrabold text-[var(--text)]">
                Excel / CSV နဲ့ ပစ္စည်း ထည့်မယ်
              </h2>
              <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                Column တွေ — name*, brand, category, option, sku, barcode, price*,
                wholesale_price, description။ နာမည်တူတဲ့ အတန်းတွေက ပစ္စည်းတစ်ခုရဲ့
                option တွေ ဖြစ်သွားပါမယ်။ Stock အရေအတွက် မပါပါ — stock ကို Purchase
                ကနေ သွင်းရပါမယ်။ <span className="font-semibold text-[var(--text)]">စည်းမျဉ်း — SKU တစ်ခုခု ထပ်နေရင် (ဖိုင်ထဲမှာ ဖြစ်ဖြစ်၊ ရှိပြီးသားနဲ့ ဖြစ်ဖြစ်) ဖိုင်တစ်ခုလုံး မထည့်ပါ၊ တစ်ခုမှ မဝင်ပါ။</span>
              </p>

              <input
                ref={importFileRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                className="hidden"
                aria-label="Excel / CSV ဖိုင် ရွေးရန်"
                onChange={(e) => {
                  void onPickImportFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={downloadTemplate}
                  className="rounded-md bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
                >
                  Template ဒေါင်းမယ် (CSV)
                </button>
                <button
                  type="button"
                  onClick={() => importFileRef.current?.click()}
                  className="rounded-md bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--accent-ink)]"
                >
                  ဖိုင် ရွေးမယ် (.xlsx / .csv)
                </button>
              </div>
              {importFileName && (
                <p className="mt-2 text-[13px] text-[var(--dim)]">
                  ဖိုင် — <span className="font-semibold text-[var(--text)]">{importFileName}</span>
                </p>
              )}

              {importError && (
                <p role="alert" className="mt-3 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                  {importError}
                </p>
              )}

              {importRows && !importResult && (
                <div className="mt-3">
                  <p className="text-sm font-semibold text-[var(--text)]">
                    မှန်တဲ့ အတန်း {num(importRows.filter((r) => r.error === null).length)} ·{" "}
                    <span className="text-[var(--danger)]">
                      အမှားပါတဲ့ အတန်း {num(importRows.filter((r) => r.error !== null).length)}
                    </span>
                  </p>
                  {importRows.some((r) => r.error !== null) ? (
                    <div className="mt-2 rounded-xl bg-[var(--danger-bg)] px-3 py-2.5">
                      <p className="text-sm font-bold text-[var(--danger)]">
                        ဒီဖိုင်ကို မထည့်ပါ — ဖိုင်တစ်ခုလုံး ရပ်လိုက်ပါတယ် (တစ်ခုမှ မဝင်ပါ)
                      </p>
                      <p className="mt-0.5 text-[13px] text-[var(--danger)]">
                        SKU ထပ်နေတာ / အမှားပါတာ တစ်ခုခု ရှိရင် တစ်ချို့ ဝင်ပြီး
                        တစ်ချို့ မဝင်တာ မဖြစ်အောင် အားလုံး ရပ်လိုက်တာပါ။ အောက်က
                        အတန်းတွေ ပြင်ပြီး ဖိုင်ပြန်တင်ပေးပါ။
                      </p>
                      <DataTable ariaLabel="အမှားပါတဲ့ အတန်းများ" minWidth={640}>
                        <thead><tr><Th numeric>အတန်း</Th><Th>SKU</Th><Th>Product</Th><Th>အမှား</Th></tr></thead>
                        <tbody>
                        {importRows.filter((r) => r.error !== null).map((r) => (
                          <tr key={`dup-${r.rowNo}`}>
                            <Td numeric>{r.rowNo}</Td>
                            <Td className="whitespace-nowrap">{r.sku || "SKU မပါ"}</Td>
                            <Td className="min-w-44 font-semibold">{r.name || "—"}</Td>
                            <Td className="min-w-52 font-semibold text-[var(--danger)]">{r.error}</Td>
                          </tr>
                        ))}
                        </tbody>
                      </DataTable>
                    </div>
                  ) : (
                    <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                      အမှား မရှိပါ — အတန်းအားလုံး တစ်ခါတည်း ဝင်ပါမယ်။
                    </p>
                  )}
                  <DataTable ariaLabel="Import preview" minWidth={760}>
                    <thead><tr><Th numeric>အတန်း</Th><Th>Product</Th><Th>Option</Th><Th>SKU</Th><Th>Barcode</Th><Th numeric>ဈေး</Th><Th numeric>Wholesale</Th><Th>အမှား</Th></tr></thead>
                    <tbody>
                    {importRows.map((r) => (
                      <tr key={r.rowNo}>
                        <Td numeric className="text-[var(--dim)]">{r.rowNo}</Td>
                        <Td className="min-w-44 font-semibold">{r.name || "—"}</Td>
                        <Td>{r.option || "—"}</Td>
                        <Td className="whitespace-nowrap">{r.sku || "—"}</Td>
                        <Td className="whitespace-nowrap">{r.barcode || "—"}</Td>
                        <Td numeric>{r.price !== null ? ks(r.price) : "ဈေး မပါ"}</Td>
                        <Td numeric>{r.wholesalePrice > 0 ? ks(r.wholesalePrice) : "—"}</Td>
                        <Td className="min-w-40 font-semibold text-[var(--danger)]">{r.error || "—"}</Td>
                      </tr>
                    ))}
                    </tbody>
                  </DataTable>
                </div>
              )}

              {importResult && (
                <div className="mt-3">
                  <p className="rounded-xl bg-[var(--ok-bg)] px-3 py-2.5 text-sm font-bold text-[var(--ok)]">
                    ထည့်ပြီးပါပြီ — ပစ္စည်းအသစ် {num(importResult.importedProducts)} မျိုး ·
                    option {num(importResult.importedOptions)} ခု (အတန်းအားလုံး ဝင်ပါတယ်)
                  </p>
                </div>
              )}
            </div>
            <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {importResult ? (
                <button
                  type="button"
                  onClick={closeImport}
                  className="w-full rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--accent-ink)]"
                >
                  ပိတ်မယ်
                </button>
              ) : (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={closeImport}
                    className="flex-1 rounded-lg bg-[var(--surface-alt)] py-3 font-bold text-[var(--text)]"
                  >
                    မလုပ်တော့ပါ
                  </button>
                  <button
                    type="button"
                    onClick={submitImport}
                    disabled={
                      doImport.isPending ||
                      !importRows ||
                      importRows.length === 0 ||
                      importRows.some((r) => r.error !== null)
                    }
                    className="flex-1 rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--accent-ink)] disabled:opacity-50"
                  >
                    {doImport.isPending
                      ? "ထည့်နေပါတယ်…"
                      : importRows && importRows.some((r) => r.error !== null)
                        ? "အမှား ပြင်ပြီးမှ ထည့်လို့ရပါမယ်"
                        : `ထည့်မယ်${importRows ? ` (${num(importRows.length)} တန်း)` : ""}`}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {priceOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <h2 className="text-lg font-extrabold text-[var(--text)]">
                ဈေး Update — Export → Excel မှာ ပြင် → ပြန်တင်
              </h2>
              <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                ၁။ Brand ရွေးပြီး ဈေးစာရင်း ထုတ်ပါ။ ၂။ Excel မှာ price နဲ့
                wholesale_price column တွေပဲ ပြင်ပါ (sku နဲ့ option_id ကို
                မပြောင်းပါနဲ့)။ ၃။ ပြင်ပြီးသား ဖိုင်ကို ပြန်တင်ပါ — ဈေးပဲ
                ပြောင်းပါမယ်၊ ပစ္စည်းအသစ် မထည့်ပါ။ <span className="font-semibold text-[var(--text)]">စည်းမျဉ်း — SKU တစ်ခုခု မတွေ့တာ / ထပ်နေတာ ပါရင် ဖိုင်တစ်ခုလုံး update မလုပ်ပါ၊ ဈေး တစ်ခုမှ မပြောင်းပါ။</span>
              </p>

              <div className="mt-3">
                <label htmlFor="price-brand" className="text-sm font-semibold text-[var(--text)]">
                  Brand ရွေးရန်
                </label>
                <div className="mt-1 flex gap-2">
                  <select
                    id="price-brand"
                    value={priceBrand}
                    onChange={(e) => setPriceBrand(e.target.value)}
                    className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]"
                  >
                    <option value="">Brand အားလုံး</option>
                    {priceBrands.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={downloadPriceExport}
                    disabled={!catalog.data || catalog.data.products.length === 0}
                    className="shrink-0 rounded-md bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)] disabled:opacity-50"
                  >
                    ဈေးစာရင်း ထုတ်မယ် (CSV)
                  </button>
                </div>
                <p className="mt-1 text-[13px] text-[var(--dim)]">
                  Export မှာ လက်ရှိ ရောင်းဈေး + wholesale ဈေး ပါပါတယ် — Excel
                  မှာ ဖွင့်ပြီး ဈေးတွေ ပြင်လို့ရပါတယ်။
                </p>
              </div>

              <input
                ref={priceFileRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                className="hidden"
                aria-label="ပြင်ပြီးသား ဈေးဖိုင် ရွေးရန်"
                onChange={(e) => {
                  void onPickPriceFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <div className="mt-3">
                <button
                  type="button"
                  onClick={() => priceFileRef.current?.click()}
                  className="rounded-md bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--accent-ink)]"
                >
                  ပြင်ပြီးသား ဖိုင် တင်မယ် (.xlsx / .csv)
                </button>
                {priceFileName && (
                  <p className="mt-2 text-[13px] text-[var(--dim)]">
                    ဖိုင် — <span className="font-semibold text-[var(--text)]">{priceFileName}</span>
                  </p>
                )}
              </div>

              {priceError && (
                <p role="alert" className="mt-3 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                  {priceError}
                </p>
              )}

              {priceRows && !priceResult && (
                <div className="mt-3">
                  <p className="text-sm font-semibold text-[var(--text)]">
                    ဈေးပြောင်းမယ့် အတန်း{" "}
                    {num(priceRows.filter((r) => r.status === "changed").length)} ·{" "}
                    မပြောင်းတဲ့ အတန်း{" "}
                    {num(priceRows.filter((r) => r.status === "unchanged").length)}
                    {priceRows.some((r) => r.status === "error") && (
                      <>
                        {" "}·{" "}
                        <span className="text-[var(--danger)]">
                          ပြဿနာရှိတဲ့ အတန်း{" "}
                          {num(priceRows.filter((r) => r.status === "error").length)}
                        </span>
                      </>
                    )}
                  </p>
                  {priceRows.some((r) => r.status === "error") ? (
                    <div className="mt-2 rounded-xl bg-[var(--danger-bg)] px-3 py-2.5">
                      <p className="text-sm font-bold text-[var(--danger)]">
                        ဒီဖိုင်ကို update မလုပ်ပါ — ဖိုင်တစ်ခုလုံး ရပ်လိုက်ပါတယ် (ဈေး တစ်ခုမှ မပြောင်းပါ)
                      </p>
                      <p className="mt-0.5 text-[13px] text-[var(--danger)]">
                        SKU မတွေ့တာ / ထပ်နေတာ တစ်ခုခု ပါရင် တစ်ချို့ ပြောင်းပြီး
                        တစ်ချို့ မပြောင်းတာ မဖြစ်အောင် အားလုံး ရပ်လိုက်တာပါ။
                        အောက်က SKU တွေ ပြင်ပြီး ဖိုင်ပြန်တင်ပေးပါ။
                      </p>
                      <DataTable ariaLabel="ပြဿနာရှိတဲ့ အတန်းများ" minWidth={640}>
                        <thead><tr><Th numeric>အတန်း</Th><Th>SKU</Th><Th>Product</Th><Th>အမှား</Th></tr></thead>
                        <tbody>
                        {priceRows.filter((r) => r.status === "error").map((r) => (
                          <tr key={`perr-${r.rowNo}`}>
                            <Td numeric>{r.rowNo}</Td>
                            <Td className="whitespace-nowrap">{r.sku || "SKU မပါ"}</Td>
                            <Td className="min-w-44 font-semibold">{r.label || "—"}</Td>
                            <Td className="min-w-52 font-semibold text-[var(--danger)]">{r.error}</Td>
                          </tr>
                        ))}
                        </tbody>
                      </DataTable>
                    </div>
                  ) : (
                    <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                      ဈေးပြောင်းမယ့် အတန်းတွေပဲ အောက်မှာ ပြထားပါတယ် — သေချာမှ
                      အောက်က ခလုတ်ကို နှိပ်ပါ။ List ထဲ ပါတဲ့ SKU တွေကိုပဲ
                      ဈေးပြောင်းပါမယ်။
                    </p>
                  )}
                  <DataTable ariaLabel="ဈေး update preview" minWidth={820}>
                    <thead><tr><Th numeric>အတန်း</Th><Th>Product</Th><Th>SKU</Th><Th numeric>Retail အဟောင်း</Th><Th numeric>Retail အသစ်</Th><Th numeric>Wholesale အဟောင်း</Th><Th numeric>Wholesale အသစ်</Th><Th>အမှား</Th></tr></thead>
                    <tbody>
                    {priceRows.filter((r) => r.status !== "unchanged").map((r) => (
                      <tr key={r.rowNo}>
                        <Td numeric className="text-[var(--dim)]">{r.rowNo}</Td>
                        <Td className="min-w-44 font-semibold">{r.label}</Td>
                        <Td className="whitespace-nowrap">{r.sku || "—"}</Td>
                        <Td numeric>{r.status === "changed" ? ks(r.oldPrice ?? 0) : "—"}</Td>
                        <Td numeric className="font-bold">{r.status === "changed" ? ks(r.newPrice ?? 0) : "—"}</Td>
                        <Td numeric>{r.status === "changed" && (r.newWholesalePrice ?? 0) !== (r.oldWholesalePrice ?? 0) ? ks(r.oldWholesalePrice ?? 0) : "—"}</Td>
                        <Td numeric className="font-bold">{r.status === "changed" && (r.newWholesalePrice ?? 0) !== (r.oldWholesalePrice ?? 0) ? ks(r.newWholesalePrice ?? 0) : "—"}</Td>
                        <Td className="min-w-40 font-semibold text-[var(--danger)]">{r.error || "—"}</Td>
                      </tr>
                    ))}
                    </tbody>
                  </DataTable>
                  {priceRows.every((r) => r.status !== "changed") && (
                    <p className="mt-2 text-sm text-[var(--dim)]">
                      ဈေးပြောင်းထားတဲ့ အတန်း မရှိပါ — Excel မှာ ဈေးပြင်ပြီးမှ
                      ပြန်တင်ပေးပါ။
                    </p>
                  )}
                </div>
              )}

              {priceResult && (
                <div className="mt-3">
                  <p className="rounded-xl bg-[var(--ok-bg)] px-3 py-2.5 text-sm font-bold text-[var(--ok)]">
                    ဈေး update ပြီးပါပြီ — ပြောင်းသွားတာ {num(priceResult.updated)} ခု
                    {priceResult.unchanged > 0 &&
                      ` · မပြောင်းတာ ${num(priceResult.unchanged)} ခု`}
                  </p>
                  {priceResult.changes.length > 0 && (
                    <DataTable ariaLabel="ဈေးပြောင်းသွားတဲ့ ပစ္စည်းများ" minWidth={820}>
                      <thead><tr><Th>Product</Th><Th>SKU</Th><Th numeric>Retail အဟောင်း</Th><Th numeric>Retail အသစ်</Th><Th numeric>Wholesale အဟောင်း</Th><Th numeric>Wholesale အသစ်</Th></tr></thead>
                      <tbody>
                      {priceResult.changes.map((c, i) => (
                        <tr key={i}>
                          <Td className="min-w-44 font-semibold">{c.name}</Td>
                          <Td className="whitespace-nowrap">{c.sku || "—"}</Td>
                          <Td numeric>{ks(c.oldPrice)}</Td>
                          <Td numeric className="font-bold">{ks(c.newPrice)}</Td>
                          <Td numeric>{c.newWholesalePrice !== c.oldWholesalePrice ? ks(c.oldWholesalePrice) : "—"}</Td>
                          <Td numeric className="font-bold">{c.newWholesalePrice !== c.oldWholesalePrice ? ks(c.newWholesalePrice) : "—"}</Td>
                        </tr>
                      ))}
                      </tbody>
                    </DataTable>
                  )}
                </div>
              )}
            </div>
            <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {priceResult ? (
                <button
                  type="button"
                  onClick={closePrice}
                  className="w-full rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--accent-ink)]"
                >
                  ပိတ်မယ်
                </button>
              ) : (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={closePrice}
                    className="flex-1 rounded-lg bg-[var(--surface-alt)] py-3 font-bold text-[var(--text)]"
                  >
                    မလုပ်တော့ပါ
                  </button>
                  <button
                    type="button"
                    onClick={submitPriceUpdate}
                    disabled={
                      doPriceUpdate.isPending ||
                      !priceRows ||
                      priceRows.some((r) => r.status === "error") ||
                      priceRows.every((r) => r.status !== "changed")
                    }
                    className="flex-1 rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--accent-ink)] disabled:opacity-50"
                  >
                    {doPriceUpdate.isPending
                      ? "Update လုပ်နေပါတယ်…"
                      : priceRows && priceRows.some((r) => r.status === "error")
                        ? "ပြဿနာ ပြင်ပြီးမှ Update လုပ်လို့ရပါမယ်"
                        : `ဈေး Update လုပ်မယ်${priceRows ? ` (${num(priceRows.filter((r) => r.status === "changed").length)} ခု)` : ""}`}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
