import type { ApiResponse } from "./api";
import { api } from "./api";

export type Catalog = ApiResponse<typeof api, "getCatalog">;
export type Product = Catalog["products"][number];
export type ProductOption = Product["options"][number];
export type Transfers = ApiResponse<typeof api, "listTransfers">;
export type ApiTransfer = Transfers["transfers"][number];
export type Adjustments = ApiResponse<typeof api, "listStockAdjustments">;
export type ApiAdjustment = Adjustments["adjustments"][number];

/** Stock Adjustment reasons (Pyae, 2026-12-02) — REQUIRED on every
 * adjustment; the codes match the server's ADJUSTMENT_REASONS enum. */
export const ADJUSTMENT_REASONS: { id: string; label: string }[] = [
  { id: "count_error", label: "ရေတွက်လွဲ (Count error)" },
  { id: "damaged", label: "ပျက်စီး (Damaged)" },
  { id: "expired", label: "သက်တမ်းကုန် (Expired)" },
  { id: "lost", label: "ပျောက် (Lost)" },
  { id: "other", label: "အခြား (Other)" },
];

export function adjustmentReasonLabel(id: string): string {
  // System-only reason (auto-written when a transfer arrives short) —
  // labelled here but deliberately NOT in ADJUSTMENT_REASONS above, so
  // it never appears in the manual Add Adjustment form's dropdown.
  if (id === "transfer_shortfall") return "Transfer လမ်းမှာ လျော့ (Short in transit)";
  return ADJUSTMENT_REASONS.find((r) => r.id === id)?.label ?? id;
}

export type FlatOption = {
  product: Product;
  option: ProductOption;
};

export function flattenOptions(products: Product[]): FlatOption[] {
  const out: FlatOption[] = [];
  for (const p of products) for (const o of p.options) out.push({ product: p, option: o });
  return out;
}

export function optionLabel(f: FlatOption): string {
  return f.option.name ? `${f.product.name} — ${f.option.name}` : f.product.name;
}

/** MMK money: whole kyat, thousands separators, tabular. */
export function ks(n: number): string {
  return `${n.toLocaleString("en-US")} Ks`;
}

export function num(n: number): string {
  return n.toLocaleString("en-US");
}

/** Customer phone normalization — the ONE rule (Pyae, 2026-12-08),
 * mirroring normalizePhone on the server: strip spaces/dashes/+;
 * 95 + 9... → 0 + rest (959799476150 → 09799476150, short
 * 9595104921 → 095104921), matching the website's 09... format.
 * Sell/Contacts search compares normalized forms so typing either
 * the 959... or the 09... form finds the customer. */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("959")) return `09${digits.slice(3)}`;
  if (digits.startsWith("95")) return `0${digits.slice(2)}`;
  return digits;
}

export function todayStr(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function dayRangeMs(dayStr: string): { fromMs: number; toMs: number } {
  const from = new Date(`${dayStr}T00:00:00`);
  const to = new Date(from.getTime() + 86400000);
  return { fromMs: from.getTime(), toMs: to.getTime() };
}

export function monthRangeMs(dayStr: string): { fromMs: number; toMs: number } {
  const [y = 1970, m = 1] = dayStr.split("-").map(Number);
  const from = new Date(y, m - 1, 1);
  const to = new Date(y, m, 1);
  return { fromMs: from.getTime(), toMs: to.getTime() };
}

export function yearRangeMs(dayStr: string): { fromMs: number; toMs: number } {
  const [y = 1970] = dayStr.split("-").map(Number);
  return { fromMs: new Date(y, 0, 1).getTime(), toMs: new Date(y + 1, 0, 1).getTime() };
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** THE one date+time format for the whole POS (Pyae, 2026-12-01):
 * day-month-year + 12-hour time, e.g. "01-12-2026 09:49 PM". Every
 * timestamp shown anywhere — sell/purchase/transfer vouchers, history,
 * payments, reports, printouts — goes through this function. */
export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  const h24 = d.getHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ampm = h24 < 12 ? "AM" : "PM";
  return `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()} ${pad2(h12)}:${pad2(d.getMinutes())} ${ampm}`;
}

/** The date half of the POS format (DD-MM-YYYY) for values that ARE a
 * calendar date in the data — expiry dates, the paid-on date typed into
 * a payment form, a report's day bucket. Those have no real time, so
 * none is invented; the day/month/year order matches fmtDateTime. */
export function fmtDate(dayStr: string): string {
  const [y = 1970, m = 1, d = 1] = dayStr.split("-").map(Number);
  return `${pad2(d)}-${pad2(m)}-${y}`;
}

/** DD-MM-YYYY of the local calendar date inside an ISO timestamp —
 * for date-entered values stored as timestamps (payment paidAt). */
export function fmtDateIso(iso: string): string {
  const d = new Date(iso);
  return `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()}`;
}

export function fmtDay(dayStr: string): string {
  return fmtDate(dayStr);
}

/** Days from today until an expiry date (negative = already expired);
 * null when the batch/option carries no expiry date. */
export function daysToExpiry(expiryDate: string | null): number | null {
  if (!expiryDate) return null;
  return Math.round(
    (new Date(`${expiryDate}T00:00:00`).getTime() -
      new Date(`${todayStr()}T00:00:00`).getTime()) /
      86400000,
  );
}

/** The expiry urgency badge shared by the Stock and Products lists
 * (Pyae, 2026-12-11 — expiry up front on both pages so staff can see
 * at a glance what expires when): red once expired, amber within
 * 90 days, nothing when the nearest expiry is still far out — the
 * date itself is what the column shows then. */
export function expiryBadge(
  days: number | null,
): { text: string; cls: string } | null {
  if (days === null) return null;
  if (days < 0)
    return { text: `Exp လွန်ပြီး ${num(-days)} ရက်`, cls: "text-[var(--danger)]" };
  if (days <= 90) return { text: `Exp နောက် ${num(days)} ရက်`, cls: "text-[var(--warn)]" };
  return null;
}

/** One-shot handoff from a supplier's "New Purchase" quick action to the
 * Purchase screen: open Add Purchase with this supplier preselected.
 * `nonce` makes repeat taps on the same supplier re-trigger. */
export type StockInRequest = { supplierId: number; nonce: number };

/** One-shot handoff from a stock row's "Edit" action to the Products
 * screen: open that product's edit form. `nonce` makes repeat taps on
 * the same product re-trigger. */
export type EditProductRequest = { productId: number; nonce: number };

/** Payment Methods registry entry (Pyae, 2026-12-10 — Settings →
 * Payment Methods): stable code (what payment rows store) + display
 * label Admin can rename + hidden (ဖျောက်ထားတယ် — out of every
 * picker, old records still show the label). The live list comes
 * from getSettings via useLocations(); these built-ins stand in
 * until it loads and are the server's defaults. */
export type PaymentMethodEntry = {
  code: string;
  label: string;
  hidden: boolean;
};

export const DEFAULT_PAYMENT_METHODS: PaymentMethodEntry[] = [
  { code: "cash", label: "ငွေသား (Cash)", hidden: false },
  { code: "kbzpay", label: "KBZPay", hidden: false },
  { code: "cbpay", label: "CB Pay", hidden: false },
  { code: "ayapay", label: "AYA Pay", hidden: false },
  { code: "bank", label: "Bank Transfer", hidden: false },
];

/** Built-in labels — fallback display only; live labels come from the
 * registry (useLocations().paymentLabel). */
export const SUPPLIER_PAYMENT_LABELS: Record<string, string> = {
  cash: "ငွေသား (Cash)",
  kbzpay: "KBZPay",
  cbpay: "CB Pay",
  ayapay: "AYA Pay",
  bank: "Bank Transfer",
};

export const PAY_TERM_OPTIONS = ["Cash", "7 days", "30 days", "Advance"] as const;

export const PAYMENT_LABELS: Record<string, string> = {
  cash: "ငွေသား (Cash)",
  kbzpay: "KBZPay",
  cbpay: "CB Pay",
  ayapay: "AYA Pay",
  bank: "Bank Transfer",
  credit: "အကြွေး (Credit)",
};

// ---------- locations ----------
//
// Location CODES come from the Settings → Business Locations registry
// (Pyae, 2026-12-02): three for now — retail / wholesale / warehouse —
// and more can be added later without a code change. The constants
// below are the built-in set, used as the fallback before the registry
// loads (and as the seed). Live names / kinds / layouts come from
// `useLocations()` (locations.tsx); these labels are the defaults.

export type StockLocation = string;
export type SaleLocation = string;

export const STOCK_LOCATIONS: StockLocation[] = ["retail", "wholesale", "warehouse"];
export const SALE_LOCATIONS: SaleLocation[] = ["retail", "wholesale"];

export const LOCATION_LABELS: Record<string, string> = {
  retail: "Retail",
  wholesale: "Wholesale",
  warehouse: "Warehouse",
  mlm_warehouse: "MLM Warehouse",
};

export const LOCATION_LABELS_MM: Record<string, string> = {
  retail: "Retail (ဆိုင်ရောင်း)",
  wholesale: "Wholesale (လက်ကား)",
  warehouse: "Warehouse (ဂိုဒေါင်)",
  mlm_warehouse: "MLM Warehouse (မော်လမြိုင်)",
};

/** Stock of an option held at one location (any registered code). */
export function stockAtLoc(option: ProductOption, loc: StockLocation): number {
  return option.stockByLocation?.[loc] ?? 0;
}

/** Selling price at a sale location: wholesale price, or retail price when
 * no wholesale price is set. */
export function priceAtLoc(option: ProductOption, loc: SaleLocation): number {
  if (loc === "wholesale" && option.wholesalePrice > 0) return option.wholesalePrice;
  return option.price;
}

export type CartLine = {
  optionId: number;
  productName: string;
  optionName: string;
  unitPrice: number;
  stock: number;
  qty: number;
  lineDiscount: number;
  // How this line's discount was entered (Pyae, 2026-12-09):
  // "percent" + entered % in lineDiscountValue, or "fixed" + Ks.
  // Sent to completeSale so the voucher prints per the entered type.
  // Absent on old drafts — treated as fixed at the Ks amount.
  lineDiscountType?: "fixed" | "percent";
  lineDiscountValue?: number;
  // The expiry batch staff picked in the cart's Exp dropdown (Pyae,
  // 2026-12-09). Absent = no pick yet — the dropdown shows the
  // earliest-expiry batch and completeSale deducts FEFO, exactly as
  // before, so a normal sale needs no extra step. Old drafts load
  // unchanged (the field is simply absent).
  batchId?: number;
};

const DRAFT_KEY = "bm-pos-draft-v2";

/** Draft carts are kept per sale location — the retail cart and the
 * wholesale cart never mix. */
export function loadDraft(location: SaleLocation): CartLine[] {
  try {
    const raw = localStorage.getItem(`${DRAFT_KEY}-${location}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CartLine[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveDraft(location: SaleLocation, lines: CartLine[]) {
  try {
    const key = `${DRAFT_KEY}-${location}`;
    if (lines.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(lines));
  } catch {
    // storage full/blocked — draft simply won't persist
  }
}

const SALE_LOC_KEY = "bm-pos-sale-location";

export function loadSaleLocation(): SaleLocation {
  try {
    return localStorage.getItem(SALE_LOC_KEY) === "wholesale" ? "wholesale" : "retail";
  } catch {
    return "retail";
  }
}

export function saveSaleLocation(loc: SaleLocation) {
  try {
    localStorage.setItem(SALE_LOC_KEY, loc);
  } catch {
    // ignore
  }
}

/** The transfer form's "created by" name is remembered on this device and
 * auto-filled next time, so the person moving stock doesn't retype it. */
const TRANSFER_BY_KEY = "bm-pos-transfer-by";

export function loadTransferBy(): string {
  try {
    return localStorage.getItem(TRANSFER_BY_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveTransferBy(name: string) {
  try {
    if (name.trim()) localStorage.setItem(TRANSFER_BY_KEY, name.trim());
  } catch {
    // ignore
  }
}
