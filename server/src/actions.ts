// Beauty & Me POS Phase 1 — server actions.
//
// The sale engine is the heart: completeSale walks each option's batches in
// FIFO order (earliest expiry first, no-expiry last, then oldest received)
// — or from the expiry batch staff picked in the cart's Exp dropdown when
// a line names one (Pyae, 2026-12-09), continuing to the next batches if
// the pick runs short — deducts from them, and snapshots the real batch
// costs so every profit figure (line, voucher, product, customer, P&L)
// uses actual cost.
//
// Locations: stock lives in retail / wholesale / warehouse. A sale is made
// from retail or wholesale and only deducts batches in that same location;
// there is ONE price (the retail price, Pyae 2026-12-11 — no wholesale
// price; wholesale sales discount off retail case by case). Stock moves between
// locations via stock transfer documents (createTransfer): each transfer
// line names the exact source batches it moves — shown grouped by expiry,
// earliest-expiry (FIFO) first, and the user may pick only near-expiry
// batches. Status drives the movement (pending = record only, in_transit =
// deducted at the source, completed = arrived at the destination).
// Company-paid transfer shipping splits by route (Pyae, 2026-12-04):
// on an MLM transfer (From is MLM Warehouse — the kg-priced
// Mawlamyine → Yangon leg) the trip total is allocated BY WEIGHT (kg)
// into the destination batch costs and is NEVER a Delivery expense —
// see computeTransportPerUnit below and the stock_transfers comment in
// schema.ts. On a NORMAL (Yangon internal) transfer there is no kg
// allocation at all: company-paid shipping posts to a Delivery expense
// row instead (syncTransferDeliveryExpense) — the original rule.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { websiteSyncContracts } from "@space/privileged";
import {
  anthropicStopReason,
  attendanceAiMismatchWarnings,
  buildAttendanceAiPrompt,
  parseAnthropicAttendanceBody,
  parseAnthropicErrorDetail,
  prepareAiImage,
  type AiAttendanceResult,
} from "./aiAttendance";
import {
  aiPaymentExtracted,
  buildPaymentAiPrompt,
  comparePaymentCheck,
  parseAnthropicPaymentBody,
  screenshotFingerprint,
  statementFingerprint,
  type AiPaymentExtracted,
} from "./aiPayment";
import {
  accruedForYear,
  accruedThroughMonth,
  annualLeavePayout,
  clinicReimbursement,
  leaveDayCount,
  leaveRequestRefusal,
  leaveSubmittedBy,
  splitLeaveDays,
  LEAVE_ENTITLEMENT_DAYS,
  type LeaveType,
} from "./leave";
import {
  MUSE_PERMISSION_KEY,
  generateAndStoreMuseToken,
  loadMuseConnectionState,
  revokeMuseToken,
  setMuseConnectionEnabled,
} from "./museApi";

const voidResponse = z.object({ ok: z.literal(true) });

// Location codes come from the business_locations REGISTRY (Pyae,
// 2026-12-02 — three locations for now, more addable in Settings), so
// the request schemas accept any well-formed code and the WRITE
// handlers validate it against the registry (requireStockLocation /
// requireSaleLocation below). Read/filter params stay free-form: an
// unknown code simply matches nothing.
const stockLocation = z.string().trim().min(1).max(40);
const saleLocation = z.string().trim().min(1).max(40);
type StockLocationT = string;

const LOCATION_LABELS: Record<string, string> = {
  retail: "Retail",
  wholesale: "Wholesale",
  warehouse: "Warehouse",
};

/** Display label for a location code in server messages: the built-in
 * English name, else the code itself (registry names are the client's
 * to render; codes added later read fine as-is). */
function locLabel(code: string): string {
  return LOCATION_LABELS[code] ?? code;
}

// ---------- shared shapes ----------

const optionOut = z.object({
  id: z.number(),
  name: z.string(),
  sku: z.string(),
  barcode: z.string(),
  price: z.number(),
  weightKg: z.number(),
  stock: z.number(),
  stockRetail: z.number(),
  stockWholesale: z.number(),
  stockWarehouse: z.number(),
  // Live stock per location code for EVERY registered location
  // (locations added later in Settings included) — the three fixed
  // fields above stay for the built-ins.
  stockByLocation: z.record(z.string(), z.number()),
  nextExpiry: z.string().nullable(),
  // Latest batch cost (ဝယ်ဈေး — the most recently received batch's
  // costPrice), Admin-view only (Pyae, 2026-12-11: "Admin ကလေ
  // products ရော stock ရောမှာ ဝယ်ဈေး ကြည့်မရဝူး" — the Products
  // list carried no cost at all, so even Admin saw none there).
  // null for every non-Admin login (the real number never leaves
  // the server) and null when the option has never had a batch.
  // Batch costs differ per batch, so this is labelled "နောက်ဆုံး"
  // (latest) in the UI; exact per-batch costs stay in the Stock
  // batch detail / Purchase list.
  lastCost: z.number().nullable(),
});

const productOut = z.object({
  id: z.number(),
  name: z.string(),
  brand: z.string(),
  category: z.string(),
  description: z.string(),
  imageUrl: z.string().nullable(),
  lowStockThreshold: z.number(),
  active: z.boolean(),
  paused: z.boolean(),
  totalStock: z.number(),
  options: z.array(optionOut),
});

type ProductOut = z.infer<typeof productOut>;

/** Catalog with live stock. `canViewCost` is true ONLY when the
 * caller verified an Admin login (getCatalog does; every internal
 * caller leaves it false) — only then is each option's lastCost
 * filled in, otherwise it stays null so cost never rides along in
 * a staff-facing payload. */
async function loadCatalog(ctx: Ctx, canViewCost = false): Promise<ProductOut[]> {
  const db = ctx.db<typeof schema>();
  const prods = await db
    .select()
    .from(schema.products)
    .orderBy(asc(schema.products.name));
  const opts = await db.select().from(schema.productOptions);
  const stockRows = await db
    .select({
      optionId: schema.batches.optionId,
      location: schema.batches.location,
      stock: sql<number>`coalesce(sum(${schema.batches.qtyRemaining}), 0)`,
      nextExpiry: sql<string | null>`min(case when ${schema.batches.qtyRemaining} > 0 then ${schema.batches.expiryDate} end)`,
    })
    .from(schema.batches)
    .groupBy(schema.batches.optionId, schema.batches.location);
  type LocStock = { stock: number; nextExpiry: string | null };
  const byOption = new Map<number, Map<StockLocationT, LocStock>>();
  for (const r of stockRows) {
    const m = byOption.get(r.optionId) ?? new Map<StockLocationT, LocStock>();
    m.set(r.location, { stock: r.stock, nextExpiry: r.nextExpiry });
    byOption.set(r.optionId, m);
  }
  // Latest batch cost per option (Admin view only — skipped
  // entirely otherwise): batches in received order, last one wins.
  // qtyIn > 0 keeps empty placeholder rows out; a sold-out option
  // still shows what it last cost.
  const lastCostByOption = new Map<number, number>();
  if (canViewCost) {
    const costRows = await db
      .select({
        optionId: schema.batches.optionId,
        costPrice: schema.batches.costPrice,
      })
      .from(schema.batches)
      .where(sql`${schema.batches.qtyIn} > 0`)
      .orderBy(asc(schema.batches.receivedAt), asc(schema.batches.id));
    for (const r of costRows) lastCostByOption.set(r.optionId, r.costPrice);
  }
  // Resolve each product photo's blob URL once per catalog load.
  const imageUrls = new Map<number, string | null>();
  await Promise.all(
    prods.map(async (p) => {
      if (!p.imageBlobKey) {
        imageUrls.set(p.id, null);
        return;
      }
      try {
        imageUrls.set(p.id, await ctx.blobs.getUrl(p.imageBlobKey));
      } catch {
        imageUrls.set(p.id, null);
      }
    }),
  );
  return prods.map((p) => {
    const options = opts
      .filter((o) => o.productId === p.id)
      .map((o) => {
        const m = byOption.get(o.id);
        const retail = m?.get("retail") ?? { stock: 0, nextExpiry: null };
        const wholesale = m?.get("wholesale") ?? { stock: 0, nextExpiry: null };
        const warehouse = m?.get("warehouse") ?? { stock: 0, nextExpiry: null };
        const stockByLocation: Record<string, number> = {};
        let total = 0;
        if (m) {
          for (const [loc, v] of m) {
            stockByLocation[loc] = v.stock;
            total += v.stock;
          }
        }
        const expiries = [...(m?.values() ?? [])]
          .map((v) => v.nextExpiry)
          .filter((x): x is string => x !== null)
          .sort();
        return {
          id: o.id,
          name: o.name,
          sku: o.sku,
          barcode: o.barcode,
          price: o.price,
          weightKg: o.weightKg,
          stock: total,
          stockRetail: retail.stock,
          stockWholesale: wholesale.stock,
          stockWarehouse: warehouse.stock,
          stockByLocation,
          nextExpiry: expiries[0] ?? null,
          lastCost: canViewCost ? (lastCostByOption.get(o.id) ?? null) : null,
        };
      });
    return {
      id: p.id,
      name: p.name,
      brand: p.brand,
      category: p.category,
      description: p.description,
      imageUrl: imageUrls.get(p.id) ?? null,
      lowStockThreshold: p.lowStockThreshold,
      active: p.active,
      paused: p.paused,
      totalStock: options.reduce((s, o) => s + o.stock, 0),
      options,
    };
  });
}

function stockAt(catalog: ProductOut[], optionId: number, location: StockLocationT): number {
  for (const p of catalog)
    for (const o of p.options) {
      if (o.id !== optionId) continue;
      return o.stockByLocation[location] ?? 0;
    }
  return 0;
}

/** Option+location pairs that have ever held a batch — a selling location
 * only raises low-stock alerts once it is actually in use for that option,
 * so products never stocked for wholesale don't alert forever. */
async function batchPresence(ctx: Ctx): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ optionId: schema.batches.optionId, location: schema.batches.location })
    .from(schema.batches)
    .groupBy(schema.batches.optionId, schema.batches.location);
  return new Set(rows.map((r) => `${r.optionId}:${r.location}`));
}

function isLowAt(
  presence: Set<string>,
  optionId: number,
  location: StockLocationT,
  stock: number,
  threshold: number,
): boolean {
  return stock <= threshold && (stock > 0 || presence.has(`${optionId}:${location}`));
}

/** Voucher No: BM{year}-<seq> (Pyae, 2026-12-11 — the OLD POS format,
 * sample BM2026-46373). The seq starts at 50000 and climbs
 * CONTINUOUSLY forever: at the year turn only the year prefix changes
 * (BM2027-51234 → BM2028-51235), it never resets, and a number is
 * never reused — voiding or deleting a voucher just skips its number.
 * The year is the voucher date's year in Yangon time. Retail,
 * Wholesale and website-order confirms all draw from the one counter.
 * Vouchers issued before this change keep their BM-YYYYMMDD-NNN
 * numbers untouched. Transfer (ST-), Stock Adjustment (SA-) and
 * Purchase (PO) numbers are unchanged. */
const VOUCHER_SEQ_START = 50000;
/** app_settings key holding the NEXT voucher seq to issue. Seeded to
 * 50000 by migration 0038, so a fresh database (the January reset)
 * issues BM2027-50000 first; nextVoucherNo also self-heals if the
 * row is ever missing. */
const VOUCHER_COUNTER_KEY = "voucher_counter_next";

function yangonYear(date: Date): number {
  try {
    return Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Yangon",
        year: "numeric",
      }).format(date),
    );
  } catch {
    return date.getFullYear();
  }
}

function voucherNoFor(date: Date, seq: number): string {
  return `BM${yangonYear(date)}-${seq}`;
}

/** Claims the next voucher number atomically. The counter row is
 * incremented in ONE upsert (returning the stored next value), so two
 * sales completing at the same moment can never draw the same number,
 * and the claim happens before the sale row is written — if the sale
 * then fails, that number is simply skipped, never reused. The floor
 * also looks past every new-format voucher already issued, so even a
 * lost/reset counter row can never reissue a number that exists. */
async function nextVoucherNo(ctx: Ctx, now: Date): Promise<string> {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select({ voucherNo: schema.sales.voucherNo })
    .from(schema.sales)
    .where(sql`${schema.sales.voucherNo} like 'BM____-%'`);
  let floor = VOUCHER_SEQ_START;
  for (const r of existing) {
    const m = /^BM\d{4}-(\d+)$/.exec(r.voucherNo);
    if (m) floor = Math.max(floor, Number(m[1]) + 1);
  }
  const claimed = await db
    .insert(schema.appSettings)
    .values({ key: VOUCHER_COUNTER_KEY, value: String(floor + 1) })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: {
        value: sql`cast(case when cast(${schema.appSettings.value} as integer) < ${floor} then ${floor} else cast(${schema.appSettings.value} as integer) end + 1 as text)`,
      },
    })
    .returning({ value: schema.appSettings.value });
  const nextStored = Number(claimed[0]?.value);
  const seq =
    Number.isFinite(nextStored) && nextStored > floor
      ? nextStored - 1
      : floor;
  return voucherNoFor(now, seq);
}

/** Stock transfer Reference No, auto-generated: ST-YYYYMMDD-NNNN. */
function transferRefFor(date: Date, seq: number): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `ST-${y}${m}${d}-${String(seq).padStart(4, "0")}`;
}

/** Stock adjustment Reference No, auto-generated: SA-YYYYMMDD-NNNN. */
function adjustmentRefFor(date: Date, seq: number): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `SA-${y}${m}${d}-${String(seq).padStart(4, "0")}`;
}

export const ADJUSTMENT_REASON_LABELS: Record<string, string> = {
  count_error: "ရေတွက်လွဲ",
  damaged: "ပျက်စီး",
  expired: "သက်တမ်းကုန်",
  lost: "ပျောက်",
  other: "အခြား",
  transfer_shortfall: "Transfer လမ်းမှာ လျော့",
};

/** Payment Reference No, auto-generated: PP-YYYYMMDD-NNNN for purchase
 * payments, SP-YYYYMMDD-NNNN for sale payments (UltimatePOS-style). */
function paymentRefFor(prefix: "PP" | "SP", date: Date, seq: number): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${prefix}-${y}${m}${d}-${String(seq).padStart(4, "0")}`;
}

/** A purchase's display Reference No: PO<year>/<id padded> — purchases
 * have no stored ref column, so it derives from the creation year + id
 * and is stable for the life of the record. */
function purchaseRefNo(id: number, createdAt: Date): string {
  return `PO${createdAt.getFullYear()}/${String(id).padStart(4, "0")}`;
}

/** Supplier identity for the Product Purchase Report filter (Pyae,
 * 2026-12-11): a registered supplier groups by supplier_id (so a
 * later rename in Contacts does not split its purchase history),
 * a free-text supplier groups by its normalized name, and a purchase
 * with neither is the explicit "none" bucket. The key is only ever
 * sent to an Admin login — supplier names stay hidden from staff. */
type PurchaseSupplierRef = { supplier: string; supplierId: number | null };

function purchaseSupplierKey(pur: PurchaseSupplierRef): string {
  if (pur.supplierId !== null) return `id:${pur.supplierId}`;
  const name = pur.supplier.trim().replace(/\s+/g, " ").toLowerCase();
  return name ? `name:${encodeURIComponent(name)}` : "none";
}

function purchaseSupplierLabel(
  pur: PurchaseSupplierRef,
  supplierNameById: Map<number, string>,
): string {
  if (pur.supplierId !== null)
    return supplierNameById.get(pur.supplierId) ?? pur.supplier.trim();
  return pur.supplier.trim() || "Supplier မထည့်ထား";
}

function purchaseSupplierOptions(
  purchases: PurchaseSupplierRef[],
  supplierNameById: Map<number, string>,
): { key: string; label: string }[] {
  const byKey = new Map<string, string>();
  for (const pur of purchases) {
    const key = purchaseSupplierKey(pur);
    if (!byKey.has(key))
      byKey.set(key, purchaseSupplierLabel(pur, supplierNameById));
  }
  return [...byKey.entries()]
    .map(([key, label]) => ({ key, label }))
    .sort((a, b) =>
      a.key === "none" ? 1 : b.key === "none" ? -1 : a.label.localeCompare(b.label),
    );
}

/** Product / option / SKU labels for purchase lines, keyed by option
 * id — the Product Purchase Report and its purchase detail share
 * this so both name a line exactly the same way. */
async function purchaseOptionLabels(
  ctx: Ctx,
  optionIds: number[],
): Promise<Map<number, { productName: string; optionName: string; sku: string }>> {
  const out = new Map<
    number,
    { productName: string; optionName: string; sku: string }
  >();
  if (optionIds.length === 0) return out;
  const db = ctx.db<typeof schema>();
  const options = await db
    .select()
    .from(schema.productOptions)
    .where(inArray(schema.productOptions.id, optionIds));
  const productIds = [...new Set(options.map((o) => o.productId))];
  const products =
    productIds.length > 0
      ? await db
          .select()
          .from(schema.products)
          .where(inArray(schema.products.id, productIds))
      : [];
  const productNameById = new Map(products.map((p) => [p.id, p.name]));
  for (const o of options)
    out.set(o.id, {
      productName: productNameById.get(o.productId) ?? "(ဖျက်ပြီး)",
      optionName: o.name,
      sku: o.sku,
    });
  return out;
}

/** MLM landed quantities per source batch (Pyae, 2026-12-11 — the
 * Product Purchase Report shows MLM purchases at their Yangon-arrival
 * cost): for each MLM purchase batch, how many units were RECEIVED in
 * Yangon (Retail / Wholesale / Warehouse) on completed MLM-outbound
 * transfers, and the total landed value of those units at their
 * destination batch costs (Σ received × destination batch cost — the
 * destination cost already carries the kg-allocated transport, so
 * landed unit cost = this value ÷ received qty, a weighted average
 * across transfers). Shortfall units (sent − received) never enter:
 * only the received count is summed, and their transport share already
 * sits in the auto Stock Adjustment loss. Legacy completed picks with
 * no recorded destination batch fall back to pick cost +
 * transport_per_unit (0 on pre-allocation transfers, whose shipping
 * sits in a Delivery expense — landed then equals the MLM cost,
 * exactly like their destination batches). Report display only: no
 * purchase, batch, due or adjustment record is touched. */
async function mlmLandedByBatch(
  ctx: Ctx,
  batchIds: number[],
): Promise<Map<number, { receivedQty: number; landedValue: number }>> {
  const out = new Map<number, { receivedQty: number; landedValue: number }>();
  if (batchIds.length === 0) return out;
  const mlmCode = await mlmLocationCode(ctx);
  if (mlmCode === undefined) return out;
  const db = ctx.db<typeof schema>();
  const picks = await db
    .select()
    .from(schema.stockTransferItemBatches)
    .where(inArray(schema.stockTransferItemBatches.batchId, batchIds));
  if (picks.length === 0) return out;
  const tItems = await db
    .select()
    .from(schema.stockTransferItems)
    .where(
      inArray(
        schema.stockTransferItems.id,
        [...new Set(picks.map((p) => p.itemId))],
      ),
    );
  const transferIdByItem = new Map(tItems.map((t) => [t.id, t.transferId]));
  const transferIds = [...new Set(tItems.map((t) => t.transferId))];
  const transfers =
    transferIds.length > 0
      ? await db
          .select()
          .from(schema.stockTransfers)
          .where(inArray(schema.stockTransfers.id, transferIds))
      : [];
  // Only a COMPLETED transfer out of MLM Warehouse to a Yangon
  // location has landed — Pending / In Transit units have not
  // arrived, and a transfer back into MLM never left.
  const landedTransferIds = new Set(
    transfers
      .filter(
        (t) =>
          t.status === "completed" &&
          t.fromLocation === mlmCode &&
          t.toLocation !== mlmCode,
      )
      .map((t) => t.id),
  );
  if (landedTransferIds.size === 0) return out;
  const destBatchIds = [
    ...new Set(
      picks
        .map((p) => p.destBatchId)
        .filter((x): x is number => x !== null),
    ),
  ];
  const destBatches =
    destBatchIds.length > 0
      ? await db
          .select()
          .from(schema.batches)
          .where(inArray(schema.batches.id, destBatchIds))
      : [];
  const destCostById = new Map(destBatches.map((b) => [b.id, b.costPrice]));
  for (const pick of picks) {
    const transferId = transferIdByItem.get(pick.itemId);
    if (transferId === undefined || !landedTransferIds.has(transferId))
      continue;
    // Received count only — a null received_qty on a completed
    // transfer is the legacy fully-received record.
    const receivedQty = Math.max(0, pick.receivedQty ?? pick.qty);
    if (receivedQty === 0) continue;
    const destUnitCost =
      (pick.destBatchId !== null
        ? destCostById.get(pick.destBatchId)
        : undefined) ??
      pick.costPrice + pick.transportPerUnit;
    const agg = out.get(pick.batchId) ?? { receivedQty: 0, landedValue: 0 };
    agg.receivedQty += receivedQty;
    agg.landedValue += receivedQty * destUnitCost;
    out.set(pick.batchId, agg);
  }
  return out;
}

/** Product Purchase Report payload (Pyae, 2026-12-11): ONE ROW PER
 * PURCHASE LINE — date, Reference No, product (+ option), SKU,
 * supplier, location, qty, unit cost, subtotal — with the filtered
 * totals and (Admin only) the supplier filter options. An MLM
 * purchase line splits into up to TWO segment rows (2026-12-11,
 * landed-cost display): "mlm_landed" for the qty already received
 * in Yangon, priced at the landed unit cost with its breakdown
 * (mlmUnitCost + transportPerUnit = unitCost, transport being the
 * destination batch cost − MLM cost, weighted-averaged across
 * transfers), and "mlm_remaining" for the qty not yet arrived,
 * priced at the plain MLM cost (transportPerUnit 0). The two
 * segments always sum back to the purchase line's qty. A non-MLM
 * line is one "standard" row with mlmUnitCost / transportPerUnit
 * null. Supplier, every cost field, subtotal and the money total
 * are Admin-view only: null for every non-Admin login, and the
 * supplier options list is empty, so no supplier name or cost
 * figure ever reaches a staff client (the segment split + qty
 * still show — that is stock progress, not cost). */
const productPurchaseReportOut = z.object({
  canViewCost: z.boolean(),
  suppliers: z.array(z.object({ key: z.string(), label: z.string() })),
  rows: z.array(
    z.object({
      id: z.number(),
      purchaseId: z.number(),
      date: z.string(),
      referenceNo: z.string(),
      productName: z.string(),
      optionName: z.string(),
      sku: z.string(),
      supplier: z.string().nullable(),
      location: z.string(),
      segment: z.enum(["standard", "mlm_landed", "mlm_remaining"]),
      qty: z.number(),
      unitCost: z.number().nullable(),
      mlmUnitCost: z.number().nullable(),
      transportPerUnit: z.number().nullable(),
      subtotal: z.number().nullable(),
    }),
  ),
  totalQty: z.number(),
  totalSubtotal: z.number().nullable(),
});

type ProductPurchaseReportOut = z.infer<typeof productPurchaseReportOut>;
type ProductPurchaseRow = ProductPurchaseReportOut["rows"][number];

function emptyProductPurchaseReport(): ProductPurchaseReportOut {
  return {
    canViewCost: false,
    suppliers: [],
    rows: [],
    totalQty: 0,
    totalSubtotal: null,
  };
}

/** A purchase's supplier invoice / voucher photo blob keys in slot
 * order (Pyae, 2026-12-10 — up to THREE photos, an invoice is
 * sometimes 2–3 pages; slot 1 is the original single-photo column).
 * Null = that slot is empty. */
function purchaseImageKeys(pur: {
  imageBlobKey: string | null;
  imageBlobKey2: string | null;
  imageBlobKey3: string | null;
}): (string | null)[] {
  return [pur.imageBlobKey, pur.imageBlobKey2, pur.imageBlobKey3];
}

/** Resolve a purchase's voucher photo keys to URLs, slot order kept
 * (null for an empty slot) so the client can remove one exact photo. */
async function purchaseImageUrls(
  ctx: Ctx,
  pur: {
    imageBlobKey: string | null;
    imageBlobKey2: string | null;
    imageBlobKey3: string | null;
  },
): Promise<(string | null)[]> {
  return Promise.all(
    purchaseImageKeys(pur).map(async (key) =>
      key ? await ctx.blobs.getUrl(key) : null,
    ),
  );
}

/** A payment method CODE from the Settings → Payment Methods registry
 * (Pyae, 2026-12-10 — cash / kbzpay / cbpay / ayapay / bank built in,
 * Admin can add / rename / hide in Settings). The code is validated
 * against the registry in each handler (requirePaymentMethod); the
 * label lives only in the registry, so renaming never rewrites the
 * grouping of old payments. */
const paymentMethod = z.string().trim().min(1).max(60);

/** Optional payment screenshot / receipt photo sent with an Add / Edit
 * payment form (JPEG/PNG base64, same limits as the Expense photo). */
const paymentImage = z
  .object({ dataBase64: z.string().min(1).max(14000000), mimeType: z.string() })
  .optional();

/** One REQUIRED receive-evidence photo (transfer sheet / received
 * goods, Pyae 2026-12-11) — same JPEG/PNG base64 shape as the
 * payment screenshot, but never optional: receiveTransfer refuses
 * without the sheet photo + at least one goods photo. */
const receivePhoto = z.object({
  dataBase64: z.string().min(1).max(14000000),
  mimeType: z.string(),
});

/** One line of a multi-line Add payment (Pyae, 2026-12-10 — a split
 * transfer entered as 2–3 payment lines in ONE dialog save, sell
 * voucher and purchase alike). Each line becomes its own payment
 * record with its own reference no; the lines' TOTAL may not exceed
 * the remaining due (checked in the add handlers). Field limits match
 * the single-payment fields exactly. */
/** AI payment-check record sent back with an Add / Edit sale
 * payment save (Pyae, 2026-12-12): what checkSalePaymentAi
 * extracted + the verdict Account saw. The server RECOMPUTES the
 * verdict/problems from the extracted fields at save time (amount,
 * receiver list, duplicate lookup) — the client's verdict is never
 * trusted for the stored record; `override` only records that
 * Account pressed the greyed "ဒါပေမယ့် Paid လုပ်မယ်" button. */
const aiPaymentCheckPayload = z
  .object({
    extracted: aiPaymentExtracted,
    verdict: z.enum(["match", "mismatch", "duplicate"]),
    problems: z
      .array(
        z.object({
          code: z.string().max(60),
          message: z.string().max(500),
        }),
      )
      .max(20)
      .default([]),
    model: z.string().max(100).default(""),
    override: z.boolean().default(false),
  })
  .optional();

const paymentLine = z.object({
  amount: z.number().int().positive().max(1000000000),
  method: paymentMethod.default("cash"),
  note: z.string().trim().max(500).default(""),
  paidAt: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  image: paymentImage,
  // Banking evidence slot 2 + its AI check (sale payments only;
  // purchase lines simply never send them).
  statementImage: paymentImage,
  aiCheck: aiPaymentCheckPayload,
});
const paymentLines = z.array(paymentLine).min(1).max(10).optional();

const paymentOut = z.object({
  id: z.number(),
  referenceNo: z.string(),
  amount: z.number(),
  method: z.string(),
  note: z.string(),
  paidAt: z.string(),
  // Attached payment screenshot / receipt photo URL, null when none.
  imageUrl: z.string().nullable(),
  // Banking AI check (sale payments, 2026-12-12): statement line
  // photo URL, verdict ("" = not checked), the stored check record
  // (extracted fields + problems + who/when, parsed JSON or null),
  // and who proceeded past a red result. Purchase payments return
  // the empty defaults.
  statementImageUrl: z.string().nullable(),
  aiCheckStatus: z.string(),
  aiCheck: z
    .object({
      extracted: aiPaymentExtracted,
      problems: z.array(
        z.object({ code: z.string(), message: z.string() }),
      ),
      model: z.string(),
      checkedBy: z.string(),
      checkedAt: z.string(),
    })
    .nullable(),
  aiOverrideBy: z.string(),
});

/** Total paid toward each purchase from its linked purchase_payments. */
async function purchasePaidMap(
  ctx: Ctx,
  purchaseIds: number[],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (purchaseIds.length === 0) return out;
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      purchaseId: schema.purchasePayments.purchaseId,
      total: sql<number>`coalesce(sum(${schema.purchasePayments.amount}), 0)`,
    })
    .from(schema.purchasePayments)
    .where(inArray(schema.purchasePayments.purchaseId, purchaseIds))
    .groupBy(schema.purchasePayments.purchaseId);
  for (const r of rows) out.set(r.purchaseId, r.total);
  return out;
}

/** Total paid toward each sale from its linked sale_payments (the sale's
 * own amount_paid at the counter is added by the caller). */
async function salePaidMap(ctx: Ctx, saleIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (saleIds.length === 0) return out;
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      saleId: schema.salePayments.saleId,
      total: sql<number>`coalesce(sum(${schema.salePayments.amount}), 0)`,
    })
    .from(schema.salePayments)
    .where(inArray(schema.salePayments.saleId, saleIds))
    .groupBy(schema.salePayments.saleId);
  for (const r of rows) out.set(r.saleId, r.total);
  return out;
}

/** Next payment Reference No for today, counted from that table's rows
 * created today (same per-day sequence pattern as transfers). */
async function nextPaymentRef(
  ctx: Ctx,
  kind: "purchase" | "sale",
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayEnd = new Date(dayStart.getTime() + 86400000);
  const table = kind === "purchase" ? schema.purchasePayments : schema.salePayments;
  const rows = await db
    .select({ id: table.id })
    .from(table)
    .where(and(gte(table.createdAt, dayStart), lt(table.createdAt, dayEnd)));
  return paymentRefFor(kind === "purchase" ? "PP" : "SP", now, rows.length + 1);
}

/** A sale's payment status in the 3-state form the Sell Details and its
 * Activities log use (UltimatePOS-style): nothing paid → due, some paid
 * → partial, fully covered → paid. List badges collapse this to
 * paid / due (due covers partial there, with the remaining amount shown). */
type SalePayStatus = "due" | "partial" | "paid";
function salePayStatus(total: number, paid: number): SalePayStatus {
  if (paid >= total) return "paid";
  if (paid > 0) return "partial";
  return "due";
}

/** Appends one row to a voucher's activity log. Called inline by the
 * sale / sale-payment actions right after their own write lands. */
async function logSaleActivity(
  ctx: Ctx,
  saleId: number,
  action:
    | "added"
    | "payment_added"
    | "payment_edited"
    | "payment_deleted"
    | "voided"
    | "shipping_changed"
    | "edited",
  byWhom: string,
  statusFrom: SalePayStatus | null,
  statusTo: SalePayStatus | null,
  note = "",
  // Voucher-edit audit trail (Pyae, 2026-12-11): who asked for the
  // edit + why — only updateSale passes these; every other action
  // leaves them empty.
  editAudit?: {
    requestedByUserId: number;
    requestedByName: string;
    editReason: string;
  },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.insert(schema.saleActivities).values({
    saleId,
    action,
    byWhom,
    note,
    requestedByUserId: editAudit?.requestedByUserId ?? null,
    requestedByName: editAudit?.requestedByName ?? "",
    editReason: editAudit?.editReason ?? "",
    statusFrom,
    statusTo,
  });
}

/** Item-level voucher-edit detail (Pyae, 2026-12-11 — the notebook
 * replacement): what updateSale changed, line by line — items added /
 * removed, qty / unit price / item discount old → new, voucher
 * discount old → new, and the total change. Stored as the "edited"
 * activity's note (multiline) so Sell Details, the Activity Log and
 * the Voucher Edit History report all read the same record. */
type EditDiffLine = {
  optionId: number;
  label: string;
  qty: number;
  unitPrice: number;
  lineDiscount: number;
};
function voucherEditDetail(
  oldLines: EditDiffLine[],
  newLines: EditDiffLine[],
  oldDiscount: number,
  newDiscount: number,
  oldTotal: number,
  newTotal: number,
): string {
  const ksFmt = (n: number) => `${n.toLocaleString("en-US")} Ks`;
  const merge = (lines: EditDiffLine[]) => {
    const m = new Map<number, EditDiffLine>();
    for (const l of lines) {
      const prev = m.get(l.optionId);
      if (prev) {
        prev.qty += l.qty;
        prev.lineDiscount += l.lineDiscount;
      } else m.set(l.optionId, { ...l });
    }
    return m;
  };
  const oldBy = merge(oldLines);
  const newBy = merge(newLines);
  const out: string[] = [];
  for (const [optionId, n] of newBy) {
    const o = oldBy.get(optionId);
    if (!o) {
      out.push(
        `+ ထည့်: ${n.label} ×${n.qty} @ ${ksFmt(n.unitPrice)}${n.lineDiscount > 0 ? ` (item discount ${ksFmt(n.lineDiscount)})` : ""}`,
      );
      continue;
    }
    const changes: string[] = [];
    if (o.qty !== n.qty) changes.push(`အရေအတွက် ${o.qty} → ${n.qty}`);
    if (o.unitPrice !== n.unitPrice)
      changes.push(`ဈေး ${ksFmt(o.unitPrice)} → ${ksFmt(n.unitPrice)}`);
    if (o.lineDiscount !== n.lineDiscount)
      changes.push(
        `item discount ${ksFmt(o.lineDiscount)} → ${ksFmt(n.lineDiscount)}`,
      );
    if (changes.length > 0) out.push(`~ ပြင်: ${n.label} — ${changes.join(" · ")}`);
  }
  for (const [optionId, o] of oldBy) {
    if (!newBy.has(optionId))
      out.push(
        `− ဖြုတ်: ${o.label} ×${o.qty} @ ${ksFmt(o.unitPrice)}${o.lineDiscount > 0 ? ` (item discount ${ksFmt(o.lineDiscount)})` : ""}`,
      );
  }
  if (oldDiscount !== newDiscount)
    out.push(`Voucher discount: ${ksFmt(oldDiscount)} → ${ksFmt(newDiscount)}`);
  if (out.length === 0)
    out.push("Item / ဈေး / discount ပြောင်းလဲမှု မရှိ (အခြား အချက်အလက်ပဲ ပြင်ထားသည်)");
  const diff = newTotal - oldTotal;
  out.push(
    `စုစုပေါင်း: ${ksFmt(oldTotal)} → ${ksFmt(newTotal)}${diff !== 0 ? ` (${diff > 0 ? "+" : "−"}${ksFmt(Math.abs(diff))})` : ""}`,
  );
  return out.join("\n");
}

/** Who rang up a sale: the stored created_by, falling back to the
 * by-whom of its "added" activity for vouchers sold before the column
 * existed. "" when neither is known. */
async function saleAddedBy(
  ctx: Ctx,
  sale: typeof schema.sales.$inferSelect,
): Promise<string> {
  if (sale.createdBy) return sale.createdBy;
  const db = ctx.db<typeof schema>();
  const [a] = await db
    .select()
    .from(schema.saleActivities)
    .where(
      and(
        eq(schema.saleActivities.saleId, sale.id),
        eq(schema.saleActivities.action, "added"),
      ),
    )
    .limit(1);
  return a?.byWhom ?? "";
}

/** Total paid toward one sale: the counter payment (amount_paid, 0 for
 * credit sales) plus every linked sale payment. */
async function salePaidTotal(ctx: Ctx, sale: typeof schema.sales.$inferSelect): Promise<number> {
  const map = await salePaidMap(ctx, [sale.id]);
  return sale.amountPaid + (map.get(sale.id) ?? 0);
}

// ---------- password / PIN hashing ----------
//
// Secrets are hashed with PBKDF2-HMAC-SHA256 (WebCrypto) and a per-secret
// random 16-byte salt, stored as "pbkdf2$<iterations>$<salt b64>$<hash b64>".
// Plaintext passwords/PINs are never stored, and hashes never leave the
// server (no action returns them).

const PBKDF2_ITERATIONS = 120000;

function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function deriveSecretBits(
  secret: string,
  salt: Uint8Array,
  iterations: number,
  bitLength: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    bitLength,
  );
  return new Uint8Array(bits);
}

async function hashSecret(secret: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await deriveSecretBits(secret, salt, PBKDF2_ITERATIONS, 256);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToB64(salt)}$${bytesToB64(hash)}`;
}

async function verifySecret(secret: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations <= 0) return false;
  const salt = b64ToBytes(parts[2] ?? "");
  const expected = b64ToBytes(parts[3] ?? "");
  if (expected.length === 0) return false;
  const actual = await deriveSecretBits(secret, salt, iterations, expected.length * 8);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= (actual[i] ?? 0) ^ (expected[i] ?? 0);
  return diff === 0;
}

// ---------- staff users & roles ----------

/** Permission checklist, grouped by the app's real sections — modelled on
 * the UltimatePOS role editor Pyae uses today, trimmed to what this POS
 * actually has. Keys are "<section>.<action>". */
const PERMISSION_SECTIONS: {
  section: string;
  label: string;
  keys: { key: string; label: string }[];
}[] = [
  {
    section: "sell",
    label: "အရောင်း (Sell / POS)",
    keys: [
      { key: "sell.view", label: "အရောင်း ကြည့်ရန်" },
      { key: "sell.add", label: "ရောင်းရန် (POS)" },
      { key: "sell.edit", label: "ဘောင်ချာ ပြင်ရန် (Voucher Edit)" },
      { key: "sell.payment", label: "Payment ထည့်/ပြင်/ဖျက် (Sale Payment)" },
      // Website orders queue (Phase 3, 2026-12-11): its OWN toggle,
      // default off for every non-Admin role (Admin always holds
      // every key) — Pyae ticks it for the staff who check payment
      // screenshots and confirm/cancel website orders. Without it
      // the queue + nav badge never render and every website-order
      // action refuses server-side.
      { key: "sell.website_orders", label: "Website order စီမံခွင့်" },
      // No sell.void toggle (Pyae, 2026-12-09): voiding a voucher is
      // Admin-login only, hard-gated in voidSale like transfer
      // approval — a role toggle would let it be granted away.
    ],
  },
  {
    section: "products",
    label: "ပစ္စည်းများ (Products)",
    keys: [
      { key: "products.view", label: "ပစ္စည်း ကြည့်ရန်" },
      { key: "products.add", label: "ပစ္စည်း ထည့်ရန်" },
      { key: "products.edit", label: "ပစ္စည်း ပြင်ရန်" },
      { key: "products.delete", label: "ပစ္စည်း ဖျက်ရန်" },
      { key: "products.view_cost", label: "ဝယ်ဈေး ကြည့်ရန်" },
      // Product photo only (Pyae, 2026-12-11): staff who create
      // products sometimes skip the photo and add it later, but
      // product edit must stay closed to them (they might change
      // selling prices — price changes are Excel-update only). This
      // toggle alone opens the Products list read-only plus a 📷
      // button per product; the photo action accepts the image and
      // nothing else. Default off for every non-Admin role (Admin
      // always holds every key).
      { key: "products.photo", label: "Product ပုံ ထည့်ခွင့်" },
      // Excel price update (Pyae, 2026-12-11): selling-price changes
      // are allowed ONLY through the export → edit → re-import sheet,
      // never the product edit form — so the price sheet gets its own
      // toggle instead of riding on products.edit. Default off for
      // every non-Admin role.
      { key: "products.price_update", label: "ဈေး Excel Update ခွင့်" },
    ],
  },
  {
    section: "stock",
    label: "Stock",
    keys: [
      { key: "stock.view", label: "Stock ကြည့်ရန်" },
      { key: "stock.transfer", label: "Stock ရွှေ့ရန်" },
      { key: "stock.transfer_receive", label: "Transfer လက်ခံရန် (Receive Confirm)" },
      { key: "stock.adjustment", label: "Stock Adjustment လုပ်ရန်" },
      // No stock.report toggle (Pyae, 2026-12-09): the old combined
      // Stock/Expiry report key is retired — each report has its own
      // reports.* checkbox below; stored stock.report grants are
      // converted once by ensureSeedRoles.
    ],
  },
  {
    section: "stationery",
    label: "Stationery (ဆိုင်သုံး ပစ္စည်း)",
    keys: [
      { key: "stationery.issue", label: "Stationery ထုတ်ပေးရန် (Issue)" },
      { key: "stationery.purchase", label: "Stationery ဝယ်သွင်းရန် (Purchase)" },
      { key: "stationery.adjust", label: "Stationery ရေတွက် / Adjustment လုပ်ရန်" },
      { key: "stationery.manage", label: "Stationery ပစ္စည်း ထည့်/ပြင်ရန်" },
    ],
  },
  {
    section: "purchase",
    label: "ဝယ်ယူမှု (Purchase)",
    keys: [
      { key: "purchase.view", label: "ဝယ်ယူမှု ကြည့်ရန်" },
      { key: "purchase.add", label: "Stock ဝယ်/သွင်းရန်" },
      { key: "purchase.edit", label: "Purchase ပြင်ရန် (Edit Purchase)" },
      { key: "purchase.payment", label: "Payment ထည့်/ပြင်/ဖျက် (Purchase Payment)" },
    ],
  },
  {
    section: "expense",
    label: "အသုံးစရိတ် (Expense)",
    keys: [
      { key: "expense.manage", label: "အသုံးစရိတ် ထည့်/ပြင်/ဖျက် (Expense)" },
    ],
  },
  {
    section: "suppliers",
    label: "Supplier (Contacts)",
    keys: [
      { key: "suppliers.view", label: "Supplier ကြည့်ရန်" },
      { key: "suppliers.add", label: "Supplier ထည့်ရန်" },
      { key: "suppliers.edit", label: "Supplier ပြင်ရန်" },
      { key: "suppliers.delete", label: "Supplier ဖျက်ရန်" },
      { key: "suppliers.pay", label: "Supplier ငွေပေးရန် (Pay Due)" },
    ],
  },
  {
    section: "reports",
    label: "Report",
    keys: [
      // reports.view opens the Reports tab at all; each report below
      // is its own checkbox (Pyae, 2026-12-09 — "report လဲ setting မှာ
      // ဘယ် report ပဲ ကြည့်လို့ရမယ်ဆိုတာ ထည့်ရင်ကောင်းမလား"): the
      // dropdown lists only ticked reports and the server refuses a
      // report whose key the login's role does not hold.
      { key: "reports.view", label: "Report section ဝင်ရန်" },
      { key: "reports.profit", label: "Profit & Loss Report ကြည့်ရန်" },
      { key: "reports.purchase_sale", label: "Purchase & Sale Report ကြည့်ရန်" },
      { key: "reports.stock", label: "Stock Report ကြည့်ရန်" },
      { key: "reports.stock_expiry", label: "Stock Expiry Report ကြည့်ရန်" },
      { key: "reports.stock_adjustment", label: "Stock Adjustment Report ကြည့်ရန်" },
      { key: "reports.trending", label: "Trending Products Report ကြည့်ရန်" },
      { key: "reports.product_sell", label: "Product Sell Report ကြည့်ရန်" },
      { key: "reports.product_purchase", label: "Product Purchase Report ကြည့်ရန်" },
      // Batch Cost Report (Pyae, 2026-12-11): every live batch's
      // remaining qty + unit cost in one list. Its OWN toggle,
      // default off for every non-Admin role (Admin always holds
      // every key) — and even with the toggle, the cost columns
      // stay Admin-only (canViewCost), so a non-Admin holder sees
      // product / SKU / location / expiry / qty only.
      { key: "reports.batch_cost", label: "Batch ဝယ်ဈေး Report ကြည့်ရန်" },
      { key: "reports.purchase_payment", label: "Purchase Payment Report ကြည့်ရန်" },
      { key: "reports.sell_payment", label: "Sell Payment Report ကြည့်ရန်" },
      { key: "reports.supplier_customer", label: "Supplier & Customer Report ကြည့်ရန်" },
      { key: "reports.activity", label: "Activity Log ကြည့်ရန်" },
      // Voucher Edit History (Pyae, 2026-12-11): its OWN toggle,
      // default off for every non-Admin role (Admin always holds
      // every key). View-only: it opens only the voucher-edit
      // history report — never the full Activity Log above and
      // never voucher editing itself (sell.edit stays separate).
      {
        key: "reports.voucher_edit_history",
        label: "Voucher edit history ကြည့်ခွင့် (ဘောင်ချာ ပြင်ဆင်မှု မှတ်တမ်း)",
      },
      { key: "reports.expense", label: "Expense Report ကြည့်ရန်" },
    ],
  },
  {
    section: "customers",
    label: "Customer",
    keys: [
      { key: "customers.view", label: "Customer ကြည့်ရန်" },
      { key: "customers.add", label: "Customer ထည့်ရန်" },
      { key: "customers.edit", label: "Customer ပြင်ရန်" },
      { key: "customers.delete", label: "Customer ဖျက်ရန်" },
      { key: "customers.import", label: "Customer Import လုပ်ရန် (Excel / CSV)" },
    ],
  },
  {
    section: "users",
    label: "User စီမံရန်",
    keys: [
      { key: "users.view", label: "User ကြည့်ရန်" },
      { key: "users.add", label: "User ထည့်ရန်" },
      { key: "users.edit", label: "User ပြင်ရန်" },
      { key: "users.delete", label: "User ဖျက်/ပိတ်ရန်" },
    ],
  },
  {
    section: "roles",
    label: "Role စီမံရန်",
    keys: [
      { key: "roles.view", label: "Role ကြည့်ရန်" },
      { key: "roles.add", label: "Role ထည့်ရန်" },
      { key: "roles.edit", label: "Role ပြင်ရန်" },
      { key: "roles.delete", label: "Role ဖျက်ရန်" },
    ],
  },
  {
    section: "hrm",
    label: "HRM (လစာ)",
    keys: [
      // HRM payroll (Pyae, 2026-12-12). Entering HRM always asks the
      // logged-in account's own password again (verifyHrmPassword),
      // whatever the role. hrm.my_salary = own payslips only (seeded
      // to every role once; untick to close it for a role).
      // hrm.view_all = every employee's payslips (read). hrm.manage =
      // salary setup, HRM rules, payslip create/edit/delete, mark
      // paid. hrm.fine = Fine lines only (Manager seeded — Pyae:
      // "Fine Manager လည်း ထည့်လို့ရမယ်"); a Fine-only login never
      // sees salary amounts, only names + fines. Default off for
      // view_all/manage on every non-Admin role (Admin always holds
      // every key).
      { key: "hrm.my_salary", label: "ကိုယ့်လစာ ကိုယ်ကြည့်ရန် (My Salary)" },
      { key: "hrm.view_all", label: "ဝန်ထမ်းအားလုံး လစာ ကြည့်ရန်" },
      { key: "hrm.manage", label: "လစာ တွက်/ပြင်/ပေးရန် (Payroll Manage)" },
      { key: "hrm.fine", label: "Fine ထည့်ရန်" },
      // Attendance sheet + Payroll List (Pyae, 2026-12-12): attaching /
      // importing an employee's monthly fingerprint sheet (photo/PDF/
      // Excel/CSV, with the review-before-apply summary) and the
      // Admin Payroll List with Excel export each carry their own
      // toggle per the standing rule. Default OFF for every non-Admin
      // role (Admin always holds every key); hrm.manage also opens
      // both, so payroll work never needs two ticks for the same job.
      { key: "hrm.attendance", label: "Attendance စာရွက် attach/import လုပ်ရန်" },
      { key: "hrm.payroll_list", label: "Payroll List ကြည့်/Excel ထုတ်ရန်" },
      // AI attendance photo read (Pyae, 2026-12-12): triggering an
      // AI read spends Anthropic credit and sends the sheet photo
      // to Anthropic, so it carries its OWN toggle — hrm.manage /
      // hrm.attendance alone do NOT open it. Default OFF for every
      // non-Admin role (Admin always holds every key); the Admin
      // on/off switch in HRM Rules and the ANTHROPIC_API_KEY env
      // var gate it further (either off/absent = no API call).
      { key: "hrm.ai_attendance", label: "Attendance ပုံ AI နဲ့ auto ဖတ်ရန်" },
      // HRM Leave (Pyae, 2026-12-12): permanent staff request Annual /
      // Medical leave, Manager/Admin approves, Admin/Manager sees the
      // Leave Summary and can submit on a staff member's behalf.
      // leave_request seeds to every role (staff must be able to ask);
      // approve + summary + on_behalf seed to Manager; Admin always
      // holds every key. Approvers never see salary amounts through
      // the leave screens.
      { key: "hrm.leave_request", label: "Leave တင်ရန် (Annual / Medical)" },
      { key: "hrm.leave_approve", label: "Leave approve/reject လုပ်ရန်" },
      { key: "hrm.leave_summary", label: "Leave Summary ကြည့်/Excel ထုတ်ရန်" },
      // On-behalf submit (Pyae, 2026-12-12 — "Admin က ဝန်ထမ်းကိုယ်စား
      // တင်လို့ရအောင် ထည့်ပေး"): Admin/Manager picks a permanent staff
      // member and submits leave for them (same form/rules; the
      // request stays Pending for normal approval and stamps who
      // submitted it). Seeds to Manager; Admin always holds every key.
      {
        key: "hrm.leave_on_behalf",
        label: "ဝန်ထမ်းကိုယ်စား Leave တင်ပေးရန်",
      },
    ],
  },
  {
    section: "payments",
    label: "Payment စစ်ဆေးမှု (Payments)",
    keys: [
      // Banking AI payment verification (Pyae, 2026-12-12):
      // triggering an AI check spends Anthropic credit and sends
      // the customer screenshot + statement photo to Anthropic, so
      // it carries its OWN toggle — sell.payment alone does NOT
      // open it. Seeded to Account (the role that records sale
      // payments); Admin always holds every key. The Settings
      // on/off toggle + ANTHROPIC_API_KEY env gate it further.
      {
        key: "payments.ai_check",
        label: "Banking payment AI နဲ့ တိုက်စစ်ရန် (screenshot + statement)",
      },
    ],
  },
  {
    section: "settings",
    label: "Settings",
    keys: [
      { key: "settings.access", label: "Settings ဝင်ရန်" },
      // Muse read-only connection (Pyae, 2026-12-12): managing the
      // on/off switch + Bearer token Muse reads reports with. Its
      // OWN toggle per the standing rule — default off for every
      // non-Admin role (Admin always holds every key). The toggle
      // alone also opens the Settings tab, onto the Muse Connection
      // section only (the rest of Settings stays settings.access).
      {
        key: "settings.muse_connection",
        label: "Muse Connection စီမံရန် (report read-only token)",
      },
    ],
  },
];

const ALL_PERMISSION_KEYS = new Set(
  PERMISSION_SECTIONS.flatMap((s) => s.keys.map((k) => k.key)),
);

/** The reports and the permission key that opens each one (Pyae,
 * 2026-12-09): report actions take the report id being viewed and
 * refuse unless the login's role holds reports.view (the tab gate)
 * AND that report's own key. The client dropdown filters by the
 * same keys. */
const REPORT_PERMISSION_BY_ID: Record<string, { key: string; label: string }> = {
  pnl: { key: "reports.profit", label: "Profit & Loss Report" },
  purchaseSale: { key: "reports.purchase_sale", label: "Purchase & Sale Report" },
  stock: { key: "reports.stock", label: "Stock Report" },
  expiry: { key: "reports.stock_expiry", label: "Stock Expiry Report" },
  adjustment: { key: "reports.stock_adjustment", label: "Stock Adjustment Report" },
  trending: { key: "reports.trending", label: "Trending Products Report" },
  productSell: { key: "reports.product_sell", label: "Product Sell Report" },
  productPurchase: { key: "reports.product_purchase", label: "Product Purchase Report" },
  batchCost: { key: "reports.batch_cost", label: "Batch ဝယ်ဈေး Report" },
  purchasePayment: { key: "reports.purchase_payment", label: "Purchase Payment Report" },
  sellPayment: { key: "reports.sell_payment", label: "Sell Payment Report" },
  supplierCustomer: { key: "reports.supplier_customer", label: "Supplier & Customer Report" },
  expense: { key: "reports.expense", label: "Expense Report" },
  activity: { key: "reports.activity", label: "Activity Log" },
};

/** Default report grants (Pyae, 2026-12-09): Manager and Stock Keeper
 * see only the three stock reports (the old Admin2 pattern); Account
 * sees only Sell Payment + Expense. Admin holds every key. Applied
 * to the seed roles and reconciled once into stored roles; Pyae can
 * tick more per role in the Roles editor afterwards. */
const STOCK_REPORT_PERMISSIONS = [
  "reports.stock",
  "reports.stock_expiry",
  "reports.stock_adjustment",
];
const ACCOUNT_REPORT_PERMISSIONS = ["reports.sell_payment", "reports.expense"];

const BUILTIN_ADMIN_NAME = "Admin";

/** Manager's exact permission set (Pyae, 2026-12-09 — "ဒါပဲရတော့မယ်
 * manager က", confirmed against his screenshot of the role he had just
 * trimmed himself: 10 permissions; the retired stock.report key is
 * now the three stock-report keys, so 14 with the HRM Fine + My Salary keys). Everything else is Admin-only in
 * practice: no cost/profit view, no Purchase, no voucher void, no
 * transfer approval, no user/role management, no Settings. */
const MANAGER_PERMISSIONS = [
  // Fine entry (Pyae, 2026-12-12 — managers may add fines) + own
  // salary view; NOT hrm.view_all / hrm.manage, so a Manager never
  // sees other people's salary amounts.
  "hrm.fine",
  "hrm.my_salary",
  "hrm.leave_request",
  "hrm.leave_approve",
  "hrm.leave_summary",
  "hrm.leave_on_behalf",
  "sell.view",
  "sell.add",
  "stock.view",
  "stock.transfer",
  "expense.manage",
  "reports.view",
  ...STOCK_REPORT_PERMISSIONS,
  "customers.view",
  "customers.add",
  "customers.edit",
];
const MANAGER_DESCRIPTION =
  "ရောင်း / stock / expense / customer နဲ့ Stock Report ၃ ခုပဲ ရတယ် (ခွင့်ပြုချက် ၁၈ ခု) — အရင်းဈေး·အမြတ် မမြင်ရ၊ Purchase လုပ်မရ၊ ဘောင်ချာ ပယ်ဖျက်မရ၊ Transfer approve လုပ်မရ၊ user/role စီမံမရ၊ Settings ဝင်မရ (အဲ့ဒါတွေ Admin ပဲ)";
const STOCK_KEEPER_DESCRIPTION =
  "ဂိုဒေါင်/stock တာဝန်ခံ — stock ကြည့်/ရွှေ့/လက်ခံ နဲ့ Stock Report ၃ ခုပဲ၊ Purchase လုပ်မရ (Admin ပဲ)";

/** Account's exact permission set (Pyae, 2026-12-09 — "account အတွက်
 * role တခု … payment, stationary, expense တွေ လုပ်ဖို့", corrected
 * same day: "အရောင်း payment ပဲ အဝယ် မလိုဝူး အဝယ် payment က admin
 * ပဲ လုပ်တာ"): the accounts person records SALE payments only, runs
 * Stationery (issue / purchase / count-adjust / manage items) and
 * Expenses, and can view sales, customers and reports. Deliberately
 * NOT included: purchase.view / purchase.payment / suppliers.pay
 * (purchase payments and supplier Pay Due are Admin's job — Account
 * does not even view purchases), sell.add (cannot sell), sell.edit
 * (cannot edit vouchers; void stays Admin-login only),
 * purchase.add / purchase.edit, products.view_cost / reports.profit
 * (cost prices and profit stay masked for every non-Admin login
 * anyway), stock.* (no transfer create / receive; approval is
 * Admin-only), users.* / roles.* / settings.access. */
const ACCOUNT_PERMISSIONS = [
  "hrm.my_salary",
  "hrm.leave_request",
  "sell.view",
  "sell.payment",
  // Banking AI payment check (2026-12-12): Account is who records
  // Due → Paid, so the check seeds to Account (one-time grant for
  // stored roles in ensureSeedRoles; afterwards Roles editor).
  "payments.ai_check",
  "stationery.issue",
  "stationery.purchase",
  "stationery.adjust",
  "stationery.manage",
  "expense.manage",
  "reports.view",
  ...ACCOUNT_REPORT_PERMISSIONS,
  "customers.view",
];
const ACCOUNT_DESCRIPTION =
  "စာရင်းကိုင် — အရောင်း Payment၊ Stationery (ထုတ်/ဝယ်/ရေတွက်/ပစ္စည်း စီမံ)၊ Expense နဲ့ Sell Payment / Expense Report ပဲ ရတယ် (ခွင့်ပြုချက် ၁၄ ခု) — အဝယ် Payment က Admin ပဲ၊ Purchase ကြည့်မရ၊ ရောင်းမရ၊ ဘောင်ချာ ပြင်/ပယ်ဖျက်မရ၊ အရင်းဈေး·အမြတ် မမြင်ရ၊ Transfer လုပ်မရ၊ user/role စီမံမရ၊ Settings ဝင်မရ";

/** Starter roles, seeded once when the roles table is empty. Admin-only
 * rule (Pyae, 2026-12-09): except for Admin, nobody sees cost prices /
 * profit, does Purchase (create, edit, payment or Pay Due — Account
 * included: sale payments only), voids a voucher, approves a transfer,
 * manages users, or enters Settings — so no seeded non-Admin role
 * carries purchase.* / suppliers.pay / users.* / roles.* /
 * settings.access / cost-profit keys. */
const SEED_ROLES: { name: string; description: string; permissions: string[] }[] = [
  {
    name: BUILTIN_ADMIN_NAME,
    description: "အကုန် လုပ်ခွင့်ရှိတဲ့ အဓိက Admin — user/role စီမံတာပါ အပါအဝင်",
    permissions: [...ALL_PERMISSION_KEYS],
  },
  {
    name: "Manager",
    description: MANAGER_DESCRIPTION,
    permissions: [...MANAGER_PERMISSIONS],
  },
  {
    name: "Cashier",
    description: "Counter အရောင်း — ရောင်းရန် နဲ့ ပစ္စည်း/customer ကြည့်ရုံပဲ",
    permissions: ["hrm.my_salary", "hrm.leave_request", "sell.view", "sell.add", "products.view", "customers.view", "customers.add"],
  },
  {
    name: "Stock Keeper",
    description: STOCK_KEEPER_DESCRIPTION,
    permissions: [
      "hrm.my_salary",
      "hrm.leave_request",
      "stock.view",
      "stock.transfer",
      "stock.transfer_receive",
      "reports.view",
      ...STOCK_REPORT_PERMISSIONS,
      "products.view",
      "suppliers.view",
    ],
  },
  {
    name: "Wholesale Staff",
    description: "လက်ကားအရောင်း — wholesale ရောင်းရန် နဲ့ stock ကြည့်ရန်",
    permissions: ["hrm.my_salary", "hrm.leave_request", "sell.view", "sell.add", "products.view", "stock.view", "customers.view", "customers.add"],
  },
  {
    name: "Account",
    description: ACCOUNT_DESCRIPTION,
    permissions: [...ACCOUNT_PERMISSIONS],
  },
];

function parsePermissions(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    // "sell.void" (voucher void is Admin-login only) and "stock.report"
    // (split into per-report reports.* keys) are retired 2026-12-09 —
    // drop them from stored roles so counts/summaries stay true and
    // re-saving an old role never sends a dead key back.
    return Array.isArray(v)
      ? v.filter(
          (x): x is string =>
            typeof x === "string" && x !== "sell.void" && x !== "stock.report",
        )
      : [];
  } catch {
    return [];
  }
}

function parseLocations(raw: string): StockLocationT[] {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    // Any registered location code counts (retail / wholesale /
    // warehouse built-ins, mlm_warehouse, and Admin-added codes) —
    // filtering to the three built-ins silently dropped MLM access.
    return v.filter((x): x is StockLocationT => typeof x === "string" && x !== "");
  } catch {
    return [];
  }
}

/** One-time reconciliation flag (app_settings): stored roles predating
 * the 2026-12-09 Admin-only rule are trimmed ONCE — Manager to its
 * exact 10 permissions, Stock Keeper's purchase.* removed — then the
 * flag stops this from ever overriding a later Roles-editor change. */
const ADMIN_ONLY_ROLES_FLAG = "roles_admin_only_2026_12_09";

/** One-time flag for the Account role (Pyae, 2026-12-09): databases
 * seeded before Account existed (including the live production one)
 * get the role inserted ONCE by ensureSeedRoles; the flag then stops
 * it from ever resurrecting after Pyae edits or deletes it in the
 * Roles editor. */
const ACCOUNT_ROLE_FLAG = "role_account_added_2026_12_09";

/** One-time flag for per-report permissions (Pyae, 2026-12-09): stored
 * roles get the default report grants reconciled ONCE — Manager and
 * Stock Keeper to the three stock reports, Account to Sell Payment +
 * Expense, Admin to every key, any other role's retired stock.report
 * converted to reports.view + Stock + Stock Expiry (its old meaning)
 * — without touching any other permission. The flag then stops this
 * from ever overriding a later Roles-editor change. */
const REPORT_PERMISSIONS_FLAG = "roles_report_permissions_2026_12_09";

/** One-time flag for HRM permissions (Pyae, 2026-12-12): stored roles
 * predate the hrm.* keys, so every role gains hrm.my_salary (own
 * salary view — staff must be able to see their own payslip) and the
 * stored Manager role gains hrm.fine (managers may add fines) ONCE;
 * hrm.view_all / hrm.manage stay Admin-only until Pyae ticks them in
 * the Roles editor. The flag then stops this from ever overriding a
 * later Roles-editor change. */
const HRM_PERMISSIONS_FLAG = "roles_hrm_permissions_2026_12_12";

/** One-time flag for HRM Leave permissions (Pyae, 2026-12-12): stored
 * roles predate the hrm.leave_* keys, so every role gains
 * hrm.leave_request (staff ask for their own leave) and the stored
 * Manager role gains hrm.leave_approve + hrm.leave_summary (Manager
 * or Admin approves — whoever is available) ONCE; afterwards the
 * Roles editor decides. */
const HRM_LEAVE_PERMISSIONS_FLAG = "roles_hrm_leave_permissions_2026_12_12";

/** One-time flag for the on-behalf Leave permission (Pyae,
 * 2026-12-12): stored roles predate hrm.leave_on_behalf, so the
 * stored Manager role gains it ONCE (Admin always holds every key);
 * afterwards the Roles editor decides. */
const HRM_LEAVE_ON_BEHALF_FLAG = "roles_hrm_leave_on_behalf_2026_12_12";

/** One-time flag for the Banking AI payment-check permission
 * (Pyae, 2026-12-12): stored roles predate payments.ai_check, so
 * the stored Account role gains it ONCE (Account records Due →
 * Paid; Admin always holds every key); afterwards the Roles
 * editor decides. */
const PAYMENTS_AI_CHECK_FLAG = "roles_payments_ai_check_2026_12_12";

async function setRoleFlag(ctx: Ctx, key: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.appSettings)
    .values({ key, value: "1" })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value: "1" },
    });
}

async function ensureSeedRoles(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select({ c: sql<number>`count(*)` })
    .from(schema.roles);
  if ((existing[0]?.c ?? 0) === 0) {
    const statements: BatchItem<"pg">[] = SEED_ROLES.map((r) =>
      db.insert(schema.roles).values({
        name: r.name,
        description: r.description,
        permissions: JSON.stringify(r.permissions),
      }),
    );
    const [first, ...rest] = statements;
    if (first) await db.batch([first, ...rest]);
    // Fresh seeds already follow the Admin-only rule and already
    // include Account — mark both one-time reconciliations done so
    // they never run against later Roles-editor edits/deletes.
    await setRoleFlag(ctx, ADMIN_ONLY_ROLES_FLAG);
    await setRoleFlag(ctx, ACCOUNT_ROLE_FLAG);
    await setRoleFlag(ctx, REPORT_PERMISSIONS_FLAG);
    await setRoleFlag(ctx, HRM_PERMISSIONS_FLAG);
    await setRoleFlag(ctx, HRM_LEAVE_PERMISSIONS_FLAG);
    await setRoleFlag(ctx, HRM_LEAVE_ON_BEHALF_FLAG);
    await setRoleFlag(ctx, PAYMENTS_AI_CHECK_FLAG);
    return;
  }
  // No expense.manage backfill for the stored Manager role: the
  // unflagged 2026-12-02 grant ran on every call and re-imposed the
  // permission after Pyae unticked it in the Roles editor (reported
  // 2026-12-09). Removed outright, not flag-gated — whether Manager
  // holds expense.manage is now purely a Roles-editor decision.
  // One-time Admin-only trim (Pyae, 2026-12-09): the stored Manager
  // role still carried Purchase + Settings (he trimmed it by hand to
  // the 10 in MANAGER_PERMISSIONS) and Stock Keeper still carried
  // purchase.* — close both in the stored rows, once. Admin's stored
  // list is refreshed to the current keys (drops retired sell.void).
  const [flag] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, ADMIN_ONLY_ROLES_FLAG))
    .limit(1);
  if (!flag) {
    const rows = await db.select().from(schema.roles);
    for (const r of rows) {
      let perms = parsePermissions(r.permissions);
      let description = r.description;
      if (r.name === "Manager") {
        perms = [...MANAGER_PERMISSIONS];
        description = MANAGER_DESCRIPTION;
      } else if (r.name === "Stock Keeper") {
        perms = perms.filter((k) => !k.startsWith("purchase."));
        description = STOCK_KEEPER_DESCRIPTION;
      } else if (r.name === BUILTIN_ADMIN_NAME) {
        perms = [...ALL_PERMISSION_KEYS];
      }
      await db
        .update(schema.roles)
        .set({
          permissions: JSON.stringify(perms),
          description,
          updatedAt: new Date(),
        })
        .where(eq(schema.roles.id, r.id));
    }
    await setRoleFlag(ctx, ADMIN_ONLY_ROLES_FLAG);
  }
  // One-time Account role insert (Pyae, 2026-12-09): a database seeded
  // before Account existed — the live production one included — gets
  // the role on the first gated/Users call after deploy, so it shows
  // in the Roles list without a manual create. If an "Account" role
  // already exists (created by hand before the deploy) its checkboxes
  // are left exactly as they are. The flag is set either way, so a
  // later edit or delete in the Roles editor is never overridden.
  const [accountFlag] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, ACCOUNT_ROLE_FLAG))
    .limit(1);
  if (!accountFlag) {
    await db
      .insert(schema.roles)
      .values({
        name: "Account",
        description: ACCOUNT_DESCRIPTION,
        permissions: JSON.stringify(ACCOUNT_PERMISSIONS),
      })
      .onConflictDoNothing({ target: schema.roles.name });
    await setRoleFlag(ctx, ACCOUNT_ROLE_FLAG);
  }
  // One-time per-report permission reconcile (Pyae, 2026-12-09): the
  // stored roles predate the per-report checkboxes, so Manager saw
  // all 13 reports in the dropdown. Set each named role's report
  // keys to its default grant (Admin all; Manager / Stock Keeper the
  // three stock reports; Account Sell Payment + Expense), convert a
  // custom role's retired stock.report to what it used to mean
  // (Reports tab + Stock + Stock Expiry), and leave every other
  // permission exactly as stored. Runs once — afterwards Pyae ticks
  // reports per role in the Roles editor and it sticks.
  const [reportFlag] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, REPORT_PERMISSIONS_FLAG))
    .limit(1);
  if (!reportFlag) {
    const rows = await db.select().from(schema.roles);
    for (const r of rows) {
      let raw: unknown = [];
      try {
        raw = JSON.parse(r.permissions) as unknown;
      } catch {
        raw = [];
      }
      const hadStockReport = Array.isArray(raw) && raw.includes("stock.report");
      let perms = parsePermissions(r.permissions);
      let description = r.description;
      if (r.name === BUILTIN_ADMIN_NAME) {
        perms = [...ALL_PERMISSION_KEYS];
      } else if (r.name === "Manager" || r.name === "Stock Keeper") {
        perms = [
          ...perms.filter((k) => !k.startsWith("reports.")),
          "reports.view",
          ...STOCK_REPORT_PERMISSIONS,
        ];
        if (r.name === "Manager" && description.includes("၁၀ ခု"))
          description = MANAGER_DESCRIPTION;
      } else if (r.name === "Account") {
        perms = [
          ...perms.filter((k) => !k.startsWith("reports.")),
          "reports.view",
          ...ACCOUNT_REPORT_PERMISSIONS,
        ];
        if (description.includes("၉ ခု")) description = ACCOUNT_DESCRIPTION;
      } else if (hadStockReport) {
        for (const k of ["reports.view", "reports.stock", "reports.stock_expiry"])
          if (!perms.includes(k)) perms.push(k);
      } else {
        continue;
      }
      await db
        .update(schema.roles)
        .set({
          permissions: JSON.stringify([...new Set(perms)]),
          description,
          updatedAt: new Date(),
        })
        .where(eq(schema.roles.id, r.id));
    }
    await setRoleFlag(ctx, REPORT_PERMISSIONS_FLAG);
  }
  // One-time HRM permission grant (Pyae, 2026-12-12): see
  // HRM_PERMISSIONS_FLAG above.
  const [hrmFlag] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, HRM_PERMISSIONS_FLAG))
    .limit(1);
  if (!hrmFlag) {
    const rows = await db.select().from(schema.roles);
    for (const r of rows) {
      let perms = parsePermissions(r.permissions);
      if (r.name === BUILTIN_ADMIN_NAME) {
        perms = [...ALL_PERMISSION_KEYS];
      } else {
        if (!perms.includes("hrm.my_salary")) perms.push("hrm.my_salary");
        if (r.name === "Manager" && !perms.includes("hrm.fine"))
          perms.push("hrm.fine");
      }
      await db
        .update(schema.roles)
        .set({
          permissions: JSON.stringify([...new Set(perms)]),
          updatedAt: new Date(),
        })
        .where(eq(schema.roles.id, r.id));
    }
    await setRoleFlag(ctx, HRM_PERMISSIONS_FLAG);
  }
  // One-time HRM Leave permission grant (Pyae, 2026-12-12): see
  // HRM_LEAVE_PERMISSIONS_FLAG above.
  const [leaveFlag] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, HRM_LEAVE_PERMISSIONS_FLAG))
    .limit(1);
  if (!leaveFlag) {
    const rows = await db.select().from(schema.roles);
    for (const r of rows) {
      let perms = parsePermissions(r.permissions);
      if (r.name === BUILTIN_ADMIN_NAME) {
        perms = [...ALL_PERMISSION_KEYS];
      } else {
        if (!perms.includes("hrm.leave_request")) perms.push("hrm.leave_request");
        if (r.name === "Manager") {
          if (!perms.includes("hrm.leave_approve")) perms.push("hrm.leave_approve");
          if (!perms.includes("hrm.leave_summary")) perms.push("hrm.leave_summary");
        }
      }
      await db
        .update(schema.roles)
        .set({
          permissions: JSON.stringify([...new Set(perms)]),
          updatedAt: new Date(),
        })
        .where(eq(schema.roles.id, r.id));
    }
    await setRoleFlag(ctx, HRM_LEAVE_PERMISSIONS_FLAG);
  }
  // One-time on-behalf Leave permission grant (Pyae, 2026-12-12): see
  // HRM_LEAVE_ON_BEHALF_FLAG above.
  const [onBehalfFlag] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, HRM_LEAVE_ON_BEHALF_FLAG))
    .limit(1);
  if (!onBehalfFlag) {
    const rows = await db.select().from(schema.roles);
    for (const r of rows) {
      if (r.name !== "Manager") continue;
      const perms = parsePermissions(r.permissions);
      if (!perms.includes("hrm.leave_on_behalf"))
        perms.push("hrm.leave_on_behalf");
      await db
        .update(schema.roles)
        .set({
          permissions: JSON.stringify([...new Set(perms)]),
          updatedAt: new Date(),
        })
        .where(eq(schema.roles.id, r.id));
    }
    await setRoleFlag(ctx, HRM_LEAVE_ON_BEHALF_FLAG);
  }
  // One-time Banking AI payment-check grant (Pyae, 2026-12-12):
  // see PAYMENTS_AI_CHECK_FLAG above.
  const [payAiFlag] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, PAYMENTS_AI_CHECK_FLAG))
    .limit(1);
  if (!payAiFlag) {
    const rows = await db.select().from(schema.roles);
    for (const r of rows) {
      if (r.name !== "Account") continue;
      const perms = parsePermissions(r.permissions);
      if (!perms.includes("payments.ai_check"))
        perms.push("payments.ai_check");
      await db
        .update(schema.roles)
        .set({
          permissions: JSON.stringify([...new Set(perms)]),
          updatedAt: new Date(),
        })
        .where(eq(schema.roles.id, r.id));
    }
    await setRoleFlag(ctx, PAYMENTS_AI_CHECK_FLAG);
  }
}

const roleOut = z.object({
  id: z.number(),
  name: z.string(),
  description: z.string(),
  permissions: z.array(z.string()),
  userCount: z.number(),
  isBuiltinAdmin: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const staffUserOut = z.object({
  id: z.number(),
  name: z.string(),
  phone: z.string(),
  email: z.string().nullable(),
  roleId: z.number().nullable(),
  roleName: z.string(),
  accessLocations: z.array(z.string()),
  primaryLocation: z.string(),
  allowLogin: z.boolean(),
  isActive: z.boolean(),
  hasPassword: z.boolean(),
  hasPin: z.boolean(),
  basicSalary: z.number().nullable(),
  joinDate: z.string().nullable(),
  bankName: z.string(),
  bankAccountName: z.string(),
  bankAccountNumber: z.string(),
  kbzpayPhone: z.string(),
  cbpayPhone: z.string(),
  ayapayPhone: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const authResult = z.object({
  ok: z.boolean(),
  message: z.string(),
  user: z
    .object({
      id: z.number(),
      name: z.string(),
      phone: z.string(),
      roleId: z.number().nullable(),
      roleName: z.string(),
      permissions: z.array(z.string()),
      accessLocations: z.array(z.string()),
      primaryLocation: z.string(),
    })
    .nullable(),
});

// ---------- suppliers (Contacts) ----------

const supplierOut = z.object({
  id: z.number(),
  businessName: z.string(),
  contactName: z.string(),
  mobile: z.string(),
  email: z.string().nullable(),
  address: z.string(),
  city: z.string(),
  country: z.string(),
  payTerm: z.string(),
  openingBalance: z.number(),
  brands: z.string(),
  bankName: z.string(),
  bankAccountName: z.string(),
  bankAccountNumber: z.string(),
  kbzpayPhone: z.string(),
  cbpayPhone: z.string(),
  ayapayPhone: z.string(),
  note: z.string(),
  totalPurchased: z.number(),
  totalPaid: z.number(),
  due: z.number(),
  advance: z.number(),
  purchaseCount: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

type SupplierRow = typeof schema.suppliers.$inferSelect;

/** Money for one supplier, always computed from source rows — never a
 * stored running total: due = opening + purchased − paid (floored at 0);
 * any overpayment shows as advance. */
async function supplierMoney(
  ctx: Ctx,
  supplierId: number,
  openingBalance: number,
): Promise<{ totalPurchased: number; totalPaid: number; due: number; advance: number; purchaseCount: number }> {
  const db = ctx.db<typeof schema>();
  const pur = await db
    .select({
      total: sql<number>`coalesce(sum(${schema.purchases.totalCost}), 0)`,
      c: sql<number>`count(*)`,
    })
    .from(schema.purchases)
    .where(eq(schema.purchases.supplierId, supplierId));
  const pay = await db
    .select({ total: sql<number>`coalesce(sum(${schema.supplierPayments.amount}), 0)` })
    .from(schema.supplierPayments)
    .where(eq(schema.supplierPayments.supplierId, supplierId));
  // Payments recorded against this supplier's individual purchases count
  // toward the supplier's total paid exactly once (they live in their own
  // table, never duplicated into supplier_payments).
  const purPay = await db
    .select({
      total: sql<number>`coalesce(sum(${schema.purchasePayments.amount}), 0)`,
    })
    .from(schema.purchasePayments)
    .innerJoin(
      schema.purchases,
      eq(schema.purchasePayments.purchaseId, schema.purchases.id),
    )
    .where(eq(schema.purchases.supplierId, supplierId));
  const totalPurchased = pur[0]?.total ?? 0;
  const totalPaid = (pay[0]?.total ?? 0) + (purPay[0]?.total ?? 0);
  const balance = openingBalance + totalPurchased - totalPaid;
  return {
    totalPurchased,
    totalPaid,
    due: Math.max(0, balance),
    advance: Math.max(0, -balance),
    purchaseCount: pur[0]?.c ?? 0,
  };
}

async function toSupplierOut(ctx: Ctx, s: SupplierRow): Promise<z.infer<typeof supplierOut>> {
  const money = await supplierMoney(ctx, s.id, s.openingBalance);
  return {
    id: s.id,
    businessName: s.businessName,
    contactName: s.contactName,
    mobile: s.mobile,
    email: s.email,
    address: s.address,
    city: s.city,
    country: s.country,
    payTerm: s.payTerm,
    openingBalance: s.openingBalance,
    brands: s.brands,
    bankName: s.bankName,
    bankAccountName: s.bankAccountName,
    bankAccountNumber: s.bankAccountNumber,
    kbzpayPhone: s.kbzpayPhone,
    cbpayPhone: s.cbpayPhone,
    ayapayPhone: s.ayapayPhone,
    note: s.note,
    ...money,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

/** Admin approval payload for reversing a Completed stock transfer: the
 * phone + 4-digit PIN of a staff user holding the Admin role. (The
 * send-approval gate does NOT use this — Pyae, 2026-12-09: approving a
 * Pending transfer needs no phone+PIN re-entry, the logged-in Admin
 * account pressing Approve is the identity check; see
 * requireAdminLogin.) */
const adminApproval = z.object({
  phone: z.string().trim().min(3).max(30),
  pin: z.string().regex(/^\d{4}$/, "PIN က ဂဏန်း 4 လုံး အတိအကျ ဖြစ်ရပါမယ်"),
});

/** Server-side gate (Pyae, 2026-12-01): moving a Completed stock
 * transfer BACK (to Pending or In Transit) is Admin-only — any
 * staff user whose role is the built-in Admin role may approve; nobody
 * else can (managers do NOT count, and there is deliberately no Roles
 * toggle for this). The approval is verified here, at the moment of the
 * change, against the user's stored PIN hash — the client cannot bypass
 * it by hiding or enabling a control. `what` names the gated move in the
 * refusal messages. Returns the approving admin's name. */
async function requireAdminApproval(
  ctx: Ctx,
  approval: z.infer<typeof adminApproval> | undefined,
  what = "Received transfer ကို ပြန်ပြောင်းတာ",
): Promise<string> {
  if (!approval)
    throw new Error(
      `${what} အတွက် Admin အတည်ပြုချက် လိုပါတယ် — Admin role ရှိတဲ့ user ရဲ့ ဖုန်းနံပါတ် နဲ့ PIN ထည့်ပါ`,
    );
  const db = ctx.db<typeof schema>();
  const [u] = await db
    .select()
    .from(schema.staffUsers)
    .where(eq(schema.staffUsers.phone, approval.phone))
    .limit(1);
  if (!u || !u.isActive || !u.allowLogin)
    throw new Error(
      "Admin အတည်ပြုချက် မအောင်မြင်ပါ — ဒီဖုန်းနံပါတ်နဲ့ login ဝင်လို့ရတဲ့ user မရှိပါ",
    );
  if (!u.pinHash)
    throw new Error(
      "ဒီ user အတွက် PIN မသတ်မှတ်ရသေးပါ — Users tab မှာ PIN အရင် သတ်မှတ်ပါ",
    );
  const okPin = await verifySecret(approval.pin, u.pinHash);
  if (!okPin) throw new Error("PIN မှားနေပါတယ် — ပြန်စစ်ပြီး ထပ်ရိုက်ပါ");
  const role = u.roleId
    ? (await db.select().from(schema.roles).where(eq(schema.roles.id, u.roleId)).limit(1))[0]
    : undefined;
  if (!role || role.name !== BUILTIN_ADMIN_NAME)
    throw new Error(
      `ဒီ user က Admin role မဟုတ်ပါ — ${what} ကို Admin role ရှိတဲ့ user ပဲ လုပ်လို့ ရပါတယ်`,
    );
  return u.name;
}

// ---------- login-based views: Admin sees profit + cost, staff do not ----------
//
// Pyae's rule (2026-12-01, corrected approach — NO per-action PIN popup):
// the POS starts with a login (phone + PIN or password, the staff users
// from the Users tab). Who logged in decides the VIEW: an Admin login
// gets the admin view (profit figures + cost prices visible); any staff
// login gets the staff view (no profit, no cost prices anywhere). The
// client sends the credentials it captured at login as `viewerAuth` on
// every action whose response can carry profit/cost, and the server
// re-verifies them HERE on each call — a staff login (or no login) gets
// those fields back as null, never the real numbers, so hiding them in
// the UI is not the only barrier. SETUP MODE: while the staff_users
// table is still empty there is nobody who could log in, so the view is
// open (the owner is setting the shop up and creates the first Admin
// user in the Users tab); the moment one user exists, login is required
// and this returns true only for a verified Admin.
const viewerAuth = z
  .object({
    phone: z.string().trim().min(3).max(30),
    secret: z.string().min(1).max(100),
    kind: z.enum(["pin", "password"]),
  })
  .optional();

type ViewerAuth = z.infer<typeof viewerAuth>;

/** The verified Admin login's name, or null when viewerAuth does not
 * verify as a staff user holding the built-in Admin role. Setup mode
 * (no staff users yet) returns "" — open, like viewerIsAdmin always
 * was, but with no name to stamp. */
async function adminLoginName(
  ctx: Ctx,
  auth: ViewerAuth,
): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const count = await db
    .select({ c: sql<number>`count(*)` })
    .from(schema.staffUsers);
  if ((count[0]?.c ?? 0) === 0) return ""; // setup mode — no users yet
  if (!auth) return null;
  const [u] = await db
    .select()
    .from(schema.staffUsers)
    .where(eq(schema.staffUsers.phone, auth.phone))
    .limit(1);
  if (!u || !u.isActive || !u.allowLogin) return null;
  const stored = auth.kind === "pin" ? u.pinHash : u.passwordHash;
  if (!stored) return null;
  if (!(await verifySecret(auth.secret, stored))) return null;
  if (!u.roleId) return null;
  const [role] = await db
    .select()
    .from(schema.roles)
    .where(eq(schema.roles.id, u.roleId))
    .limit(1);
  return role?.name === BUILTIN_ADMIN_NAME ? u.name : null;
}

async function viewerIsAdmin(
  ctx: Ctx,
  auth: ViewerAuth,
): Promise<boolean> {
  return (await adminLoginName(ctx, auth)) !== null;
}

/** The verified logged-in staff user's name (any role), or "" when
 * viewerAuth does not verify / setup mode. Used to stamp the Sales
 * Person on a new voucher (Pyae, 2026-12-10): the name comes from the
 * LOGIN account re-verified here, never from a name typed/remembered
 * on the device, so it shows whichever device cut the voucher. */
async function verifiedLoginName(
  ctx: Ctx,
  auth: ViewerAuth,
): Promise<string> {
  return (await verifiedLoginUser(ctx, auth))?.name ?? "";
}

/** The verified logged-in staff user (any role), or null when
 * viewerAuth does not verify / setup mode. This is THE identity
 * source for every "who did this" stamp (Pyae, 2026-12-11): the
 * server records the LOGIN account's name/id itself — a name sent
 * by the client is never trusted or stored. */
type LoginUser = {
  id: number;
  name: string;
  isAdmin: boolean;
  accessLocations: string[];
  primaryLocation: string;
};

async function verifiedLoginUser(
  ctx: Ctx,
  auth: ViewerAuth,
): Promise<LoginUser | null> {
  if (!auth) return null;
  const db = ctx.db<typeof schema>();
  const [u] = await db
    .select()
    .from(schema.staffUsers)
    .where(eq(schema.staffUsers.phone, auth.phone))
    .limit(1);
  if (!u || !u.isActive || !u.allowLogin) return null;
  const stored = auth.kind === "pin" ? u.pinHash : u.passwordHash;
  if (!stored) return null;
  if (!(await verifySecret(auth.secret, stored))) return null;
  let isAdmin = false;
  if (u.roleId) {
    const [role] = await db
      .select()
      .from(schema.roles)
      .where(eq(schema.roles.id, u.roleId))
      .limit(1);
    isAdmin = role?.name === BUILTIN_ADMIN_NAME;
  }
  return {
    id: u.id,
    name: u.name,
    isAdmin,
    accessLocations: parseLocations(u.accessLocations),
    primaryLocation: u.primaryLocation,
  };
}

/** True while no staff user exists (setup mode — nobody can log in
 * yet, so the pickers/controls that need a staff list stay open,
 * exactly like the permission gates). */
async function inSetupMode(ctx: Ctx): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const count = await db
    .select({ c: sql<number>`count(*)` })
    .from(schema.staffUsers);
  return (count[0]?.c ?? 0) === 0;
}

/** A staff row reduced to what the transfer pickers / controls need. */
type StaffAtLocation = {
  id: number;
  name: string;
  isAdmin: boolean;
  accessLocations: string[];
  primaryLocation: string;
};

/** Does this staff member belong to a location? Their primary
 * location, or one of their access locations (Users tab). */
function staffBelongsTo(
  u: { accessLocations: string[]; primaryLocation: string },
  location: string,
): boolean {
  return u.primaryLocation === location || u.accessLocations.includes(location);
}

/** Every ACTIVE staff user (the mover/checker picker source), with
 * their Admin flag and location membership. Inactive users never
 * appear — a picked mover/checker must be a current staff member. */
async function activeStaff(ctx: Ctx): Promise<StaffAtLocation[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.staffUsers)
    .where(eq(schema.staffUsers.isActive, true))
    .orderBy(asc(schema.staffUsers.name));
  const roleRows = await db.select().from(schema.roles);
  const adminRoleIds = new Set(
    roleRows.filter((r) => r.name === BUILTIN_ADMIN_NAME).map((r) => r.id),
  );
  return rows.map((u) => ({
    id: u.id,
    name: u.name,
    isAdmin: u.roleId !== null && adminRoleIds.has(u.roleId),
    accessLocations: parseLocations(u.accessLocations),
    primaryLocation: u.primaryLocation,
  }));
}

/** Validate a picked mover/checker (Pyae, 2026-12-11): the pick is a
 * staff user id from the dropdown — the server re-checks it here so
 * a client cannot invent a name. The picked person must be active
 * staff belonging to `location` (the transfer's source for the
 * mover, destination for the checker); an Admin may always be
 * picked (Admin can do everything). When NO active staff belong to
 * the location at all (e.g. MLM Warehouse before anyone is assigned
 * there), any active staff member may be picked so the flow is not
 * deadlocked — the picker shows the same fallback list. Returns the
 * picked staff row (its name is the snapshot stored on the
 * transfer). Setup mode (no staff users at all) returns null and
 * the caller stores no pick. */
async function requirePickedStaff(
  ctx: Ctx,
  userId: number | undefined,
  location: string,
  what: string,
): Promise<StaffAtLocation | null> {
  const staff = await activeStaff(ctx);
  if (staff.length === 0) return null; // setup mode — no staff to pick
  if (!userId)
    throw new Error(`${what} ကို ဝန်ထမ်း စာရင်းထဲက ရွေးပေးပါ — နာမည် ရိုက်ထည့်လို့ မရပါ`);
  const picked = staff.find((u) => u.id === userId);
  if (!picked)
    throw new Error(`${what} အဖြစ် ရွေးထားတဲ့ ဝန်ထမ်း မတွေ့ပါ — စာရင်းထဲက ပြန်ရွေးပေးပါ`);
  const atLocation = staff.filter((u) => staffBelongsTo(u, location));
  if (
    atLocation.length > 0 &&
    !picked.isAdmin &&
    !staffBelongsTo(picked, location)
  )
    throw new Error(
      `${what} က ${locLabel(location)} ဘက်က ဝန်ထမ်းပဲ ဖြစ်ရပါမယ် — ${picked.name} က အဲ့နေရာမှာ မရှိပါ၊ စာရင်းထဲက ပြန်ရွေးပေးပါ`,
    );
  return picked;
}

/** Gate for approving / rejecting a Pending transfer's send (Pyae,
 * 2026-12-09): the LOGIN must hold the Admin role — managers do not
 * count and there is no Roles toggle. No phone+PIN re-entry: the
 * logged-in Admin account pressing Approve is the identity check (the
 * credentials are still re-verified here from viewerAuth, so a staff
 * login cannot fake it from the client). Returns the Admin's name for
 * the approval stamp / log. */
async function requireAdminLogin(
  ctx: Ctx,
  auth: ViewerAuth,
  what: string,
): Promise<string> {
  const name = await adminLoginName(ctx, auth);
  if (name === null)
    throw new Error(
      `${what} ကို Admin role နဲ့ login ဝင်ထားတဲ့ user ပဲ လုပ်လို့ ရပါတယ် — Admin account နဲ့ ဝင်ပြီး လုပ်ပါ`,
    );
  return name;
}

/** Permission gate for an action, checked against the LOGIN (viewerAuth):
 * true when the verified logged-in user's role carries the permission
 * key — the built-in Admin role always carries every key (including
 * keys added after the role was seeded, whose stored list predates
 * them). Setup mode (no staff users exist yet) is open, exactly like
 * viewerIsAdmin. Used by updateSale (sell.edit) and, through
 * requirePermission, by the payment actions (sell.payment /
 * purchase.payment / suppliers.pay). */
async function viewerPermissions(
  ctx: Ctx,
  auth: ViewerAuth,
): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const count = await db
    .select({ c: sql<number>`count(*)` })
    .from(schema.staffUsers);
  if ((count[0]?.c ?? 0) === 0) return new Set(ALL_PERMISSION_KEYS); // setup mode
  // Run the one-time role reconciliations before judging the login's
  // role, so stored-role trims/grants apply on the first gated call
  // after deploy — not only when Users is opened.
  await ensureSeedRoles(ctx);
  if (!auth) return new Set();
  const [u] = await db
    .select()
    .from(schema.staffUsers)
    .where(eq(schema.staffUsers.phone, auth.phone))
    .limit(1);
  if (!u || !u.isActive || !u.allowLogin) return new Set();
  const stored = auth.kind === "pin" ? u.pinHash : u.passwordHash;
  if (!stored) return new Set();
  if (!(await verifySecret(auth.secret, stored))) return new Set();
  if (!u.roleId) return new Set();
  const [role] = await db
    .select()
    .from(schema.roles)
    .where(eq(schema.roles.id, u.roleId))
    .limit(1);
  if (!role) return new Set();
  if (role.name === BUILTIN_ADMIN_NAME) return new Set(ALL_PERMISSION_KEYS);
  return new Set(parsePermissions(role.permissions));
}

async function viewerHasPermission(
  ctx: Ctx,
  auth: ViewerAuth,
  key: string,
): Promise<boolean> {
  return (await viewerPermissions(ctx, auth)).has(key);
}

/** Per-report gate (Pyae, 2026-12-09): viewing a report needs BOTH
 * reports.view (the Reports tab gate) and that report's own key.
 * Returns the login's full permission set so a multi-report action
 * (getReportsHub) can also blank the sections it may not show. */
async function requireReportPermission(
  ctx: Ctx,
  auth: ViewerAuth,
  reportId: string,
): Promise<Set<string>> {
  const entry = REPORT_PERMISSION_BY_ID[reportId];
  const perms = await viewerPermissions(ctx, auth);
  if (!entry || !perms.has("reports.view") || !perms.has(entry.key))
    throw new Error(
      `${entry?.label ?? "Report"} ကြည့်ခွင့် မရှိပါ — reports.view နဲ့ ${entry?.key ?? "report"} permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)`,
    );
  return perms;
}

/** Throws the standard Burmese refusal when the login in viewerAuth
 * does not hold the permission key. Used by the payment actions
 * (Pyae, 2026-12-01): recording / editing / deleting a payment needs
 * the same kind of role permission as voucher Edit — sell.payment for
 * voucher payments, purchase.payment for purchase payments,
 * suppliers.pay for the supplier Pay Due — and, since the 2026-12-04
 * permission audit, by purchase creation (purchase.add), the transfer
 * writes (stock.transfer) and transfer receive-confirm
 * (stock.transfer_receive): every feature that moves money, stock or
 * prices, or reveals profit/cost, carries a Roles toggle and is
 * enforced here, per Pyae's standing rule. */
async function requirePermission(
  ctx: Ctx,
  auth: ViewerAuth,
  key: string,
  what: string,
): Promise<void> {
  if (!(await viewerHasPermission(ctx, auth, key)))
    throw new Error(
      `${what} မရှိပါ — ${key} permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)`,
    );
}

// ---------- HRM payroll (Pyae, 2026-12-12) ----------
//
// Salary rules, exactly as Pyae set them:
//   Earnings   Basic + Transportation + Attendance + Day OT + Time OT
//              + Target Bonus (manual, filled ~the 10th after dues
//              settle) + free extra earning lines.
//   Deductions Late + Time out (early leave) + Unpaid Leave + Fine
//              (reason required, who entered it stamped; Managers may
//              add fines) + free extra deduction lines, then a final
//              Adjustment to round net pay to a thousand figure.
//   Late / Time out: 50 Ks per minute, ONLY the minutes the
//     fingerprint attendance list itself shows (no device flag = no
//     deduction; the POS never guesses lateness).
//   Unpaid Leave = Basic ÷ 26 × days.
//   Attendance allowance (30,000): lost ENTIRELY with any absent day,
//     paid leave included; Late alone never loses it.
//   Transportation (30,000): paid only at ≥80% of 26 days present
//     (≥21 days); below that, nothing.
//   OT: Senior Time 3,000 / Day 5,000 per hour, Junior Time 2,000 /
//     Day 3,000. Workday 8 hours with 1-hour lunch deducted first, so
//     entered OT minutes are already beyond 8 worked hours. Counted in
//     30-minute blocks, floor with a >50-minute round-up: <30 = 0,
//     30–50 = 30, >50 = 1 hour (per hour remainder). Day OT = working
//     one's own off day; off days differ per person, so the attendance
//     sheet's own "OT" marking is the source, and a week counts only
//     when the person worked 7 consecutive days — the person entering
//     Day OT minutes reads that off the sheet, the POS does not guess.
//   Privacy: entering HRM re-asks the logged-in account's own password
//     every time (verifyHrmPassword); staff see ONLY their own payslips
//     (hrm.my_salary), all-employee payroll needs hrm.view_all /
//     hrm.manage, and a Fine-only login (Manager) sees names + fines
//     with every salary amount masked server-side.

type HrmRules = {
  lateRatePerMin: number;
  earlyOutRatePerMin: number;
  workDaysPerMonth: number;
  transportationMinPercent: number;
  juniorTimeOtRate: number;
  juniorDayOtRate: number;
  seniorTimeOtRate: number;
  seniorDayOtRate: number;
  defaultTransportation: number;
  defaultAttendance: number;
};

const HRM_RULES_KEY = "hrm_rules";
const HRM_DEFAULT_RULES: HrmRules = {
  lateRatePerMin: 50,
  earlyOutRatePerMin: 50,
  workDaysPerMonth: 26,
  transportationMinPercent: 80,
  juniorTimeOtRate: 2000,
  juniorDayOtRate: 3000,
  seniorTimeOtRate: 3000,
  seniorDayOtRate: 5000,
  defaultTransportation: 30000,
  defaultAttendance: 30000,
};

async function loadHrmRules(ctx: Ctx): Promise<HrmRules> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, HRM_RULES_KEY))
    .limit(1);
  if (!row) return { ...HRM_DEFAULT_RULES };
  try {
    const parsed = JSON.parse(row.value) as Partial<HrmRules>;
    const out = { ...HRM_DEFAULT_RULES };
    for (const k of Object.keys(out) as (keyof HrmRules)[]) {
      const v = parsed[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
    }
    return out;
  } catch {
    return { ...HRM_DEFAULT_RULES };
  }
}

/** OT paid minutes (Pyae, 2026-12-12): 30-minute blocks, floor with a
 * >50-minute round-up — 20 min = 0, 40 = 30, 55 = 60, 1h40 = 1h30. */
function otPaidMinutes(minutes: number): number {
  const h = Math.floor(minutes / 60);
  const r = minutes % 60;
  if (r < 30) return h * 60;
  if (r <= 50) return h * 60 + 30;
  return (h + 1) * 60;
}

type MoneyLine = { label: string; amount: number };
type FineLine = { amount: number; reason: string; by: string; at: string };

function parseMoneyLines(raw: string): MoneyLine[] {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter(
      (x): x is MoneyLine =>
        typeof x === "object" &&
        x !== null &&
        typeof (x as MoneyLine).label === "string" &&
        typeof (x as MoneyLine).amount === "number",
    );
  } catch {
    return [];
  }
}

function parseFineLines(raw: string): FineLine[] {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v
      .filter(
        (x): x is FineLine =>
          typeof x === "object" &&
          x !== null &&
          typeof (x as FineLine).amount === "number" &&
          typeof (x as FineLine).reason === "string",
      )
      .map((x) => ({
        amount: x.amount,
        reason: x.reason,
        by: typeof x.by === "string" ? x.by : "",
        at: typeof x.at === "string" ? x.at : "",
      }));
  } catch {
    return [];
  }
}

/** Stamp Fine lines: a line identical (amount + reason) to an existing
 * one keeps its original who/when; a new or changed line is stamped
 * with the verified login name + now. The client never sends by/at. */
function stampFines(
  incoming: { amount: number; reason: string }[],
  existing: FineLine[],
  loginName: string,
): FineLine[] {
  const pool = [...existing];
  const now = new Date().toISOString();
  return incoming.map((f) => {
    const i = pool.findIndex((e) => e.amount === f.amount && e.reason === f.reason);
    if (i >= 0) {
      const [kept] = pool.splice(i, 1);
      if (kept) return kept;
    }
    return { amount: f.amount, reason: f.reason, by: loginName, at: now };
  });
}

type PayslipSnapshot = {
  basic: number;
  transportationAllowance: number;
  attendanceAllowance: number;
  otLevel: "junior" | "senior";
  lateRatePerMin: number;
  earlyOutRatePerMin: number;
  workDaysPerMonth: number;
  transportationMinPercent: number;
  timeOtRatePerHour: number;
  dayOtRatePerHour: number;
};

type PayslipInputs = {
  presentDays: number;
  unpaidLeaveDays: number;
  paidLeaveDays: number;
  // Approved-leave merge (2026-12-12): paid/unpaid days from approved
  // leave requests in the month + clinic reimbursement + December
  // Annual payout. Manual summary days merge via max() in
  // computePayslip so a sheet-written unpaid day is never deducted
  // twice.
  leavePaidDays: number;
  leaveUnpaidDays: number;
  clinicReimbursement: number;
  annualLeavePayoutAmount: number;
  lateMinutes: number;
  earlyOutMinutes: number;
  timeOtMinutes: number;
  dayOtMinutes: number;
  targetBonus: number;
  extraEarnings: MoneyLine[];
  extraDeductions: MoneyLine[];
  fines: FineLine[];
  adjustment: number;
};

function snapshotFor(
  user: typeof schema.staffUsers.$inferSelect,
  rules: HrmRules,
): PayslipSnapshot {
  const senior = user.otLevel === "senior";
  return {
    basic: user.basicSalary ?? 0,
    transportationAllowance: user.transportationAllowance,
    attendanceAllowance: user.attendanceAllowance,
    otLevel: senior ? "senior" : "junior",
    lateRatePerMin: rules.lateRatePerMin,
    earlyOutRatePerMin: rules.earlyOutRatePerMin,
    workDaysPerMonth: rules.workDaysPerMonth,
    transportationMinPercent: rules.transportationMinPercent,
    timeOtRatePerHour: senior ? rules.seniorTimeOtRate : rules.juniorTimeOtRate,
    dayOtRatePerHour: senior ? rules.seniorDayOtRate : rules.juniorDayOtRate,
  };
}

function snapshotOfRow(row: typeof schema.payslips.$inferSelect): PayslipSnapshot {
  return {
    basic: row.basic,
    transportationAllowance: row.transportationAllowance,
    attendanceAllowance: row.attendanceAllowance,
    otLevel: row.otLevel,
    lateRatePerMin: row.lateRatePerMin,
    earlyOutRatePerMin: row.earlyOutRatePerMin,
    workDaysPerMonth: row.workDaysPerMonth,
    transportationMinPercent: row.transportationMinPercent,
    timeOtRatePerHour: row.timeOtRatePerHour,
    dayOtRatePerHour: row.dayOtRatePerHour,
  };
}

function inputsOfRow(row: typeof schema.payslips.$inferSelect): PayslipInputs {
  return {
    presentDays: row.presentDays,
    unpaidLeaveDays: row.unpaidLeaveDays,
    paidLeaveDays: row.paidLeaveDays,
    lateMinutes: row.lateMinutes,
    earlyOutMinutes: row.earlyOutMinutes,
    timeOtMinutes: row.timeOtMinutes,
    dayOtMinutes: row.dayOtMinutes,
    targetBonus: row.targetBonus,
    leavePaidDays: row.leavePaidDays,
    leaveUnpaidDays: row.leaveUnpaidDays,
    clinicReimbursement: row.clinicReimbursement,
    annualLeavePayoutAmount: row.annualLeavePayoutAmount,
    extraEarnings: parseMoneyLines(row.extraEarningsJson),
    extraDeductions: parseMoneyLines(row.extraDeductionsJson),
    fines: parseFineLines(row.finesJson),
    adjustment: row.adjustment,
  };
}

/** THE payroll calculation — server-side only, from the snapshotted
 * setup/rates + entered inputs. The client mirrors it for preview. */
function computePayslip(snap: PayslipSnapshot, inp: PayslipInputs) {
  const workDays = snap.workDaysPerMonth > 0 ? snap.workDaysPerMonth : 26;
  const transportationPaid =
    inp.presentDays * 100 >= workDays * snap.transportationMinPercent
      ? snap.transportationAllowance
      : 0;
  // Approved leave merges with the manual attendance summary via
  // max(): the sheet's unpaid/paid days already include the leave
  // when staff wrote them, so adding would double-count; when the
  // sheet forgot them, the approved leave still counts. Any
  // approved leave in the month therefore loses Attendance.
  const effectiveUnpaidDays = Math.max(inp.unpaidLeaveDays, inp.leaveUnpaidDays);
  const effectivePaidDays = Math.max(inp.paidLeaveDays, inp.leavePaidDays);
  const attendancePaid =
    effectiveUnpaidDays <= 0 &&
    effectivePaidDays <= 0 &&
    inp.presentDays >= workDays
      ? snap.attendanceAllowance
      : 0;
  const timeOtPaidMinutes = otPaidMinutes(inp.timeOtMinutes);
  const dayOtPaidMinutes = otPaidMinutes(inp.dayOtMinutes);
  const timeOtAmount = Math.round((timeOtPaidMinutes / 60) * snap.timeOtRatePerHour);
  const dayOtAmount = Math.round((dayOtPaidMinutes / 60) * snap.dayOtRatePerHour);
  const lateDeduction = inp.lateMinutes * snap.lateRatePerMin;
  const earlyOutDeduction = inp.earlyOutMinutes * snap.earlyOutRatePerMin;
  const unpaidLeaveDeduction = Math.round((snap.basic / workDays) * effectiveUnpaidDays);
  const fineTotal = inp.fines.reduce((s, f) => s + f.amount, 0);
  const extraEarnTotal = inp.extraEarnings.reduce((s, l) => s + l.amount, 0);
  const extraDedTotal = inp.extraDeductions.reduce((s, l) => s + l.amount, 0);
  const totalEarnings =
    snap.basic +
    transportationPaid +
    attendancePaid +
    timeOtAmount +
    dayOtAmount +
    inp.targetBonus +
    inp.clinicReimbursement +
    inp.annualLeavePayoutAmount +
    extraEarnTotal;
  const totalDeductions =
    lateDeduction + earlyOutDeduction + unpaidLeaveDeduction + fineTotal + extraDedTotal;
  const netPay = totalEarnings - totalDeductions + inp.adjustment;
  return {
    transportationPaid,
    attendancePaid,
    timeOtPaidMinutes,
    dayOtPaidMinutes,
    timeOtAmount,
    dayOtAmount,
    lateDeduction,
    earlyOutDeduction,
    unpaidLeaveDeduction,
    fineTotal,
    totalEarnings,
    totalDeductions,
    netPay,
  };
}

const hrmRulesOut = z.object({
  lateRatePerMin: z.number(),
  earlyOutRatePerMin: z.number(),
  workDaysPerMonth: z.number(),
  transportationMinPercent: z.number(),
  juniorTimeOtRate: z.number(),
  juniorDayOtRate: z.number(),
  seniorTimeOtRate: z.number(),
  seniorDayOtRate: z.number(),
  defaultTransportation: z.number(),
  defaultAttendance: z.number(),
});

const moneyLineOut = z.object({ label: z.string(), amount: z.number() });
const fineLineOut = z.object({
  amount: z.number(),
  reason: z.string(),
  by: z.string(),
  at: z.string(),
});

/** One payslip as the client sees it. Money fields are nullable: a
 * Fine-only login (Manager without hrm.view_all) receives them as null
 * with amountsMasked true — names, attendance inputs and fines only. */
const payslipOut = z.object({
  id: z.number(),
  userId: z.number(),
  userName: z.string(),
  roleName: z.string(),
  period: z.string(),
  status: z.enum(["draft", "paid"]),
  amountsMasked: z.boolean(),
  basic: z.number().nullable(),
  transportationAllowance: z.number().nullable(),
  attendanceAllowance: z.number().nullable(),
  otLevel: z.enum(["junior", "senior"]),
  lateRatePerMin: z.number(),
  earlyOutRatePerMin: z.number(),
  workDaysPerMonth: z.number(),
  transportationMinPercent: z.number(),
  timeOtRatePerHour: z.number().nullable(),
  dayOtRatePerHour: z.number().nullable(),
  presentDays: z.number(),
  unpaidLeaveDays: z.number(),
  paidLeaveDays: z.number(),
  // Approved-leave merge as stored on the payslip + the effective
  // (max-merged) days the calculation actually used.
  leavePaidDays: z.number(),
  leaveUnpaidDays: z.number(),
  effectivePaidLeaveDays: z.number(),
  effectiveUnpaidLeaveDays: z.number(),
  clinicReimbursement: z.number().nullable(),
  annualLeavePayoutDays: z.number(),
  annualLeavePayoutAmount: z.number().nullable(),
  annualLeavePayoutApplied: z.boolean(),
  lateMinutes: z.number(),
  earlyOutMinutes: z.number(),
  timeOtMinutes: z.number(),
  dayOtMinutes: z.number(),
  targetBonus: z.number().nullable(),
  extraEarnings: z.array(moneyLineOut),
  extraDeductions: z.array(moneyLineOut),
  fines: z.array(fineLineOut),
  adjustment: z.number().nullable(),
  note: z.string(),
  transportationPaid: z.number().nullable(),
  attendancePaid: z.number().nullable(),
  timeOtPaidMinutes: z.number(),
  dayOtPaidMinutes: z.number(),
  timeOtAmount: z.number().nullable(),
  dayOtAmount: z.number().nullable(),
  lateDeduction: z.number().nullable(),
  earlyOutDeduction: z.number().nullable(),
  unpaidLeaveDeduction: z.number().nullable(),
  fineTotal: z.number(),
  totalEarnings: z.number().nullable(),
  totalDeductions: z.number().nullable(),
  netPay: z.number().nullable(),
  paidAt: z.string().nullable(),
  paidMethod: z.string(),
  paidBy: z.string(),
  // Attached attendance-sheet evidence (photo/PDF/Excel/CSV), or null.
  // Masked logins (Fine-only) never receive it.
  attendanceSheet: z
    .object({
      url: z.string(),
      name: z.string(),
      mime: z.string(),
      by: z.string(),
      at: z.string().nullable(),
    })
    .nullable(),
  createdBy: z.string(),
  updatedBy: z.string(),
  updatedAt: z.string(),
});

type PayslipOut = z.infer<typeof payslipOut>;

async function toPayslipOut(
  ctx: Ctx,
  row: typeof schema.payslips.$inferSelect,
  userName: string,
  roleName: string,
  maskAmounts: boolean,
): Promise<PayslipOut> {
  const m = (n: number) => (maskAmounts ? null : n);
  const attendanceSheet =
    !maskAmounts && row.attendanceSheetBlobKey
      ? {
          url: await ctx.blobs.getUrl(row.attendanceSheetBlobKey),
          name: row.attendanceSheetName,
          mime: row.attendanceSheetMime,
          by: row.attendanceSheetBy,
          at: row.attendanceSheetAt ? row.attendanceSheetAt.toISOString() : null,
        }
      : null;
  return {
    id: row.id,
    userId: row.userId,
    userName,
    roleName,
    period: row.period,
    status: row.status,
    amountsMasked: maskAmounts,
    basic: m(row.basic),
    transportationAllowance: m(row.transportationAllowance),
    attendanceAllowance: m(row.attendanceAllowance),
    otLevel: row.otLevel,
    lateRatePerMin: row.lateRatePerMin,
    earlyOutRatePerMin: row.earlyOutRatePerMin,
    workDaysPerMonth: row.workDaysPerMonth,
    transportationMinPercent: row.transportationMinPercent,
    timeOtRatePerHour: m(row.timeOtRatePerHour),
    dayOtRatePerHour: m(row.dayOtRatePerHour),
    presentDays: row.presentDays,
    unpaidLeaveDays: row.unpaidLeaveDays,
    paidLeaveDays: row.paidLeaveDays,
    leavePaidDays: row.leavePaidDays,
    leaveUnpaidDays: row.leaveUnpaidDays,
    effectivePaidLeaveDays: Math.max(row.paidLeaveDays, row.leavePaidDays),
    effectiveUnpaidLeaveDays: Math.max(row.unpaidLeaveDays, row.leaveUnpaidDays),
    clinicReimbursement: m(row.clinicReimbursement),
    annualLeavePayoutDays: row.annualLeavePayoutDays,
    annualLeavePayoutAmount: m(row.annualLeavePayoutAmount),
    annualLeavePayoutApplied: row.annualLeavePayoutApplied,
    lateMinutes: row.lateMinutes,
    earlyOutMinutes: row.earlyOutMinutes,
    timeOtMinutes: row.timeOtMinutes,
    dayOtMinutes: row.dayOtMinutes,
    targetBonus: m(row.targetBonus),
    extraEarnings: maskAmounts ? [] : parseMoneyLines(row.extraEarningsJson),
    extraDeductions: maskAmounts ? [] : parseMoneyLines(row.extraDeductionsJson),
    fines: parseFineLines(row.finesJson),
    adjustment: m(row.adjustment),
    note: maskAmounts ? "" : row.note,
    transportationPaid: m(row.transportationPaid),
    attendancePaid: m(row.attendancePaid),
    timeOtPaidMinutes: row.timeOtPaidMinutes,
    dayOtPaidMinutes: row.dayOtPaidMinutes,
    timeOtAmount: m(row.timeOtAmount),
    dayOtAmount: m(row.dayOtAmount),
    lateDeduction: m(row.lateDeduction),
    earlyOutDeduction: m(row.earlyOutDeduction),
    unpaidLeaveDeduction: m(row.unpaidLeaveDeduction),
    fineTotal: row.fineTotal,
    totalEarnings: m(row.totalEarnings),
    totalDeductions: m(row.totalDeductions),
    netPay: m(row.netPay),
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
    paidMethod: row.paidMethod,
    paidBy: row.paidBy,
    attendanceSheet,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}

const hrmPeriod = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "လက YYYY-MM ပုံစံ ဖြစ်ရပါမယ်");

// ---------- attendance sheet attach / read (Pyae, 2026-12-12) ----------
//
// Month-end flow: staff hand in each employee's printed fingerprint
// sheet ("Employees DateWise Performance Report" — one employee per
// sheet per month: Date, Shift 001/OFF, ArrTim, LateHrs, DepTim,
// EarlHrs, WrkHrs, OvTim, Present, Absent, Paid_Lv, UnPaidLv, PrsAbs
// P/A/POW/MIS, Remarks, plus handwritten OT/off marks and a handwritten
// Day OT / Time OT summary at the bottom). The sheet file (photo/PDF/
// Excel/CSV) attaches to that month's payslip as evidence. Excel/CSV
// import parses the printed rows in the CLIENT with the traps handled
// deterministically: device OvTim never counts as Time OT (it does
// not deduct the 1-hour lunch — real Time OT is DepTim−ArrTim−9h per
// day, 30-minute blocks), MIS (missing punch) rows never deduct their
// ~8h LateHrs, EarlHrs is the Time out total, Day OT comes from the
// sheet's OT marking / handwritten summary, not from POW alone. A
// PHOTO can also be AI-read (Anthropic Claude vision, see the HRM AI
// section below — toggle + permission + key gated) into the same
// editable preview. Nothing applies without the Admin reviewing the
// preview first — salary is never auto-saved from a sheet read.

/** The payslip row for (user, period), creating the zero-input draft
 * (setup + rules snapshot, like createPayslipsForMonth) when the month
 * has none yet — attaching a sheet before payroll creates the month
 * must not lose the evidence. */
async function ensurePayslipRow(
  ctx: Ctx,
  userId: number,
  period: string,
  loginName: string,
): Promise<typeof schema.payslips.$inferSelect> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.payslips)
    .where(
      and(eq(schema.payslips.userId, userId), eq(schema.payslips.period, period)),
    )
    .limit(1);
  if (existing) return existing;
  const [emp] = await db
    .select()
    .from(schema.staffUsers)
    .where(eq(schema.staffUsers.id, userId))
    .limit(1);
  if (!emp) throw new Error("ဝန်ထမ်း မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
  const rules = await loadHrmRules(ctx);
  const snap = snapshotFor(emp, rules);
  const emptyInputs: PayslipInputs = {
    presentDays: 0,
    unpaidLeaveDays: 0,
    paidLeaveDays: 0,
    leavePaidDays: 0,
    leaveUnpaidDays: 0,
    clinicReimbursement: 0,
    annualLeavePayoutAmount: 0,
    lateMinutes: 0,
    earlyOutMinutes: 0,
    timeOtMinutes: 0,
    dayOtMinutes: 0,
    targetBonus: 0,
    extraEarnings: [],
    extraDeductions: [],
    fines: [],
    adjustment: 0,
  };
  const leaveSummary = leavePayrollForMonth(
    await loadLeaveRows(ctx),
    userId,
    period,
  );
  const inputs: PayslipInputs = {
    ...emptyInputs,
    leavePaidDays: leaveSummary.paidDays,
    leaveUnpaidDays: leaveSummary.unpaidDays,
    clinicReimbursement: leaveSummary.clinicReimbursement,
  };
  const amounts = computePayslip(snap, inputs);
  const ins = await db
    .insert(schema.payslips)
    .values({
      userId,
      period,
      ...snap,
      leavePaidDays: inputs.leavePaidDays,
      leaveUnpaidDays: inputs.leaveUnpaidDays,
      clinicReimbursement: inputs.clinicReimbursement,
      ...amounts,
      createdBy: loginName,
      updatedBy: loginName,
    })
    .returning();
  const row = ins[0];
  if (!row) throw new Error("လစာစာရင်း ဆောက်လို့ မရပါ — ပြန်စမ်းပါ");
  return row;
}

const ATTENDANCE_SHEET_MIMES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "text/csv": "csv",
};

/** Store (or clear) the attendance-sheet file on a payslip row. Bytes
 * go to ctx.blobs; only key/name/mime/who/when stay on the row.
 * Attaching never touches amounts, so a paid payslip may still gain
 * its evidence sheet. */
async function storeAttendanceSheet(
  ctx: Ctx,
  row: typeof schema.payslips.$inferSelect,
  file: { dataBase64: string; mimeType: string; name: string } | undefined,
  loginName: string,
): Promise<{ url: string; name: string; mime: string } | null> {
  const db = ctx.db<typeof schema>();
  if (!file) {
    await db
      .update(schema.payslips)
      .set({
        attendanceSheetBlobKey: null,
        attendanceSheetName: "",
        attendanceSheetMime: "",
        attendanceSheetBy: "",
        attendanceSheetAt: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.payslips.id, row.id));
    return null;
  }
  const ext = ATTENDANCE_SHEET_MIMES[file.mimeType];
  if (!ext)
    throw new Error(
      "Attendance စာရွက်က ပုံ (JPG/PNG)၊ PDF သို့မဟုတ် Excel/CSV ဖိုင်ပဲ ရပါတယ်",
    );
  const binary = atob(file.dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const key = `attendance-sheets/${row.userId}-${row.period}-${Date.now()}.${ext}`;
  await ctx.blobs.put(key, bytes, { contentType: file.mimeType });
  await db
    .update(schema.payslips)
    .set({
      attendanceSheetBlobKey: key,
      attendanceSheetName: file.name.slice(0, 200),
      attendanceSheetMime: file.mimeType,
      attendanceSheetBy: loginName,
      attendanceSheetAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(schema.payslips.id, row.id));
  return { url: await ctx.blobs.getUrl(key), name: file.name, mime: file.mimeType };
}

async function requireAttendancePermission(
  ctx: Ctx,
  auth: ViewerAuth,
): Promise<void> {
  const perms = await viewerPermissions(ctx, auth);
  if (!perms.has("hrm.attendance") && !perms.has("hrm.manage"))
    throw new Error(
      "Attendance စာရွက် attach/import လုပ်ခွင့် မရှိပါ — hrm.attendance permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
    );
}

// ---------- HRM AI attendance read (Pyae, 2026-12-12) ----------
//
// "ပုံ auto ဖတ်ပြီး auto ဖြည့် — သူဖြည့်တာ မှားနေရင် ငါ ပြန်
// ပြင်ပေးပေါ့ … ပိတ်ခလုတ်ပါပါ ဆောက်ပေး": the attached sheet photo
// is sent to Anthropic Claude vision (privileged handler, key from
// ANTHROPIC_API_KEY env only) and the summary figures come back as
// an EDITABLE PREVIEW — nothing saves until the Admin corrects and
// confirms through the existing payslip save. Gates, all checked
// server-side BEFORE any API call: verified login + HRM password
// re-auth token (issued by verifyHrmPassword) + hrm.ai_attendance
// permission + Admin on/off toggle (app_settings, default ON but
// inert without the key) + key presence. Toggle OFF or key removed
// = no API call ever, manual entry exactly as before, zero credit.
// Every attempt is logged (who / when / payslip / outcome — never
// the image or key) in app_settings + server console.

const HRM_AI_ENABLED_KEY = "hrm_ai_attendance_enabled";
const HRM_AI_LOG_KEY = "hrm_ai_attendance_log";
const HRM_REAUTH_TOKENS_KEY = "hrm_reauth_tokens";
const HRM_REAUTH_TTL_MS = 2 * 60 * 60 * 1000;

async function loadAppSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, key))
    .limit(1);
  return row?.value ?? null;
}

async function saveAppSetting(
  ctx: Ctx,
  key: string,
  value: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.appSettings)
    .values({ key, value })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value },
    });
}

/** Admin on/off switch for the AI read. Absent = ON (Pyae's
 * default), but ON is inert until ANTHROPIC_API_KEY is set. */
async function loadHrmAiEnabled(ctx: Ctx): Promise<boolean> {
  return (await loadAppSetting(ctx, HRM_AI_ENABLED_KEY)) !== "off";
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

type HrmReauthToken = { userId: number; hash: string; exp: number };

async function loadHrmReauthTokens(ctx: Ctx): Promise<HrmReauthToken[]> {
  try {
    const raw = await loadAppSetting(ctx, HRM_REAUTH_TOKENS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed.filter(
      (t): t is HrmReauthToken =>
        typeof t === "object" &&
        t !== null &&
        typeof (t as HrmReauthToken).userId === "number" &&
        typeof (t as HrmReauthToken).hash === "string" &&
        typeof (t as HrmReauthToken).exp === "number" &&
        (t as HrmReauthToken).exp > now,
    );
  } catch {
    return [];
  }
}

/** Issue the HRM re-auth token verifyHrmPassword hands back after
 * the password gate passes. Only its hash is stored (2-hour TTL,
 * pruned on every issue/check); the AI read requires it so the
 * password gate is enforced server-side, not just by the client
 * hiding the screen. */
async function issueHrmReauthToken(
  ctx: Ctx,
  userId: number,
): Promise<string> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = [...bytes]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const tokens = await loadHrmReauthTokens(ctx);
  tokens.push({
    userId,
    hash: await sha256Hex(token),
    exp: Date.now() + HRM_REAUTH_TTL_MS,
  });
  await saveAppSetting(
    ctx,
    HRM_REAUTH_TOKENS_KEY,
    JSON.stringify(tokens.slice(-50)),
  );
  return token;
}

async function hasValidHrmReauthToken(
  ctx: Ctx,
  userId: number,
  token: string | undefined,
): Promise<boolean> {
  if (!token) return false;
  const hash = await sha256Hex(token);
  const tokens = await loadHrmReauthTokens(ctx);
  return tokens.some((t) => t.userId === userId && t.hash === hash);
}


// ---------- HRM Leave (Pyae, 2026-12-12) ----------
//
// Permanent staff only: Annual 7 days/yr + Medical 7 days/yr,
// accrued 0.5/month plus a 1-day December top-up (Dec = 1.5, year
// total 7; February accrued = 1) from the leave-start month.
// Staff request (full-day range or half-day 0.5, reason required;
// Medical also needs the clinic-paper photo + clinic fee) — or an
// Admin/Manager submits on their behalf (hrm.leave_on_behalf, same
// rules, submitter stamped, still Pending) — and a Manager or Admin
// approves/rejects (who/when stamped). The portion
// beyond the balance accrued by the leave date is Unpaid Leave
// excess. Approved leave merges into that month's payslip (max with
// the manual attendance summary — never double-counted), loses the
// Attendance allowance, and the first approved medical claim of a
// month reimburses min(clinic fee, 10,000) once. Year end: unused
// Annual pays out Basic ÷ 26 × unused into the December payslip
// (Admin-applied, once); unused Medical expires, no carry.
// Pure math lives in ./leave (unit-tested); balances here are always
// computed from leave_requests rows, never stored.

type LeaveRow = typeof schema.leaveRequests.$inferSelect;
type StaffRow = typeof schema.staffUsers.$inferSelect;

const leaveBalanceOut = z.object({
  entitlement: z.number(),
  accrued: z.number(),
  usedPaid: z.number(),
  unpaidExcess: z.number(),
  remaining: z.number(),
});

const leaveRequestOut = z.object({
  id: z.number(),
  userId: z.number(),
  userName: z.string(),
  type: z.enum(["annual", "medical"]),
  startDate: z.string(),
  endDate: z.string(),
  days: z.number(),
  isHalfDay: z.boolean(),
  reason: z.string(),
  clinicFee: z.number(),
  attachment: z
    .object({ url: z.string(), name: z.string(), mime: z.string() })
    .nullable(),
  status: z.enum(["pending", "approved", "rejected", "cancelled"]),
  // Approved: the frozen split. Pending: the projected split if
  // approved now (shown on the approval card before deciding).
  paidDays: z.number(),
  unpaidDays: z.number(),
  // Medical reimbursement state: "eligible" (this claim gets
  // min(fee,10,000)), "month_used" (an earlier approved claim took
  // this month's one reimbursement), "none" (annual / no fee /
  // rejected / cancelled).
  reimbursement: z.enum(["eligible", "month_used", "none"]),
  reimbursementAmount: z.number(),
  decidedBy: z.string(),
  decidedAt: z.string().nullable(),
  rejectReason: z.string(),
  // On-behalf submit stamp: submitter name + id when an Admin/Manager
  // submitted for this staff member; "" / null for self-requests.
  submittedBy: z.string(),
  submittedById: z.number().nullable(),
  createdAt: z.string(),
});

type LeaveRequestOut = z.infer<typeof leaveRequestOut>;

/** HRM password re-auth, enforced server-side for leave actions the
 * same way the AI read enforces it: verified login + a valid
 * verifyHrmPassword token. Returns the login. */
async function requireHrmLogin(
  ctx: Ctx,
  auth: ViewerAuth,
  hrmToken: string | undefined,
): Promise<LoginUser> {
  const login = await verifiedLoginUser(ctx, auth);
  if (!login)
    throw new Error(
      "Login session ကုန်သွားပါပြီ — Logout လုပ်ပြီး ပြန် Login ဝင်ပါ",
    );
  if (!(await hasValidHrmReauthToken(ctx, login.id, hrmToken)))
    throw new Error(
      "HRM Password ပြန်ရိုက်ဖို့ လိုပါတယ် — HRM က ထွက်ပြီး ပြန်ဝင်ပါ",
    );
  return login;
}

/** Paid days already used by approved leave of one type/year that
 * starts before (startDate, id) — the base a new split counts from,
 * so approvals in date order never overdraw the accrued balance. */
function paidUsedBefore(
  rows: LeaveRow[],
  userId: number,
  type: LeaveType,
  year: number,
  startDate: string,
  id: number,
): number {
  return rows
    .filter(
      (r) =>
        r.userId === userId &&
        r.type === type &&
        r.status === "approved" &&
        Number(r.startDate.slice(0, 4)) === year &&
        (r.startDate < startDate || (r.startDate === startDate && r.id < id)),
    )
    .reduce((sum, r) => sum + r.paidDays, 0);
}

/** Split for one request: frozen when approved, projected (against
 * the balance accrued by the leave date) while pending. */
function leaveSplit(
  user: StaffRow,
  rows: LeaveRow[],
  row: LeaveRow,
): { paidDays: number; unpaidDays: number } {
  if (row.status === "approved")
    return { paidDays: row.paidDays, unpaidDays: row.unpaidDays };
  const year = Number(row.startDate.slice(0, 4));
  const month = Number(row.startDate.slice(5, 7));
  const accrued = accruedThroughMonth(user.leaveStartDate, year, month);
  const used = paidUsedBefore(rows, row.userId, row.type, year, row.startDate, row.id);
  return splitLeaveDays(accrued, used, row.days);
}

/** The one reimbursed medical claim of a month: the FIRST approved
 * medical leave (by approval time) starting that month with a fee. */
function clinicClaimOfMonth(
  rows: LeaveRow[],
  userId: number,
  period: string,
): { requestId: number; amount: number } | null {
  const claims = rows
    .filter(
      (r) =>
        r.userId === userId &&
        r.type === "medical" &&
        r.status === "approved" &&
        r.startDate.slice(0, 7) === period &&
        r.clinicFee > 0,
    )
    .sort((a, b) => {
      const at = a.decidedAt?.getTime() ?? 0;
      const bt = b.decidedAt?.getTime() ?? 0;
      return at !== bt ? at - bt : a.id - b.id;
    });
  const first = claims[0];
  if (!first) return null;
  return {
    requestId: first.id,
    amount: clinicReimbursement(first.clinicFee, false),
  };
}

async function toLeaveOut(
  ctx: Ctx,
  row: LeaveRow,
  user: StaffRow,
  allRows: LeaveRow[],
): Promise<LeaveRequestOut> {
  const split = leaveSplit(user, allRows, row);
  let reimbursement: LeaveRequestOut["reimbursement"] = "none";
  let reimbursementAmount = 0;
  if (row.type === "medical" && row.clinicFee > 0 && row.status === "approved") {
    const claim = clinicClaimOfMonth(allRows, row.userId, row.startDate.slice(0, 7));
    if (claim && claim.requestId === row.id) {
      reimbursement = "eligible";
      reimbursementAmount = claim.amount;
    } else {
      reimbursement = "month_used";
    }
  } else if (row.type === "medical" && row.clinicFee > 0 && row.status === "pending") {
    const claim = clinicClaimOfMonth(allRows, row.userId, row.startDate.slice(0, 7));
    reimbursement = claim ? "month_used" : "eligible";
    reimbursementAmount = claim ? 0 : clinicReimbursement(row.clinicFee, false);
  }
  return {
    id: row.id,
    userId: row.userId,
    userName: user.name,
    type: row.type,
    startDate: row.startDate,
    endDate: row.endDate,
    days: row.days,
    isHalfDay: row.isHalfDay,
    reason: row.reason,
    clinicFee: row.clinicFee,
    attachment: row.attachmentBlobKey
      ? {
          url: await ctx.blobs.getUrl(row.attachmentBlobKey),
          name: row.attachmentName,
          mime: row.attachmentMime,
        }
      : null,
    status: row.status,
    paidDays: split.paidDays,
    unpaidDays: split.unpaidDays,
    reimbursement,
    reimbursementAmount,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    rejectReason: row.rejectReason,
    submittedBy: row.submittedBy,
    submittedById: row.submittedById,
    createdAt: row.createdAt.toISOString(),
  };
}

/** One type's balance for a year: accrued through `asOfMonth`
 * (current month for the current year, December for past years),
 * paid days used by approved leave, unpaid excess, remaining. */
function leaveBalance(
  user: StaffRow,
  rows: LeaveRow[],
  type: LeaveType,
  year: number,
  asOfMonth: number,
): z.infer<typeof leaveBalanceOut> {
  const accrued = user.isPermanent
    ? accruedThroughMonth(user.leaveStartDate, year, asOfMonth)
    : 0;
  const approved = rows.filter(
    (r) =>
      r.userId === user.id &&
      r.type === type &&
      r.status === "approved" &&
      Number(r.startDate.slice(0, 4)) === year,
  );
  const usedPaid = approved.reduce((s, r) => s + r.paidDays, 0);
  const unpaidExcess = approved.reduce((s, r) => s + r.unpaidDays, 0);
  return {
    entitlement: LEAVE_ENTITLEMENT_DAYS,
    accrued,
    usedPaid,
    unpaidExcess,
    remaining: Math.max(0, accrued - usedPaid),
  };
}

/** Approved leave's payroll effect for one month: paid/unpaid days
 * allocated by calendar date (a range crossing a month end splits
 * across both payslips, paid portion on the earliest dates) + the
 * month's one clinic reimbursement. */
function leavePayrollForMonth(
  rows: LeaveRow[],
  userId: number,
  period: string,
): {
  paidDays: number;
  unpaidDays: number;
  clinicReimbursement: number;
  hasLeave: boolean;
} {
  let paidDays = 0;
  let unpaidDays = 0;
  let hasLeave = false;
  for (const r of rows) {
    if (r.userId !== userId || r.status !== "approved") continue;
    if (r.isHalfDay) {
      if (r.startDate.slice(0, 7) === period) {
        hasLeave = true;
        paidDays += r.paidDays;
        unpaidDays += r.unpaidDays;
      }
      continue;
    }
    const total = leaveDayCount(r.startDate, r.endDate);
    if (total === 0) continue;
    const startMs = Date.parse(`${r.startDate}T00:00:00Z`);
    for (let i = 0; i < total; i++) {
      const d = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
      if (d.slice(0, 7) !== period) continue;
      hasLeave = true;
      if (i < r.paidDays) paidDays += 1;
      else if (i < r.paidDays + r.unpaidDays) unpaidDays += 1;
    }
  }
  const claim = clinicClaimOfMonth(rows, userId, period);
  return {
    paidDays,
    unpaidDays,
    clinicReimbursement: claim?.amount ?? 0,
    hasLeave,
  };
}

async function loadLeaveRows(ctx: Ctx): Promise<LeaveRow[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.leaveRequests)
    .orderBy(desc(schema.leaveRequests.startDate), desc(schema.leaveRequests.id));
}

/** Re-merge approved leave into an existing DRAFT payslip (approval
 * after payroll already created the month). A paid payslip is never
 * touched — the caller tells the approver to unmark/re-save. */
async function refreshDraftPayslipLeave(
  ctx: Ctx,
  userId: number,
  period: string,
  loginName: string,
): Promise<"updated" | "paid" | "none"> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.payslips)
    .where(
      and(eq(schema.payslips.userId, userId), eq(schema.payslips.period, period)),
    )
    .limit(1);
  if (!row) return "none";
  if (row.status === "paid") return "paid";
  const rows = await loadLeaveRows(ctx);
  const summary = leavePayrollForMonth(rows, userId, period);
  const inputs: PayslipInputs = {
    ...inputsOfRow(row),
    leavePaidDays: summary.paidDays,
    leaveUnpaidDays: summary.unpaidDays,
    clinicReimbursement: summary.clinicReimbursement,
  };
  const amounts = computePayslip(snapshotOfRow(row), inputs);
  await db
    .update(schema.payslips)
    .set({
      leavePaidDays: summary.paidDays,
      leaveUnpaidDays: summary.unpaidDays,
      clinicReimbursement: summary.clinicReimbursement,
      ...amounts,
      updatedBy: loginName,
      updatedAt: new Date(),
    })
    .where(eq(schema.payslips.id, row.id));
  return "updated";
}

const LEAVE_ATTACHMENT_MIMES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** Append one AI-read attempt to the log (who / when / payslip /
 * outcome — never the image, prompt or key). Best-effort: a log
 * failure never blocks the read result. */
async function logHrmAiAttempt(
  ctx: Ctx,
  entry: {
    by: string;
    userId: number;
    period: string;
    payslipId: number | null;
    outcome: string;
  },
): Promise<void> {
  const at = new Date().toISOString();
  console.log(
    `[hrm-ai] ${at} by=${entry.by} employee=${entry.userId} period=${entry.period} payslip=${entry.payslipId ?? "-"} outcome=${entry.outcome}`,
  );
  try {
    const raw = await loadAppSetting(ctx, HRM_AI_LOG_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    const list = Array.isArray(parsed) ? parsed : [];
    list.push({ at, ...entry });
    await saveAppSetting(
      ctx,
      HRM_AI_LOG_KEY,
      JSON.stringify(list.slice(-100)),
    );
  } catch {
    // Console line above is the fallback record.
  }
}

const aiFieldOut = z.object({
  value: z.number().nullable(),
  confidence: z.enum(["high", "low"]),
  source: z.enum(["handwritten", "printed", "computed", "unknown"]),
});

/** AI preview payload: one field object per summary figure so the
 * client highlights low-confidence values, plus warnings. */
const aiAttendanceOut = z.object({
  employeeName: z.string(),
  empCode: z.string(),
  reportFrom: z.string(),
  reportTo: z.string(),
  handwrittenText: z.string(),
  presentDays: aiFieldOut,
  unpaidLeaveDays: aiFieldOut,
  paidLeaveDays: aiFieldOut,
  lateMinutes: aiFieldOut,
  timeOutMinutes: aiFieldOut,
  timeOtMinutes: aiFieldOut,
  dayOtDays: aiFieldOut,
  misDays: z.array(z.string()),
  warnings: z.array(z.string()),
  model: z.string(),
});

type AiAttendanceOut = z.infer<typeof aiAttendanceOut>;

type AiReadOutcome =
  | { status: "ok"; ai: AiAttendanceOut; note: string }
  | {
      status:
        | "disabled"
        | "no_key"
        | "no_permission"
        | "reauth_required"
        | "not_photo"
        | "failed";
      ai: null;
      note: string;
    };

/** The gated AI read shared by analyzeAttendanceSheet (photo just
 * attached) and readAttendanceSheetAi (button on an attached
 * photo / retry). Every gate is checked BEFORE the privileged
 * handler runs, so a refused read makes no API call and spends no
 * credit. Returns a status + Burmese note instead of throwing for
 * gate/config states, so attaching + manual entry always work. */
async function runAiAttendanceRead(
  ctx: Ctx,
  args: {
    userId: number;
    period: string;
    payslipId: number | null;
    file: { dataBase64: string; mimeType: string; name: string };
    hrmToken?: string;
    viewerAuth: ViewerAuth;
  },
): Promise<AiReadOutcome> {
  const login = await verifiedLoginUser(ctx, args.viewerAuth);
  const by = login?.name ?? "";
  const refuse = async (
    status: Exclude<AiReadOutcome["status"], "ok">,
    note: string,
    // Richer server-log outcome (e.g. the Anthropic error type +
    // message) — console + app_settings log only, never the key
    // or image. The banner note carries the same detail so the
    // owner's screenshot shows the exact cause.
    logOutcome?: string,
  ): Promise<AiReadOutcome> => {
    await logHrmAiAttempt(ctx, {
      by: by || "(no login)",
      userId: args.userId,
      period: args.period,
      payslipId: args.payslipId,
      outcome: (logOutcome ?? status).slice(0, 400),
    });
    return { status, ai: null, note };
  };
  if (!login)
    return refuse(
      "reauth_required",
      "AI နဲ့ ဖတ်ဖို့ Login ဝင်ပြီး HRM Password ပြန်ရိုက်ထားရပါမယ် — summary ကို လက်နဲ့ ဖြည့်လို့လည်း ရပါတယ်။",
    );
  if (!(await hasValidHrmReauthToken(ctx, login.id, args.hrmToken)))
    return refuse(
      "reauth_required",
      "HRM Password ပြန်ရိုက်ထားတဲ့ အချိန် ကုန်သွားပါပြီ — HRM ကနေ ထွက်ပြီး ပြန်ဝင်ပါ (Password ပြန်မေးပါမယ်)၊ ဒါမှမဟုတ် summary ကို လက်နဲ့ ဖြည့်ပါ။",
    );
  const perms = await viewerPermissions(ctx, args.viewerAuth);
  if (!perms.has("hrm.ai_attendance"))
    return refuse(
      "no_permission",
      "AI နဲ့ auto ဖတ်ခွင့် မရှိပါ — hrm.ai_attendance permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)။ summary ကို လက်နဲ့ ဖြည့်ပါ။",
    );
  if (!(await loadHrmAiEnabled(ctx)))
    return refuse(
      "disabled",
      "AI auto ဖတ်တာ ပိတ်ထားပါတယ် (HRM Rules မှာ ပြန်ဖွင့်လို့ရတယ်) — summary ကို လက်နဲ့ ဖြည့်ပါ။ Credit လုံးဝ မကုန်ပါ။",
    );
  // Image guard (round-2 400 hunt): media_type is sniffed from
  // the magic bytes — a PNG screenshot labelled image/jpeg (or a
  // wrong stored/blob mime) is an Anthropic 400 — and a payload
  // over the per-image limit is refused here, before any call.
  // The client downscales for AI; this is the server backstop.
  const prepared = prepareAiImage(args.file);
  if (!prepared.ok && prepared.reason === "not_image")
    return refuse(
      "not_photo",
      "ဖိုင်ကို သက်သေအဖြစ် attach လုပ်ပြီးပါပြီ — ပုံမဟုတ်လို့ AI မဖတ်ပါ၊ summary ကို လက်နဲ့ ဖြည့်ပါ (Excel/CSV ဆို import နဲ့ auto တွက်လို့ရပါတယ်)။",
    );
  if (!prepared.ok)
    return refuse(
      "failed",
      `ပုံက AI ဖတ်ဖို့ ကြီးလွန်းပါတယ် (${(prepared.bytes / 1048576).toFixed(1)} MB) — ပုံကို ပြန် attach လုပ်ပြီး စမ်းပါ (app က AI အတွက် အလိုအလျောက် ချုံ့ပေးပါတယ်)၊ ဒါမှမဟုတ် summary ကို လက်နဲ့ ဖြည့်ပါ။`,
      `failed image_too_large bytes=${prepared.bytes}`,
    );
  const db = ctx.db<typeof schema>();
  const [emp] = await db
    .select()
    .from(schema.staffUsers)
    .where(eq(schema.staffUsers.id, args.userId))
    .limit(1);
  if (!emp)
    return refuse(
      "failed",
      "ဝန်ထမ်း မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ။ summary ကို လက်နဲ့ ဖြည့်လို့ရပါတယ်။",
    );
  const res = await ctx.executePrivileged(
    websiteSyncContracts.readAttendanceSheetAi,
    {
      dataBase64: prepared.dataBase64,
      mimeType: prepared.mimeType,
      prompt: buildAttendanceAiPrompt({
        employeeName: emp.name,
        period: args.period,
      }),
    },
  );
  if (!res.configured)
    return refuse(
      "no_key",
      "API key မထည့်ရသေးဘူး — server (Render) မှာ ANTHROPIC_API_KEY ထည့်ပြီးမှ AI auto ဖတ်လို့ ရပါမယ်။ အခုတော့ summary ကို လက်နဲ့ ဖြည့်ပါ။",
    );
  if (res.status < 200 || res.status >= 300) {
    // Surface Anthropic's own error type/message (sanitized +
    // truncated in parseAnthropicErrorDetail) in BOTH the banner
    // note and the server log — round 2's bare "400" hid the
    // cause. Status 0 = the privileged fetch itself failed; its
    // body is the network error message.
    const detail = parseAnthropicErrorDetail(res.body);
    const detailText = detail
      ? `${detail.type ? `${detail.type}: ` : ""}${detail.message}`
      : res.status === 0 && res.body.trim()
        ? res.body.trim().slice(0, 300)
        : "";
    return refuse(
      "failed",
      `AI ဖတ်တာ မအောင်မြင်ပါ (server အဖြေ ${res.status || "ဆက်သွယ်မရ"})${detailText ? ` — အကြောင်းရင်း: ${detailText}` : ""} — ထပ်စမ်းကြည့်ပါ၊ ဒါမှမဟုတ် summary ကို လက်နဲ့ ဖြည့်ပါ။`,
      `failed status=${res.status} model=${res.model}${detailText ? ` ${detailText}` : ""}`,
    );
  }
  const parsed: AiAttendanceResult | null = parseAnthropicAttendanceBody(
    res.body,
  );
  if (!parsed) {
    const stopReason = anthropicStopReason(res.body);
    return refuse(
      "failed",
      `AI အဖြေ ဖတ်လို့ မရပါ${stopReason ? ` (stop_reason: ${stopReason})` : ""} (ပုံ မှုန်နေလား စစ်ပါ) — ထပ်စမ်းကြည့်ပါ၊ ဒါမှမဟုတ် summary ကို လက်နဲ့ ဖြည့်ပါ။`,
      `failed unparseable model=${res.model} stop_reason=${stopReason || "-"}`,
    );
  }
  const warnings = [
    ...parsed.warnings,
    ...attendanceAiMismatchWarnings(parsed, {
      employeeName: emp.name,
      period: args.period,
    }),
  ];
  await logHrmAiAttempt(ctx, {
    by,
    userId: args.userId,
    period: args.period,
    payslipId: args.payslipId,
    outcome: "ok",
  });
  return {
    status: "ok",
    ai: { ...parsed, warnings, model: res.model },
    note: "AI ဖတ်ပြီးပါပြီ — ဂဏန်းတွေ summary ထဲ ဖြည့်ထားတယ်၊ ပုံနဲ့ တိုက်စစ်ပြီး မှားနေရင် ပြင်ပြီးမှ အတည်ပြုပါ။ အဝါရောင် မှတ်ထားတာတွေက မသေချာလို့ သေချာ စစ်ပါ။",
  };
}


// ---------- customer phone normalization + import (2026-12-08) ----------
//
// PHONE RULE (Pyae, 2026-12-08 — the website's 09... format is the
// identity key everywhere: import, Sell search, customer add, and the
// future website merge all use this ONE rule): strip spaces/dashes and
// any leading +; a Myanmar country-code number 95 + 9... becomes
// 0 + the rest — covering both old-POS forms, 12-digit 959799476150 →
// 09799476150 and short 10-digit 9595104921 → 095104921. Numbers that
// are not Myanmar 95... (e.g. Korean 8210..., Singapore 65...) are kept
// as their bare digits and flagged in the import preview, never
// rewritten into a guessed Myanmar number.
function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("959")) return `09${digits.slice(3)}`;
  if (digits.startsWith("95")) return `0${digits.slice(2)}`;
  return digits;
}

/** The ONE shared Walk-In customer (Pyae, 2026-12-09): a sale where
 * staff pick no customer is attached to this single record — like the
 * old POS, whose Walk-In carries phone 09000001111 — instead of leaving
 * the voucher customerless or creating a fresh customer per sale. An
 * existing Walk-In (by name variant, or by that phone from the old-POS
 * import) is reused; the record is created only when none exists. */
const WALK_IN_NAME = "Walk-In";
const WALK_IN_PHONE = "09000001111";
const WALK_IN_VARIANTS = ["walk-in", "walk in", "walk-in customer", "walk-in,"];

function isWalkInName(name: string): boolean {
  return WALK_IN_VARIANTS.includes(name.trim().toLowerCase());
}

async function ensureWalkInCustomer(
  ctx: Ctx,
): Promise<{ id: number; name: string }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.customers)
    .where(
      or(
        sql`lower(trim(${schema.customers.name})) in (${sql.join(
          WALK_IN_VARIANTS.map((v) => sql`${v}`),
          sql`, `,
        )})`,
        eq(schema.customers.phone, WALK_IN_PHONE),
      ),
    )
    .orderBy(asc(schema.customers.id))
    .limit(1);
  const found = rows[0];
  if (found) return { id: found.id, name: WALK_IN_NAME };
  const ins = await db
    .insert(schema.customers)
    .values({ name: WALK_IN_NAME, phone: WALK_IN_PHONE })
    .returning({ id: schema.customers.id });
  const id = ins[0]?.id;
  if (!id) throw new Error("Walk-In customer ဖန်တီးလို့ မရပါ — ပြန်စမ်းပါ");
  return { id, name: WALK_IN_NAME };
}

/** Split a raw mobile cell that may hold several numbers
 * ("959... , 959..." or "959... / 959...") into normalized numbers,
 * order kept, duplicates dropped. */
function splitPhones(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[,;/]/)) {
    const p = normalizePhone(part);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** A phone to eyeball in the import preview: not a Myanmar 09 number
 * of 9–11 digits (09 + 7–9 digits). Flagged phones still import
 * as-is — they never block the rest of the file. */
function isFlaggedPhone(phone: string): boolean {
  return !/^09\d{7,9}$/.test(phone);
}

type CustomerImportRow = {
  name: string;
  phone: string;
  secondPhone: string;
  facebookName: string;
  businessName: string;
  email: string;
  address: string;
  addressDetail: string;
  note: string;
};

type MergedCustomer = {
  name: string;
  phone: string;
  secondPhone: string;
  facebookName: string;
  businessName: string;
  email: string;
  address: string;
  note: string;
  sourceRows: number;
};

/** Join Address + Custom Field 1 (the detailed address), deduped: when
 * one already contains the other, the longer one wins alone. */
function joinCustomerAddress(address: string, detail: string): string {
  const a = address.trim();
  const b = detail.trim();
  if (!a) return b;
  if (!b) return a;
  if (a.toLowerCase().includes(b.toLowerCase())) return a;
  if (b.toLowerCase().includes(a.toLowerCase())) return b;
  return `${a}, ${b}`;
}

/** Plan a customer import (shared by preview and apply, so the preview
 * is exactly what apply will do): skip footer/blank rows with a
 * report, merge rows by normalized primary phone keeping the most
 * complete name/address, the first second phone, and every distinct
 * delivery note. Extra numbers beyond the second are preserved in the
 * note ("အပိုဖုန်း: ...") instead of being dropped. The old POS marks
 * stale duplicates by suffixing the NAME with " Inactive" — that is a
 * status marker, not part of the name, so it is stripped. */
function planCustomerImport(rows: CustomerImportRow[]): {
  merged: MergedCustomer[];
  validRows: number;
  skipped: { rowNo: number; name: string; phone: string; reason: string }[];
  flagged: { name: string; phone: string; field: string; reason: string }[];
  duplicateGroups: { name: string; phone: string; rows: number }[];
} {
  const skipped: { rowNo: number; name: string; phone: string; reason: string }[] = [];
  type Acc = {
    name: string;
    phones: string[];
    facebookName: string;
    businessName: string;
    email: string;
    address: string;
    notes: string[];
    sourceRows: number;
  };
  const byPhone = new Map<string, Acc>();
  let validRows = 0;
  rows.forEach((row, i) => {
    const rowNo = i + 2; // spreadsheet row (header = 1)
    const name = row.name.trim().replace(/\s+Inactive$/i, "");
    const phones = [...splitPhones(row.phone), ...splitPhones(row.secondPhone)].filter(
      (p, idx, arr) => arr.indexOf(p) === idx,
    );
    const primary = phones[0] ?? "";
    if (!name || !primary) {
      skipped.push({
        rowNo,
        name: row.name.trim(),
        phone: row.phone.trim(),
        reason:
          !name && /total/i.test(row.phone)
            ? "Total footer အတန်း — ကျော်လိုက်ပါတယ်"
            : !name
              ? "နာမည် မပါပါ — ကျော်လိုက်ပါတယ်"
              : "ဖုန်းနံပါတ် မပါပါ / မမှန်ပါ — ကျော်လိုက်ပါတယ်",
      });
      return;
    }
    validRows++;
    const address = joinCustomerAddress(row.address, row.addressDetail);
    const acc = byPhone.get(primary);
    if (!acc) {
      byPhone.set(primary, {
        name,
        phones,
        facebookName: row.facebookName.trim(),
        businessName: row.businessName.trim(),
        email: row.email.trim(),
        address,
        notes: row.note.trim() ? [row.note.trim()] : [],
        sourceRows: 1,
      });
      return;
    }
    acc.sourceRows++;
    if (name.length > acc.name.length) acc.name = name;
    for (const p of phones) if (!acc.phones.includes(p)) acc.phones.push(p);
    if (!acc.facebookName) acc.facebookName = row.facebookName.trim();
    if (!acc.businessName) acc.businessName = row.businessName.trim();
    if (!acc.email) acc.email = row.email.trim();
    if (address.length > acc.address.length) acc.address = address;
    const note = row.note.trim();
    if (note && !acc.notes.includes(note)) acc.notes.push(note);
  });

  const merged: MergedCustomer[] = [];
  const flagged: { name: string; phone: string; field: string; reason: string }[] = [];
  const duplicateGroups: { name: string; phone: string; rows: number }[] = [];
  for (const [phone, acc] of byPhone) {
    const secondPhone = acc.phones[1] ?? "";
    const extraPhones = acc.phones.slice(2);
    const noteParts = [
      ...acc.notes,
      ...extraPhones.map((p) => `အပိုဖုန်း: ${p}`),
    ];
    merged.push({
      name: acc.name,
      phone,
      secondPhone,
      facebookName: acc.facebookName,
      businessName: acc.businessName,
      email: acc.email,
      address: acc.address,
      note: noteParts.join(" · "),
      sourceRows: acc.sourceRows,
    });
    if (acc.sourceRows > 1)
      duplicateGroups.push({ name: acc.name, phone, rows: acc.sourceRows });
    if (isFlaggedPhone(phone))
      flagged.push({
        name: acc.name,
        phone,
        field: "phone",
        reason: "09 နဲ့ စတဲ့ မြန်မာဖုန်း ပုံစံ မဟုတ်ပါ / ဂဏန်း အရေအတွက် မမှန်ပါ",
      });
    if (secondPhone && isFlaggedPhone(secondPhone))
      flagged.push({
        name: acc.name,
        phone: secondPhone,
        field: "secondPhone",
        reason: "ဒုတိယဖုန်း — 09 ပုံစံ မဟုတ်ပါ / ဂဏန်း အရေအတွက် မမှန်ပါ",
      });
  }
  duplicateGroups.sort((a, b) => b.rows - a.rows);
  return { merged, validRows, skipped, flagged, duplicateGroups };
}

// ---------- settings + business locations (Pyae, 2026-12-02) ----------
//
// The Settings tab's storage: business profile / receipt footer / paper
// size in app_settings (key/value), and the location REGISTRY in
// business_locations — four seeded locations (retail / wholesale /
// warehouse / mlm_warehouse; Retail = the Thuwana shop, Tamwe is closed
// and is not a location; MLM Warehouse is the Mawlamyine stock-only
// leg, seeded 2026-12-09 so a fresh database carries it without an
// Admin adding it by hand), with room to add more later from Settings.
// The registry seeds itself once from the built-ins (migration 0015
// seeds the first three and 0028 adds MLM Warehouse with INSERT OR
// IGNORE, so an already-saved MLM row is never touched;
// ensureLocations covers databases created either way).

type LocationRow = typeof schema.businessLocations.$inferSelect;

const BUILTIN_LOCATIONS: {
  code: string;
  name: string;
  kind: "sale" | "stock";
  invoiceLayout: "retail" | "wholesale";
  sortOrder: number;
}[] = [
  { code: "retail", name: "Retail", kind: "sale", invoiceLayout: "retail", sortOrder: 1 },
  { code: "wholesale", name: "Wholesale", kind: "sale", invoiceLayout: "wholesale", sortOrder: 2 },
  { code: "warehouse", name: "Warehouse", kind: "stock", invoiceLayout: "retail", sortOrder: 3 },
  { code: "mlm_warehouse", name: "MLM Warehouse", kind: "stock", invoiceLayout: "retail", sortOrder: 4 },
];

async function ensureLocations(ctx: Ctx): Promise<LocationRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.businessLocations)
    .orderBy(asc(schema.businessLocations.sortOrder), asc(schema.businessLocations.id));
  if (rows.length > 0) return rows;
  const statements: BatchItem<"pg">[] = BUILTIN_LOCATIONS.map((l) =>
    db.insert(schema.businessLocations).values({ ...l, isActive: true }),
  );
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return db
    .select()
    .from(schema.businessLocations)
    .orderBy(asc(schema.businessLocations.sortOrder), asc(schema.businessLocations.id));
}

async function loadLocation(ctx: Ctx, code: string): Promise<LocationRow | undefined> {
  const rows = await ensureLocations(ctx);
  return rows.find((l) => l.code === code);
}

/** Write gate: the code must be a registered, ACTIVE location. */
async function requireStockLocation(ctx: Ctx, code: string): Promise<LocationRow> {
  const loc = await loadLocation(ctx, code);
  if (!loc || !loc.isActive)
    throw new Error(
      `နေရာ "${code}" မရှိပါ / ပိတ်ထားပါတယ် — Settings → Business Locations မှာ အရင် ထည့်ပါ`,
    );
  return loc;
}

/** Write gate for selling: registered, active, and kind "sale". */
async function requireSaleLocation(ctx: Ctx, code: string): Promise<LocationRow> {
  const loc = await requireStockLocation(ctx, code);
  if (loc.kind !== "sale")
    throw new Error(
      `${loc.name} က stock နေရာပဲ ဖြစ်ပါတယ် — အရောင်း လုပ်လို့ မရပါ (Settings မှာ "Sell လို့ရ" လို့ ပြောင်းမှ ရပါမယ်)`,
    );
  return loc;
}

const SETTING_DEFAULTS: Record<string, string> = {
  business_name: "Beauty & Me",
  business_address: "တိုက် 7 အခန်း 2, ယုဇနအိမ်ယာ, သံသုမာလမ်းမကြီး",
  business_phone: "09765117366",
  business_hours: "9 AM – 6 PM",
  receipt_footer: "ကျေးဇူးတင်ပါတယ် — Thank you!",
  // Per-layout voucher remarks (Pyae, 2026-12-10): the Wholesale (A5)
  // voucher and the Retail (thermal) voucher each print their OWN
  // remark, edited in Settings → Invoice Settings. Wholesale is
  // pre-filled with the old POS wholesale voucher's terms; Retail
  // defaults to the short thank-you (and inherits a previously saved
  // receipt_footer when retail_remark was never set — see getSettings).
  wholesale_remark:
    "Thanks for shopping with Beauty & Me. No refund or exchange with all sold items\n** ငွေချေး အတက်အကျများသောကြောင့် Voucher ထွက်ပြီး 24 hours အတွင်း ငွေလွှဲပေးပါရန် **\n** သတ်မှတ်ထားသောအချိန်အတွင်းမလွှဲပါက Auto Cancel မည် ဖြစ်ကြောင်း အသိပေးအပ်ပါသည် **",
  retail_remark: "ကျေးဇူးတင်ပါတယ် — Thank you!",
  receipt_paper: "80mm",
  // Website↔POS master switch (Pyae, 2026-12-09): OFF by default —
  // migration 0029 seeds 'false' so a fresh database starts OFF, and
  // this default keeps a missing row OFF too.
  website_sync_enabled: "false",
  // Website sync target base URL (Phase 2): Admin-editable in Settings,
  // empty = not configured (nothing is sent). The server env
  // WEBSITE_SYNC_URL overrides this when set. The secret is NEVER a
  // setting — it comes from the server env WEBSITE_SYNC_SECRET only
  // (read inside server/src/privileged.ts at send time).
  website_sync_url: "",
};

async function loadSettingsMap(ctx: Ctx): Promise<Map<string, string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.appSettings);
  return new Map(rows.map((r) => [r.key, r.value]));
}

function settingValue(map: Map<string, string>, key: string): string {
  return map.get(key) ?? SETTING_DEFAULTS[key] ?? "";
}

async function writeSettings(
  ctx: Ctx,
  entries: { key: string; value: string }[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const statements: BatchItem<"pg">[] = entries.map((e) =>
    db
      .insert(schema.appSettings)
      .values({ key: e.key, value: e.value })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: e.value },
      }),
  );
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/** Website↔POS connection master switch (Pyae, 2026-12-09 — step 1 of
 * the connection build; Phase 2 added the POS → website product sync
 * below). Stored in app_settings as `website_sync_enabled`
 * ('true' / 'false'), OFF by default (migration 0029 seeds 'false'; a
 * missing or unreadable value is OFF). Admin flips it in Settings →
 * Website ချိတ်ဆက်မှု (settings.access — no separate Roles toggle).
 *
 * GATE RULE: this helper is the ONE gate every website-sync code path
 * checks before enqueueing or sending anything. When it returns
 * false, nothing is enqueued and no HTTP call is made — the website
 * works standalone exactly as today. Do not read the raw app_settings
 * key anywhere else; call this. */
async function isWebsiteSyncEnabled(ctx: Ctx): Promise<boolean> {
  const map = await loadSettingsMap(ctx);
  return map.get("website_sync_enabled") === "true";
}

// ---------- Website sync Phase 2: POS → website product sync ----------
//
// Contract (matched exactly with the website side):
//   POST {WEBSITE_BASE}/api/pos-sync/products
//   Header: X-POS-Sync-Secret: <secret>
//   Body: { source: "pos", synced_at: <ISO>, items: [
//     { sku, price, in_stock, paused } ] }   one item per product-option
//   Response: { ok: true, updated: [sku], skipped: [sku], errors: [] }
// price = POS retail price; in_stock = Retail-location qty > 0 ONLY
// (Wholesale / Warehouse / MLM stock never affects it); paused = the
// product's paused flag. sale_price is website-managed and is NEVER
// sent. A SKU the website does not know comes back in "skipped" and
// is logged as skipped.
//
// Product auto-create (Pyae, 2026-12-11 — "item အသစ် pos မှာ
// သွင်းလိုက်ရင် website မှာ auto ပေါ်"): saving a product (create,
// edit, or a new option added — saveProduct / setProductImage /
// importProducts) ALSO queues one product payload per product into
// the same outbox (kind "product"), sent as
//   POST {WEBSITE_BASE}/api/pos-sync/products/create
//   Header: X-POS-Sync-Secret: <secret>
//   Body: { source: "pos", synced_at: <ISO>, product: {
//     name, brand, category, description, photo_base64,
//     options: [{ name, sku, price }] } }
//   Response: { ok, created, updated, skipped, errors }
// price is the RETAIL price only (the one price there is),
// and qty is NEVER sent (stock status rides the per-SKU sync above).
// The website creates the product when it does not know the SKU yet
// and, for a product it already has, only fills EMPTY fields — so an
// edit payload can never wipe a photo/description staff arranged on
// the website. Product payloads flush BEFORE the per-SKU batch so a
// brand-new item exists on the website before its price/stock item
// arrives. Same master-switch gate: OFF = nothing enqueued, no HTTP.
//
// Flow: a trigger (product save, Retail purchase/sale/adjustment/
// transfer, …) queues the affected SKUs into the durable outbox
// (website_sync_outbox) and kicks a send attempt immediately, but
// fire-and-forget — the POS action never waits on the network and
// succeeds even if the website is unreachable. Failed rows stay in
// the retry queue (status "failed") and are retried on the next
// enqueue, on manual Sync-now, and on a best-effort 60s timer while
// the server stays up (the action runtime has no ctx outside an
// action, so the timer reuses the last action's ctx and fails
// silently if that ctx is gone). Every attempt is recorded per SKU
// in website_sync_log. When the master switch is OFF, nothing is
// enqueued and nothing is sent.
//
// Config: base URL from the server env WEBSITE_SYNC_URL, else the
// Admin-only Settings field website_sync_url (empty = not
// configured: log "not configured", send nothing). The secret comes
// from the server env WEBSITE_SYNC_SECRET ONLY — never stored in the
// database, settings, or code (on Render it is an env var; in the
// demo sandbox it is supplied via the server env for stub tests).
// Action code cannot read the env, so the HTTP push itself runs in
// the privileged host function (server/src/privileged.ts), the only
// place the secret is read; it never enters action code.

type WebsiteSyncItem = {
  sku: string;
  price: number;
  in_stock: boolean;
  paused: boolean;
};

/** One product auto-create payload (the `product` object of the
 * /api/pos-sync/products/create contract). Retail price only. */
type WebsiteProductPayload = {
  name: string;
  brand: string;
  category: string;
  description: string;
  photo_base64: string | null;
  options: { name: string; sku: string; price: number }[];
};

type WebsiteSyncFlushResult = {
  enabled: boolean;
  attempted: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
};

/** Build contract items for the given option ids (null = every
 * option, the manual full re-sync). Options without a SKU cannot be
 * keyed on the website and are left out. in_stock sums batch
 * quantities at the Retail location ONLY. */
async function buildWebsiteSyncItems(
  ctx: Ctx,
  optionIds: number[] | null,
): Promise<WebsiteSyncItem[]> {
  const db = ctx.db<typeof schema>();
  const ids = optionIds ? [...new Set(optionIds)] : null;
  if (ids && ids.length === 0) return [];
  const rows = await db
    .select({
      id: schema.productOptions.id,
      sku: schema.productOptions.sku,
      price: schema.productOptions.price,
      paused: schema.products.paused,
    })
    .from(schema.productOptions)
    .innerJoin(
      schema.products,
      eq(schema.productOptions.productId, schema.products.id),
    )
    .where(ids ? inArray(schema.productOptions.id, ids) : undefined);
  const retailRows = await db
    .select({
      optionId: schema.batches.optionId,
      qty: sql<number>`coalesce(sum(${schema.batches.qtyRemaining}), 0)`,
    })
    .from(schema.batches)
    .where(
      ids
        ? and(
            eq(schema.batches.location, "retail"),
            inArray(schema.batches.optionId, ids),
          )
        : eq(schema.batches.location, "retail"),
    )
    .groupBy(schema.batches.optionId);
  const retailQty = new Map(retailRows.map((r) => [r.optionId, r.qty]));
  const bySku = new Map<string, WebsiteSyncItem>();
  for (const r of rows) {
    const sku = r.sku.trim();
    if (!sku) continue;
    bySku.set(sku, {
      sku,
      price: r.price,
      in_stock: (retailQty.get(r.id) ?? 0) > 0,
      paused: r.paused,
    });
  }
  return [...bySku.values()];
}

/** Queue SKUs into the durable outbox. Gate-checked: switch OFF =
 * nothing enqueued. A SKU already waiting (pending/failed) has its
 * payload refreshed in place — latest state wins, no duplicate rows. */
async function enqueueWebsiteSync(
  ctx: Ctx,
  optionIds: number[] | null,
): Promise<number> {
  if (!(await isWebsiteSyncEnabled(ctx))) return 0;
  const items = await buildWebsiteSyncItems(ctx, optionIds);
  if (items.length === 0) return 0;
  const db = ctx.db<typeof schema>();
  const waiting = await db
    .select()
    .from(schema.websiteSyncOutbox)
    .where(
      and(
        eq(schema.websiteSyncOutbox.kind, "sku"),
        inArray(schema.websiteSyncOutbox.status, ["pending", "failed"]),
      ),
    );
  const waitingBySku = new Map(waiting.map((r) => [r.sku, r]));
  const now = new Date();
  for (const item of items) {
    const payload = JSON.stringify(item);
    const existing = waitingBySku.get(item.sku);
    if (existing) {
      await db
        .update(schema.websiteSyncOutbox)
        .set({ payload, updatedAt: now })
        .where(eq(schema.websiteSyncOutbox.id, existing.id));
    } else {
      await db.insert(schema.websiteSyncOutbox).values({
        kind: "sku",
        sku: item.sku,
        payload,
        status: "pending",
        attempts: 0,
        lastError: "",
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  return items.length;
}

/** Build the auto-create payload for one product from current POS
 * state. Options without a SKU cannot be keyed on the website and
 * are left out (same rule as the per-SKU sync); a product with no
 * SKU'd option at all returns null — nothing queueable.
 *
 * Photo: ctx.blobs has no read-bytes API in either runtime (demo or
 * production), so the base64 can only be captured when the bytes
 * pass through an action — setProductImage hands it in as
 * photoBase64. A saveProduct/import enqueue passes undefined and
 * keeps whatever photo a still-waiting payload for this product
 * already carries, else null (the website only fills empty fields,
 * so a null photo never wipes the website's photo; the photo itself
 * is queued by setProductImage right after the save in the product
 * form flow, refreshing the same waiting row). */
async function buildWebsiteProductPayload(
  ctx: Ctx,
  productId: number,
  photoBase64: string | null | undefined,
  waitingPhoto: string | null,
): Promise<WebsiteProductPayload | null> {
  const db = ctx.db<typeof schema>();
  const [product] = await db
    .select()
    .from(schema.products)
    .where(eq(schema.products.id, productId))
    .limit(1);
  if (!product) return null;
  const options = await db
    .select()
    .from(schema.productOptions)
    .where(eq(schema.productOptions.productId, productId))
    .orderBy(asc(schema.productOptions.id));
  const payloadOptions = options
    .filter((o) => o.sku.trim() !== "")
    .map((o) => ({ name: o.name, sku: o.sku.trim(), price: o.price }));
  if (payloadOptions.length === 0) return null;
  return {
    name: product.name,
    brand: product.brand,
    category: product.category,
    description: product.description,
    photo_base64: photoBase64 !== undefined ? photoBase64 : waitingPhoto,
    options: payloadOptions,
  };
}

/** Queue auto-create payloads for the given products into the
 * durable outbox (kind "product", one waiting row per product —
 * re-queueing refreshes it in place, latest state wins).
 * Gate-checked: switch OFF = 0 returned, nothing enqueued.
 * photoBase64: a string/null from setProductImage (the photo just
 * changed), or undefined to preserve a waiting payload's photo. */
async function enqueueWebsiteProductSync(
  ctx: Ctx,
  productIds: number[],
  photoBase64?: string | null,
): Promise<number> {
  if (!(await isWebsiteSyncEnabled(ctx))) return 0;
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return 0;
  const db = ctx.db<typeof schema>();
  const waiting = await db
    .select()
    .from(schema.websiteSyncOutbox)
    .where(
      and(
        eq(schema.websiteSyncOutbox.kind, "product"),
        inArray(schema.websiteSyncOutbox.status, ["pending", "failed"]),
        inArray(schema.websiteSyncOutbox.productId, ids),
      ),
    );
  const waitingByProduct = new Map(
    waiting
      .filter((r) => r.productId !== null)
      .map((r) => [r.productId as number, r]),
  );
  const now = new Date();
  let queued = 0;
  for (const productId of ids) {
    const existing = waitingByProduct.get(productId);
    let waitingPhoto: string | null = null;
    if (existing) {
      try {
        const parsed = JSON.parse(existing.payload) as {
          photo_base64?: unknown;
        };
        if (typeof parsed.photo_base64 === "string")
          waitingPhoto = parsed.photo_base64;
      } catch {
        waitingPhoto = null;
      }
    }
    const payload = await buildWebsiteProductPayload(
      ctx,
      productId,
      photoBase64,
      waitingPhoto,
    );
    if (!payload) continue;
    const payloadJson = JSON.stringify(payload);
    const firstSku = payload.options[0]?.sku ?? "";
    if (existing) {
      await db
        .update(schema.websiteSyncOutbox)
        .set({ sku: firstSku, payload: payloadJson, updatedAt: now })
        .where(eq(schema.websiteSyncOutbox.id, existing.id));
    } else {
      await db.insert(schema.websiteSyncOutbox).values({
        kind: "product",
        productId,
        sku: firstSku,
        payload: payloadJson,
        status: "pending",
        attempts: 0,
        lastError: "",
        createdAt: now,
        updatedAt: now,
      });
    }
    queued++;
  }
  return queued;
}

let websiteSyncFlushInFlight: Promise<WebsiteSyncFlushResult> | null = null;
let websiteSyncFlushAgain = false;
let websiteSyncRetryTimer: ReturnType<typeof setTimeout> | null = null;

/** Best-effort delayed retry after a failed flush. The runtime only
 * hands out a ctx inside an action, so this reuses the last ctx; if
 * it is no longer usable the retry fails silently and the rows are
 * still picked up by the next enqueue / manual Sync-now. */
function scheduleWebsiteSyncRetry(ctx: Ctx): void {
  if (websiteSyncRetryTimer !== null) return;
  websiteSyncRetryTimer = setTimeout(() => {
    websiteSyncRetryTimer = null;
    void flushWebsiteSync(ctx).catch(() => {});
  }, 60000);
  const timer = websiteSyncRetryTimer as unknown as {
    unref?: () => void;
  };
  timer.unref?.();
}

type WebsiteSyncOutboxRow = typeof schema.websiteSyncOutbox.$inferSelect;

/** Log-safe copy of a product payload: the photo base64 can be
 * several MB and never belongs in the sync log (or in a sent outbox
 * row kept for history). */
function websiteProductLogPayload(payloadJson: string): string {
  try {
    const parsed = JSON.parse(payloadJson) as WebsiteProductPayload;
    return JSON.stringify({ ...parsed, photo_base64: null });
  } catch {
    return "{}";
  }
}

function websiteSyncNotConfiguredMessage(missing: "" | "url" | "secret"): string {
  return missing === "url"
    ? "not configured: website URL မထည့်ရသေးပါ (Settings → Website ချိတ်ဆက်မှု / WEBSITE_SYNC_URL)"
    : "not configured: WEBSITE_SYNC_SECRET env မရှိသေးပါ";
}

/** Send the waiting product auto-create payloads, one POST per
 * product to /api/pos-sync/products/create. Runs BEFORE the per-SKU
 * batch so a brand-new item exists on the website before its
 * price/stock item arrives. At most 20 products per pass (a photo
 * payload can be large); when more are waiting AND this pass made
 * progress, a follow-up pass is requested via websiteSyncFlushAgain.
 * Every attempt is logged (kind "product", payload without photo)
 * with the website response {ok, created, updated, skipped, errors}. */
async function flushWebsiteProductSync(
  ctx: Ctx,
  rows: WebsiteSyncOutboxRow[],
  settingsUrl: string,
  now: Date,
): Promise<{ attempted: number; created: number; updated: number; skipped: number; failed: number }> {
  const counts = { attempted: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
  if (rows.length === 0) return counts;
  const db = ctx.db<typeof schema>();
  const batch = rows.slice(0, 20);
  let sent = 0;
  for (const row of batch) {
    counts.attempted++;
    let product: WebsiteProductPayload | null = null;
    try {
      product = JSON.parse(row.payload) as WebsiteProductPayload;
    } catch {
      product = null;
    }
    const markRow = async (
      result: "created" | "updated" | "skipped" | "failed",
      response: string,
    ): Promise<void> => {
      await db
        .update(schema.websiteSyncOutbox)
        .set({
          status: result === "failed" ? "failed" : "sent",
          attempts: row.attempts + 1,
          lastError: result === "failed" ? response.slice(0, 500) : "",
          // A sent row is history only — drop the photo bytes. A
          // failed row keeps them for the retry.
          ...(result === "failed"
            ? {}
            : { payload: websiteProductLogPayload(row.payload) }),
          updatedAt: now,
        })
        .where(eq(schema.websiteSyncOutbox.id, row.id));
      await db.insert(schema.websiteSyncLog).values({
        kind: "product",
        sku: row.sku,
        payload: websiteProductLogPayload(row.payload),
        result,
        response: response.slice(0, 2000),
        createdAt: now,
      });
    };
    if (!product || !Array.isArray(product.options)) {
      counts.failed++;
      await markRow("failed", "product payload ပျက်နေပါတယ် — ပြန် save လုပ်ပေးပါ");
      continue;
    }
    let push: {
      configured: boolean;
      missing: "" | "url" | "secret";
      urlFromEnv: boolean;
      status: number;
      body: string;
    };
    try {
      push = await ctx.executePrivileged(
        websiteSyncContracts.pushWebsiteSyncProductCreate,
        { settingsUrl, syncedAt: now.toISOString(), product },
      );
    } catch (e) {
      counts.failed++;
      await markRow(
        "failed",
        e instanceof Error ? e.message : "website ကို ဆက်သွယ်လို့ မရပါ",
      );
      continue;
    }
    if (!push.configured) {
      // No env/URL: the privileged push made NO network call.
      counts.failed++;
      await markRow("failed", websiteSyncNotConfiguredMessage(push.missing));
      continue;
    }
    type WebsiteProductCreateResponse = {
      ok?: unknown;
      created?: unknown;
      updated?: unknown;
      skipped?: unknown;
      errors?: unknown;
    };
    let parsed: WebsiteProductCreateResponse | null = null;
    try {
      parsed = JSON.parse(push.body) as WebsiteProductCreateResponse;
    } catch {
      parsed = null;
    }
    if (push.status < 200 || push.status >= 300 || parsed?.ok !== true) {
      counts.failed++;
      await markRow(
        "failed",
        push.status === 0
          ? push.body || "website ကို ဆက်သွယ်လို့ မရပါ"
          : `HTTP ${push.status}: ${push.body.slice(0, 500)}`,
      );
      continue;
    }
    // created/updated/skipped may come back as counts or SKU lists —
    // accept either shape.
    const countOf = (v: unknown): number =>
      Array.isArray(v) ? v.length : typeof v === "number" ? v : 0;
    const created = countOf(parsed?.created);
    const updated = countOf(parsed?.updated);
    const skipped = countOf(parsed?.skipped);
    const hasErrors = Array.isArray(parsed?.errors) && parsed.errors.length > 0;
    if (hasErrors && created + updated + skipped === 0) {
      counts.failed++;
      await markRow("failed", push.body.slice(0, 500));
      continue;
    }
    sent++;
    if (created > 0) {
      counts.created++;
      await markRow("created", push.body);
    } else if (updated > 0) {
      counts.updated++;
      await markRow("updated", push.body);
    } else {
      counts.skipped++;
      await markRow("skipped", push.body);
    }
  }
  if (counts.failed > 0) scheduleWebsiteSyncRetry(ctx);
  if (rows.length > batch.length && sent > 0) websiteSyncFlushAgain = true;
  return counts;
}

async function flushWebsiteSyncOnce(
  ctx: Ctx,
): Promise<WebsiteSyncFlushResult> {
  const empty: WebsiteSyncFlushResult = {
    enabled: true,
    attempted: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
  };
  if (!(await isWebsiteSyncEnabled(ctx)))
    return { ...empty, enabled: false };
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.websiteSyncOutbox)
    .where(inArray(schema.websiteSyncOutbox.status, ["pending", "failed"]))
    .orderBy(asc(schema.websiteSyncOutbox.id))
    .limit(500);
  if (rows.length === 0) return empty;

  const now = new Date();
  const settingsMap = await loadSettingsMap(ctx);
  const settingsUrl = (settingsMap.get("website_sync_url") ?? "").trim();

  // Product auto-create payloads first (a new item must exist on the
  // website before its per-SKU price/stock item is applied), then
  // the existing per-SKU batch, unchanged.
  const productCounts = await flushWebsiteProductSync(
    ctx,
    rows.filter((r) => r.kind === "product"),
    settingsUrl,
    now,
  );
  const skuRows = rows.filter((r) => r.kind !== "product");
  const totals: WebsiteSyncFlushResult = {
    ...empty,
    attempted: productCounts.attempted,
    created: productCounts.created,
    updated: productCounts.updated,
    skipped: productCounts.skipped,
    failed: productCounts.failed,
  };
  if (skuRows.length === 0) return totals;

  const markFailed = async (message: string): Promise<void> => {
    for (const row of skuRows) {
      await db
        .update(schema.websiteSyncOutbox)
        .set({
          status: "failed",
          attempts: row.attempts + 1,
          lastError: message,
          updatedAt: now,
        })
        .where(eq(schema.websiteSyncOutbox.id, row.id));
      await db.insert(schema.websiteSyncLog).values({
        kind: "sku",
        sku: row.sku,
        payload: row.payload,
        result: "failed",
        response: message,
        createdAt: now,
      });
    }
    scheduleWebsiteSyncRetry(ctx);
  };

  const items: WebsiteSyncItem[] = [];
  const seenSku = new Set<string>();
  for (const row of skuRows) {
    if (seenSku.has(row.sku)) continue;
    seenSku.add(row.sku);
    try {
      const parsedItem = JSON.parse(row.payload) as WebsiteSyncItem;
      items.push({
        sku: row.sku,
        price: parsedItem.price,
        in_stock: parsedItem.in_stock === true,
        paused: parsedItem.paused === true,
      });
    } catch {
      items.push({ sku: row.sku, price: 0, in_stock: false, paused: false });
    }
  }

  // The push runs in the privileged host function — it reads the
  // secret (and any env URL override) from the server env there.
  let push: {
    configured: boolean;
    missing: "" | "url" | "secret";
    urlFromEnv: boolean;
    status: number;
    body: string;
  };
  try {
    push = await ctx.executePrivileged(
      websiteSyncContracts.pushWebsiteSync,
      { settingsUrl, syncedAt: now.toISOString(), items },
    );
  } catch (e) {
    const message =
      e instanceof Error ? e.message : "website ကို ဆက်သွယ်လို့ မရပါ";
    await markFailed(message);
    return {
      ...totals,
      attempted: totals.attempted + skuRows.length,
      failed: totals.failed + skuRows.length,
    };
  }
  if (!push.configured) {
    await markFailed(websiteSyncNotConfiguredMessage(push.missing));
    return {
      ...totals,
      attempted: totals.attempted + skuRows.length,
      failed: totals.failed + skuRows.length,
    };
  }
  const responseText = push.body;
  type WebsiteSyncResponse = {
    ok?: unknown;
    updated?: unknown;
    skipped?: unknown;
    errors?: unknown;
  };
  let parsed: WebsiteSyncResponse | null = null;
  try {
    parsed = JSON.parse(responseText) as WebsiteSyncResponse;
  } catch {
    parsed = null;
  }
  if (push.status < 200 || push.status >= 300 || parsed?.ok !== true) {
    const message =
      push.status === 0
        ? responseText || "website ကို ဆက်သွယ်လို့ မရပါ"
        : `HTTP ${push.status}: ${responseText.slice(0, 500)}`;
    await markFailed(message);
    return {
      ...totals,
      attempted: totals.attempted + skuRows.length,
      failed: totals.failed + skuRows.length,
    };
  }

  const skuList = (v: unknown): Set<string> =>
    new Set(
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === "string")
        : [],
    );
  const updatedSkus = skuList(parsed?.updated);
  const skippedSkus = skuList(parsed?.skipped);
  const errorBySku = new Map<string, string>();
  if (Array.isArray(parsed?.errors)) {
    for (const err of parsed.errors) {
      if (err && typeof err === "object" && "sku" in err) {
        const sku = (err as { sku?: unknown }).sku;
        if (typeof sku === "string")
          errorBySku.set(sku, JSON.stringify(err).slice(0, 500));
      }
    }
  }
  const logResponse = responseText.slice(0, 2000);
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of skuRows) {
    let result: "updated" | "skipped" | "failed";
    let lastError = "";
    if (updatedSkus.has(row.sku)) {
      result = "updated";
      updated++;
    } else if (skippedSkus.has(row.sku)) {
      // Delivered; the website simply has no such product. Logged as
      // skipped and marked sent so it is not retried forever — a
      // later change or manual Sync-now re-queues it.
      result = "skipped";
      skipped++;
    } else {
      result = "failed";
      failed++;
      lastError =
        errorBySku.get(row.sku) ??
        "website response မှာ ဒီ SKU အဖြေ မပါပါ";
    }
    await db
      .update(schema.websiteSyncOutbox)
      .set({
        status: result === "failed" ? "failed" : "sent",
        attempts: row.attempts + 1,
        lastError,
        updatedAt: now,
      })
      .where(eq(schema.websiteSyncOutbox.id, row.id));
    await db.insert(schema.websiteSyncLog).values({
      kind: "sku",
      sku: row.sku,
      payload: row.payload,
      result,
      response: logResponse,
      createdAt: now,
    });
  }
  if (failed > 0) scheduleWebsiteSyncRetry(ctx);
  return {
    ...totals,
    attempted: totals.attempted + skuRows.length,
    updated: totals.updated + updated,
    skipped: totals.skipped + skipped,
    failed: totals.failed + failed,
  };
}

/** Send everything waiting in the outbox (product auto-create
 * payloads first, then one per-SKU POST). Concurrent callers share
 * the in-flight flush; anything queued mid-flush is picked up by a
 * follow-up pass. */
async function flushWebsiteSync(
  ctx: Ctx,
): Promise<WebsiteSyncFlushResult> {
  if (websiteSyncFlushInFlight) {
    websiteSyncFlushAgain = true;
    return websiteSyncFlushInFlight;
  }
  const run = (async (): Promise<WebsiteSyncFlushResult> => {
    let total: WebsiteSyncFlushResult = {
      enabled: true,
      attempted: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
    };
    do {
      websiteSyncFlushAgain = false;
      const r = await flushWebsiteSyncOnce(ctx);
      total = {
        enabled: r.enabled,
        attempted: total.attempted + r.attempted,
        created: total.created + r.created,
        updated: total.updated + r.updated,
        skipped: total.skipped + r.skipped,
        failed: total.failed + r.failed,
      };
    } while (websiteSyncFlushAgain);
    return total;
  })();
  websiteSyncFlushInFlight = run;
  try {
    return await run;
  } finally {
    if (websiteSyncFlushInFlight === run) websiteSyncFlushInFlight = null;
  }
}

/** Trigger entry point used by POS mutations: queue the affected
 * options and kick an immediate send attempt WITHOUT blocking the
 * POS action on the network (fire-and-forget) and without ever
 * failing it — a sync problem is recorded in the outbox/log, the
 * sale/purchase/save stands. Switch OFF = nothing queued, no HTTP. */
async function queueWebsiteSync(
  ctx: Ctx,
  optionIds: number[],
): Promise<void> {
  try {
    await enqueueWebsiteSync(ctx, optionIds);
    void flushWebsiteSync(ctx).catch(() => {});
  } catch {
    // Sync must never break the POS action that triggered it.
  }
}

/** Same trigger for a product save: queue the auto-create payload
 * for each affected product AND the per-SKU price/stock items for
 * its options, both before the flush starts (so the create payload
 * is in the outbox ahead of its SKU items). photoBase64 is only
 * passed by setProductImage, where the photo bytes are in hand.
 * Switch OFF = nothing queued, no HTTP. */
async function queueWebsiteSyncForProducts(
  ctx: Ctx,
  productIds: number[],
  optionIds: number[],
  photoBase64?: string | null,
): Promise<void> {
  try {
    await enqueueWebsiteProductSync(ctx, productIds, photoBase64);
    await enqueueWebsiteSync(ctx, optionIds);
    void flushWebsiteSync(ctx).catch(() => {});
  } catch {
    // Sync must never break the POS action that triggered it.
  }
}

/** Same, for a stock transfer: queue its lines when either end is
 * Retail (receive into Retail / send out of Retail / reversal). The
 * payload is built from current Retail stock, so it is correct
 * whatever transition just happened. */
async function queueWebsiteSyncForTransfer(
  ctx: Ctx,
  transferId: number,
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const [t] = await db
      .select()
      .from(schema.stockTransfers)
      .where(eq(schema.stockTransfers.id, transferId))
      .limit(1);
    if (!t || (t.fromLocation !== "retail" && t.toLocation !== "retail"))
      return;
    const items = await db
      .select({ optionId: schema.stockTransferItems.optionId })
      .from(schema.stockTransferItems)
      .where(eq(schema.stockTransferItems.transferId, transferId));
    await queueWebsiteSync(
      ctx,
      items.map((i) => i.optionId),
    );
  } catch {
    // Sync must never break the POS action that triggered it.
  }
}

/** Shipping Details dropdown (Pyae, 2026-12-09): the delivery-method
 * list staff pick from on the Sell screen — COLLECTION (ဆိုင်လာယူ,
 * the default) / ROYAL / KKL / SAFE / AWAY (နယ် customer) / DEF
 * (default = ရန်ကုန်မြို့တွင်း အထုတ်) — editable in Settings, stored
 * as a JSON array in app_settings. "Other" free text is a client-side
 * choice on top of this list, never a list entry. */
const DEFAULT_SHIPPING_METHODS = [
  "COLLECTION",
  "ROYAL",
  "KKL",
  "SAFE",
  "AWAY",
  "DEF",
];

function stringListFrom(
  map: Map<string, string>,
  key: string,
  defaults: string[],
): string[] {
  const raw = map.get(key);
  if (!raw) return [...defaults];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const list = parsed
        .filter((m): m is string => typeof m === "string")
        .map((m) => m.trim())
        .filter(Boolean);
      if (list.length > 0) return list;
    }
  } catch {
    // Corrupt value — fall through to the defaults.
  }
  return [...defaults];
}

function shippingMethodsFrom(map: Map<string, string>): string[] {
  return stringListFrom(map, "shipping_methods", DEFAULT_SHIPPING_METHODS);
}

/** Voucher Source (Pyae, 2026-12-09): WHERE the order came from —
 * channel counter (ကောင်တာ, the default) / website / messenger, and
 * for Messenger the Page it came through. Staff used to write the
 * Page in a note on every Messenger voucher; the picker replaces
 * that typing (consistent spelling, filterable), and when the
 * website / Messenger bot connection comes it fills the same two
 * fields automatically. The Page list is editable in Settings,
 * stored as a JSON array in app_settings; each voucher snapshots
 * the chosen text. Legacy vouchers keep channel "" (shown "—"). */
const DEFAULT_MESSENGER_PAGES = [
  "BeBreeze",
  "P.Calm",
  "ANUA",
  "Kundal",
  "Beauty & Me",
];

function messengerPagesFrom(map: Map<string, string>): string[] {
  return stringListFrom(map, "messenger_pages", DEFAULT_MESSENGER_PAGES);
}

/** Payment Methods registry (Pyae, 2026-12-10): the methods staff pick
 * from wherever money is recorded — Sell screen, Add payment (sale +
 * purchase), supplier Pay Due, Expense. Stored as a JSON array in
 * app_settings; each entry keeps a stable CODE (what payment rows
 * store) plus the display label Admin can rename, and a hidden flag
 * (ဖျောက်ထားတယ် — out of every picker, old records still show the
 * label). The five built-ins can be renamed / hidden but never
 * removed, so history always resolves. "credit" (အကြွေး) is NOT a
 * registry entry — it is the Sell screen's own choice. */
type PaymentMethodEntry = { code: string; label: string; hidden: boolean };
const BUILTIN_PAYMENT_METHODS: PaymentMethodEntry[] = [
  { code: "cash", label: "ငွေသား (Cash)", hidden: false },
  { code: "kbzpay", label: "KBZPay", hidden: false },
  { code: "cbpay", label: "CB Pay", hidden: false },
  { code: "ayapay", label: "AYA Pay", hidden: false },
  { code: "bank", label: "Bank Transfer", hidden: false },
];

function paymentMethodsFrom(map: Map<string, string>): PaymentMethodEntry[] {
  const raw = map.get("payment_methods");
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const list: PaymentMethodEntry[] = [];
        const seen = new Set<string>();
        for (const item of parsed) {
          if (typeof item !== "object" || item === null) continue;
          const e = item as Record<string, unknown>;
          const code = typeof e.code === "string" ? e.code.trim() : "";
          const label = typeof e.label === "string" ? e.label.trim() : "";
          if (!code || !label || seen.has(code)) continue;
          seen.add(code);
          list.push({ code, label, hidden: e.hidden === true });
        }
        // Built-ins always resolve, even if a stored list lost one.
        for (const b of BUILTIN_PAYMENT_METHODS)
          if (!seen.has(b.code)) list.push({ ...b });
        if (list.length > 0) return list;
      }
    } catch {
      // Corrupt value — fall through to the built-ins.
    }
  }
  return BUILTIN_PAYMENT_METHODS.map((b) => ({ ...b }));
}

async function loadPaymentMethods(ctx: Ctx): Promise<PaymentMethodEntry[]> {
  return paymentMethodsFrom(await loadSettingsMap(ctx));
}

/** Write gate: the code must exist in the Payment Methods registry.
 * A HIDDEN method is still accepted here — editing an old payment
 * that used it must not force a change; hiding only removes it from
 * the pickers. */
async function requirePaymentMethod(ctx: Ctx, code: string): Promise<void> {
  const methods = await loadPaymentMethods(ctx);
  if (!methods.some((m) => m.code === code))
    throw new Error(
      `Payment method "${code}" မရှိပါ — Settings → Payment Methods မှာ အရင် ထည့်ပါ`,
    );
}

/** Stores a payment screenshot blob and returns its key (null when no
 * image was sent). Same JPEG/PNG rule as the Expense photo. */
async function storePaymentImage(
  ctx: Ctx,
  kind: "purchase" | "sale" | "supplier" | "transfer-sheet" | "transfer-goods",
  image: { dataBase64: string; mimeType: string } | undefined,
): Promise<string | null> {
  if (!image) return null;
  if (image.mimeType !== "image/jpeg" && image.mimeType !== "image/png")
    throw new Error("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
  const binary = atob(image.dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const ext = image.mimeType === "image/png" ? "png" : "jpg";
  const key = `payment-images/${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await ctx.blobs.put(key, bytes, { contentType: image.mimeType });
  return key;
}

async function paymentImageUrl(
  ctx: Ctx,
  key: string | null,
): Promise<string | null> {
  if (!key) return null;
  try {
    return await ctx.blobs.getUrl(key);
  } catch {
    return null;
  }
}

// ---------- Banking AI payment verification (Pyae, 2026-12-12) ----------
//
// Account records a Due voucher's Banking payment with two evidence
// photos — customer transfer screenshot + bank statement line — and
// AI cross-checks them (preview: green match / red mismatch / red
// duplicate). Extraction is Claude vision (privileged handler, same
// ANTHROPIC_API_KEY / model fallback as the HRM attendance read);
// the verdict is deterministic (aiPayment.ts). AI NEVER marks Paid:
// Account presses save, may proceed past red, and that override is
// stamped on the payment. Cash payments are untouched (cash-book
// check comes later). Gates before any API call: verified login +
// sell.payment + payments.ai_check + Settings on/off toggle + key.

const AI_PAYMENT_ENABLED_KEY = "ai_payment_check_enabled";
const AI_PAYMENT_RECEIVERS_KEY = "ai_payment_receiver_names";
const AI_PAYMENT_LOG_KEY = "ai_payment_check_log";
/** Shop receiver names the screenshot's receiver must match —
 * Settings-editable list, no account numbers anywhere. */
const DEFAULT_RECEIVER_NAMES = ["Htet Htet Aung", "Pyae Phyo Win"];

/** Settings state: toggle absent = ON (inert without the API key,
 * like the HRM AI read); receiver list absent/corrupt = defaults. */
async function loadAiPaymentSettings(
  ctx: Ctx,
): Promise<{ enabled: boolean; receiverNames: string[] }> {
  const enabled =
    (await loadAppSetting(ctx, AI_PAYMENT_ENABLED_KEY)) !== "off";
  let receiverNames = [...DEFAULT_RECEIVER_NAMES];
  const raw = await loadAppSetting(ctx, AI_PAYMENT_RECEIVERS_KEY);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const list = parsed
          .filter((x): x is string => typeof x === "string")
          .map((x) => x.trim())
          .filter(Boolean);
        if (list.length > 0) receiverNames = list;
      }
    } catch {
      // Corrupt value — defaults stand.
    }
  }
  return { enabled, receiverNames };
}

/** SHA-256 hex of an image's actual bytes (duplicate detection:
 * the same screenshot file reused on another voucher). The client
 * sends the same hash of the original file with the check request
 * so the check-time lookup matches what saves stored. */
async function imageBytesHash(image: {
  dataBase64: string;
  mimeType: string;
}): Promise<string> {
  const clean = image.dataBase64.replace(/^data:[^;,]*;base64,/i, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Duplicate-evidence lookup: any OTHER sale payment already
 * carrying this screenshot hash / statement hash / extracted
 * fingerprint. Returns Burmese messages naming the previous
 * voucher + payment date (the red duplicate state). */
async function findPaymentDuplicates(
  ctx: Ctx,
  args: {
    screenshotHash: string;
    statementHash: string;
    fingerprint: string;
    statementFingerprint: string;
    excludePaymentId?: number;
  },
): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const sp = schema.salePayments;
  const conds = [
    args.screenshotHash
      ? eq(sp.aiScreenshotHash, args.screenshotHash)
      : null,
    args.statementHash ? eq(sp.aiStatementHash, args.statementHash) : null,
    args.fingerprint ? eq(sp.aiFingerprint, args.fingerprint) : null,
    args.statementFingerprint
      ? eq(sp.aiStatementFingerprint, args.statementFingerprint)
      : null,
  ].filter((c) => c !== null);
  if (conds.length === 0) return [];
  const rows = await db
    .select({
      id: sp.id,
      paidAt: sp.paidAt,
      aiScreenshotHash: sp.aiScreenshotHash,
      aiStatementHash: sp.aiStatementHash,
      aiFingerprint: sp.aiFingerprint,
      aiStatementFingerprint: sp.aiStatementFingerprint,
      voucherNo: schema.sales.voucherNo,
    })
    .from(sp)
    .innerJoin(schema.sales, eq(sp.saleId, schema.sales.id))
    .where(or(...conds))
    .orderBy(desc(sp.id))
    .limit(10);
  const messages: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (args.excludePaymentId && r.id === args.excludePaymentId) continue;
    const date = r.paidAt.toISOString().slice(0, 10);
    const kinds: [boolean, string][] = [
      [
        !!args.screenshotHash && r.aiScreenshotHash === args.screenshotHash,
        `ဒီ screenshot ပုံကို ${r.voucherNo} ဘောင်ချာမှာ သုံးပြီးသားပါ (${date}) — screenshot အဟောင်း ပြန်သုံးတာ ဖြစ်နိုင်ပါတယ်`,
      ],
      [
        !!args.fingerprint && r.aiFingerprint === args.fingerprint,
        `ဒီ လွှဲငွေ (ပမာဏ/ရက်စွဲ/လွှဲသူ တူ) က ${r.voucherNo} ဘောင်ချာမှာ မှတ်ပြီးသားပါ (${date})`,
      ],
      [
        !!args.statementHash && r.aiStatementHash === args.statementHash,
        `ဒီ bank statement ပုံကို ${r.voucherNo} ဘောင်ချာမှာ သုံးပြီးသားပါ (${date})`,
      ],
      [
        !!args.statementFingerprint &&
          r.aiStatementFingerprint === args.statementFingerprint,
        `ဒီ bank statement စာကြောင်း (ပမာဏ/ရက်စွဲ/reference တူ) က ${r.voucherNo} ဘောင်ချာမှာ သုံးပြီးသားပါ (${date})`,
      ],
    ];
    for (const [hit, message] of kinds) {
      if (!hit || seen.has(message)) continue;
      seen.add(message);
      messages.push(message);
    }
  }
  return messages;
}

type AiPaymentSaveRecord = {
  aiCheckStatus: string;
  aiCheckResult: string;
  aiOverrideBy: string;
  aiScreenshotHash: string;
  aiStatementHash: string;
  aiFingerprint: string;
  aiStatementFingerprint: string;
};

/** The AI-check columns for one sale payment save. Hashes are
 * computed here from the actual image bytes (never trusted from
 * the client); the verdict is recomputed from the extracted
 * fields + a fresh duplicate lookup, so a stale or forged client
 * verdict cannot store a green record. Saving past a red verdict
 * stamps the login as the override, flagged or not. Cash (or no
 * check sent) stores no verdict — hashes still land so a later
 * reuse of the same screenshot is caught. */
async function aiPaymentRecordForSave(
  ctx: Ctx,
  args: {
    amount: number;
    method: string;
    image?: { dataBase64: string; mimeType: string };
    statementImage?: { dataBase64: string; mimeType: string };
    existingScreenshotHash?: string;
    existingStatementHash?: string;
    aiCheck?: z.infer<typeof aiPaymentCheckPayload>;
    loginName: string;
    excludePaymentId?: number;
  },
): Promise<AiPaymentSaveRecord> {
  const aiScreenshotHash = args.image
    ? await imageBytesHash(args.image)
    : (args.existingScreenshotHash ?? "");
  const aiStatementHash = args.statementImage
    ? await imageBytesHash(args.statementImage)
    : (args.existingStatementHash ?? "");
  const empty: AiPaymentSaveRecord = {
    aiCheckStatus: "",
    aiCheckResult: "",
    aiOverrideBy: "",
    aiScreenshotHash,
    aiStatementHash,
    aiFingerprint: "",
    aiStatementFingerprint: "",
  };
  if (!args.aiCheck || args.method === "cash") return empty;
  const extracted = args.aiCheck.extracted;
  const aiFingerprint = screenshotFingerprint(extracted.screenshot);
  const aiStatementFingerprint = statementFingerprint(extracted.statement);
  const duplicates = await findPaymentDuplicates(ctx, {
    screenshotHash: aiScreenshotHash,
    statementHash: aiStatementHash,
    fingerprint: aiFingerprint,
    statementFingerprint: aiStatementFingerprint,
    excludePaymentId: args.excludePaymentId,
  });
  const { receiverNames } = await loadAiPaymentSettings(ctx);
  const { verdict, problems } = comparePaymentCheck({
    extracted,
    paymentAmount: args.amount,
    receiverNames,
    duplicates,
  });
  return {
    aiCheckStatus: verdict,
    aiCheckResult: JSON.stringify({
      extracted,
      problems,
      model: args.aiCheck.model,
      checkedBy: args.loginName,
      checkedAt: new Date().toISOString(),
    }),
    aiOverrideBy: verdict !== "match" ? args.loginName : "",
    aiScreenshotHash,
    aiStatementHash,
    aiFingerprint,
    aiStatementFingerprint,
  };
}

/** Parse a stored ai_check_result JSON for paymentOut; null when
 * absent/corrupt (history then shows the verdict chip only). */
function parseStoredAiCheck(raw: string): z.infer<
  typeof paymentOut
>["aiCheck"] {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const extracted = aiPaymentExtracted.safeParse(v.extracted);
    if (!extracted.success) return null;
    const problems = Array.isArray(v.problems)
      ? v.problems
          .filter(
            (x): x is { code: string; message: string } =>
              typeof x === "object" &&
              x !== null &&
              typeof (x as { code?: unknown }).code === "string" &&
              typeof (x as { message?: unknown }).message === "string",
          )
          .map((x) => ({ code: x.code, message: x.message }))
      : [];
    return {
      extracted: extracted.data,
      problems,
      model: typeof v.model === "string" ? v.model : "",
      checkedBy: typeof v.checkedBy === "string" ? v.checkedBy : "",
      checkedAt: typeof v.checkedAt === "string" ? v.checkedAt : "",
    };
  } catch {
    return null;
  }
}

/** Append one AI payment-check attempt to the log (who / when /
 * voucher / outcome — never the images or key). Best-effort. */
async function logAiPaymentAttempt(
  ctx: Ctx,
  entry: { by: string; saleId: number; outcome: string },
): Promise<void> {
  const at = new Date().toISOString();
  console.log(
    `[ai-payment] ${at} by=${entry.by} sale=${entry.saleId} outcome=${entry.outcome}`,
  );
  try {
    const raw = await loadAppSetting(ctx, AI_PAYMENT_LOG_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    const list = Array.isArray(parsed) ? parsed : [];
    list.push({ at, ...entry });
    await saveAppSetting(
      ctx,
      AI_PAYMENT_LOG_KEY,
      JSON.stringify(list.slice(-100)),
    );
  } catch {
    // Console line above is the fallback record.
  }
}

/** Normalize a voucher's Source: the Page only exists on Messenger
 * vouchers (and is required there — a Messenger voucher with no Page
 * is exactly the note-typing problem this field replaces); every
 * other channel clears it. Channel "" = legacy voucher, kept as-is. */
function normalizeSource(
  channel: string,
  page: string,
): { sourceChannel: "" | "counter" | "website" | "messenger"; sourcePage: string } {
  if (channel === "messenger") {
    const sourcePage = page.trim();
    if (!sourcePage)
      throw new Error("Source — Messenger ရွေးထားရင် Page ရွေးပေးပါ");
    return { sourceChannel: "messenger", sourcePage };
  }
  if (channel === "counter" || channel === "website")
    return { sourceChannel: channel, sourcePage: "" };
  return { sourceChannel: "", sourcePage: "" };
}

/** Normalize a voucher's Shipping Details + fee: blank means the
 * COLLECTION default, and COLLECTION (ဆိုင်လာယူ) never carries a fee.
 * The fee is NEVER added to the voucher total — paid on delivery. */
function normalizeShipping(
  details: string,
  fee: number,
): { shippingDetails: string; shippingFee: number } {
  const shippingDetails = details.trim() || "COLLECTION";
  const shippingFee =
    shippingDetails.toLowerCase() === "collection" ? 0 : Math.max(0, fee);
  return { shippingDetails, shippingFee };
}

// ---------- Website orders Phase 3: website → POS order queue ----------
//
// Contract (agreed with the website side, 2026-12-11 — built now,
// switched on in January):
//   GET  {WEBSITE_BASE}/api/pos-sync/orders?since=<ISO watermark>
//        Header: X-POS-Sync-Secret
//        → { ok, orders: [{ order_no, created_at, status,
//            customer: {name, phone, address},
//            items: [{sku, name, option, qty, unit_price, discount}],
//            subtotal, discount_total, total, delivery_fee,
//            payment_method, payment_screenshot_url, note }] }
//   POST {WEBSITE_BASE}/api/pos-sync/orders/status
//        Header: X-POS-Sync-Secret, body {order_no, status}
//        status: confirmed | delivering | delivered | cancelled → {ok}
//
// Flow (Pyae's decisions from the preview): a website order lands in
// the POS queue (website_orders) and staff are alerted (nav badge +
// Telegram); NOTHING is sold and NO stock moves until staff check
// the payment screenshot and confirm — confirming cuts the voucher
// at the website's own prices/discounts (never recomputed), deducts
// Retail stock FIFO, and pushes status confirmed back. Cancelling
// pushes cancelled so the website auto-cancels there too. Delivery
// flips on the voucher (delivering / delivered) push the same way.
//
// GATE RULE (the master switch, same as Phase 2): when
// website_sync_enabled is OFF, poll is a no-op — no network call, no
// queue rows, no Telegram. When the URL/secret config is missing the
// privileged host returns configured:false and again no network call
// is made. Confirming/cancelling an ALREADY-queued order still works
// locally with the switch OFF (the shop keeps running); only the
// status push back to the website waits, recorded in
// status_push_pending and retried on the next poll after switch-ON.
//
// The HTTP calls themselves run in the privileged host
// (server/src/privileged.ts) — the only place the sync secret and
// the Telegram token are read. The existing Phase 2 product sync
// above is untouched by this section.

const WEBSITE_ORDERS_WATERMARK_KEY = "website_orders_watermark";

type WebsiteOrderRow = typeof schema.websiteOrders.$inferSelect;

type WebsiteOrderItem = {
  sku: string;
  name: string;
  option: string;
  qty: number;
  unit_price: number;
  discount: number;
};

const websiteOrderItemPayload = z.object({
  sku: z.string().trim().max(100).default(""),
  name: z.string().trim().max(300).default(""),
  option: z.string().trim().max(200).default(""),
  qty: z.number().positive().max(100000),
  unit_price: z.number().min(0).max(100000000),
  discount: z.number().min(0).max(100000000).default(0),
});

/** One website order exactly as the contract sends it. Also the
 * request shape of importWebsiteOrders (manual / sample ingest), so
 * the manual path and the poll path ingest identical data. */
const websiteOrderPayload = z.object({
  order_no: z.string().trim().min(1).max(100),
  created_at: z.string().max(64).default(""),
  status: z.string().trim().max(50).default(""),
  customer: z
    .object({
      name: z.string().trim().max(200).default(""),
      phone: z.string().trim().max(50).default(""),
      address: z.string().trim().max(1000).default(""),
    })
    .default({ name: "", phone: "", address: "" }),
  items: z.array(websiteOrderItemPayload).min(1).max(200),
  subtotal: z.number().min(0).max(1000000000).default(0),
  discount_total: z.number().min(0).max(1000000000).default(0),
  total: z.number().min(0).max(1000000000).default(0),
  delivery_fee: z.number().min(0).max(100000000).default(0),
  payment_method: z.string().trim().max(100).default(""),
  payment_screenshot_url: z.string().trim().max(2000).default(""),
  note: z.string().trim().max(1000).default(""),
});

type WebsiteOrderIngest = {
  orderNo: string;
  websiteStatus: string;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  items: WebsiteOrderItem[];
  subtotal: number;
  discountTotal: number;
  total: number;
  deliveryFee: number;
  paymentMethod: string;
  paymentScreenshotUrl: string;
  note: string;
  createdAt: Date;
};

/** Validate + normalize one raw contract order. Returns null for a
 * malformed order and for one the website already cancelled — a
 * cancelled order never enters the staff queue. Money is rounded to
 * whole Ks; the phone is normalized to the 09... identity format. */
function parseWebsiteOrder(raw: unknown): WebsiteOrderIngest | null {
  const parsed = websiteOrderPayload.safeParse(raw);
  if (!parsed.success) return null;
  const o = parsed.data;
  const statusNorm = o.status.toLowerCase();
  if (
    statusNorm === "cancelled" ||
    statusNorm === "canceled" ||
    statusNorm === "refunded"
  )
    return null;
  const items: WebsiteOrderItem[] = o.items
    .map((it) => ({
      sku: it.sku.trim(),
      name: it.name.trim(),
      option: it.option.trim(),
      qty: Math.round(it.qty),
      unit_price: Math.round(it.unit_price),
      discount: Math.round(it.discount),
    }))
    .filter((it) => it.qty > 0);
  if (items.length === 0) return null;
  const itemsSubtotal = items.reduce(
    (s, it) => s + it.qty * it.unit_price,
    0,
  );
  const subtotal = Math.round(o.subtotal) || itemsSubtotal;
  const discountTotal = Math.round(o.discount_total);
  const total =
    Math.round(o.total) ||
    Math.max(
      0,
      items.reduce(
        (s, it) => s + it.qty * it.unit_price - it.discount,
        0,
      ) - discountTotal,
    );
  const created = o.created_at ? new Date(o.created_at) : new Date();
  return {
    orderNo: o.order_no.trim(),
    websiteStatus: o.status.trim(),
    customerName: o.customer.name.trim(),
    customerPhone: normalizePhone(o.customer.phone),
    customerAddress: o.customer.address.trim(),
    items,
    subtotal,
    discountTotal,
    total,
    deliveryFee: Math.round(o.delivery_fee),
    paymentMethod: o.payment_method.trim(),
    paymentScreenshotUrl: o.payment_screenshot_url.trim(),
    note: o.note.trim(),
    createdAt: Number.isNaN(created.getTime()) ? new Date() : created,
  };
}

function parseWebsiteOrderItems(itemsJson: string): WebsiteOrderItem[] {
  try {
    const parsed = JSON.parse(itemsJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: WebsiteOrderItem[] = [];
    for (const raw of parsed) {
      const it = websiteOrderItemPayload.safeParse(raw);
      if (it.success)
        out.push({
          sku: it.data.sku,
          name: it.data.name,
          option: it.data.option,
          qty: Math.round(it.data.qty),
          unit_price: Math.round(it.data.unit_price),
          discount: Math.round(it.data.discount),
        });
    }
    return out;
  } catch {
    return [];
  }
}

async function pendingWebsiteOrderCount(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ c: sql<number>`count(*)` })
    .from(schema.websiteOrders)
    .where(eq(schema.websiteOrders.status, "pending"));
  return rows[0]?.c ?? 0;
}

/** Queue freshly fetched orders, deduped by order_no (the unique
 * key): an order already in the queue — pending, confirmed or
 * cancelled — is counted as a duplicate and never re-queued, so the
 * poll's overlapping watermark window is always safe. Callers gate
 * on the master switch BEFORE calling this. */
async function ingestWebsiteOrders(
  ctx: Ctx,
  rawOrders: unknown[],
  createdBy: string,
): Promise<{
  inserted: WebsiteOrderRow[];
  duplicates: number;
  skipped: number;
  maxCreatedAt: Date | null;
}> {
  const db = ctx.db<typeof schema>();
  const parsedOrders: WebsiteOrderIngest[] = [];
  let skipped = 0;
  let maxCreatedAt: Date | null = null;
  for (const raw of rawOrders) {
    // The watermark still advances past a skipped/cancelled order —
    // its created_at counts even though it never queues.
    if (typeof raw === "object" && raw !== null) {
      const ca = (raw as { created_at?: unknown }).created_at;
      if (typeof ca === "string" && ca) {
        const d = new Date(ca);
        if (
          !Number.isNaN(d.getTime()) &&
          (maxCreatedAt === null || d > maxCreatedAt)
        )
          maxCreatedAt = d;
      }
    }
    const parsed = parseWebsiteOrder(raw);
    if (!parsed) {
      skipped++;
      continue;
    }
    parsedOrders.push(parsed);
  }
  if (parsedOrders.length === 0)
    return { inserted: [], duplicates: 0, skipped, maxCreatedAt };
  const existing = await db
    .select({ orderNo: schema.websiteOrders.orderNo })
    .from(schema.websiteOrders)
    .where(
      inArray(
        schema.websiteOrders.orderNo,
        parsedOrders.map((o) => o.orderNo),
      ),
    );
  const known = new Set(existing.map((r) => r.orderNo));
  const inserted: WebsiteOrderRow[] = [];
  let duplicates = 0;
  const now = new Date();
  for (const o of parsedOrders) {
    if (known.has(o.orderNo)) {
      duplicates++;
      continue;
    }
    known.add(o.orderNo);
    try {
      const ins = await db
        .insert(schema.websiteOrders)
        .values({
          orderNo: o.orderNo,
          websiteStatus: o.websiteStatus,
          customerName: o.customerName,
          customerPhone: o.customerPhone,
          customerAddress: o.customerAddress,
          itemsJson: JSON.stringify(o.items),
          subtotal: o.subtotal,
          discountTotal: o.discountTotal,
          total: o.total,
          deliveryFee: o.deliveryFee,
          paymentMethod: o.paymentMethod,
          paymentScreenshotUrl: o.paymentScreenshotUrl,
          note: o.note,
          status: "pending",
          createdBy,
          createdAt: o.createdAt,
          receivedAt: now,
          updatedAt: now,
        })
        .returning();
      const row = ins[0];
      if (row) inserted.push(row);
    } catch {
      // Unique order_no raced another poll — that IS the dedupe.
      duplicates++;
    }
  }
  return { inserted, duplicates, skipped, maxCreatedAt };
}

/** Telegram alert for each newly queued order (Pyae's preview
 * decision: badge + Telegram). Env missing → skipped and logged,
 * never an error; a failed send is logged and counted, never thrown
 * into the poll. Message format is Pyae's, verbatim. */
async function notifyTelegramNewWebsiteOrders(
  ctx: Ctx,
  rows: WebsiteOrderRow[],
): Promise<{ sent: number; skipped: number; failed: number }> {
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of rows) {
    const itemQty = parseWebsiteOrderItems(row.itemsJson).reduce(
      (s, it) => s + it.qty,
      0,
    );
    const text = `[Website] order အသစ် ${row.orderNo} — ${row.customerName || row.customerPhone || "Customer"}, ${row.total.toLocaleString("en-US")} Ks, item ${itemQty} ခု`;
    try {
      const res = await ctx.executePrivileged(
        websiteSyncContracts.sendTelegramMessage,
        { text },
      );
      if (!res.configured) {
        skipped++;
      } else if (res.status >= 200 && res.status < 300) {
        sent++;
      } else {
        failed++;
        console.error(
          `[website-orders] Telegram ပို့တာ မအောင်မြင်ပါ (order ${row.orderNo}, HTTP ${res.status}): ${res.body.slice(0, 300)}`,
        );
      }
    } catch (e) {
      failed++;
      console.error(
        `[website-orders] Telegram ပို့တာ မအောင်မြင်ပါ (order ${row.orderNo}): ${e instanceof Error ? e.message : "unknown error"}`,
      );
    }
  }
  if (skipped > 0)
    console.log(
      `[website-orders] TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID env မရှိလို့ Telegram အသိပေးတာ ကျော်လိုက်ပါတယ် (order အသစ် ${skipped} ခု — queue ထဲတော့ ဝင်ပြီးသားပါ)`,
    );
  return { sent, skipped, failed };
}

type WebsiteOrderStatusPush =
  | "confirmed"
  | "delivering"
  | "delivered"
  | "cancelled";

/** Record the desired website status on the queue row, then push it
 * now when the master switch is ON. A switch-OFF / not-configured /
 * failed push stays in status_push_pending (with the error kept for
 * staff) and is retried on the next poll — the local confirm /
 * cancel / delivery flip itself never rolls back over the network. */
async function attemptWebsiteOrderStatusPush(
  ctx: Ctx,
  orderId: number,
  status: WebsiteOrderStatusPush,
): Promise<{ pushed: boolean; error: string }> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .update(schema.websiteOrders)
    .set({ statusPushPending: status, updatedAt: now })
    .where(eq(schema.websiteOrders.id, orderId));
  if (!(await isWebsiteSyncEnabled(ctx)))
    return {
      pushed: false,
      error: "Website ချိတ်ဆက်မှု switch ပိတ်ထားလို့ website ကို status မပို့ရသေးပါ — switch ဖွင့်ရင် auto ပြန်ပို့ပါမယ်",
    };
  const [row] = await db
    .select()
    .from(schema.websiteOrders)
    .where(eq(schema.websiteOrders.id, orderId))
    .limit(1);
  if (!row) return { pushed: false, error: "Website order မတွေ့ပါ" };
  const settingsUrl = settingValue(
    await loadSettingsMap(ctx),
    "website_sync_url",
  );
  let error = "";
  try {
    const res = await ctx.executePrivileged(
      websiteSyncContracts.pushWebsiteOrderStatus,
      { settingsUrl, orderNo: row.orderNo, status },
    );
    if (!res.configured) {
      error = websiteSyncNotConfiguredMessage(res.missing);
    } else if (res.status >= 200 && res.status < 300) {
      let ok = true;
      try {
        const body = JSON.parse(res.body) as { ok?: unknown };
        if (body.ok === false) ok = false;
      } catch {
        // A 2xx with a non-JSON body still counts as acknowledged.
      }
      if (ok) {
        await db
          .update(schema.websiteOrders)
          .set({ statusPushPending: "", statusPushError: "", updatedAt: new Date() })
          .where(eq(schema.websiteOrders.id, orderId));
        return { pushed: true, error: "" };
      }
      error = `website က status ကို လက်မခံပါ: ${res.body.slice(0, 300)}`;
    } else {
      error = `website ကို status ပို့တာ မအောင်မြင်ပါ (HTTP ${res.status}): ${res.body.slice(0, 300)}`;
    }
  } catch (e) {
    error = `website ကို status ပို့တာ မအောင်မြင်ပါ: ${e instanceof Error ? e.message : "unknown error"}`;
  }
  await db
    .update(schema.websiteOrders)
    .set({ statusPushError: error, updatedAt: new Date() })
    .where(eq(schema.websiteOrders.id, orderId));
  console.error(
    `[website-orders] status push failed (order ${row.orderNo} → ${status}): ${error}`,
  );
  return { pushed: false, error };
}

/** Retry every status push still waiting (called from the poll, so
 * a push that failed while the website was down lands by itself
 * once it is back). Switch must already be ON. */
async function retryPendingWebsiteOrderStatusPushes(
  ctx: Ctx,
): Promise<{ pushed: number; failed: number }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.websiteOrders)
    .where(sql`${schema.websiteOrders.statusPushPending} != ''`)
    .orderBy(asc(schema.websiteOrders.id))
    .limit(50);
  let pushed = 0;
  let failed = 0;
  for (const row of rows) {
    const status = row.statusPushPending as WebsiteOrderStatusPush;
    if (
      status !== "confirmed" &&
      status !== "delivering" &&
      status !== "delivered" &&
      status !== "cancelled"
    )
      continue;
    const res = await attemptWebsiteOrderStatusPush(ctx, row.id, status);
    if (res.pushed) pushed++;
    else failed++;
  }
  return { pushed, failed };
}

type WebsiteOrdersPollResult = {
  enabled: boolean;
  configured: boolean;
  missing: "" | "url" | "secret";
  fetched: number;
  inserted: number;
  duplicates: number;
  skipped: number;
  pendingCount: number;
  telegramSent: number;
  telegramSkipped: number;
  statusPushed: number;
  statusPushFailed: number;
  message: string;
};

/** One poll pass: fetch orders since the watermark, queue the new
 * ones (deduped), Telegram-alert them, retry waiting status pushes,
 * advance the watermark. Master switch OFF = complete no-op (the
 * privileged host is never even called, so no network traffic of
 * any kind). The watermark overlaps by 5 minutes on every fetch —
 * dedupe by order_no makes the overlap harmless and a boundary
 * order can never be missed. */
async function pollWebsiteOrdersCore(
  ctx: Ctx,
): Promise<WebsiteOrdersPollResult> {
  const base: WebsiteOrdersPollResult = {
    enabled: false,
    configured: false,
    missing: "",
    fetched: 0,
    inserted: 0,
    duplicates: 0,
    skipped: 0,
    pendingCount: await pendingWebsiteOrderCount(ctx),
    telegramSent: 0,
    telegramSkipped: 0,
    statusPushed: 0,
    statusPushFailed: 0,
    message: "",
  };
  if (!(await isWebsiteSyncEnabled(ctx))) {
    return {
      ...base,
      message:
        "Website ချိတ်ဆက်မှု switch ပိတ်ထားပါတယ် — website order poll မလုပ်ပါ (January ချိတ်မှ ဖွင့်ပါ)",
    };
  }
  base.enabled = true;
  const map = await loadSettingsMap(ctx);
  const settingsUrl = settingValue(map, "website_sync_url");
  const watermarkRaw = map.get(WEBSITE_ORDERS_WATERMARK_KEY) ?? "";
  const watermark = watermarkRaw ? new Date(watermarkRaw) : null;
  const watermarkValid =
    watermark !== null && !Number.isNaN(watermark.getTime())
      ? watermark
      : null;
  const now = new Date();
  // First poll ever (no watermark): look back 24h only, so flipping
  // the switch in January does not flood the queue with orders the
  // website already handled standalone. Enabling the switch also
  // stamps the watermark (updateWebsiteSync), so this is a fallback.
  const since = watermarkValid
    ? new Date(watermarkValid.getTime() - 5 * 60 * 1000)
    : new Date(now.getTime() - 24 * 60 * 60 * 1000);
  let fetchRes: {
    configured: boolean;
    missing: "" | "url" | "secret";
    urlFromEnv: boolean;
    status: number;
    body: string;
  };
  try {
    fetchRes = await ctx.executePrivileged(
      websiteSyncContracts.fetchWebsiteOrders,
      { settingsUrl, since: since.toISOString() },
    );
  } catch (e) {
    return {
      ...base,
      configured: true,
      message: `Website order ဆွဲတာ မအောင်မြင်ပါ: ${e instanceof Error ? e.message : "unknown error"}`,
    };
  }
  if (!fetchRes.configured) {
    return {
      ...base,
      configured: false,
      missing: fetchRes.missing,
      message: websiteSyncNotConfiguredMessage(fetchRes.missing),
    };
  }
  base.configured = true;
  if (fetchRes.status < 200 || fetchRes.status >= 300) {
    return {
      ...base,
      message: `Website order ဆွဲတာ မအောင်မြင်ပါ (HTTP ${fetchRes.status}): ${fetchRes.body.slice(0, 300)}`,
    };
  }
  let rawOrders: unknown[] = [];
  try {
    const body = JSON.parse(fetchRes.body) as {
      ok?: unknown;
      orders?: unknown;
    };
    if (body.ok === false || !Array.isArray(body.orders)) {
      return {
        ...base,
        message: `Website က order စာရင်း ပြန်မပေးပါ: ${fetchRes.body.slice(0, 300)}`,
      };
    }
    rawOrders = body.orders;
  } catch {
    return {
      ...base,
      message: "Website က ပြန်ပေးတဲ့ order စာရင်း ဖတ်လို့ မရပါ — ပြန်စမ်းပါ",
    };
  }
  base.fetched = rawOrders.length;
  const ingested = await ingestWebsiteOrders(ctx, rawOrders, "Website (poll)");
  base.inserted = ingested.inserted.length;
  base.duplicates = ingested.duplicates;
  base.skipped = ingested.skipped;
  // Advance the watermark past everything fetched; an empty fetch
  // advances to an hour ago so the window cannot grow forever while
  // still overlapping enough to never miss a just-placed order.
  const candidates = [
    watermarkValid?.getTime() ?? 0,
    ingested.maxCreatedAt?.getTime() ?? 0,
    rawOrders.length === 0 ? now.getTime() - 60 * 60 * 1000 : 0,
  ];
  const newWatermark = Math.max(...candidates);
  if (newWatermark > 0 && newWatermark !== watermarkValid?.getTime()) {
    await writeSettings(ctx, [
      {
        key: WEBSITE_ORDERS_WATERMARK_KEY,
        value: new Date(newWatermark).toISOString(),
      },
    ]);
  }
  if (ingested.inserted.length > 0) {
    const tg = await notifyTelegramNewWebsiteOrders(ctx, ingested.inserted);
    base.telegramSent = tg.sent;
    base.telegramSkipped = tg.skipped;
    ctx.invalidateQueries();
  }
  const retry = await retryPendingWebsiteOrderStatusPushes(ctx);
  base.statusPushed = retry.pushed;
  base.statusPushFailed = retry.failed;
  base.pendingCount = await pendingWebsiteOrderCount(ctx);
  base.message =
    base.inserted > 0
      ? `Website order အသစ် ${base.inserted} ခု queue ထဲ ဝင်လာပါတယ်`
      : "Website order အသစ် မရှိပါ";
  return base;
}

/** Production interval entry point (production/server.ts polls every
 * 2 minutes so Telegram alerts fire even with the POS closed). Not
 * an action — the production server imports this directly and hands
 * it a ctx whose declared privileged contracts include the Phase 3
 * ones. Same master-switch gate: OFF = no-op, no network. */
export async function pollWebsiteOrdersSystem(
  ctx: Ctx,
): Promise<WebsiteOrdersPollResult> {
  return pollWebsiteOrdersCore(ctx);
}

/** Map the website's free-text payment method onto a POS payment
 * method CODE (Settings registry). Known wallets map to their
 * built-in codes; an unknown method keeps its own slug so the money
 * is never misattributed (the label falls back to the code). */
async function mapWebsitePaymentMethod(
  ctx: Ctx,
  raw: string,
): Promise<string> {
  const norm = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!norm) return "cash";
  if (norm.includes("kbz")) return "kbzpay";
  if (norm.includes("cbpay") || norm === "cb") return "cbpay";
  if (norm.includes("aya")) return "ayapay";
  if (norm.includes("wave")) return "wavepay";
  if (norm.includes("uab")) return "uabpay";
  if (norm === "cod" || norm.includes("cash")) return "cash";
  if (norm.includes("bank") || norm.includes("transfer")) return "bank";
  const methods = await loadPaymentMethods(ctx);
  const byCode = methods.find(
    (m) => m.code.toLowerCase().replace(/[^a-z0-9]/g, "") === norm,
  );
  if (byCode) return byCode.code;
  const byLabel = methods.find(
    (m) => m.label.toLowerCase().replace(/[^a-z0-9]/g, "") === norm,
  );
  if (byLabel) return byLabel.code;
  return norm.slice(0, 60);
}

/** Fetch + cache an order's payment screenshot as an owned blob.
 * The website's screenshot endpoint is secret-gated, so the bytes
 * come through the privileged host (header attached there) and are
 * stored once; staff then view the cached copy like any POS photo.
 * Best-effort: returns the blob key, or null when there is no
 * screenshot, the master switch is OFF (no network call is made),
 * config is missing, or the fetch fails — viewing/confirming never
 * breaks over the screenshot fetch. */
async function ensureWebsiteOrderScreenshot(
  ctx: Ctx,
  row: WebsiteOrderRow,
): Promise<string | null> {
  if (row.paymentScreenshotBlobKey) return row.paymentScreenshotBlobKey;
  if (!row.paymentScreenshotUrl.trim()) return null;
  if (!(await isWebsiteSyncEnabled(ctx))) return null;
  try {
    const settingsUrl = settingValue(
      await loadSettingsMap(ctx),
      "website_sync_url",
    );
    const res = await ctx.executePrivileged(
      websiteSyncContracts.fetchWebsiteOrderScreenshot,
      {
        settingsUrl,
        orderNo: row.orderNo,
        screenshotUrl: row.paymentScreenshotUrl,
      },
    );
    if (!res.configured || res.status < 200 || res.status >= 300 || !res.dataBase64) {
      console.error(
        `[website-orders] screenshot fetch failed (order ${row.orderNo}, HTTP ${res.status}): ${res.body.slice(0, 300)}`,
      );
      return null;
    }
    const contentType = res.contentType.split(";")[0]?.trim() || "image/jpeg";
    if (!contentType.startsWith("image/")) {
      console.error(
        `[website-orders] screenshot fetch returned non-image (order ${row.orderNo}): ${contentType}`,
      );
      return null;
    }
    const bytes = b64ToBytes(res.dataBase64);
    const ext =
      contentType === "image/png"
        ? "png"
        : contentType === "image/webp"
          ? "webp"
          : "jpg";
    const key = `website-orders/${row.orderNo.replace(/[^A-Za-z0-9_-]/g, "_")}-screenshot.${ext}`;
    await ctx.blobs.put(key, bytes, { contentType });
    const db = ctx.db<typeof schema>();
    await db
      .update(schema.websiteOrders)
      .set({ paymentScreenshotBlobKey: key, updatedAt: new Date() })
      .where(eq(schema.websiteOrders.id, row.id));
    return key;
  } catch (e) {
    console.error(
      `[website-orders] screenshot fetch failed (order ${row.orderNo}): ${e instanceof Error ? e.message : "unknown error"}`,
    );
    return null;
  }
}

/** Confirm one queued website order: cut the sale voucher at the
 * website's own prices/discounts (never recomputed from POS prices),
 * deduct Retail stock FIFO (earliest expiry first, real batch costs
 * snapshotted — same engine rules as completeSale), find-or-create
 * the customer by normalized phone, and ALWAYS open the voucher
 * Due (Pyae, 2026-12-12) — even when the customer prepaid on the
 * website and a payment screenshot came with the order. A
 * screenshot is not proof the money arrived: one rule for every
 * voucher (counter, wholesale, website) — it opens Due, Account
 * verifies the money actually landed, then records Add Payment
 * and only then is it Paid. The method the customer picked on the
 * website is stored as the voucher's "Payment by" (mapped to the
 * registry code; COD maps to Cash) so Sell Details / the printed
 * voucher show "Payment by: … · Due" and Add Payment preselects
 * it; the customer's screenshot stays attached to the voucher
 * (via the confirmed website-order row) for Account to check in
 * Sell Details. The customer-facing website/app side is NOT
 * touched — a prepaid order still shows Paid there, and the
 * confirmed/delivering/delivered/cancelled status pushes are
 * unchanged. Source=Website and the
 * website order no. are stamped on the voucher; the activity log
 * carries the confirming login's name automatically.
 *
 * Admin fields at confirm (Pyae, 2026-12-11 — the fields staff used
 * to fix by re-editing the voucher): Channel is locked to Website
 * (stamped here, never sent by the client); Shipping Details MUST be
 * picked by staff (Settings registry list, or Other free text) —
 * no default, a blank pick refuses the confirm before anything is
 * written, so a delivery can never silently become COLLECTION; the
 * delivery fee arrives pre-filled from the website order and staff
 * may correct it (COLLECTION forces 0; the fee never joins the
 * total); Sell note / Staff note start blank (staff's own) and land
 * on the voucher in this one confirm, no voucher re-edit needed.
 * The customer's website note is copied verbatim into the voucher's
 * own customerNote field (Pyae, 2026-12-11) — never pre-filled into
 * Sell note, never editable afterwards. Throws with a
 * staff-readable reason (no shipping picked, unknown SKU, short
 * Retail stock, totals that do not reconcile) and leaves the order
 * pending — nothing is written until every line is validated. */
async function confirmWebsiteOrderCore(
  ctx: Ctx,
  orderId: number,
  actorName: string,
  fields: {
    shippingDetails: string;
    shippingFee?: number;
    sellNote?: string;
    staffNote?: string;
  },
): Promise<{
  saleId: number;
  voucherNo: string;
  total: number;
  paid: boolean;
  hasPaymentScreenshot: boolean;
  paymentMethodCode: string;
  sourceChannel: string;
  websiteOrderNo: string;
  shippingDetails: string;
  shippingFee: number;
  sellNote: string;
  staffNote: string;
  customerNote: string;
}> {
  // Shipping must be a conscious pick — refused up front, before the
  // order is even read, so nothing can be half-written.
  if (!fields.shippingDetails.trim())
    throw new Error(
      "Shipping (ပို့တဲ့နည်း) ရွေးပေးပါ — COLLECTION / ROYAL / KKL / SAFE / AWAY / DEF / Other တစ်ခုခု ရွေးပြီးမှ Confirm လုပ်လို့ရပါမယ်",
    );
  const db = ctx.db<typeof schema>();
  const [order] = await db
    .select()
    .from(schema.websiteOrders)
    .where(eq(schema.websiteOrders.id, orderId))
    .limit(1);
  if (!order) throw new Error("Website order မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပါ");
  if (order.status === "confirmed")
    throw new Error(
      `ဒီ order ကို အတည်ပြုပြီးသားပါ (voucher ဖြတ်ပြီးသား) — ထပ်ဖြတ်လို့ မရပါ`,
    );
  if (order.status === "cancelled")
    throw new Error("ဒီ order ကို ပယ်ဖျက်ပြီးသားပါ — အတည်ပြုလို့ မရပါ");
  const items = parseWebsiteOrderItems(order.itemsJson);
  if (items.length === 0)
    throw new Error("ဒီ order မှာ ပစ္စည်း မပါပါ — website ဘက်ကို စစ်ခိုင်းပါ");
  for (const it of items) {
    if (it.discount > it.qty * it.unit_price)
      throw new Error(
        `Order ${order.orderNo} ရဲ့ item discount က ပစ္စည်းတန်ဖိုးထက် များနေပါတယ် — website ဘက်ကို စစ်ခိုင်းပါ`,
      );
  }
  // Voucher totals reconcile to the website total EXACTLY: line
  // totals keep the website unit price + line discount, and the
  // voucher discount is whatever bridges them to the website total
  // (the website's discount_total in the normal consistent case).
  const subtotal = items.reduce(
    (s, it) => s + it.qty * it.unit_price - it.discount,
    0,
  );
  const voucherDiscount = subtotal - order.total;
  if (voucherDiscount < 0)
    throw new Error(
      `Order ${order.orderNo} ရဲ့ စုစုပေါင်း (${order.total.toLocaleString("en-US")} Ks) က item တွေရဲ့ တန်ဖိုးထက် များနေပါတယ် — website ဘက်ကို စစ်ခိုင်းပြီး ပြန်အတည်ပြုပါ`,
    );

  // Resolve every SKU to its POS option first — an unknown SKU
  // refuses the whole confirm before anything is written.
  const optionRows = await db
    .select({
      id: schema.productOptions.id,
      sku: schema.productOptions.sku,
      optionName: schema.productOptions.name,
      productName: schema.products.name,
    })
    .from(schema.productOptions)
    .innerJoin(
      schema.products,
      eq(schema.productOptions.productId, schema.products.id),
    );
  const bySku = new Map<string, (typeof optionRows)[number]>();
  const bySkuLower = new Map<string, (typeof optionRows)[number]>();
  for (const r of optionRows) {
    const sku = r.sku.trim();
    if (!sku) continue;
    if (!bySku.has(sku)) bySku.set(sku, r);
    const lower = sku.toLowerCase();
    if (!bySkuLower.has(lower)) bySkuLower.set(lower, r);
  }
  type PlanLine = {
    item: WebsiteOrderItem;
    optionId: number;
    productName: string;
    optionName: string;
    allocs: { batchId: number; qty: number; costPrice: number }[];
    cogs: number;
    lineTotal: number;
  };
  const resolved: { item: WebsiteOrderItem; opt: (typeof optionRows)[number] }[] =
    [];
  const missingSkus: string[] = [];
  for (const it of items) {
    const opt =
      bySku.get(it.sku.trim()) ?? bySkuLower.get(it.sku.trim().toLowerCase());
    if (!opt) missingSkus.push(it.sku || it.name || "?");
    else resolved.push({ item: it, opt });
  }
  if (missingSkus.length > 0)
    throw new Error(
      `POS မှာ မရှိတဲ့ SKU ပါနေပါတယ်: ${[...new Set(missingSkus)].join(", ")} — Products မှာ အဲ့ SKU နဲ့ ပစ္စည်း အရင် သွင်းပြီးမှ အတည်ပြုပါ`,
    );

  // FIFO plan per line from Retail batches only (earliest expiry
  // first, no-expiry last, then oldest received — completeSale's
  // order). Batch remainders are tracked in memory across lines so
  // two lines of one option can never double-spend a batch.
  const remainingByBatch = new Map<number, number>();
  const plans: PlanLine[] = [];
  let totalCogs = 0;
  for (const { item, opt } of resolved) {
    const batchRows = await db
      .select()
      .from(schema.batches)
      .where(
        and(
          eq(schema.batches.optionId, opt.id),
          eq(schema.batches.location, "retail"),
          sql`${schema.batches.qtyRemaining} > 0`,
        ),
      )
      .orderBy(
        sql`(${schema.batches.expiryDate} is null)`,
        asc(schema.batches.expiryDate),
        asc(schema.batches.receivedAt),
        asc(schema.batches.id),
      );
    const available = batchRows.reduce(
      (s, b) => s + (remainingByBatch.get(b.id) ?? b.qtyRemaining),
      0,
    );
    if (available < item.qty)
      throw new Error(
        `Retail stock မလုံလောက်ပါ — ${opt.productName}${opt.optionName ? ` (${opt.optionName})` : ""}: လိုတာ ${item.qty} ခု၊ လက်ကျန် ${available} ပဲ ရှိပါတယ်။ Stock ဖြည့်ပြီးမှ အတည်ပြုပါ`,
      );
    let need = item.qty;
    const allocs: PlanLine["allocs"] = [];
    let cogs = 0;
    for (const b of batchRows) {
      if (need <= 0) break;
      const left = remainingByBatch.get(b.id) ?? b.qtyRemaining;
      if (left <= 0) continue;
      const take = Math.min(need, left);
      remainingByBatch.set(b.id, left - take);
      allocs.push({ batchId: b.id, qty: take, costPrice: b.costPrice });
      cogs += take * b.costPrice;
      need -= take;
    }
    if (need > 0)
      throw new Error("Retail stock မလုံလောက်ပါ — ပြန်စစ်ပေးပါ");
    totalCogs += cogs;
    plans.push({
      item,
      optionId: opt.id,
      productName: opt.productName,
      optionName: opt.optionName,
      allocs,
      cogs,
      lineTotal: item.qty * item.unit_price - item.discount,
    });
  }

  // Customer find-or-create by normalized phone (the 09... identity
  // key). An existing record keeps its name; a blank address is
  // filled from the order, never overwritten.
  let customerId: number | null = null;
  let customerName = order.customerName;
  if (order.customerPhone) {
    const found = await db
      .select()
      .from(schema.customers)
      .where(
        or(
          eq(schema.customers.phone, order.customerPhone),
          eq(schema.customers.secondPhone, order.customerPhone),
        ),
      )
      .limit(1);
    const existing = found[0];
    if (existing && !isWalkInName(existing.name)) {
      customerId = existing.id;
      customerName = existing.name;
      if (!existing.address && order.customerAddress) {
        await db
          .update(schema.customers)
          .set({ address: order.customerAddress })
          .where(eq(schema.customers.id, existing.id));
      }
    }
  }
  if (!customerId) {
    const ins = await db
      .insert(schema.customers)
      .values({
        name: order.customerName || order.customerPhone || "Website Customer",
        phone: order.customerPhone,
        address: order.customerAddress,
      })
      .returning({ id: schema.customers.id });
    customerId = ins[0]?.id ?? null;
    if (!customerName) customerName = order.customerPhone;
  }
  if (!customerId) throw new Error("Customer သိမ်းလို့ မရပါ — ပြန်စမ်းပါ");

  // Due-first, website orders included (Pyae, 2026-12-12): the
  // screenshot never makes the POS voucher Paid and NO payment
  // record is written here — Account verifies the money in and
  // records Add Payment afterwards. "Payment by" is the method
  // the customer picked on the website (COD → Cash), stored on
  // the voucher for display + Add Payment preselection only.
  const hasPaymentScreenshot = order.paymentScreenshotUrl.trim() !== "";
  const paymentMethodCode = await mapWebsitePaymentMethod(
    ctx,
    order.paymentMethod,
  );
  const total = order.total;
  const profit = total - totalCogs;
  const now = new Date();
  const voucherNo = await nextVoucherNo(ctx, now);
  const discMeta = normalizeDiscountMeta(
    voucherDiscount > 0 ? "fixed" : "",
    voucherDiscount,
    voucherDiscount,
  );
  const saleIns = await db
    .insert(schema.sales)
    .values({
      voucherNo,
      location: "retail",
      customerId,
      customerName,
      customerFacebookName: "",
      subtotal,
      discount: voucherDiscount,
      discountType: discMeta.type,
      discountValue: discMeta.value,
      total,
      cogs: totalCogs,
      profit,
      paymentMethod: paymentMethodCode,
      amountPaid: 0,
      changeGiven: 0,
      shippingStatus: "ordered",
      createdBy: actorName,
      // Sell note / Staff note: staff's own, blank unless staff
      // typed them at confirm. Customer note: the customer's website
      // note verbatim, its own read-only field (never mixed into
      // Sell note). The website order no. rides its own field below
      // and prints from there.
      sellNote: fields.sellNote ?? "",
      staffNote: fields.staffNote ?? "",
      customerNote: order.note,
      // Shipping as staff picked it at confirm; the fee (pre-filled
      // from the website order, staff-corrected) rides separately
      // (ပစ္စည်းရောက်မှ ပေးပါ), never in the total, and COLLECTION
      // forces it to 0 (normalizeShipping's standing rule).
      ...normalizeShipping(
        fields.shippingDetails,
        fields.shippingFee ?? order.deliveryFee,
      ),
      sourceChannel: "website",
      sourcePage: "",
      websiteOrderNo: order.orderNo,
    })
    .returning({ id: schema.sales.id });
  const saleId = saleIns[0]?.id;
  if (!saleId) throw new Error("ဘောင်ချာ သိမ်းလို့ မရပါ");

  const statements: BatchItem<"pg">[] = [];
  for (const plan of plans) {
    const lineDiscMeta = normalizeDiscountMeta(
      plan.item.discount > 0 ? "fixed" : "",
      plan.item.discount,
      plan.item.discount,
    );
    const itemIns = await db
      .insert(schema.saleItems)
      .values({
        saleId,
        optionId: plan.optionId,
        productName: plan.productName,
        optionName: plan.optionName,
        qty: plan.item.qty,
        unitPrice: plan.item.unit_price,
        lineDiscount: plan.item.discount,
        lineDiscountType: lineDiscMeta.type,
        lineDiscountValue: lineDiscMeta.value,
        lineTotal: plan.lineTotal,
        cogs: plan.cogs,
        profit: plan.lineTotal - plan.cogs,
      })
      .returning({ id: schema.saleItems.id });
    const saleItemId = itemIns[0]?.id;
    if (!saleItemId) throw new Error("ဘောင်ချာအသေးစိတ် သိမ်းလို့ မရပါ");
    for (const a of plan.allocs) {
      statements.push(
        db.insert(schema.saleItemBatches).values({
          saleItemId,
          batchId: a.batchId,
          qty: a.qty,
          costPrice: a.costPrice,
        }),
        db
          .update(schema.batches)
          .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} - ${a.qty}` })
          .where(eq(schema.batches.id, a.batchId)),
      );
    }
  }
  // The customer's payment screenshot rides with the voucher for
  // Account to check in Sell Details (getSaleDetail resolves it
  // through this order row's confirmedSaleId). Cache the bytes
  // now, best-effort — a fetch failure never blocks the confirm,
  // and Sell Details retries the fetch when Account opens it.
  // No sale payment is recorded: the voucher stays Due until
  // Account's Add Payment.
  if (hasPaymentScreenshot) {
    await ensureWebsiteOrderScreenshot(ctx, order);
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);

  await logSaleActivity(
    ctx,
    saleId,
    "added",
    actorName,
    null,
    "due",
    `Website order ${order.orderNo} ကနေ အတည်ပြုပြီး voucher ဖြတ်သည်${hasPaymentScreenshot ? " (customer payment screenshot ပါပါတယ် — Account က ငွေဝင်စစ်ပြီး Add Payment မှတ်မှ Paid; အခု Due)" : " (COD — Due)"}`,
  );
  await db
    .update(schema.websiteOrders)
    .set({
      status: "confirmed",
      confirmedSaleId: saleId,
      confirmedBy: actorName,
      confirmedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.websiteOrders.id, order.id));
  // Retail stock was deducted — the Phase 2 per-SKU sync picks it up
  // (gate-checked inside; switch OFF queues nothing).
  await queueWebsiteSync(
    ctx,
    plans.map((p) => p.optionId),
  );
  ctx.invalidateQueries();
  const shipping = normalizeShipping(
    fields.shippingDetails,
    fields.shippingFee ?? order.deliveryFee,
  );
  return {
    saleId,
    voucherNo,
    total,
    // Always Due at confirm (Pyae, 2026-12-12) — Paid only via
    // Account's Add Payment after verifying the money arrived.
    paid: false,
    hasPaymentScreenshot,
    paymentMethodCode,
    sourceChannel: "website",
    websiteOrderNo: order.orderNo,
    shippingDetails: shipping.shippingDetails,
    shippingFee: shipping.shippingFee,
    sellNote: fields.sellNote ?? "",
    staffNote: fields.staffNote ?? "",
    customerNote: order.note,
  };
}

const websiteOrderOut = z.object({
  id: z.number(),
  orderNo: z.string(),
  websiteStatus: z.string(),
  customerName: z.string(),
  customerPhone: z.string(),
  customerAddress: z.string(),
  items: z.array(
    z.object({
      sku: z.string(),
      name: z.string(),
      option: z.string(),
      qty: z.number(),
      unitPrice: z.number(),
      discount: z.number(),
      lineTotal: z.number(),
    }),
  ),
  itemCount: z.number(),
  subtotal: z.number(),
  discountTotal: z.number(),
  total: z.number(),
  deliveryFee: z.number(),
  paymentMethod: z.string(),
  paymentScreenshotUrl: z.string(),
  note: z.string(),
  status: z.string(),
  confirmedSaleId: z.number().nullable(),
  confirmedVoucherNo: z.string(),
  cancelReason: z.string(),
  statusPushPending: z.string(),
  statusPushError: z.string(),
  createdAt: z.string(),
  receivedAt: z.string(),
  confirmedBy: z.string(),
  confirmedAt: z.string().nullable(),
  cancelledBy: z.string(),
  cancelledAt: z.string().nullable(),
});

type WebsiteOrderOut = z.infer<typeof websiteOrderOut>;

function shapeWebsiteOrder(
  row: WebsiteOrderRow,
  voucherNoBySaleId: Map<number, string>,
): WebsiteOrderOut {
  const items = parseWebsiteOrderItems(row.itemsJson);
  return {
    id: row.id,
    orderNo: row.orderNo,
    websiteStatus: row.websiteStatus,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    customerAddress: row.customerAddress,
    items: items.map((it) => ({
      sku: it.sku,
      name: it.name,
      option: it.option,
      qty: it.qty,
      unitPrice: it.unit_price,
      discount: it.discount,
      lineTotal: it.qty * it.unit_price - it.discount,
    })),
    itemCount: items.reduce((s, it) => s + it.qty, 0),
    subtotal: row.subtotal,
    discountTotal: row.discountTotal,
    total: row.total,
    deliveryFee: row.deliveryFee,
    paymentMethod: row.paymentMethod,
    paymentScreenshotUrl: row.paymentScreenshotUrl,
    note: row.note,
    status: row.status,
    confirmedSaleId: row.confirmedSaleId,
    confirmedVoucherNo:
      row.confirmedSaleId !== null
        ? (voucherNoBySaleId.get(row.confirmedSaleId) ?? "")
        : "",
    cancelReason: row.cancelReason,
    statusPushPending: row.statusPushPending,
    statusPushError: row.statusPushError,
    createdAt: row.createdAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    confirmedBy: row.confirmedBy,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    cancelledBy: row.cancelledBy,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
  };
}

async function voucherNoMapForOrders(
  ctx: Ctx,
  rows: WebsiteOrderRow[],
): Promise<Map<number, string>> {
  const saleIds = [
    ...new Set(
      rows
        .map((r) => r.confirmedSaleId)
        .filter((x): x is number => x !== null),
    ),
  ];
  const map = new Map<number, string>();
  if (saleIds.length === 0) return map;
  const db = ctx.db<typeof schema>();
  const sales = await db
    .select({ id: schema.sales.id, voucherNo: schema.sales.voucherNo })
    .from(schema.sales)
    .where(inArray(schema.sales.id, saleIds));
  for (const s of sales) map.set(s.id, s.voucherNo);
  return map;
}

/** How a discount was entered (Pyae, 2026-12-09): "percent" (value =
 * the entered %, e.g. 10 or 12.5) or "fixed" (value = Ks). "" = not
 * recorded (voucher sold before this existed, or no discount) — those
 * keep displaying exactly as before. The Ks amount stays the money
 * truth everywhere; type/value are display metadata only, so totals /
 * due / FIFO costing never read them. */
const discountType = z.enum(["", "fixed", "percent"]).default("");
const discountValue = z.number().min(0).max(100000000).default(0);

/** Normalize discount display metadata against its Ks amount: no Ks
 * discount → no type; fixed → value pinned to the Ks amount (an
 * over-large fixed entry is capped to the gross client-side, and the
 * stored value must match what was actually deducted); percent →
 * the entered % must be a real percentage. "" with a Ks amount is
 * the legacy case and is kept as-is. */
function normalizeDiscountMeta(
  type: "" | "fixed" | "percent",
  value: number,
  amountKs: number,
): { type: "" | "fixed" | "percent"; value: number } {
  if (amountKs <= 0) return { type: "", value: 0 };
  if (type === "fixed") return { type, value: amountKs };
  if (type === "percent") {
    if (value <= 0 || value > 100)
      throw new Error("Discount % က 0 ထက် ကြီးပြီး 100 ထက် မများရပါ");
    return { type, value };
  }
  return { type: "", value: 0 };
}

/** Merge two duplicate lines' discount metadata (same option rung up
 * twice): identical type+value survives, a zero-discount side yields
 * to the other, and anything else becomes "" (unknown — legacy
 * display) rather than claiming a % that was never entered as one. */
function mergeDiscountMeta(
  a: { type: "" | "fixed" | "percent"; value: number; amountKs: number },
  b: { type: "" | "fixed" | "percent"; value: number; amountKs: number },
): { type: "" | "fixed" | "percent"; value: number } {
  if (a.amountKs <= 0) return { type: b.type, value: b.value };
  if (b.amountKs <= 0) return { type: a.type, value: a.value };
  if (a.type === b.type && a.value === b.value)
    return { type: a.type, value: a.value };
  return { type: "", value: 0 };
}

/** URL-safe-ish location code from a display name: "Retail 2" →
 * "retail_2". Uniqueness is the caller's job (suffix on collision). */
function locationCodeFromName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return base || "location";
}

// ---------- expenses ----------

type ExpenseRow = typeof schema.expenses.$inferSelect;

/** The day an expense belongs to (YYYY-MM-DD): its entered date, or —
 * for the legacy auto Delivery rows that predate expense entry — the
 * local day it was created. ALL period totals (P&L, Expense Report,
 * Home card, Expense list) use this effective date. */
function expenseDay(e: ExpenseRow): string {
  if (e.expenseDate) return e.expenseDate;
  const d = e.createdAt;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function expenseInRange(e: ExpenseRow, fromMs: number, toMs: number): boolean {
  const t = new Date(`${expenseDay(e)}T00:00:00`).getTime();
  return t >= fromMs && t < toMs;
}

/** YYYY-MM-DD shifted by whole months, clamping the day to the target
 * month's length (31 Jan + 1 month → 28/29 Feb). */
function addMonthsStr(day: string, months: number): string {
  const [y = 1970, m = 1, d = 1] = day.split("-").map(Number);
  const first = new Date(y, m - 1 + months, 1);
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const res = new Date(first.getFullYear(), first.getMonth(), Math.min(d, lastDay));
  return `${res.getFullYear()}-${String(res.getMonth() + 1).padStart(2, "0")}-${String(res.getDate()).padStart(2, "0")}`;
}

const DEFAULT_EXPENSE_CATEGORIES = [
  "Rent",
  "Salary",
  "Electricity",
  "Internet",
  "Phone Bill",
  "Water",
  "Transport",
  "Food",
  "Stationery",
  "Advertisement",
  "Delivery",
  "Decoration",
  "Car/Motorbike",
  "Donation",
  "Other",
];

/** Seeds the category dropdown list once (Pyae's usual categories);
 * after that the table is staff-editable via addExpenseCategory. */
async function ensureExpenseCategories(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select({ c: sql<number>`count(*)` })
    .from(schema.expenseCategories);
  if ((existing[0]?.c ?? 0) > 0) return;
  const statements: BatchItem<"pg">[] = DEFAULT_EXPENSE_CATEGORIES.map(
    (name) => db.insert(schema.expenseCategories).values({ name }),
  );
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/** Turns due monthly repeats into real expense rows: for every
 * recurring template whose next_repeat_date has arrived (≤ today),
 * insert one instance per missed month (catch-up capped at 24) and
 * advance the template's next_repeat_date past today. Idempotent —
 * the advanced date is what stops a second run duplicating rows. */
async function materializeRecurringExpenses(ctx: Ctx, today: string): Promise<number> {
  const db = ctx.db<typeof schema>();
  const templates = await db
    .select()
    .from(schema.expenses)
    .where(eq(schema.expenses.recurring, true));
  const statements: BatchItem<"pg">[] = [];
  let created = 0;
  for (const tpl of templates) {
    let next = tpl.nextRepeatDate;
    let guard = 0;
    while (next && next <= today && guard < 24) {
      statements.push(
        db.insert(schema.expenses).values({
          category: tpl.category,
          amount: tpl.amount,
          method: tpl.method,
          note: tpl.note,
          expenseDate: next,
          recurring: false,
          recurringSourceId: tpl.id,
        }),
      );
      created++;
      next = addMonthsStr(next, 1);
      guard++;
    }
    if (next !== tpl.nextRepeatDate) {
      statements.push(
        db
          .update(schema.expenses)
          .set({ nextRepeatDate: next })
          .where(eq(schema.expenses.id, tpl.id)),
      );
    }
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return created;
}

// ---------- transfer transport allocation (by kg) ----------

/** Weights typed on a transfer line save back to the product option
 * (Pyae, 2026-12-03: enter the weight once on the transfer and it
 * sticks for next time). Only a positive value overwrites — a line
 * left blank never wipes a weight the product already has. */
async function applyWeightOverrides(
  ctx: Ctx,
  items: { optionId: number; weightKg?: number }[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const item of items) {
    if (item.weightKg !== undefined && item.weightKg > 0) {
      await db
        .update(schema.productOptions)
        .set({ weightKg: item.weightKg })
        .where(eq(schema.productOptions.id, item.optionId));
    }
  }
}

/** The MLM Warehouse location's code from the registry — the same rule
 * the client uses (locations.tsx): the exact code "mlm_warehouse",
 * else any registered location whose code or name matches /mlm/i.
 * Undefined when no MLM location is registered. */
async function mlmLocationCode(ctx: Ctx): Promise<string | undefined> {
  const rows = await ensureLocations(ctx);
  const loc =
    rows.find((l) => l.code === "mlm_warehouse") ??
    rows.find((l) => /mlm/i.test(l.code) || /mlm/i.test(l.name));
  return loc?.code;
}

/** A transfer counts as an MLM transfer ONLY when it LEAVES MLM
 * Warehouse — From is MLM Warehouse (Pyae, 2026-12-04: kg pricing
 * belongs to the MLM → Yangon leg alone; a transfer whose From is a
 * Yangon location NEVER allocates by kg, even when its destination is
 * MLM Warehouse and even when its products already carry a saved
 * weight — its company-paid shipping is a Delivery expense instead). */
async function isMlmOutboundTransfer(
  ctx: Ctx,
  fromLocation: string,
): Promise<boolean> {
  const code = await mlmLocationCode(ctx);
  return code !== undefined && fromLocation === code;
}

/** The Delivery-expense side of a NORMAL transfer (Pyae, 2026-12-04 —
 * the original rule, restored for Yangon internal moves): company-paid
 * shipping on a non-MLM transfer is recorded as ONE auto Delivery
 * expense row (expenses.transfer_id → the transfer), created with the
 * transfer, kept in sync when a Pending edit changes the shipping, and
 * removed with the transfer (deleteTransfer). MLM transfers NEVER
 * carry one — their shipping is allocated by kg into item cost — and
 * a transfer whose shipping drops to 0 or switches to other-paid loses
 * its row. The row's expense_date stays null, so its effective date is
 * its creation day, exactly like the legacy auto rows. */
async function syncTransferDeliveryExpense(
  ctx: Ctx,
  t: {
    id: number;
    referenceNo: string;
    fromLocation: string;
    toLocation: string;
    shippingCharges: number;
    shippingPaidBy: string;
  },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const mlm = await isMlmOutboundTransfer(ctx, t.fromLocation);
  const applicable = !mlm && t.shippingPaidBy === "company" && t.shippingCharges > 0;
  const existing = await db
    .select()
    .from(schema.expenses)
    .where(eq(schema.expenses.transferId, t.id));
  if (!applicable) {
    for (const e of existing)
      await db.delete(schema.expenses).where(eq(schema.expenses.id, e.id));
    return;
  }
  const note = `Transfer ${t.referenceNo} ပို့ခ (${locLabel(t.fromLocation)} → ${locLabel(t.toLocation)})`;
  const [firstRow, ...dupes] = existing;
  if (firstRow) {
    await db
      .update(schema.expenses)
      .set({ amount: t.shippingCharges, note })
      .where(eq(schema.expenses.id, firstRow.id));
    for (const e of dupes)
      await db.delete(schema.expenses).where(eq(schema.expenses.id, e.id));
  } else {
    await db.insert(schema.expenses).values({
      category: "Delivery",
      amount: t.shippingCharges,
      note,
      transferId: t.id,
    });
  }
}

/** The per-unit transport (MMK) each option of a transfer carries into
 * its destination batch cost (Pyae, 2026-12-03): the trip's TOTAL
 * shipping is allocated BY WEIGHT — rate = shipping ÷ total kg
 * SHIPPED (Σ sent qty × unit weight), per-unit share = rate × the
 * option's weight, rounded to whole kyat. The rate is based on what
 * was shipped (the carrier charged for the whole load); how the share
 * lands is decided by the RECEIVED counts at the call site — received
 * units take it into their batch cost, lost units take it into the
 * shortfall adjustment's line cost. MLM TRANSFERS ONLY (Pyae,
 * 2026-12-04): a NORMAL (Yangon internal) transfer returns all-zero
 * shares without any weight requirement — its company-paid shipping
 * posts to a Delivery expense instead (syncTransferDeliveryExpense).
 * Also returns all-zero shares when the trip had no company-paid
 * shipping, and for LEGACY transfers that already carry an auto
 * Delivery expense row (pre-change documents keep the old treatment —
 * allocating too would count the cost twice). Throws, naming the
 * product, when a paid MLM trip moves an option whose weight was
 * never entered. */
async function computeTransportPerUnit(
  ctx: Ctx,
  t: {
    id?: number;
    shippingCharges: number;
    shippingPaidBy: string;
    fromLocation: string;
    toLocation: string;
  },
  picks: { optionId: number; qty: number }[],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const p of picks) if (!out.has(p.optionId)) out.set(p.optionId, 0);
  if (t.shippingCharges <= 0 || t.shippingPaidBy !== "company") return out;
  // Kg allocation is the MLM-outbound leg's alone — a transfer whose
  // From is not MLM Warehouse never allocates and never demands a
  // weight, whatever weights its products already carry.
  if (!(await isMlmOutboundTransfer(ctx, t.fromLocation))) return out;
  const db = ctx.db<typeof schema>();
  if (t.id !== undefined) {
    const legacy = await db
      .select({ id: schema.expenses.id })
      .from(schema.expenses)
      .where(eq(schema.expenses.transferId, t.id))
      .limit(1);
    if (legacy.length > 0) return out;
  }
  const optionIds = [...out.keys()];
  const rows = await db
    .select()
    .from(schema.productOptions)
    .where(inArray(schema.productOptions.id, optionIds));
  const weightByOption = new Map(rows.map((r) => [r.id, r.weightKg]));
  for (const id of optionIds) {
    if ((weightByOption.get(id) ?? 0) <= 0) {
      const catalog = await loadCatalog(ctx);
      const nameByOption = new Map<number, string>();
      for (const p of catalog)
        for (const o of p.options)
          nameByOption.set(o.id, o.name ? `${p.name} (${o.name})` : p.name);
      throw new Error(
        `${nameByOption.get(id) ?? "ပစ္စည်း"} — အလေးချိန် (kg) မရှိသေးပါ — ပို့ခ ကို kg နဲ့ ခွဲဖို့ Transfer လိုင်းမှာ ဒါမှမဟုတ် Products မှာ အလေးချိန် အရင် ထည့်ပါ`,
      );
    }
  }
  let totalKg = 0;
  for (const p of picks) totalKg += p.qty * (weightByOption.get(p.optionId) ?? 0);
  if (totalKg <= 0)
    throw new Error(
      "ပို့ခ ခွဲဖို့ စုစုပေါင်း အလေးချိန် (kg) လိုပါတယ် — ပစ္စည်းတွေရဲ့ အလေးချိန် ထည့်ပါ",
    );
  const perKg = t.shippingCharges / totalKg;
  for (const id of optionIds)
    out.set(id, Math.round(perKg * (weightByOption.get(id) ?? 0)));
  return out;
}

// ---------- actions ----------

type TransferRow = typeof schema.stockTransfers.$inferSelect;

/** Stock movement for a transfer status change, in EITHER direction
 * (Pyae's rule: status is reversible — a wrongly-issued transfer can be
 * moved back to Pending and fixed). The three states are:
 *   pending    — all stock sits at the source (From)
 *   in_transit — deducted from the source, not yet at the destination
 *   completed  — received at the destination (To)
 * Receive-confirm flow (Pyae, 2026-12-02): In Transit → Completed is NOT
 * a plain status change — the destination must count what arrived via
 * receiveTransfer, so this helper REFUSES that move. Pending → Completed
 * stays a direct move (the goods never travelled as a separate step):
 * every pick counts as fully received. The step log is maintained here:
 * entering In Transit stamps sent_by / sent_at, a direct completion
 * stamps received_by / received_at too, and moving back to Pending
 * clears both stamps.
 * Moving Completed backwards takes the RECEIVED units out of the exact
 * destination batches created on receipt (recorded as destBatchId) and
 * is BLOCKED with a clear message when those units are no longer all
 * there (e.g. already sold at To); it also deletes the auto shortfall
 * Stock Adjustment written at receipt, since the receipt is undone.
 * Returns the statements to batch; destination batch creation happens
 * inline because each pick must record its new batch id. */
async function transitionStatements(
  ctx: Ctx,
  t: TransferRow,
  target: schema.TransferStatus,
  actorName: string,
): Promise<BatchItem<"pg">[]> {
  const db = ctx.db<typeof schema>();
  const statements: BatchItem<"pg">[] = [];
  if (t.status === target) return statements;
  if (t.status === "in_transit" && target === "completed")
    throw new Error(
      "လမ်းမှာ ရောက်နေတဲ့ transfer ကို ဒီအတိုင်း Completed လုပ်လို့ မရပါ — လက်ခံမယ့်နေရာက ပစ္စည်း ရေတွက်ပြီး «လက်ခံမယ်» ခလုတ်နဲ့ လက်ခံ အတည်ပြုပေးပါ (လျော့တာရှိရင် Stock Adjustment အလိုအလျောက် ဝင်ပါမယ်)",
    );
  const now = new Date();
  const catalog = await loadCatalog(ctx);
  const nameByOption = new Map<number, string>();
  for (const p of catalog)
    for (const o of p.options)
      nameByOption.set(o.id, o.name ? `${p.name} (${o.name})` : p.name);
  const items = await db
    .select()
    .from(schema.stockTransferItems)
    .where(eq(schema.stockTransferItems.transferId, t.id));
  type Gathered = {
    optionId: number;
    pick: typeof schema.stockTransferItemBatches.$inferSelect;
    src: typeof schema.batches.$inferSelect;
  };
  const all: Gathered[] = [];
  for (const item of items) {
    const picks = await db
      .select()
      .from(schema.stockTransferItemBatches)
      .where(eq(schema.stockTransferItemBatches.itemId, item.id));
    for (const pick of picks) {
      const [src] = await db
        .select()
        .from(schema.batches)
        .where(eq(schema.batches.id, pick.batchId))
        .limit(1);
      if (!src) throw new Error("Batch တစ်ခုခု မတွေ့တော့ပါ — ပြန်စစ်ပေးပါ");
      all.push({ optionId: item.optionId, pick, src });
    }
  }
  const from = t.status;
  // Leaving Completed: take the units back out of the destination batches.
  // Only the RECEIVED units ever landed there (receive-confirm flow), so
  // exactly those come back out; the pick's receipt record is cleared.
  if (from === "completed" && target !== "completed") {
    for (const g of all) {
      const receivedQty = g.pick.receivedQty ?? g.pick.qty;
      if (g.pick.destBatchId === null) {
        // Legacy row: no dest batch recorded — just clear the receipt.
        if (g.pick.receivedQty !== null)
          statements.push(
            db
              .update(schema.stockTransferItemBatches)
              .set({ receivedQty: null, transportPerUnit: 0 })
              .where(eq(schema.stockTransferItemBatches.id, g.pick.id)),
          );
        continue;
      }
      const [dest] = await db
        .select()
        .from(schema.batches)
        .where(eq(schema.batches.id, g.pick.destBatchId))
        .limit(1);
      if (!dest || dest.qtyRemaining < receivedQty)
        throw new Error(
          `${nameByOption.get(g.optionId) ?? "ပစ္စည်း"} — ${locLabel(t.toLocation)} မှာ stock ${dest?.qtyRemaining ?? 0} ပဲ ကျန်တော့တယ် (ရောင်းထွက်သွားနိုင်ပါတယ်) — Pending ပြန်ပြောင်းလို့ မရပါ`,
        );
      statements.push(
        db
          .update(schema.batches)
          .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} - ${receivedQty}` })
          .where(eq(schema.batches.id, dest.id)),
        db
          .update(schema.stockTransferItemBatches)
          .set({ destBatchId: null, receivedQty: null, transportPerUnit: 0 })
          .where(eq(schema.stockTransferItemBatches.id, g.pick.id)),
      );
    }
    // The receipt is being undone, so its auto shortfall adjustment (if
    // any) goes too — otherwise the P&L would keep a loss for goods that
    // are back at the source.
    const autoAdjs = await db
      .select()
      .from(schema.stockAdjustments)
      .where(
        and(
          eq(schema.stockAdjustments.transferId, t.id),
          eq(schema.stockAdjustments.reason, "transfer_shortfall"),
        ),
      );
    for (const adj of autoAdjs) {
      statements.push(
        db
          .delete(schema.stockAdjustmentItems)
          .where(eq(schema.stockAdjustmentItems.adjustmentId, adj.id)),
        db
          .delete(schema.stockAdjustments)
          .where(eq(schema.stockAdjustments.id, adj.id)),
      );
    }
  }
  // Leaving Pending (forward): deduct the picked batches at the source.
  if (from === "pending" && target !== "pending") {
    for (const g of all) {
      if (g.pick.qty > g.src.qtyRemaining)
        throw new Error(
          `${nameByOption.get(g.optionId) ?? "ပစ္စည်း"} — batch မှာ ${g.src.qtyRemaining} ပဲ ကျန်တော့တယ်၊ ${g.pick.qty} ရွှေ့လို့ မရပါ (ကြားထဲမှာ ရောင်းထွက်သွားနိုင်ပါတယ်)`,
        );
      statements.push(
        db
          .update(schema.batches)
          .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} - ${g.pick.qty}` })
          .where(eq(schema.batches.id, g.src.id)),
      );
    }
  }
  // Back to Pending: everything returns to the source batches.
  if (target === "pending" && from !== "pending") {
    for (const g of all) {
      statements.push(
        db
          .update(schema.batches)
          .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} + ${g.pick.qty}` })
          .where(eq(schema.batches.id, g.src.id)),
      );
    }
  }
  // Arriving at Completed: create the destination batches now (each pick
  // records its new batch id so a later backward move can find it). This
  // path is only reachable from Pending (In Transit must go through the
  // receive confirmation), so every pick counts as fully received.
  // On an MLM transfer the company-paid shipping lands in the
  // destination batch cost here — allocated by kg
  // (computeTransportPerUnit); on a normal transfer the shares are 0
  // and the shipping sits in the transfer's Delivery expense row.
  if (target === "completed" && from !== "completed") {
    const transportByOption = await computeTransportPerUnit(
      ctx,
      t,
      all.map((g) => ({ optionId: g.optionId, qty: g.pick.qty })),
    );
    for (const g of all) {
      const unitTransport = transportByOption.get(g.optionId) ?? 0;
      const [nb] = await db
        .insert(schema.batches)
        .values({
          optionId: g.optionId,
          purchaseId: g.src.purchaseId,
          qtyIn: g.pick.qty,
          qtyRemaining: g.pick.qty,
          costPrice: g.pick.costPrice + unitTransport,
          location: t.toLocation,
          expiryDate: g.pick.expiryDate,
        })
        .returning({ id: schema.batches.id });
      if (!nb) throw new Error("Transfer ပြင်လို့ မရပါ — ပြန်ကြိုးစားပါ");
      statements.push(
        db
          .update(schema.stockTransferItemBatches)
          .set({
            destBatchId: nb.id,
            receivedQty: g.pick.qty,
            transportPerUnit: unitTransport,
          })
          .where(eq(schema.stockTransferItemBatches.id, g.pick.id)),
      );
    }
  }
  // Header: the new status + the step-log stamps for this move.
  // `actorName` is the verified LOGIN name resolved by the caller
  // (Pyae, 2026-12-11 — never a client-sent name); the mover stamp
  // prefers the picked mover (ရွှေ့သူ), who physically sends it.
  const actor = actorName || t.createdBy;
  const headerPatch: {
    status: schema.TransferStatus;
    sentBy?: string;
    sentAt?: Date | null;
    receivedBy?: string;
    receivedByUserId?: number | null;
    receivedAt?: Date | null;
    checkerUserId?: number | null;
    checkerName?: string;
    receiveSheetImageBlobKey?: string | null;
    receiveGoodsImageBlobKey?: string | null;
    receiveGoodsImageBlobKey2?: string | null;
    receiveGoodsImageBlobKey3?: string | null;
    approvedBy?: string;
    approvedAt?: Date | null;
    rejectedBy?: string;
    rejectedAt?: Date | null;
    rejectReason?: string;
  } = { status: target };
  // Undoing a receipt clears everything the receive step stamped —
  // receiver, checker and the evidence photos — so a later re-receive
  // starts clean and the detail never shows a stale receipt.
  const clearReceipt = () => {
    headerPatch.receivedBy = "";
    headerPatch.receivedByUserId = null;
    headerPatch.receivedAt = null;
    headerPatch.checkerUserId = null;
    headerPatch.checkerName = "";
    headerPatch.receiveSheetImageBlobKey = null;
    headerPatch.receiveGoodsImageBlobKey = null;
    headerPatch.receiveGoodsImageBlobKey2 = null;
    headerPatch.receiveGoodsImageBlobKey3 = null;
  };
  if (target === "pending") {
    // Back to the start: neither step has happened any more, and the
    // send approval is spent — sending again needs a fresh Admin
    // approval (owner-approval gate, 2026-12-09). The decision history
    // stays in stock_transfer_approval_log.
    headerPatch.sentBy = "";
    headerPatch.sentAt = null;
    clearReceipt();
    headerPatch.approvedBy = "";
    headerPatch.approvedAt = null;
    headerPatch.rejectedBy = "";
    headerPatch.rejectedAt = null;
    headerPatch.rejectReason = "";
  } else if (target === "in_transit") {
    if (from === "pending") {
      headerPatch.sentBy = t.moverName || actor;
      headerPatch.sentAt = now;
    } else {
      // Completed → In Transit: the send stands, the receipt is undone.
      clearReceipt();
    }
  } else {
    // Direct completion from Pending: sent and received in one step.
    headerPatch.sentBy = t.sentBy || t.moverName || actor;
    headerPatch.sentAt = t.sentAt ?? now;
    headerPatch.receivedBy = actor;
    headerPatch.receivedAt = now;
  }
  statements.push(
    db
      .update(schema.stockTransfers)
      .set(headerPatch)
      .where(eq(schema.stockTransfers.id, t.id)),
  );
  return statements;
}

type PurchaseLineInput = {
  optionId: number;
  qty: number;
  costPrice: number;
  expiryDate?: string;
  sellingPrice?: number;
  weightKg?: number;
};

/** Shared purchase writer for createPurchase (manual form) and
 * importPurchase (Excel/CSV file): inserts the purchase header, one batch
 * + purchase_item per line in the destination location, and — when a line
 * carries a sellingPrice — updates that option's RETAIL price in the same
 * write (Pyae, 2026-12-01: the selling price is set right while buying).
 * A line may also carry a
 * weightKg (Pyae, 2026-12-04): the unit weight typed on the purchase form
 * saves back to the product option via applyWeightOverrides, exactly like
 * a transfer line's weight, so the weight is recorded once at purchase
 * time and later transfers pick it up automatically. Assumes the caller
 * already validated the lines (all-or-nothing gates live in the actions). */
async function insertPurchase(
  ctx: Ctx,
  args: {
    supplier: string;
    supplierId?: number;
    note: string;
    location: StockLocationT;
    items: PurchaseLineInput[];
    /** Verified login name of who recorded the purchase (Pyae,
     * 2026-12-11) — resolved by the caller from viewerAuth. */
    createdBy?: string;
  },
): Promise<{ id: number; totalCost: number }> {
  const db = ctx.db<typeof schema>();
  await requireStockLocation(ctx, args.location);
  // A chosen supplier wins: link the purchase and snapshot the current
  // business name into the free-text field history already displays.
  let supplierName = args.supplier;
  let supplierId: number | null = null;
  if (args.supplierId) {
    const sup = await db
      .select()
      .from(schema.suppliers)
      .where(eq(schema.suppliers.id, args.supplierId))
      .limit(1);
    if (!sup[0]) throw new Error("Supplier မတွေ့ပါ — ပြန်ရွေးပေးပါ");
    supplierId = sup[0].id;
    supplierName = sup[0].businessName;
  }
  const totalCost = args.items.reduce((s, i) => s + i.qty * i.costPrice, 0);
  const inserted = await db
    .insert(schema.purchases)
    .values({
      supplier: supplierName,
      supplierId,
      note: args.note,
      location: args.location,
      totalCost,
      createdBy: args.createdBy ?? "",
    })
    .returning({ id: schema.purchases.id });
  const purchaseId = inserted[0]?.id;
  if (!purchaseId) throw new Error("ဝယ်ယူမှု သိမ်းလို့ မရပါ");
  const statements: BatchItem<"pg">[] = [];
  for (const item of args.items) {
    const batchIns = await db
      .insert(schema.batches)
      .values({
        optionId: item.optionId,
        purchaseId,
        qtyIn: item.qty,
        qtyRemaining: item.qty,
        costPrice: item.costPrice,
        location: args.location,
        expiryDate: item.expiryDate ?? null,
      })
      .returning({ id: schema.batches.id });
    const batchId = batchIns[0]?.id;
    if (!batchId) throw new Error("Batch သိမ်းလို့ မရပါ");
    statements.push(
      db.insert(schema.purchaseItems).values({
        purchaseId,
        optionId: item.optionId,
        batchId,
        qty: item.qty,
        costPrice: item.costPrice,
        location: args.location,
        expiryDate: item.expiryDate ?? null,
      }),
    );
    if (item.sellingPrice !== undefined) {
      statements.push(
        db
          .update(schema.productOptions)
          .set({ price: item.sellingPrice })
          .where(eq(schema.productOptions.id, item.optionId)),
      );
    }
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  // Weights typed on purchase lines save back to the product options
  // (same rule as transfer lines: only a positive value overwrites).
  await applyWeightOverrides(ctx, args.items);
  // Website sync: Retail stock arrived and/or a retail price was set.
  await queueWebsiteSync(
    ctx,
    args.items
      .filter(
        (i) => args.location === "retail" || i.sellingPrice !== undefined,
      )
      .map((i) => i.optionId),
  );
  return { id: purchaseId, totalCost };
}

// ---------- stationery control (Pyae, 2026-12-02) ----------
//
// COMPLETELY SEPARATE from selling stock: stationery items, batches,
// purchases, issues and count adjustments live in their own tables
// (see the schema note), so nothing here can leak into the Sell
// screen, the website, or any sales / profit figure. The only bridge
// to the selling books is deliberate and one-way: issuing an item out
// posts its FIFO batch cost as a Stationery expense (buy = stock,
// use = expense), and a stationery purchase never touches product
// COGS or a supplier balance.

/** Stationery issue Reference No, auto-generated: ISS-YYYYMMDD-NNNN. */
function stationeryIssueRefFor(date: Date, seq: number): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `ISS-${y}${m}${d}-${String(seq).padStart(4, "0")}`;
}

/** Stationery count-adjustment Reference No: STA-YYYYMMDD-NNNN. */
function stationeryAdjRefFor(date: Date, seq: number): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `STA-${y}${m}${d}-${String(seq).padStart(4, "0")}`;
}

export const STATIONERY_REASON_LABELS: Record<string, string> = {
  count_error: "ရေတွက်လွဲ",
  damaged: "ပျက်စီး",
  expired: "သက်တမ်းကုန်",
  lost: "ပျောက်",
  other: "အခြား",
};

/** The 69-item starter catalog from Pyae's stationery list (1.9.26),
 * prepared in Stationery_Import_for_POS.xlsx (goal workspace
 * stationery-stock-pos-import-prep): SKU, name, category (4), unit,
 * reorder level (the file's ALERT QUANTITY) and OPENING STOCK are the
 * file's values verbatim. trackMode follows Pyae's approved split —
 * "issue" (record every issue-out) for uniforms, brand / voucher
 * cards, packaging boxes, receipt rolls and bags; "count" (monthly
 * count only) for the cheap consumables — and stays editable per item.
 * The file records NO purchase prices, so opening batches carry cost
 * 0: issues out of opening stock post no expense until costed stock
 * (from a stationery purchase) is what actually leaves. */
const STATIONERY_SEED: {
  sku: string;
  name: string;
  category: string;
  unit: string;
  reorderLevel: number;
  openingStock: number;
  trackMode: "issue" | "count";
}[] = [
  { sku: "STN-0001", name: "FANCY BAG(10\"*15\")", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 14, trackMode: "issue" },
  { sku: "STN-0002", name: "VOUCHER BOOK", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 12, trackMode: "issue" },
  { sku: "STN-0003", name: "BALL PEN(RED)", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 14, trackMode: "count" },
  { sku: "STN-0004", name: "SHOP.COM TAPE", category: "Packaging", unit: "Pcs", reorderLevel: 2, openingStock: 2, trackMode: "count" },
  { sku: "STN-0005", name: "လည်ဆွဲကြိုး", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 11, trackMode: "count" },
  { sku: "STN-0006", name: "CANON PRINTER INK (BLACK)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 3, trackMode: "count" },
  { sku: "STN-0007", name: "CANON PRINTER INK (YELLOW)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0008", name: "CANON PRINTER INK (CYAN)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0009", name: "CANON PRINTER INK (MAGENTA)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0010", name: "EPSON PRINTER INK (CYAN)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 2, trackMode: "count" },
  { sku: "STN-0011", name: "EPSON PRINTER INK (BLACK)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0012", name: "EPSON PRINTER INK (YELLOW)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 2, trackMode: "count" },
  { sku: "STN-0013", name: "EPSON PRINTER INK (MAGENTA)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0014", name: "MARKER (RED)", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 9, trackMode: "count" },
  { sku: "STN-0015", name: "MARKER (BLUE)", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0016", name: "A4 SIZE စာအုပ်ဗြောင်ရှည်", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 9, trackMode: "count" },
  { sku: "STN-0017", name: "ကတ်ထူစာအုပ်ရှည်", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 9, trackMode: "count" },
  { sku: "STN-0018", name: "A4", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0019", name: "BEAUTY AND ME လက်ဆွဲအိတ်အကြည်(10\"*15\")", category: "Packaging", unit: "Pcs", reorderLevel: 50, openingStock: 900, trackMode: "issue" },
  { sku: "STN-0020", name: "BEAUTY AND ME လက်ဆွဲအိတ်အကြည်(12\"*16\")", category: "Packaging", unit: "Pcs", reorderLevel: 50, openingStock: 1200, trackMode: "issue" },
  { sku: "STN-0021", name: "PLASTIC အိတ်အကြည်", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 7, trackMode: "issue" },
  { sku: "STN-0022", name: "TAPE (SMALL)", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 71, trackMode: "count" },
  { sku: "STN-0023", name: "TAPE WHITE (BIG)", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 52, trackMode: "count" },
  { sku: "STN-0024", name: "PRINTER ROLL", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 13, trackMode: "issue" },
  { sku: "STN-0025", name: "PRINTER ROLL (အလွတ်)", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 27, trackMode: "issue" },
  { sku: "STN-0026", name: "ဖော့", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 8, trackMode: "count" },
  { sku: "STN-0027", name: "BEAUTY AND ME CARD", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 43, trackMode: "issue" },
  { sku: "STN-0028", name: "P.CALM CARD(GREEN CARD,WHITE CARD)", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 87, trackMode: "issue" },
  { sku: "STN-0029", name: "VALETINE CARD", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 18, trackMode: "issue" },
  { sku: "STN-0030", name: "KUNDAL CARD", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 18, trackMode: "issue" },
  { sku: "STN-0031", name: "ANUA CARD", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 38, trackMode: "issue" },
  { sku: "STN-0032", name: "COSRX MASK", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 23, trackMode: "issue" },
  { sku: "STN-0033", name: "KUNDAL MASK", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 107, trackMode: "issue" },
  { sku: "STN-0034", name: "STICKER PAPER", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 8, trackMode: "count" },
  { sku: "STN-0035", name: "BUBBLE BAG(BIG)", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 112, trackMode: "issue" },
  { sku: "STN-0036", name: "BUBBLE BAG(MEDIUM)", category: "Packaging", unit: "Pcs", reorderLevel: 50, openingStock: 331, trackMode: "issue" },
  { sku: "STN-0037", name: "BUBBLE BAG(SMALL)", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 228, trackMode: "issue" },
  { sku: "STN-0038", name: "NOTE BOOK", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0039", name: "A4 SIZE YELLOW ENVELOPE", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 41, trackMode: "count" },
  { sku: "STN-0040", name: "BEAUTY AND ME BAG (PINK)BIG", category: "Packaging", unit: "Pcs", reorderLevel: 50, openingStock: 322, trackMode: "issue" },
  { sku: "STN-0041", name: "နှုတ်ခမ်းနီထည့်ကဒ်", category: "Packaging", unit: "Pcs", reorderLevel: 2, openingStock: 3, trackMode: "count" },
  { sku: "STN-0042", name: "BEAUTY AND ME BOX (PINK)", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 60, trackMode: "issue" },
  { sku: "STN-0043", name: "BEAUTY AND ME BOX (VIOLET)", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 90, trackMode: "issue" },
  { sku: "STN-0044", name: "Beauty and Me သီတင်းကျွတ်လက်ဆောင်ထည့်အကြည်အိတ် (ပန်းရောင်လိုင်း)", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 88, trackMode: "issue" },
  { sku: "STN-0045", name: "A4 SIZE စာအုပ်ရှည်", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 9, trackMode: "count" },
  { sku: "STN-0046", name: "BEBREEZE CARD", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 67, trackMode: "issue" },
  { sku: "STN-0047", name: "Permanent Marker (Black)", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 5, trackMode: "count" },
  { sku: "STN-0048", name: "Coffee Cup", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 52, trackMode: "count" },
  { sku: "STN-0049", name: "ခရင်း", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 21, trackMode: "count" },
  { sku: "STN-0050", name: "တခါသုံးပန်းကန်ပြား", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0051", name: "Stapler 24/6 m", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 15, trackMode: "count" },
  { sku: "STN-0052", name: "Stapler 10/1 m", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 14, trackMode: "count" },
  { sku: "STN-0053", name: "Date Stamp", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0054", name: "Black T-Shirt", category: "Uniforms", unit: "Pcs", reorderLevel: 10, openingStock: 39, trackMode: "issue" },
  { sku: "STN-0055", name: "Pink Girl Uniform", category: "Uniforms", unit: "Pcs", reorderLevel: 10, openingStock: 6, trackMode: "issue" },
  { sku: "STN-0056", name: "Style Pants", category: "Uniforms", unit: "Pcs", reorderLevel: 10, openingStock: 5, trackMode: "issue" },
  { sku: "STN-0057", name: "Pink Boy Uniform", category: "Uniforms", unit: "Pcs", reorderLevel: 2, openingStock: 2, trackMode: "issue" },
  { sku: "STN-0058", name: "Yellow tap 6x17", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 102, trackMode: "count" },
  { sku: "STN-0059", name: "Tissue", category: "Office Supplies", unit: "Pcs", reorderLevel: 10, openingStock: 205, trackMode: "count" },
  { sku: "STN-0060", name: "Bebreeze Bag", category: "Packaging", unit: "Pcs", reorderLevel: 10, openingStock: 50, trackMode: "issue" },
  { sku: "STN-0061", name: "Beauty & me pink small Bag", category: "Packaging", unit: "Pcs", reorderLevel: 50, openingStock: 960, trackMode: "issue" },
  { sku: "STN-0062", name: "ပုံဆွဲစာအုပ် 100 page", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0063", name: "Exercise Book", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0064", name: "သီတင်းကျွတ်ကဒ်", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 8, trackMode: "issue" },
  { sku: "STN-0065", name: "တန်ဆောင်တိုင်ကဒ်", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 56, trackMode: "issue" },
  { sku: "STN-0066", name: "Envelop အဝါ", category: "Packaging", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0067", name: "Tripot", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 1, trackMode: "count" },
  { sku: "STN-0068", name: "Gift Voucher 10,000 ks", category: "Promo Cards", unit: "Pcs", reorderLevel: 10, openingStock: 42, trackMode: "issue" },
  { sku: "STN-0069", name: "Print Head", category: "Office Supplies", unit: "Pcs", reorderLevel: 2, openingStock: 2, trackMode: "count" },
];

/** Total live stock per stationery item (sum of batch remainders). */
async function stationeryStockMap(
  ctx: Ctx,
): Promise<Map<number, { stock: number; lastCost: number; stockValue: number }>> {
  const db = ctx.db<typeof schema>();
  const batches = await db
    .select()
    .from(schema.stationeryBatches)
    .orderBy(asc(schema.stationeryBatches.receivedAt), asc(schema.stationeryBatches.id));
  const out = new Map<number, { stock: number; lastCost: number; stockValue: number }>();
  for (const b of batches) {
    const cur = out.get(b.itemId) ?? { stock: 0, lastCost: 0, stockValue: 0 };
    cur.stock += b.qtyRemaining;
    cur.stockValue += b.qtyRemaining * b.costPrice;
    if (b.qtyIn > 0) cur.lastCost = b.costPrice;
    out.set(b.itemId, cur);
  }
  return out;
}

/** Seeds the 69-item starter catalog ONCE, when the stationery items
 * table is empty (same seed-on-first-read pattern as locations and
 * expense categories): inserts every catalog item, then one opening
 * batch per item with stock on Pyae's list, at cost 0 (the list
 * records no purchase prices). A no-op forever after — staff edits,
 * new items and counts are never overwritten. */
async function ensureStationerySeed(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select({ c: sql<number>`count(*)` })
    .from(schema.stationeryItems);
  if ((existing[0]?.c ?? 0) > 0) return;
  const itemStatements: BatchItem<"pg">[] = STATIONERY_SEED.map((s) =>
    db.insert(schema.stationeryItems).values({
      sku: s.sku,
      name: s.name,
      category: s.category,
      unit: s.unit,
      reorderLevel: s.reorderLevel,
      trackMode: s.trackMode,
      active: true,
    }),
  );
  const [f1, ...r1] = itemStatements;
  if (f1) await db.batch([f1, ...r1]);
  const rows = await db.select().from(schema.stationeryItems);
  const idBySku = new Map(rows.map((r) => [r.sku, r.id]));
  const batchStatements: BatchItem<"pg">[] = [];
  for (const s of STATIONERY_SEED) {
    if (s.openingStock <= 0) continue;
    const itemId = idBySku.get(s.sku);
    if (itemId === undefined) continue;
    batchStatements.push(
      db.insert(schema.stationeryBatches).values({
        itemId,
        purchaseId: null,
        qtyIn: s.openingStock,
        qtyRemaining: s.openingStock,
        costPrice: 0,
      }),
    );
  }
  const [f2, ...r2] = batchStatements;
  if (f2) await db.batch([f2, ...r2]);
}

const stationeryItemOut = z.object({
  id: z.number(),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  unit: z.string(),
  reorderLevel: z.number(),
  trackMode: z.string(),
  active: z.boolean(),
  stock: z.number(),
  lowStock: z.boolean(),
  lastCost: z.number().nullable(),
  stockValue: z.number().nullable(),
  // The item's own purchase price (ဝယ်ဈေး) as set in the item form —
  // 0 while never filled in. Shown to every login (the manage form
  // needs it to edit); batch-cost aggregates above stay Admin-only.
  purchasePrice: z.number(),
  // Resolved URL of the attached voucher / receipt photo, if any.
  imageUrl: z.string().nullable(),
});

export const Actions = {
  getAuthState: defineAction({
    description:
      "Login bootstrap for the POS start screen: whether any staff user exists yet. While none exists the app opens in setup mode (no login possible — the owner creates the first Admin user in the Users tab); once one exists, the app starts at the login screen and the logged-in user's role decides the view (Admin sees profit + cost prices, staff do not).",
    request: z.object({}),
    response: z.object({ hasUsers: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ c: sql<number>`count(*)` })
        .from(schema.staffUsers);
      return { hasUsers: (rows[0]?.c ?? 0) > 0 };
    },
  }),

  getCatalog: defineAction({
    description:
      "Lists all products with their options (variations), the retail selling price (the one price — no wholesale price), and live stock totals split by location (retail / wholesale / warehouse). Each option's lastCost (ဝယ်ဈေး — the most recently received batch's cost) is Admin-view only: filled in (with canViewCost true) only when viewerAuth verifies as an Admin-role login, null for every other login — Manager, Cashier and products.photo-only staff never receive a cost figure here. Callers that omit viewerAuth (Sell / Purchase / Stock pickers) always get null costs.",
    request: z.object({ viewerAuth }),
    response: z.object({
      canViewCost: z.boolean(),
      products: z.array(productOut),
    }),
    async handler(ctx, args) {
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      return { canViewCost, products: await loadCatalog(ctx, canViewCost) };
    },
  }),

  saveProduct: defineAction({
    description:
      "Creates a product (with its options/variations) or updates an existing one, including the website description, the website paused flag (paused — pushed to the website by the Phase 2 sync when the master switch is ON), and each option's SKU, barcode, retail price (the one selling price — there is no wholesale price; wholesale sales discount off retail) and unit weight in kg (weightKg — used to allocate transfer shipping into item cost by weight; 0 = not entered yet). The product photo is set separately via setProductImage so the quick-add form stays one simple save. Permission-gated (Pyae, 2026-12-11): creating needs products.add, updating an existing product needs products.edit — a products.photo-only login can do neither (photo-only staff must never reach prices); the Admin role always holds both. When the website master switch is ON, every save also queues a product auto-create payload (name / brand / category / description / options with retail price — never qty) so a new POS item appears on the website by itself; while OFF nothing is queued or sent.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      id: z.number().int().positive().optional(),
      name: z.string().trim().min(1).max(200),
      brand: z.string().trim().max(100).default(""),
      category: z.string().trim().max(100).default(""),
      description: z.string().trim().max(4000).default(""),
      lowStockThreshold: z.number().int().min(0).max(100000).default(5),
      active: z.boolean().default(true),
      paused: z.boolean().default(false),
      options: z
        .array(
          z.object({
            id: z.number().int().positive().optional(),
            name: z.string().trim().max(100).default(""),
            sku: z.string().trim().max(100).default(""),
            barcode: z.string().trim().max(100).default(""),
            price: z.number().int().min(0).max(100000000),
            weightKg: z.number().min(0).max(10000).default(0),
          }),
        )
        .min(1)
        .max(60),
      viewerAuth,
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      // Photo-only staff (products.photo) must never reach this:
      // create = products.add, edit = products.edit (prices live here).
      await requirePermission(
        ctx,
        args.viewerAuth,
        args.id ? "products.edit" : "products.add",
        args.id ? "ပစ္စည်း ပြင်ခွင့်" : "ပစ္စည်း ထည့်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      let productId = args.id;
      if (productId) {
        await db
          .update(schema.products)
          .set({
            name: args.name,
            brand: args.brand,
            category: args.category,
            description: args.description,
            lowStockThreshold: args.lowStockThreshold,
            active: args.active,
            paused: args.paused,
          })
          .where(eq(schema.products.id, productId));
      } else {
        const inserted = await db
          .insert(schema.products)
          .values({
            name: args.name,
            brand: args.brand,
            category: args.category,
            description: args.description,
            lowStockThreshold: args.lowStockThreshold,
            active: args.active,
            paused: args.paused,
          })
          .returning({ id: schema.products.id });
        productId = inserted[0]?.id;
        if (!productId) throw new Error("ပစ္စည်း သိမ်းလို့ မရပါ");
      }
      const existing = await db
        .select()
        .from(schema.productOptions)
        .where(eq(schema.productOptions.productId, productId));
      const keptIds = new Set<number>();
      for (const opt of args.options) {
        if (opt.id && existing.some((e) => e.id === opt.id)) {
          keptIds.add(opt.id);
          await db
            .update(schema.productOptions)
            .set({
              name: opt.name,
              sku: opt.sku,
              barcode: opt.barcode,
              price: opt.price,
              weightKg: opt.weightKg,
            })
            .where(eq(schema.productOptions.id, opt.id));
        } else {
          const ins = await db
            .insert(schema.productOptions)
            .values({
              productId,
              name: opt.name,
              sku: opt.sku,
              barcode: opt.barcode,
              price: opt.price,
              weightKg: opt.weightKg,
            })
            .returning({ id: schema.productOptions.id });
          const nid = ins[0]?.id;
          if (nid) keptIds.add(nid);
        }
      }
      // Remove options that were deleted in the form ONLY if they hold no
      // stock and were never sold — otherwise keep them (history integrity).
      for (const e of existing) {
        if (keptIds.has(e.id)) continue;
        const batchCount = await db
          .select({ c: sql<number>`count(*)` })
          .from(schema.batches)
          .where(eq(schema.batches.optionId, e.id));
        const soldCount = await db
          .select({ c: sql<number>`count(*)` })
          .from(schema.saleItems)
          .where(eq(schema.saleItems.optionId, e.id));
        if ((batchCount[0]?.c ?? 0) === 0 && (soldCount[0]?.c ?? 0) === 0) {
          await db.delete(schema.productOptions).where(eq(schema.productOptions.id, e.id));
        }
      }
      // Website sync: queue the product auto-create payload (a new
      // product / new option appears on the website by itself; an
      // edit only fills empty website fields) plus the per-SKU
      // price / paused items. Switch OFF = nothing queued.
      await queueWebsiteSyncForProducts(ctx, [productId], [
        ...keptIds,
        ...existing.map((e) => e.id),
      ]);
      ctx.invalidateQueries();
      return { id: productId };
    },
  }),

  setProductImage: defineAction({
    description:
      "Sets or clears a product's photo (the image the website will show) — the photo-only action (Pyae, 2026-12-11): the request is strict, so any extra field (price, name, SKU, description…) is rejected outright and nothing but the image can ever change here. Permission-gated: the login in viewerAuth must hold products.photo (the Admin role always does); products.edit / products.add alone do not open it. The client sends the picked photo as base64 (JPEG/PNG only); the bytes are stored as an owned blob and only its key is kept on the product row. Passing no image clears the photo. When the website master switch is ON, the photo change also queues the product auto-create payload with this photo as photo_base64 (null when cleared — the website only fills empty fields, so clearing here never wipes the website's photo); while OFF nothing is queued or sent.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z
      .object({
        productId: z.number().int().positive(),
        image: z
          .object({ dataBase64: z.string().min(1).max(14000000), mimeType: z.string() })
          .strict()
          .optional(),
        viewerAuth,
      })
      .strict(),
    response: z.object({ imageUrl: z.string().nullable() }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "products.photo", "Product ပုံ ထည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.products)
        .where(eq(schema.products.id, args.productId))
        .limit(1);
      const product = rows[0];
      if (!product) throw new Error("ပစ္စည်း မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      if (!args.image) {
        await db
          .update(schema.products)
          .set({ imageBlobKey: null })
          .where(eq(schema.products.id, args.productId));
        // Website sync: photo cleared → payload photo_base64 null.
        await queueWebsiteSyncForProducts(ctx, [args.productId], [], null);
        ctx.invalidateQueries();
        return { imageUrl: null };
      }
      if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png")
        throw new Error("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
      const binary = atob(args.image.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const ext = args.image.mimeType === "image/png" ? "png" : "jpg";
      const key = `product-images/${args.productId}-${Date.now()}.${ext}`;
      await ctx.blobs.put(key, bytes, { contentType: args.image.mimeType });
      await db
        .update(schema.products)
        .set({ imageBlobKey: key })
        .where(eq(schema.products.id, args.productId));
      // Website sync: this is the one moment the photo bytes pass
      // through an action (blobs have no read-bytes API), so the
      // auto-create payload captures the base64 here.
      await queueWebsiteSyncForProducts(
        ctx,
        [args.productId],
        [],
        args.image.dataBase64,
      );
      ctx.invalidateQueries();
      return { imageUrl: await ctx.blobs.getUrl(key) };
    },
  }),

  importProducts: defineAction({
    description:
      "Bulk-imports NEW products from spreadsheet rows (Excel/CSV import): rows are grouped by product name (case-insensitive) into one product with its options, appended to an existing product of the same name when there is one. ALL-OR-NOTHING (Pyae's rule): if ANY row's SKU duplicates another row in the same file or already exists in the catalog, the whole file is refused — nothing is imported — and the error lists every duplicate SKU with its reason. Existing products are never updated by an import. A legacy wholesale_price field on a row is ignored (there is no wholesale price). Stock quantities are never imported; stock enters only via purchases. Permission-gated (Pyae, 2026-12-11): products.add, like creating a product by hand — a products.photo-only login is refused. Returns how many products/options were created.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      rows: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(200),
            brand: z.string().trim().max(100).default(""),
            category: z.string().trim().max(100).default(""),
            option: z.string().trim().max(100).default(""),
            sku: z.string().trim().max(100).default(""),
            barcode: z.string().trim().max(100).default(""),
            price: z.number().int().min(0).max(100000000),
            description: z.string().trim().max(4000).default(""),
          }),
        )
        .min(1)
        .max(2000),
      viewerAuth,
    }),
    response: z.object({
      importedProducts: z.number(),
      importedOptions: z.number(),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "products.add", "ပစ္စည်း ထည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const prods = await db.select().from(schema.products);
      const opts = await db.select().from(schema.productOptions);
      const nameById = new Map(prods.map((p) => [p.id, p.name]));
      // SKU (lowercased) → name of the product that already owns it.
      const skuOwner = new Map<string, string>();
      for (const o of opts) {
        const key = o.sku.trim().toLowerCase();
        if (key) skuOwner.set(key, nameById.get(o.productId) ?? "");
      }
      const productByName = new Map(
        prods.map((p) => [p.name.trim().toLowerCase(), p] as const),
      );

      // All-or-nothing gate: scan EVERY row for a duplicate SKU (repeated
      // inside the file, or already in the catalog) BEFORE inserting
      // anything. One duplicate refuses the whole file, so a partial import
      // can never leave the catalog in an unknown half-imported state.
      const duplicates: { sku: string; reason: string }[] = [];
      const seenInFile = new Set<string>();
      for (const row of args.rows) {
        const skuKey = row.sku.trim().toLowerCase();
        if (!skuKey) continue;
        if (seenInFile.has(skuKey)) {
          duplicates.push({ sku: row.sku, reason: "ဖိုင်ထဲမှာ SKU ထပ်နေပါတယ်" });
          continue;
        }
        seenInFile.add(skuKey);
        const owner = skuOwner.get(skuKey);
        if (owner !== undefined) {
          duplicates.push({
            sku: row.sku,
            reason: `SKU ရှိပြီးသား — «${owner}» မှာ သုံးထားပါတယ်`,
          });
        }
      }
      if (duplicates.length > 0) {
        const list = duplicates
          .map((d) => `SKU ${d.sku} — ${d.reason}`)
          .join(" · ");
        throw new Error(
          `SKU ထပ်နေလို့ ဖိုင်တစ်ခုလုံး မထည့်လိုက်ပါ (တစ်ခုမှ မဝင်ပါ) — ${list}။ ပြင်ပြီး ပြန်တင်ပေးပါ`,
        );
      }

      type ImportRow = (typeof args.rows)[number];
      type Group = {
        name: string;
        brand: string;
        category: string;
        description: string;
        rows: ImportRow[];
      };
      const groups = new Map<string, Group>();
      for (const row of args.rows) {
        const key = row.name.trim().toLowerCase();
        let g = groups.get(key);
        if (!g) {
          g = {
            name: row.name,
            brand: row.brand,
            category: row.category,
            description: row.description,
            rows: [],
          };
          groups.set(key, g);
        }
        g.rows.push(row);
      }

      let importedProducts = 0;
      let importedOptions = 0;
      const importedOptionIds: number[] = [];
      const importedProductIds: number[] = [];
      for (const g of groups.values()) {
        const existing = productByName.get(g.name.trim().toLowerCase());
        let productId: number;
        if (existing) {
          // Same-name product already in the catalog: only the new options
          // are appended — the product's own fields are never overwritten.
          productId = existing.id;
        } else {
          const ins = await db
            .insert(schema.products)
            .values({
              name: g.name,
              brand: g.brand,
              category: g.category,
              description: g.description,
            })
            .returning({ id: schema.products.id });
          const nid = ins[0]?.id;
          if (!nid) throw new Error("ပစ္စည်း သိမ်းလို့ မရပါ");
          productId = nid;
          importedProducts++;
        }
        for (const row of g.rows) {
          const insOpt = await db
            .insert(schema.productOptions)
            .values({
              productId,
              name: row.option,
              sku: row.sku,
              barcode: row.barcode,
              price: row.price,
            })
            .returning({ id: schema.productOptions.id });
          const newOptionId = insOpt[0]?.id;
          if (newOptionId) importedOptionIds.push(newOptionId);
          importedOptions++;
        }
        importedProductIds.push(productId);
      }
      // Website sync: new products/options appeared — queue each
      // product's auto-create payload plus the per-SKU items.
      await queueWebsiteSyncForProducts(
        ctx,
        importedProductIds,
        importedOptionIds,
      );
      ctx.invalidateQueries();
      return { importedProducts, importedOptions };
    },
  }),

  updatePrices: defineAction({
    description:
      "Bulk price update from a re-imported price sheet (the export → edit prices in Excel → re-import flow). SKU is the key: each row is matched to an existing option by SKU (or by option id for options without a SKU) and ONLY its retail price is updated (a legacy wholesale_price field is ignored — there is no wholesale price) — no products or options are created, and nothing else about the product changes. ALL-OR-NOTHING, no skipping (Pyae's final rule, same as importProducts): if ANY row's SKU is unknown (not in the catalog) or duplicated in the file, the whole file is refused — no price changes at all — and the error lists every problem SKU. Only SKUs present in the list get their price changed; rows whose prices equal the current prices are counted as unchanged. Permission-gated (Pyae, 2026-12-11): its own products.price_update toggle — price changes are Excel-only, so this never rides on products.edit, and a products.photo-only login is refused.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      rows: z
        .array(
          z.object({
            sku: z.string().trim().max(100).default(""),
            optionId: z.number().int().positive().optional(),
            price: z.number().int().min(0).max(100000000),
          }),
        )
        .min(1)
        .max(2000),
      viewerAuth,
    }),
    response: z.object({
      updated: z.number(),
      unchanged: z.number(),
      changes: z.array(
        z.object({
          sku: z.string(),
          name: z.string(),
          oldPrice: z.number(),
          newPrice: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "products.price_update", "ဈေး Excel Update ခွင့်");
      const db = ctx.db<typeof schema>();
      const prods = await db.select().from(schema.products);
      const opts = await db.select().from(schema.productOptions);
      const nameById = new Map(prods.map((p) => [p.id, p.name]));
      const bySku = new Map<string, (typeof opts)[number]>();
      const byId = new Map<number, (typeof opts)[number]>();
      for (const o of opts) {
        byId.set(o.id, o);
        const key = o.sku.trim().toLowerCase();
        if (key) bySku.set(key, o);
      }

      // All-or-nothing gate: resolve EVERY row BEFORE changing any price.
      // An unknown SKU or a duplicate SKU refuses the whole file, so a
      // price sheet can never end up half-applied.
      const problems: { sku: string; reason: string }[] = [];
      const resolved: {
        row: (typeof args.rows)[number];
        opt: (typeof opts)[number];
      }[] = [];
      const seenOptionIds = new Set<number>();
      for (const row of args.rows) {
        // Match by option id first (exported for SKU-less options), then SKU.
        const opt =
          (row.optionId ? byId.get(row.optionId) : undefined) ??
          (row.sku ? bySku.get(row.sku.trim().toLowerCase()) : undefined);
        if (!opt) {
          problems.push({
            sku: row.sku,
            reason: "SKU မတွေ့ပါ — catalog မှာ မရှိတဲ့ SKU ပါ",
          });
          continue;
        }
        if (seenOptionIds.has(opt.id)) {
          problems.push({
            sku: row.sku || opt.sku,
            reason: "ဖိုင်ထဲမှာ SKU ထပ်နေပါတယ်",
          });
          continue;
        }
        seenOptionIds.add(opt.id);
        resolved.push({ row, opt });
      }
      if (problems.length > 0) {
        const list = problems
          .map((p) => `SKU ${p.sku || "(မပါ)"} — ${p.reason}`)
          .join(" · ");
        throw new Error(
          `ပြဿနာရှိတဲ့ SKU ပါလို့ ဖိုင်တစ်ခုလုံး update မလုပ်လိုက်ပါ (ဈေး တစ်ခုမှ မပြောင်းပါ) — ${list}။ ပြင်ပြီး ပြန်တင်ပေးပါ`,
        );
      }

      const changes: {
        sku: string;
        name: string;
        oldPrice: number;
        newPrice: number;
      }[] = [];
      let unchanged = 0;
      const priceChangedOptionIds: number[] = [];
      for (const { row, opt } of resolved) {
        if (opt.price === row.price) {
          unchanged++;
          continue;
        }
        await db
          .update(schema.productOptions)
          .set({ price: row.price })
          .where(eq(schema.productOptions.id, opt.id));
        if (opt.price !== row.price) priceChangedOptionIds.push(opt.id);
        const productName = nameById.get(opt.productId) ?? "";
        changes.push({
          sku: opt.sku,
          name: opt.name ? `${productName} — ${opt.name}` : productName,
          oldPrice: opt.price,
          newPrice: row.price,
        });
      }
      // Website sync: retail prices changed.
      await queueWebsiteSync(ctx, priceChangedOptionIds);
      ctx.invalidateQueries();
      return { updated: changes.length, unchanged, changes };
    },
  }),

  createPurchase: defineAction({
    description:
      "Records a stock-in purchase into one location (retail / wholesale / warehouse): each line becomes its own batch in that location with its own cost price and expiry date, ready for FIFO selling. When a registered supplier is chosen (supplierId), the purchase links to that supplier and counts toward their purchase due; the supplier's business name is snapshotted into the free-text supplier field. A line may also carry a sellingPrice: when present it replaces that option's RETAIL selling price in the same save (the form prefills it with the current price, so an unchanged value is a no-op). A line may also carry a weightKg (the option's unit weight in kg, prefilled from the product): a positive value saves back to the product option, so the weight is recorded once at purchase time and later stock transfers allocate shipping by it automatically. The weight is optional — a line without one still saves. Permission-gated: the login in viewerAuth must hold the purchase.add permission (the Admin role always does) — the same gate setPurchaseImage already enforces.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      supplier: z.string().trim().max(200).default(""),
      supplierId: z.number().int().positive().optional(),
      note: z.string().trim().max(500).default(""),
      location: stockLocation.default("warehouse"),
      viewerAuth,
      items: z
        .array(
          z.object({
            optionId: z.number().int().positive(),
            qty: z.number().int().positive().max(1000000),
            costPrice: z.number().int().min(0).max(100000000),
            expiryDate: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .optional(),
            sellingPrice: z.number().int().min(0).max(100000000).optional(),
            weightKg: z.number().min(0).max(10000).optional(),
          }),
        )
        .min(1)
        .max(1000),
    }),
    response: z.object({ id: z.number(), totalCost: z.number() }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "purchase.add", "Purchase ထည့်ခွင့်");
      const res = await insertPurchase(ctx, {
        ...args,
        createdBy: await verifiedLoginName(ctx, args.viewerAuth),
      });
      ctx.invalidateQueries();
      return res;
    },
  }),

  importPurchase: defineAction({
    description:
      "Imports ONE purchase from spreadsheet rows (the Add Purchase Excel/CSV import): every row names an existing product option by SKU (matched case-insensitively) with a quantity, unit cost price, optional EXP date (YYYY-MM-DD) and optional new retail selling price. ALL-OR-NOTHING (Pyae's standing rule, same as importProducts / updatePrices): if ANY row's SKU is unknown (not in the catalog) or duplicated in the file, the whole file is refused — no purchase is recorded and no price changes — and the error lists every problem SKU. A clean file creates exactly one purchase (same supplier / location header as the manual form) with one batch per row, and applies each row's sellingPrice to that option's retail price when present. Permission-gated like createPurchase: the login in viewerAuth must hold the purchase.add permission (the Admin role always does).",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      supplier: z.string().trim().max(200).default(""),
      supplierId: z.number().int().positive().optional(),
      note: z.string().trim().max(500).default(""),
      location: stockLocation.default("warehouse"),
      viewerAuth,
      rows: z
        .array(
          z.object({
            sku: z.string().trim().min(1).max(100),
            qty: z.number().int().positive().max(1000000),
            costPrice: z.number().int().min(0).max(100000000),
            expiryDate: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .optional(),
            sellingPrice: z.number().int().min(0).max(100000000).optional(),
          }),
        )
        .min(1)
        .max(500),
    }),
    response: z.object({
      id: z.number(),
      totalCost: z.number(),
      importedRows: z.number(),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "purchase.add", "Purchase ထည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const opts = await db.select().from(schema.productOptions);
      const bySku = new Map<string, (typeof opts)[number]>();
      for (const o of opts) {
        const key = o.sku.trim().toLowerCase();
        if (key) bySku.set(key, o);
      }

      // All-or-nothing gate: resolve EVERY row BEFORE writing anything.
      // An unknown SKU or a duplicate SKU refuses the whole file, so an
      // imported purchase can never end up half-recorded.
      const problems: { sku: string; reason: string }[] = [];
      const items: PurchaseLineInput[] = [];
      const seenSkus = new Set<string>();
      for (const row of args.rows) {
        const key = row.sku.trim().toLowerCase();
        if (seenSkus.has(key)) {
          problems.push({ sku: row.sku, reason: "ဖိုင်ထဲမှာ SKU ထပ်နေပါတယ်" });
          continue;
        }
        seenSkus.add(key);
        const opt = bySku.get(key);
        if (!opt) {
          problems.push({
            sku: row.sku,
            reason: "SKU မတွေ့ပါ — catalog မှာ မရှိတဲ့ SKU ပါ",
          });
          continue;
        }
        items.push({
          optionId: opt.id,
          qty: row.qty,
          costPrice: row.costPrice,
          expiryDate: row.expiryDate,
          sellingPrice: row.sellingPrice,
        });
      }
      if (problems.length > 0) {
        const list = problems
          .map((p) => `SKU ${p.sku} — ${p.reason}`)
          .join(" · ");
        throw new Error(
          `ပြဿနာရှိတဲ့ SKU ပါလို့ ဖိုင်တစ်ခုလုံး မသွင်းလိုက်ပါ (ဘာမှ မဝင်ပါ) — ${list}။ ပြင်ပြီး ပြန်တင်ပေးပါ`,
        );
      }

      const res = await insertPurchase(ctx, {
        supplier: args.supplier,
        supplierId: args.supplierId,
        note: args.note,
        location: args.location,
        items,
        createdBy: await verifiedLoginName(ctx, args.viewerAuth),
      });
      ctx.invalidateQueries();
      return { ...res, importedRows: items.length };
    },
  }),

  listPurchases: defineAction({
    description:
      "Lists recent stock-in purchases with their destination location, line items and batch details, plus each purchase's payment state: reference no, amount paid from its linked purchase payments, remaining due, and payment status (paid when the payments reach the total, due otherwise). Optional fromMs/toMs bound the list by creation date (the POS Date Range filter). Permission-gated (Pyae, 2026-12-09 — Manager has no purchase.* and must not see List Purchase at all): the login in viewerAuth must hold the purchase.view permission (the Admin role always does; setup mode open), otherwise the list is refused. Per-line unit cost prices are Admin-view only: null (with canViewCost false) unless viewerAuth verifies as an Admin-role login. Each purchase also resolves its supplier invoice / voucher photos (up to three — an invoice can be 2–3 pages): imageUrls carries the three slots in order (null for an empty slot) and imageUrl is the first attached photo (null when none).",
    request: z.object({
      limit: z.number().int().positive().max(500).default(30),
      fromMs: z.number().int().min(0).optional(),
      toMs: z.number().int().min(0).optional(),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      purchases: z.array(
        z.object({
          id: z.number(),
          referenceNo: z.string(),
          supplier: z.string(),
          supplierId: z.number().nullable(),
          note: z.string(),
          location: z.string(),
          totalCost: z.number(),
          paidAmount: z.number(),
          dueAmount: z.number(),
          paymentStatus: z.enum(["paid", "due"]),
          imageUrl: z.string().nullable(),
          imageUrls: z.array(z.string().nullable()),
          createdAt: z.string(),
          createdBy: z.string(),
          editedBy: z.string(),
          editedAt: z.string().nullable(),
          items: z.array(
            z.object({
              id: z.number(),
              optionId: z.number(),
              productName: z.string(),
              optionName: z.string(),
              qty: z.number(),
              costPrice: z.number().nullable(),
              expiryDate: z.string().nullable(),
            }),
          ),
        }),
      ),
    }),
    async handler(ctx, args) {
      // No purchase.view, no purchase list (Pyae, 2026-12-09) — the
      // client hides the tab/screen, the server refuses the data.
      await requirePermission(ctx, args.viewerAuth, "purchase.view", "Purchase ကြည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const dateConds = [
        ...(args.fromMs !== undefined
          ? [gte(schema.purchases.createdAt, new Date(args.fromMs))]
          : []),
        ...(args.toMs !== undefined
          ? [lt(schema.purchases.createdAt, new Date(args.toMs + 1))]
          : []),
      ];
      const rows = await db
        .select()
        .from(schema.purchases)
        .where(dateConds.length > 0 ? and(...dateConds) : undefined)
        .orderBy(desc(schema.purchases.id))
        .limit(args.limit);
      const catalog = await loadCatalog(ctx);
      const nameByOption = new Map<number, { productName: string; optionName: string }>();
      for (const p of catalog)
        for (const o of p.options)
          nameByOption.set(o.id, { productName: p.name, optionName: o.name });
      const paidMap = await purchasePaidMap(
        ctx,
        rows.map((r) => r.id),
      );
      const out = [];
      for (const pur of rows) {
        const items = await db
          .select()
          .from(schema.purchaseItems)
          .where(eq(schema.purchaseItems.purchaseId, pur.id));
        const paidAmount = paidMap.get(pur.id) ?? 0;
        const dueAmount = Math.max(0, pur.totalCost - paidAmount);
        const imageUrls = await purchaseImageUrls(ctx, pur);
        out.push({
          id: pur.id,
          referenceNo: purchaseRefNo(pur.id, pur.createdAt),
          supplier: pur.supplier,
          supplierId: pur.supplierId,
          note: pur.note,
          location: pur.location,
          totalCost: pur.totalCost,
          paidAmount,
          dueAmount,
          paymentStatus: (dueAmount <= 0 ? "paid" : "due") as "paid" | "due",
          imageUrl: imageUrls.find((u) => u !== null) ?? null,
          imageUrls,
          createdAt: pur.createdAt.toISOString(),
          createdBy: pur.createdBy,
          editedBy: pur.editedBy,
          editedAt: pur.editedAt ? pur.editedAt.toISOString() : null,
          items: items.map((i) => ({
            id: i.id,
            optionId: i.optionId,
            productName: nameByOption.get(i.optionId)?.productName ?? "(ဖျက်ပြီး)",
            optionName: nameByOption.get(i.optionId)?.optionName ?? "",
            qty: i.qty,
            costPrice: canViewCost ? i.costPrice : null,
            expiryDate: i.expiryDate,
          })),
        });
      }
      return { canViewCost, purchases: out };
    },
  }),

  updatePurchase: defineAction({
    description:
      "Edits an existing purchase (the Edit action in the Purchase list — both the general Yangon list and the MLM tab's list): replaces its lines (products, qty, cost price, expiry), supplier, note, and stamps editedBy / editedAt on the purchase. The original batch effect is reversed first, then the new lines are re-applied to the SAME batches (the restore-then-reapply pattern of updateSale): each kept line's batch keeps the units that already left it (sold at a Yangon location, or transferred out of MLM) and takes the new qty / cost / expiry around them. SAFETY BLOCK: when a line's new qty would leave fewer units than already left the batch (or a removed line's units already left, or a line's batch is held by a Pending transfer pick or referenced by a transfer / adjustment record), the edit is refused with a Burmese message naming the product and nothing is changed. The purchase total is recomputed, so the supplier Due (total − recorded payments) follows automatically; payments are never touched. A kept line may omit costPrice to keep its existing batch cost (staff without cost view edit blind on price); a new line must carry one. A line's sellingPrice, when present, replaces the option's RETAIL price exactly like createPurchase. A line's weightKg (unit weight in kg, prefilled from the product) saves back to the product option on a positive value, exactly like createPurchase. Permission-gated: the login in viewerAuth must hold the purchase.edit permission (the Admin role always does). The voucher photos (up to three) are NOT handled here — they stay on setPurchaseImage, which the edit form calls after saving.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      purchaseId: z.number().int().positive(),
      supplier: z.string().trim().max(200).default(""),
      supplierId: z.number().int().positive().optional(),
      note: z.string().trim().max(500).default(""),
      items: z
        .array(
          z.object({
            itemId: z.number().int().positive().optional(),
            optionId: z.number().int().positive(),
            qty: z.number().int().positive().max(1000000),
            costPrice: z.number().int().min(0).max(100000000).optional(),
            expiryDate: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .optional(),
            sellingPrice: z.number().int().min(0).max(100000000).optional(),
            weightKg: z.number().min(0).max(10000).optional(),
          }),
        )
        .min(1)
        .max(1000),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      id: z.number(),
      totalCost: z.number(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "purchase.edit",
        "Purchase ပြင်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const [purchase] = await db
        .select()
        .from(schema.purchases)
        .where(eq(schema.purchases.id, args.purchaseId))
        .limit(1);
      if (!purchase) throw new Error("Purchase မတွေ့ပါ — ပြန်စစ်ပေးပါ");

      const catalog = await loadCatalog(ctx);
      const nameByOption = new Map<number, string>();
      const optionIds = new Set<number>();
      for (const p of catalog)
        for (const o of p.options) {
          optionIds.add(o.id);
          nameByOption.set(o.id, o.name ? `${p.name} (${o.name})` : p.name);
        }

      // The original lines and their exact batches — the reversal works
      // on these batches, never on freshly created ones.
      const origItems = await db
        .select()
        .from(schema.purchaseItems)
        .where(eq(schema.purchaseItems.purchaseId, purchase.id));
      type OrigLine = {
        item: (typeof origItems)[number];
        batch: typeof schema.batches.$inferSelect;
        movedOut: number;
      };
      const origByItemId = new Map<number, OrigLine>();
      for (const item of origItems) {
        const [batch] = await db
          .select()
          .from(schema.batches)
          .where(eq(schema.batches.id, item.batchId))
          .limit(1);
        if (!batch) throw new Error("Batch တစ်ခုခု မတွေ့တော့ပါ — ပြန်စစ်ပေးပါ");
        origByItemId.set(item.id, {
          item,
          batch,
          movedOut: batch.qtyIn - batch.qtyRemaining,
        });
      }
      const origBatchIds = origItems.map((i) => i.batchId);

      // Transfer picks against the original batches: picks on a Pending
      // transfer have NOT deducted yet (the units are promised, not
      // gone), and ANY pick / adjustment line referencing a batch keeps
      // that batch in history — such a line can be re-quantified but
      // never removed.
      const pendingPickByBatch = new Map<number, number>();
      const referencedBatches = new Set<number>();
      if (origBatchIds.length > 0) {
        const picks = await db
          .select()
          .from(schema.stockTransferItemBatches)
          .where(inArray(schema.stockTransferItemBatches.batchId, origBatchIds));
        for (const pk of picks) referencedBatches.add(pk.batchId);
        const pickItemIds = [...new Set(picks.map((p) => p.itemId))];
        if (pickItemIds.length > 0) {
          const tItems = await db
            .select()
            .from(schema.stockTransferItems)
            .where(inArray(schema.stockTransferItems.id, pickItemIds));
          const transferIdByItem = new Map(tItems.map((t) => [t.id, t.transferId]));
          const transferIds = [...new Set(tItems.map((t) => t.transferId))];
          const tRows = await db
            .select()
            .from(schema.stockTransfers)
            .where(inArray(schema.stockTransfers.id, transferIds));
          const statusByTransfer = new Map(tRows.map((t) => [t.id, t.status]));
          for (const pk of picks) {
            const tid = transferIdByItem.get(pk.itemId);
            if (tid !== undefined && statusByTransfer.get(tid) === "pending") {
              pendingPickByBatch.set(
                pk.batchId,
                (pendingPickByBatch.get(pk.batchId) ?? 0) + pk.qty,
              );
            }
          }
        }
        const adjRefs = await db
          .select({ batchId: schema.stockAdjustmentItems.batchId })
          .from(schema.stockAdjustmentItems)
          .where(inArray(schema.stockAdjustmentItems.batchId, origBatchIds));
        for (const r of adjRefs) referencedBatches.add(r.batchId);
      }

      // ---- Validate EVERYTHING before writing (all-or-nothing) ----
      const seenItemIds = new Set<number>();
      const keptItemIds = new Set<number>();
      for (const line of args.items) {
        if (!optionIds.has(line.optionId))
          throw new Error("ပစ္စည်း မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        if (line.itemId === undefined) {
          if (line.costPrice === undefined)
            throw new Error(
              `${nameByOption.get(line.optionId) ?? "ပစ္စည်း"} — လိုင်းအသစ်မှာ ဝယ်ဈေး ထည့်ပါ`,
            );
          continue;
        }
        if (seenItemIds.has(line.itemId))
          throw new Error("လိုင်း ထပ်နေပါတယ် — ပြန်စစ်ပေးပါ");
        seenItemIds.add(line.itemId);
        const orig = origByItemId.get(line.itemId);
        if (!orig)
          throw new Error("မူလ Purchase လိုင်း မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        if (orig.item.optionId !== line.optionId)
          throw new Error(
            "လိုင်းရဲ့ ပစ္စည်းကို ပြောင်းလို့ မရပါ — လိုင်း ဖယ်ပြီး အသစ် ထည့်ပါ",
          );
        keptItemIds.add(line.itemId);
        const name = nameByOption.get(line.optionId) ?? "ပစ္စည်း";
        // The negative-stock block: the new qty must still cover every
        // unit that already left this batch (sold / transferred out).
        if (line.qty < orig.movedOut)
          throw new Error(
            `ပြင်လို့ မရပါ — ${name}: ${orig.movedOut} ခု ရောင်းထွက်/ရွှေ့ပြီး ဖြစ်နေလို့ အရေအတွက်ကို ${orig.movedOut} ခုအောက် လျှော့လို့ မရပါ (stock အနုတ် ဖြစ်သွားပါမယ်) — ဘာမှ မပြောင်းထားပါ`,
          );
        const pendingQty = pendingPickByBatch.get(orig.batch.id) ?? 0;
        if (line.qty - orig.movedOut < pendingQty)
          throw new Error(
            `ပြင်လို့ မရပါ — ${name}: Pending transfer မှာ ${pendingQty} ခု ရွေးထားပြီးသားမို့ အရေအတွက် အဲ့လောက် လျှော့လို့ မရပါ — ဘာမှ မပြောင်းထားပါ`,
          );
      }
      // Removed lines: nothing may have left their batch, and no
      // transfer / adjustment record may reference the batch.
      for (const orig of origByItemId.values()) {
        if (keptItemIds.has(orig.item.id)) continue;
        const name = nameByOption.get(orig.item.optionId) ?? "ပစ္စည်း";
        if (orig.movedOut > 0)
          throw new Error(
            `ပြင်လို့ မရပါ — ${name}: ${orig.movedOut} ခု ရောင်းထွက်/ရွှေ့ပြီး ဖြစ်နေလို့ ဒီလိုင်းကို ဖယ်လို့ မရပါ (stock အနုတ် ဖြစ်သွားပါမယ်) — ဘာမှ မပြောင်းထားပါ`,
          );
        if (referencedBatches.has(orig.batch.id))
          throw new Error(
            `ပြင်လို့ မရပါ — ${name} လိုင်းကို ဖယ်လို့ မရပါ: transfer / adjustment မှတ်တမ်းမှာ ဒီ batch ပါနေပါတယ် — အရေအတွက် ပြင်တာပဲ လုပ်ပါ`,
          );
      }

      // Supplier: a chosen supplier wins and snapshots its name,
      // exactly like insertPurchase; otherwise the free text stands
      // and the link clears.
      let supplierName = args.supplier;
      let supplierId: number | null = null;
      if (args.supplierId) {
        const sup = await db
          .select()
          .from(schema.suppliers)
          .where(eq(schema.suppliers.id, args.supplierId))
          .limit(1);
        if (!sup[0]) throw new Error("Supplier မတွေ့ပါ — ပြန်ရွေးပေးပါ");
        supplierId = sup[0].id;
        supplierName = sup[0].businessName;
      }

      // ---- Apply: reverse each original batch, re-apply the new
      // lines onto the same batches; new lines get fresh batches and
      // removed lines lose theirs. ----
      const statements: BatchItem<"pg">[] = [];
      let totalCost = 0;
      for (const line of args.items) {
        if (line.itemId !== undefined) {
          const orig = origByItemId.get(line.itemId);
          if (!orig) continue; // validated above — unreachable
          const cost = line.costPrice ?? orig.item.costPrice;
          totalCost += line.qty * cost;
          statements.push(
            db
              .update(schema.batches)
              .set({
                qtyIn: line.qty,
                qtyRemaining: line.qty - orig.movedOut,
                costPrice: cost,
                expiryDate: line.expiryDate ?? null,
              })
              .where(eq(schema.batches.id, orig.batch.id)),
            db
              .update(schema.purchaseItems)
              .set({
                qty: line.qty,
                costPrice: cost,
                expiryDate: line.expiryDate ?? null,
              })
              .where(eq(schema.purchaseItems.id, orig.item.id)),
          );
        } else {
          const cost = line.costPrice ?? 0; // validated above
          totalCost += line.qty * cost;
          const batchIns = await db
            .insert(schema.batches)
            .values({
              optionId: line.optionId,
              purchaseId: purchase.id,
              qtyIn: line.qty,
              qtyRemaining: line.qty,
              costPrice: cost,
              location: purchase.location,
              expiryDate: line.expiryDate ?? null,
            })
            .returning({ id: schema.batches.id });
          const batchId = batchIns[0]?.id;
          if (!batchId) throw new Error("Batch သိမ်းလို့ မရပါ");
          statements.push(
            db.insert(schema.purchaseItems).values({
              purchaseId: purchase.id,
              optionId: line.optionId,
              batchId,
              qty: line.qty,
              costPrice: cost,
              location: purchase.location,
              expiryDate: line.expiryDate ?? null,
            }),
          );
        }
        if (line.sellingPrice !== undefined) {
          statements.push(
            db
              .update(schema.productOptions)
              .set({ price: line.sellingPrice })
              .where(eq(schema.productOptions.id, line.optionId)),
          );
        }
      }
      for (const orig of origByItemId.values()) {
        if (keptItemIds.has(orig.item.id)) continue;
        statements.push(
          db
            .delete(schema.purchaseItems)
            .where(eq(schema.purchaseItems.id, orig.item.id)),
          db
            .delete(schema.batches)
            .where(eq(schema.batches.id, orig.batch.id)),
        );
      }
      statements.push(
        db
          .update(schema.purchases)
          .set({
            supplier: supplierName,
            supplierId,
            note: args.note,
            totalCost,
            // Editor stamp = the verified login name (Pyae,
            // 2026-12-11), never a client-sent name.
            editedBy: await verifiedLoginName(ctx, args.viewerAuth),
            editedAt: new Date(),
          })
          .where(eq(schema.purchases.id, purchase.id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Weights typed on the edit form's lines save back to the product
      // options, exactly like createPurchase (positive values only).
      await applyWeightOverrides(ctx, args.items);
      // Website sync: Retail stock and/or a retail price may have moved
      // (removed lines included via the original items).
      if (
        purchase.location === "retail" ||
        args.items.some((i) => i.sellingPrice !== undefined)
      )
        await queueWebsiteSync(ctx, [
          ...args.items.map((i) => i.optionId),
          ...origItems.map((i) => i.optionId),
        ]);
      ctx.invalidateQueries();
      return { ok: true as const, id: purchase.id, totalCost };
    },
  }),

  setPurchaseImage: defineAction({
    description:
      "Attaches or removes ONE of a purchase's supplier invoice / voucher photos — up to THREE photos per purchase (Pyae, 2026-12-10: an invoice is sometimes 2–3 pages; the same camera/gallery attach as the Stationery item photo and the Expense photo). The client sends the picked photo as base64 (JPEG/PNG only — snapped with the rear camera or picked from the gallery); the bytes are stored as an owned blob and only its key is kept on the purchase row. With no slot, a sent photo goes into the first empty slot (it never replaces an attached photo; a fourth is refused) and passing no image clears ALL photos. With slot (1–3), the sent photo replaces that exact slot and passing no image clears only that slot — how the UI removes one photo of three. Permission-gated: purchase.add.",
    request: z.object({
      purchaseId: z.number().int().positive(),
      slot: z.number().int().min(1).max(3).optional(),
      image: z
        .object({ dataBase64: z.string().min(1).max(14000000), mimeType: z.string() })
        .optional(),
      viewerAuth,
    }),
    response: z.object({
      imageUrl: z.string().nullable(),
      imageUrls: z.array(z.string().nullable()),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "purchase.add", "Purchase ဘောင်ချာ ပုံ ထည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.purchases)
        .where(eq(schema.purchases.id, args.purchaseId))
        .limit(1);
      if (!row) throw new Error("Purchase မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      const keys = purchaseImageKeys(row);
      // Which slot this call writes: the named slot, else (attaching)
      // the first empty one — a new pick never replaces a kept photo.
      let slotIdx: number | null = null;
      if (args.slot !== undefined) {
        slotIdx = args.slot - 1;
      } else if (args.image) {
        slotIdx = keys.findIndex((k) => k === null);
        if (slotIdx === -1)
          throw new Error(
            "ဘောင်ချာ ပုံ ၃ ပုံအထိပဲ တွဲလို့ရပါတယ် — အသစ် ထည့်ချင်ရင် ရှိပြီးသား ပုံတစ်ပုံ အရင် ဖယ်ပါ",
          );
      }
      if (!args.image) {
        // No image: clear the named slot, or every slot when unnamed.
        if (slotIdx === null) keys.fill(null);
        else keys[slotIdx] = null;
      } else {
        if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png")
          throw new Error("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
        const binary = atob(args.image.dataBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const ext = args.image.mimeType === "image/png" ? "png" : "jpg";
        const key = `purchase-images/${args.purchaseId}-${Date.now()}.${ext}`;
        await ctx.blobs.put(key, bytes, { contentType: args.image.mimeType });
        // slotIdx is set whenever an image is sent (named or first empty).
        if (slotIdx !== null) keys[slotIdx] = key;
      }
      await db
        .update(schema.purchases)
        .set({
          imageBlobKey: keys[0] ?? null,
          imageBlobKey2: keys[1] ?? null,
          imageBlobKey3: keys[2] ?? null,
        })
        .where(eq(schema.purchases.id, args.purchaseId));
      ctx.invalidateQueries();
      const imageUrls = await purchaseImageUrls(ctx, {
        imageBlobKey: keys[0] ?? null,
        imageBlobKey2: keys[1] ?? null,
        imageBlobKey3: keys[2] ?? null,
      });
      return {
        imageUrl: imageUrls.find((u) => u !== null) ?? null,
        imageUrls,
      };
    },
  }),

  getPurchasePayments: defineAction({
    description:
      "Returns one purchase's View Payments detail (the popup behind the Paid/Due badge in List Purchase): supplier name + mobile, reference no, date, location, total, paid so far, remaining due, payment status, the supplier's advance balance, and every payment recorded against this purchase (newest first) with its auto reference no. Permission-gated like listPurchases (Pyae, 2026-12-09): the login in viewerAuth must hold purchase.view (the Admin role always does; setup mode open).",
    request: z.object({
      purchaseId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({
      purchase: z.object({
        id: z.number(),
        referenceNo: z.string(),
        supplier: z.string(),
        supplierId: z.number().nullable(),
        supplierMobile: z.string(),
        location: z.string(),
        totalCost: z.number(),
        paidAmount: z.number(),
        dueAmount: z.number(),
        paymentStatus: z.enum(["paid", "due"]),
        advanceBalance: z.number(),
        createdAt: z.string(),
      }),
      payments: z.array(paymentOut),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "purchase.view", "Purchase ကြည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [pur] = await db
        .select()
        .from(schema.purchases)
        .where(eq(schema.purchases.id, args.purchaseId))
        .limit(1);
      if (!pur) throw new Error("Purchase မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      let supplierMobile = "";
      let advanceBalance = 0;
      if (pur.supplierId) {
        const [sup] = await db
          .select()
          .from(schema.suppliers)
          .where(eq(schema.suppliers.id, pur.supplierId))
          .limit(1);
        if (sup) {
          supplierMobile = sup.mobile;
          const money = await supplierMoney(ctx, sup.id, sup.openingBalance);
          advanceBalance = money.advance;
        }
      }
      const payRows = await db
        .select()
        .from(schema.purchasePayments)
        .where(eq(schema.purchasePayments.purchaseId, pur.id))
        .orderBy(desc(schema.purchasePayments.paidAt), desc(schema.purchasePayments.id));
      const paidAmount = payRows.reduce((s, p) => s + p.amount, 0);
      const dueAmount = Math.max(0, pur.totalCost - paidAmount);
      return {
        purchase: {
          id: pur.id,
          referenceNo: purchaseRefNo(pur.id, pur.createdAt),
          supplier: pur.supplier,
          supplierId: pur.supplierId,
          supplierMobile,
          location: pur.location,
          totalCost: pur.totalCost,
          paidAmount,
          dueAmount,
          paymentStatus: (dueAmount <= 0 ? "paid" : "due") as "paid" | "due",
          advanceBalance,
          createdAt: pur.createdAt.toISOString(),
        },
        payments: await Promise.all(
          payRows.map(async (p) => ({
            id: p.id,
            referenceNo: p.referenceNo,
            amount: p.amount,
            method: p.method,
            note: p.note,
            paidAt: p.paidAt.toISOString(),
            imageUrl: await paymentImageUrl(ctx, p.imageBlobKey),
            // AI payment check is sale-voucher only.
            statementImageUrl: null,
            aiCheckStatus: "",
            aiCheck: null,
            aiOverrideBy: "",
          })),
        ),
      };
    },
  }),

  addPurchasePayment: defineAction({
    description:
      "Records a payment against ONE purchase (the Add payment form in View Payments): amount (prefilled client-side with the remaining due), method (a code from the Settings → Payment Methods registry), paid-on date, note and an optional payment screenshot / receipt photo (image, JPEG/PNG — stored as an owned blob). Split transfers (Pyae, 2026-12-10): pass `lines` (2–10 entries, each with its own amount/method/paid-on/note/screenshot) to record several payment lines in ONE save — each line becomes its own payment record with its own reference no, and the lines' total may not exceed the remaining due; without `lines` the single amount/method/note/paidAt/image fields are used. Payments are partial-friendly: any total up to the remaining due is accepted. Each payment gets an auto reference no (PP-YYYYMMDD-NNNN) and also counts toward the supplier's total paid when the purchase is linked to a supplier. Permission-gated like voucher Edit: the login in viewerAuth must hold the purchase.payment permission (the Admin role always does).",
    request: z.object({
      purchaseId: z.number().int().positive(),
      amount: z.number().int().positive().max(1000000000),
      method: paymentMethod.default("cash"),
      note: z.string().trim().max(500).default(""),
      paidAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      image: paymentImage,
      lines: paymentLines,
      viewerAuth,
    }),
    response: z.object({
      id: z.number(),
      referenceNo: z.string(),
      ids: z.array(z.number()),
      referenceNos: z.array(z.string()),
      paidAmount: z.number(),
      dueAmount: z.number(),
      paymentStatus: z.enum(["paid", "due"]),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "purchase.payment", "Payment ထည့်ခွင့်");
      const lines =
        args.lines && args.lines.length > 0
          ? args.lines
          : [
              {
                amount: args.amount,
                method: args.method,
                note: args.note,
                paidAt: args.paidAt,
                image: args.image,
              },
            ];
      for (const line of lines) await requirePaymentMethod(ctx, line.method);
      const db = ctx.db<typeof schema>();
      const [pur] = await db
        .select()
        .from(schema.purchases)
        .where(eq(schema.purchases.id, args.purchaseId))
        .limit(1);
      if (!pur) throw new Error("Purchase မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      const paidMap = await purchasePaidMap(ctx, [pur.id]);
      const paidBefore = paidMap.get(pur.id) ?? 0;
      const dueBefore = Math.max(0, pur.totalCost - paidBefore);
      if (dueBefore <= 0)
        throw new Error("ဒီ purchase က ငွေ အကုန် ပေးပြီးသားပါ — ကျန်ငွေ မရှိပါ");
      const linesTotal = lines.reduce((s, l) => s + l.amount, 0);
      if (linesTotal > dueBefore)
        throw new Error(
          lines.length > 1
            ? `ပေးငွေ စုစုပေါင်း ${linesTotal.toLocaleString("en-US")} Ks က ကျန်ငွေ ${dueBefore.toLocaleString("en-US")} Ks ထက် များနေပါတယ် — လိုင်းတွေ ပြန်စစ်ပေးပါ`
            : `ပေးငွေ က ကျန်ငွေ ${dueBefore.toLocaleString("en-US")} Ks ထက် များနေပါတယ် — ကျန်ငွေ အတိအကျ ပဲ ထည့်ပါ`,
        );
      // Validate + store every line's screenshot BEFORE inserting any
      // line, so a bad image can't leave a half-entered split behind.
      const imageBlobKeys: (string | null)[] = [];
      for (const line of lines)
        imageBlobKeys.push(await storePaymentImage(ctx, "purchase", line.image));
      const ids: number[] = [];
      const referenceNos: string[] = [];
      for (const [i, line] of lines.entries()) {
        // Counted from today's rows, so generating each ref right
        // before its insert keeps the sequence unique across lines.
        const referenceNo = await nextPaymentRef(ctx, "purchase");
        const paidAt = line.paidAt
          ? new Date(`${line.paidAt}T12:00:00`)
          : new Date();
        const ins = await db
          .insert(schema.purchasePayments)
          .values({
            purchaseId: pur.id,
            amount: line.amount,
            method: line.method,
            note: line.note,
            imageBlobKey: imageBlobKeys[i] ?? null,
            referenceNo,
            paidAt,
          })
          .returning({ id: schema.purchasePayments.id });
        const id = ins[0]?.id;
        if (!id) throw new Error("ငွေပေးချေမှု သိမ်းလို့ မရပါ");
        ids.push(id);
        referenceNos.push(referenceNo);
      }
      const paidAmount = paidBefore + linesTotal;
      const dueAmount = Math.max(0, pur.totalCost - paidAmount);
      ctx.invalidateQueries();
      return {
        id: ids[0] ?? 0,
        referenceNo: referenceNos[0] ?? "",
        ids,
        referenceNos,
        paidAmount,
        dueAmount,
        paymentStatus: (dueAmount <= 0 ? "paid" : "due") as "paid" | "due",
      };
    },
  }),

  updatePurchasePayment: defineAction({
    description:
      "Edits one purchase payment (amount, method, paid-on date, note, screenshot photo — a sent image replaces it, removeImage clears it) from the View Payments list. The new amount may not push the purchase's total paid above its total cost. Permission-gated: the login in viewerAuth must hold the purchase.payment permission (the Admin role always does).",
    request: z.object({
      paymentId: z.number().int().positive(),
      amount: z.number().int().positive().max(1000000000),
      method: paymentMethod.default("cash"),
      note: z.string().trim().max(500).default(""),
      paidAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      image: paymentImage,
      removeImage: z.boolean().default(false),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "purchase.payment", "Payment ပြင်ခွင့်");
      await requirePaymentMethod(ctx, args.method);
      const db = ctx.db<typeof schema>();
      const [pay] = await db
        .select()
        .from(schema.purchasePayments)
        .where(eq(schema.purchasePayments.id, args.paymentId))
        .limit(1);
      if (!pay) throw new Error("Payment မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      const [pur] = await db
        .select()
        .from(schema.purchases)
        .where(eq(schema.purchases.id, pay.purchaseId))
        .limit(1);
      if (!pur) throw new Error("Purchase မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      const paidMap = await purchasePaidMap(ctx, [pur.id]);
      const paidOthers = (paidMap.get(pur.id) ?? 0) - pay.amount;
      if (paidOthers + args.amount > pur.totalCost)
        throw new Error(
          `ပေးငွေ ပြင်လိုက်ရင် စုစုပေါင်း ပေးပြီးငွေ က purchase စုစုပေါင်း ${pur.totalCost.toLocaleString("en-US")} Ks ထက် ကျော်သွားပါမယ်`,
        );
      const newImageKey = await storePaymentImage(ctx, "purchase", args.image);
      await db
        .update(schema.purchasePayments)
        .set({
          amount: args.amount,
          method: args.method,
          note: args.note,
          ...(newImageKey
            ? { imageBlobKey: newImageKey }
            : args.removeImage
              ? { imageBlobKey: null }
              : {}),
          ...(args.paidAt ? { paidAt: new Date(`${args.paidAt}T12:00:00`) } : {}),
        })
        .where(eq(schema.purchasePayments.id, args.paymentId));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deletePurchasePayment: defineAction({
    description:
      "Deletes one purchase payment from the View Payments list; the purchase's due grows back by that amount and its status returns to Due if it was Paid. Permission-gated: the login in viewerAuth must hold the purchase.payment permission (the Admin role always does).",
    request: z.object({ paymentId: z.number().int().positive(), viewerAuth }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "purchase.payment", "Payment ဖျက်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [pay] = await db
        .select()
        .from(schema.purchasePayments)
        .where(eq(schema.purchasePayments.id, args.paymentId))
        .limit(1);
      if (!pay) throw new Error("Payment မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      await db
        .delete(schema.purchasePayments)
        .where(eq(schema.purchasePayments.id, args.paymentId));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  getOptionBatches: defineAction({
    description:
      "Lists the live batches of one product option at one location in FIFO order (earliest expiry first, no-expiry last), so the Add Stock Transfer form can show stock grouped by expiry and let the user pick exactly which batches move. Batch cost price is Admin-view only: null unless viewerAuth verifies as an Admin-role login.",
    request: z.object({
      optionId: z.number().int().positive(),
      location: stockLocation,
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      batches: z.array(
        z.object({
          id: z.number(),
          qtyRemaining: z.number(),
          costPrice: z.number().nullable(),
          expiryDate: z.string().nullable(),
          daysToExpiry: z.number().nullable(),
          receivedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.batches)
        .where(
          and(
            eq(schema.batches.optionId, args.optionId),
            eq(schema.batches.location, args.location),
            sql`${schema.batches.qtyRemaining} > 0`,
          ),
        )
        .orderBy(
          sql`(${schema.batches.expiryDate} is null)`,
          asc(schema.batches.expiryDate),
          asc(schema.batches.receivedAt),
          asc(schema.batches.id),
        );
      const todayMs = new Date(`${args.today}T00:00:00`).getTime();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      return {
        canViewCost,
        batches: rows.map((b) => ({
          id: b.id,
          qtyRemaining: b.qtyRemaining,
          costPrice: canViewCost ? b.costPrice : null,
          expiryDate: b.expiryDate,
          daysToExpiry: b.expiryDate
            ? Math.round((new Date(`${b.expiryDate}T00:00:00`).getTime() - todayMs) / 86400000)
            : null,
          receivedAt: b.receivedAt.toISOString(),
        })),
      };
    },
  }),

  listTransferStaff: defineAction({
    description:
      "Lists the ACTIVE staff users for the transfer mover/checker pickers (Pyae, 2026-12-11): id, name, Admin flag, access locations and primary location — the client filters to the source location for the mover (ရွှေ့သူ) dropdown and the destination location for the checker (လက်ခံစစ်ဆေးသူ) dropdown, always including Admins, and falls back to all active staff when nobody belongs to that location yet. Also returns the verified login's own id/Admin/location membership so the client can hide the Received button from source-side staff (the server enforces the same destination-only rule in receiveTransfer regardless). No phone, salary or hash ever leaves here. Permission-gated: stock.transfer or stock.transfer_receive (setup mode open).",
    request: z.object({ viewerAuth }),
    response: z.object({
      staff: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          isAdmin: z.boolean(),
          accessLocations: z.array(z.string()),
          primaryLocation: z.string(),
        }),
      ),
      me: z
        .object({
          id: z.number(),
          name: z.string(),
          isAdmin: z.boolean(),
          accessLocations: z.array(z.string()),
          primaryLocation: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx, args) {
      const perms = await viewerPermissions(ctx, args.viewerAuth);
      if (!perms.has("stock.transfer") && !perms.has("stock.transfer_receive"))
        throw new Error(
          "Transfer ဝန်ထမ်း စာရင်း ကြည့်ခွင့် မရှိပါ — stock.transfer သို့မဟုတ် stock.transfer_receive permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
        );
      const staff = await activeStaff(ctx);
      const me = await verifiedLoginUser(ctx, args.viewerAuth);
      return { staff, me };
    },
  }),

  createTransfer: defineAction({
    description:
      "Creates a stock transfer document: auto Reference No (ST-YYYYMMDD-NNNN), from/to locations, shipping charges (the trip's TOTAL transport cost), notes, and one or more product lines. The creator is stamped server-side from the verified login (never client-sent); moverUserId picks the mover/issuer (ရွှေ့သူ/ထုတ်ပေးသူ) from the source location's active staff (re-validated server-side; an Admin may always be picked) — creator + mover print on the one transfer sheet that travels with the goods — each line moves the EXACT source batches the user picked (grouped by expiry, FIFO). Owner-approval gate (Pyae, 2026-12-09): a transfer is ALWAYS created Pending (the awaiting-approval queue, no stock moves) — creating it already In Transit / Completed is refused; only approveTransfer (logged-in Admin account) sends it, deducting the picked batches at the source, and receiveTransfer then lands it at the destination. Shipping treatment splits by route (Pyae, 2026-12-04): on an MLM transfer (From is MLM Warehouse) company-paid shipping is NEVER a Delivery expense — it is allocated BY WEIGHT (kg) into the destination batch cost (batch cost + transport per unit, from each option's weightKg) when the goods land at receipt; a line may carry weightKg (the unit weight typed on the transfer form), which saves back to the product option, and a company-paid MLM trip with shipping > 0 refuses any line whose product has no weight yet. On a NORMAL (Yangon internal) transfer there is no kg allocation and no weight requirement: company-paid shipping is recorded as an auto Delivery expense row in the same write. Permission-gated: the login in viewerAuth must hold the stock.transfer permission (the Admin role always does).",
    request: z.object({
      fromLocation: stockLocation,
      toLocation: stockLocation,
      status: z.enum(schema.TRANSFER_STATUSES).default("pending"),
      shippingCharges: z.number().int().min(0).max(100000000).default(0),
      shippingPaidBy: z.enum(["company", "other"]).default("company"),
      note: z.string().trim().max(500).default(""),
      // Mover / issuer (ရွှေ့သူ/ထုတ်ပေးသူ): staff user id picked
      // from the source location's active staff — validated
      // server-side (requirePickedStaff). The creator is NOT sent:
      // it is the verified login, stamped by the server.
      moverUserId: z.number().int().positive().optional(),
      viewerAuth,
      items: z
        .array(
          z.object({
            optionId: z.number().int().positive(),
            // Unit weight (kg) typed on the transfer line — saves back
            // to the product option (see applyWeightOverrides).
            weightKg: z.number().min(0).max(10000).optional(),
            batches: z
              .array(
                z.object({
                  batchId: z.number().int().positive(),
                  qty: z.number().int().positive().max(1000000),
                }),
              )
              .min(1)
              .max(100),
          }),
        )
        .min(1)
        .max(100),
    }),
    response: z.object({
      ok: z.literal(true),
      transferId: z.number(),
      referenceNo: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; transferId: number; referenceNo: string }> {
      await requirePermission(ctx, args.viewerAuth, "stock.transfer", "Stock Transfer လုပ်ခွင့်");
      // Owner-approval gate (2026-12-09): submission is Pending only —
      // stock leaves the source only when an Admin approves the send
      // (approveTransfer), never at creation.
      if (args.status !== "pending")
        throw new Error(
          "Transfer ကို Pending (ခွင့်ပြုစောင့်) အနေနဲ့ပဲ တင်လို့ ရပါတယ် — Admin က ခွင့်ပြုမှ In Transit ဖြစ်ပြီး stock ထွက်ပါမယ်",
        );
      const db = ctx.db<typeof schema>();
      if (args.fromLocation === args.toLocation)
        throw new Error("နေရာ အတူတူကို ရွှေ့လို့ မရပါ — တခြားနေရာ ရွေးပါ");
      await requireStockLocation(ctx, args.fromLocation);
      await requireStockLocation(ctx, args.toLocation);
      // Creator = the verified login (Pyae, 2026-12-11); mover = the
      // picked source-side staff member, re-validated here.
      const creator = await verifiedLoginUser(ctx, args.viewerAuth);
      const mover = await requirePickedStaff(
        ctx,
        args.moverUserId,
        args.fromLocation,
        "ရွှေ့သူ/ထုတ်ပေးသူ",
      );
      const catalog = await loadCatalog(ctx);
      const nameByOption = new Map<number, string>();
      for (const p of catalog)
        for (const o of p.options)
          nameByOption.set(o.id, o.name ? `${p.name} (${o.name})` : p.name);

      // Validate every picked batch against live stock before writing
      // anything, so a bad pick rejects the whole transfer.
      type Pick = { batchId: number; qty: number; costPrice: number; expiryDate: string | null; purchaseId: number | null };
      const lines: { optionId: number; qty: number; picks: Pick[] }[] = [];
      const seenBatch = new Set<number>();
      for (const item of args.items) {
        if (!nameByOption.has(item.optionId))
          throw new Error("ပစ္စည်း တစ်ခုခု မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        const picks: Pick[] = [];
        let lineQty = 0;
        for (const pick of item.batches) {
          if (seenBatch.has(pick.batchId))
            throw new Error("Batch တစ်ခုတည်း နှစ်ခါ ရွေးထားပါတယ် — ပြန်စစ်ပေးပါ");
          seenBatch.add(pick.batchId);
          const [b] = await db
            .select()
            .from(schema.batches)
            .where(eq(schema.batches.id, pick.batchId))
            .limit(1);
          if (!b || b.optionId !== item.optionId || b.location !== args.fromLocation)
            throw new Error(
              `${nameByOption.get(item.optionId)} — ရွေးထားတဲ့ batch က ${locLabel(args.fromLocation)} မှာ မရှိပါ`,
            );
          if (pick.qty > b.qtyRemaining)
            throw new Error(
              `${nameByOption.get(item.optionId)} — batch မှာ ${b.qtyRemaining} ပဲ ကျန်ပါတယ်၊ ${pick.qty} ရွှေ့လို့ မရပါ`,
            );
          picks.push({
            batchId: b.id,
            qty: pick.qty,
            costPrice: b.costPrice,
            expiryDate: b.expiryDate,
            purchaseId: b.purchaseId,
          });
          lineQty += pick.qty;
        }
        lines.push({ optionId: item.optionId, qty: lineQty, picks });
      }

      // Weights typed on the lines save back to the products. The
      // by-kg shipping shares are settled when the goods LAND (receipt
      // recomputes them from the counts that actually arrive); this
      // call validates up front that a company-paid MLM trip with
      // shipping has a weight for every line, so a Pending submission
      // never waits for approval only to fail at receipt.
      await applyWeightOverrides(ctx, args.items);
      await computeTransportPerUnit(
        ctx,
        {
          shippingCharges: args.shippingCharges,
          shippingPaidBy: args.shippingPaidBy,
          fromLocation: args.fromLocation,
          toLocation: args.toLocation,
        },
        lines.flatMap((l) => l.picks.map((p) => ({ optionId: l.optionId, qty: p.qty }))),
      );

      const now = new Date();
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayEnd = new Date(dayStart.getTime() + 86400000);
      const todays = await db
        .select({ id: schema.stockTransfers.id })
        .from(schema.stockTransfers)
        .where(
          and(
            gte(schema.stockTransfers.createdAt, dayStart),
            lt(schema.stockTransfers.createdAt, dayEnd),
          ),
        );
      const referenceNo = transferRefFor(now, todays.length + 1);

      // Header + lines + batch picks first (batch() has no RETURNING, so
      // ids are read back after each insert, matching createPurchase).
      const [header] = await db
        .insert(schema.stockTransfers)
        .values({
          referenceNo,
          status: "pending",
          fromLocation: args.fromLocation,
          toLocation: args.toLocation,
          shippingCharges: args.shippingCharges,
          shippingPaidBy: args.shippingPaidBy,
          note: args.note,
          createdBy: creator?.name ?? "",
          createdByUserId: creator?.id ?? null,
          moverUserId: mover?.id ?? null,
          moverName: mover?.name ?? "",
          // Step log stamps stay empty until the Admin approves the
          // send (approveTransfer) and the destination receives it.
          sentBy: "",
          sentAt: null,
          receivedBy: "",
          receivedAt: null,
          createdAt: now,
        })
        .returning({ id: schema.stockTransfers.id });
      if (!header) throw new Error("Transfer သိမ်းလို့ မရပါ — ပြန်ကြိုးစားပါ");
      const transferId = header.id;

      const statements: BatchItem<"pg">[] = [];
      for (const line of lines) {
        const [itemRow] = await db
          .insert(schema.stockTransferItems)
          .values({ transferId, optionId: line.optionId, qty: line.qty })
          .returning({ id: schema.stockTransferItems.id });
        if (!itemRow) throw new Error("Transfer သိမ်းလို့ မရပါ — ပြန်ကြိုးစားပါ");
        for (const pick of line.picks) {
          // Pending submission: no stock moves and no destination batch
          // exists yet — approval deducts the source, receipt creates
          // the destination batch (with its by-kg transport share on an
          // MLM trip).
          statements.push(
            db.insert(schema.stockTransferItemBatches).values({
              itemId: itemRow.id,
              batchId: pick.batchId,
              qty: pick.qty,
              costPrice: pick.costPrice,
              expiryDate: pick.expiryDate,
              receivedQty: null,
              destBatchId: null,
              transportPerUnit: 0,
            }),
          );
        }
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Shipping money (Pyae, 2026-12-04): an MLM trip's company-paid
      // transport was allocated by kg into the destination batch costs
      // above (or lands at receipt); a NORMAL trip's company-paid
      // shipping posts to its auto Delivery expense row instead.
      await syncTransferDeliveryExpense(ctx, {
        id: transferId,
        referenceNo,
        fromLocation: args.fromLocation,
        toLocation: args.toLocation,
        shippingCharges: args.shippingCharges,
        shippingPaidBy: args.shippingPaidBy,
      });
      ctx.invalidateQueries();
      return { ok: true as const, transferId, referenceNo };
    },
  }),

  updateTransferStatus: defineAction({
    description:
      "Changes a stock transfer's status (the List view's quick control). → pending returns everything to the source (out of the destination first when completed, taking back exactly the received units) and clears the send-approval stamps, so sending again needs a fresh approval. Pending → In Transit / Completed is REFUSED here (owner-approval gate, 2026-12-09): a Pending transfer is sent only by approveTransfer, pressed by a logged-in Admin account. In Transit → Completed is REFUSED here: receipt must be confirmed with receiveTransfer so the destination counts what arrived. Moving OUT of Completed (back to Pending or In Transit) is Admin-only: the request must carry adminApproval (phone + PIN of a staff user holding the Admin role), verified server-side — that approval is the authorization for the backward move, so no role permission is asked of the caller there. Every other status change is permission-gated: the login in viewerAuth must hold the stock.transfer permission (the Admin role always does). A backward move out of Completed is also blocked when the destination no longer holds all the received units (e.g. some were already sold there), and it deletes the receipt's auto shortfall adjustment.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      transferId: z.number().int().positive(),
      status: z.enum(schema.TRANSFER_STATUSES),
      adminApproval: adminApproval.optional(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), status: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; status: string }> {
      const db = ctx.db<typeof schema>();
      const [t] = await db
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, args.transferId))
        .limit(1);
      if (!t) throw new Error("Transfer မတွေ့ပါ");
      if (t.status === args.status) throw new Error("Status က အတူတူပဲ ဖြစ်နေပါတယ်");
      // Owner-approval gate (2026-12-09): Pending never moves forward
      // through the plain status control — approveTransfer is the only
      // way stock leaves the source.
      if (t.status === "pending")
        throw new Error(
          "ဒီ transfer က Admin ခွင့်ပြုချက် စောင့်နေပါတယ် — Admin account နဲ့ login ဝင်ပြီး «ခွင့်ပြုမယ်» နှိပ်မှ In Transit ဖြစ်ပါမယ်",
        );
      // Actor stamp = the verified login name; on the Admin-gated
      // move out of Completed it is the approving Admin's name
      // (Pyae, 2026-12-11 — never a client-sent name).
      let actorName = await verifiedLoginName(ctx, args.viewerAuth);
      if (t.status === "completed")
        actorName =
          (await requireAdminApproval(ctx, args.adminApproval)) || actorName;
      else
        await requirePermission(ctx, args.viewerAuth, "stock.transfer", "Stock Transfer လုပ်ခွင့်");
      const statements = await transitionStatements(ctx, t, args.status, actorName);
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Website sync: Retail stock may have moved.
      await queueWebsiteSyncForTransfer(ctx, args.transferId);
      ctx.invalidateQueries();
      return { ok: true as const, status: args.status };
    },
  }),

  approveTransfer: defineAction({
    description:
      "Approves a Pending stock transfer's send (owner-approval gate, Pyae, 2026-12-09): the transfer moves Pending → In Transit and the picked batches are deducted at the source — this is the ONLY way stock leaves on a transfer. The login in viewerAuth must hold the Admin role (managers do not count, no Roles toggle); no phone+PIN re-entry — the logged-in Admin account pressing Approve is the identity check, re-verified server-side from viewerAuth. Stamps approved_by / approved_at (clearing any earlier rejection stamp) with the approving Admin login's name, stamps the sender as the picked mover (ရွှေ့သူ), and writes the decision to the approval log. Receiving afterwards needs no second approval. Applies to all transfers, MLM included.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      transferId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), referenceNo: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; referenceNo: string }> {
      const approver = await requireAdminLogin(
        ctx,
        args.viewerAuth,
        "Transfer ခွင့်ပြုတာ",
      );
      const db = ctx.db<typeof schema>();
      const [t] = await db
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, args.transferId))
        .limit(1);
      if (!t) throw new Error("Transfer မတွေ့ပါ");
      if (t.status !== "pending")
        throw new Error(
          t.status === "in_transit"
            ? "ဒီ transfer က ပို့ပြီးသားပါ — In Transit ဖြစ်နေပါပြီ"
            : "ဒီ transfer က လက်ခံပြီးသားပါ — Received ဖြစ်နေပါပြီ",
        );
      const now = new Date();
      // sent_by stamps the picked mover (transitionStatements
      // prefers moverName); the approver is stamped separately below.
      const statements = await transitionStatements(
        ctx,
        t,
        "in_transit",
        approver,
      );
      statements.push(
        db
          .update(schema.stockTransfers)
          .set({
            approvedBy: approver,
            approvedAt: now,
            rejectedBy: "",
            rejectedAt: null,
            rejectReason: "",
          })
          .where(eq(schema.stockTransfers.id, t.id)),
        db.insert(schema.stockTransferApprovalLog).values({
          transferId: t.id,
          action: "approved",
          actorName: approver,
          reason: "",
          createdAt: now,
        }),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Website sync: stock left the source (Retail in_stock may drop).
      await queueWebsiteSyncForTransfer(ctx, t.id);
      ctx.invalidateQueries();
      return { ok: true as const, referenceNo: t.referenceNo };
    },
  }),

  rejectTransfer: defineAction({
    description:
      "Rejects a Pending stock transfer (owner-approval gate, Pyae, 2026-12-09): the transfer STAYS Pending — no stock moves — so staff can edit it and resubmit (deleting it is Admin-only). The login in viewerAuth must hold the Admin role (managers do not count, no Roles toggle, no phone+PIN re-entry — the logged-in Admin account is the identity check, re-verified server-side). Stamps rejected_by / rejected_at / reject_reason on the header (an optional reason staff can read) and writes the decision to the approval log, where it remains even after the transfer is edited and resubmitted. Applies to all transfers, MLM included.",
    request: z.object({
      transferId: z.number().int().positive(),
      reason: z.string().trim().max(500).default(""),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), referenceNo: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; referenceNo: string }> {
      const rejecter = await requireAdminLogin(
        ctx,
        args.viewerAuth,
        "Transfer Reject လုပ်တာ",
      );
      const db = ctx.db<typeof schema>();
      const [t] = await db
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, args.transferId))
        .limit(1);
      if (!t) throw new Error("Transfer မတွေ့ပါ");
      if (t.status !== "pending")
        throw new Error(
          "ပို့ပြီးသား transfer ကို Reject လုပ်လို့ မရပါ — Pending (ခွင့်ပြုစောင့်) ဖြစ်နေတဲ့ transfer ကိုပဲ Reject လုပ်လို့ ရပါတယ်",
        );
      const now = new Date();
      await db.batch([
        db
          .update(schema.stockTransfers)
          .set({
            rejectedBy: rejecter,
            rejectedAt: now,
            rejectReason: args.reason,
          })
          .where(eq(schema.stockTransfers.id, t.id)),
        db.insert(schema.stockTransferApprovalLog).values({
          transferId: t.id,
          action: "rejected",
          actorName: rejecter,
          reason: args.reason,
          createdAt: now,
        }),
      ]);
      ctx.invalidateQueries();
      return { ok: true as const, referenceNo: t.referenceNo };
    },
  }),

  receiveTransfer: defineAction({
    description:
      "Confirms receipt of an In Transit stock transfer at its destination (the receive-confirm step): the receiver counts every picked batch — each line carries the RECEIVED qty for one pick (prefilled with the sent qty in the UI, editable down to 0; more than sent is refused). Destination batches are created with exactly the received quantities (expiry preserved), each pick records its received_qty, and the header is stamped received_by / received_at and moves to Completed. On an MLM transfer the trip's company-paid shipping is settled HERE, by kg (Pyae, 2026-12-03): the rate is the total shipping ÷ total kg shipped, each RECEIVED unit's destination batch cost = source batch cost + its per-unit share, and each pick records transport_per_unit. On a NORMAL transfer there is no kg settlement — destination batches land at the plain source batch cost and the shipping stays in the transfer's auto Delivery expense row. Any shortfall (received < sent across the transfer) is auto-recorded in the same write as a Stock Adjustment document: reason transfer_shortfall, located at the destination, created by the receiver, lines carrying sent as system qty and received as counted qty against the source batch at the LANDED cost (batch cost + transport per unit on an MLM transfer), so on an MLM trip the transport paid for lost units sits in the adjustment loss — never silently swallowed (no batch qty changes — the source was already deducted at send). Only an In Transit transfer can be received. Destination-only control (Pyae, 2026-12-11): only staff belonging to the destination location may receive — the creator and the mover (source side) are refused server-side; an Admin login may always receive. The receive must carry checkerUserId (လက်ခံစစ်ဆေးသူ, picked from destination staff, re-validated here) plus evidence photos attached BEFORE Received: sheetImage (the one printed transfer sheet that travelled with the goods) and goodsImages (1–3 photos of the received goods, JPEG/PNG, stored as owned blobs). The header stamps received_by from the verified LOGIN (the supervisor who tapped Received), checker_name from the pick, and the photo keys. Returns the shortfall total and the adjustment's Reference No when one was written. Permission-gated: the login in viewerAuth must hold the stock.transfer_receive permission (the Admin role always does) — receiving confirms stock in and writes the shortfall adjustment, so it is its own Roles toggle, separate from stock.transfer.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      transferId: z.number().int().positive(),
      // Checker (လက်ခံစစ်ဆေးသူ): staff user id picked from the
      // destination location's active staff — validated server-side.
      // The receiver (Received နှိပ်သူ) is NOT sent: it is the
      // verified login, stamped by the server.
      checkerUserId: z.number().int().positive().optional(),
      // Evidence photos, attached BEFORE Received (Pyae, 2026-12-11):
      // the one printed transfer sheet that travelled with the goods
      // + the received goods (1–3 photos). Both are required.
      sheetImage: receivePhoto,
      goodsImages: z.array(receivePhoto).min(1).max(3),
      note: z.string().trim().max(500).default(""),
      viewerAuth,
      lines: z
        .array(
          z.object({
            pickId: z.number().int().positive(),
            receivedQty: z.number().int().min(0).max(1000000),
          }),
        )
        .min(1)
        .max(500),
    }),
    response: z.object({
      ok: z.literal(true),
      referenceNo: z.string(),
      shortfallQty: z.number(),
      adjustmentReferenceNo: z.string().nullable(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: true;
      referenceNo: string;
      shortfallQty: number;
      adjustmentReferenceNo: string | null;
    }> {
      await requirePermission(ctx, args.viewerAuth, "stock.transfer_receive", "Transfer လက်ခံခွင့်");
      const db = ctx.db<typeof schema>();
      const [t] = await db
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, args.transferId))
        .limit(1);
      if (!t) throw new Error("Transfer မတွေ့ပါ");
      if (t.status === "completed")
        throw new Error("ဒီ transfer ကို လက်ခံပြီးသားပါ — Received ဖြစ်နေပါပြီ");
      if (t.status !== "in_transit")
        throw new Error(
          "အရင် ပို့ပြီး (In Transit) ဖြစ်မှ လက်ခံလို့ ရပါတယ် — ဒီ transfer က Admin ခွင့်ပြုချက် စောင့်နေသေးလို့ မပို့ရသေးပါ",
        );
      // Destination-only receive control (Pyae, 2026-12-11),
      // enforced HERE on the server — hiding the button is not the
      // barrier: only staff belonging to the DESTINATION location
      // may tap Received; the creator and the mover (source side)
      // never can. Admin can always receive (exception). Setup mode
      // (no staff users yet) stays open like every other gate.
      const receiver = await verifiedLoginUser(ctx, args.viewerAuth);
      if (!(await inSetupMode(ctx))) {
        if (!receiver)
          throw new Error(
            "Transfer လက်ခံဖို့ login ဝင်ထားရပါမယ် — ကိုယ့် account နဲ့ ဝင်ပြီး လက်ခံပါ",
          );
        if (!receiver.isAdmin) {
          if (!staffBelongsTo(receiver, t.toLocation))
            throw new Error(
              `ဒီ transfer ကို ${locLabel(t.toLocation)} ဘက်က ဝန်ထမ်းပဲ လက်ခံလို့ ရပါတယ် — ${locLabel(t.fromLocation)} ဘက်က create လုပ်တဲ့သူ/ရွှေ့သူက ကိုယ့်ဟာကိုယ် လက်ခံလို့ မရပါ (Admin ကတော့ လက်ခံလို့ ရပါတယ်)`,
            );
          const isCreator =
            t.createdByUserId !== null
              ? t.createdByUserId === receiver.id
              : t.createdBy !== "" && t.createdBy === receiver.name;
          const isMover =
            t.moverUserId !== null
              ? t.moverUserId === receiver.id
              : t.moverName !== "" && t.moverName === receiver.name;
          if (isCreator || isMover)
            throw new Error(
              "ဒီ transfer ကို create လုပ်တဲ့သူ/ရွှေ့သူက ကိုယ့်ဟာကိုယ် လက်ခံလို့ မရပါ — လက်ခံမယ့်ဘက်က တခြားဝန်ထမ်း (ဒါမှမဟုတ် Admin) က Received လုပ်ပေးရပါမယ်",
            );
        }
      }
      // Checker pick, re-validated against destination staff.
      const checker = await requirePickedStaff(
        ctx,
        args.checkerUserId,
        t.toLocation,
        "လက်ခံစစ်ဆေးသူ",
      );
      const catalog = await loadCatalog(ctx);
      const nameByOption = new Map<number, string>();
      for (const p of catalog)
        for (const o of p.options)
          nameByOption.set(o.id, o.name ? `${p.name} (${o.name})` : p.name);

      // Gather every pick of the transfer; the receive must account for
      // ALL of them exactly once (the screen shows every line).
      type ItemRow = typeof schema.stockTransferItems.$inferSelect;
      type PickRow = typeof schema.stockTransferItemBatches.$inferSelect;
      const items = await db
        .select()
        .from(schema.stockTransferItems)
        .where(eq(schema.stockTransferItems.transferId, t.id));
      const pickById = new Map<number, { pick: PickRow; item: ItemRow }>();
      for (const item of items) {
        const picks = await db
          .select()
          .from(schema.stockTransferItemBatches)
          .where(eq(schema.stockTransferItemBatches.itemId, item.id));
        for (const pick of picks) pickById.set(pick.id, { pick, item });
      }
      const receivedByPick = new Map<number, number>();
      for (const line of args.lines) {
        if (receivedByPick.has(line.pickId))
          throw new Error("လိုင်း တစ်ခုတည်း နှစ်ခါ ပါလာပါတယ် — ပြန်စစ်ပေးပါ");
        const entry = pickById.get(line.pickId);
        if (!entry) throw new Error("လိုင်း တစ်ခုခု မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        if (line.receivedQty > entry.pick.qty)
          throw new Error(
            `${nameByOption.get(entry.item.optionId) ?? "ပစ္စည်း"} — ပို့တာက ${entry.pick.qty} ပဲ ရှိလို့ ${line.receivedQty} လက်ခံလို့ မရပါ (ပိုရောက်ရင် Purchase / Adjustment သပ်သပ် ထည့်ပါ)`,
          );
        receivedByPick.set(line.pickId, line.receivedQty);
      }
      for (const id of pickById.keys())
        if (!receivedByPick.has(id))
          throw new Error("လိုင်းအားလုံးအတွက် လက်ခံအရေအတွက် ထည့်ပေးပါ");

      // Evidence photos (sheet + goods) — stored as owned blobs now
      // that every line validated, so a refused receive leaves no
      // orphan photos behind. Required by the request schema; the
      // mime check inside storePaymentImage refuses non-JPEG/PNG.
      const sheetImageKey = await storePaymentImage(
        ctx,
        "transfer-sheet",
        args.sheetImage,
      );
      const goodsImageKeys: (string | null)[] = [];
      for (const img of args.goodsImages)
        goodsImageKeys.push(
          await storePaymentImage(ctx, "transfer-goods", img),
        );

      // Settle the trip's transport by kg now that the real counts are
      // known (MLM transfers only — a normal transfer gets all-zero
      // shares from computeTransportPerUnit and its shipping stays in
      // its Delivery expense row): the per-unit share comes from the
      // SHIPPED load (rate = total shipping ÷ total kg shipped); the
      // received units take it into their batch cost below, the lost
      // units take it into the shortfall adjustment's line cost.
      const transportByOption = await computeTransportPerUnit(
        ctx,
        t,
        [...pickById.values()].map(({ pick, item }) => ({
          optionId: item.optionId,
          qty: pick.qty,
        })),
      );

      const now = new Date();
      const statements: BatchItem<"pg">[] = [];
      let sentTotal = 0;
      let receivedTotal = 0;
      type ShortLine = {
        optionId: number;
        batchId: number;
        sentQty: number;
        receivedQty: number;
        costPrice: number;
        expiryDate: string | null;
      };
      const shortLines: ShortLine[] = [];
      for (const [pickId, receivedQty] of receivedByPick) {
        const entry = pickById.get(pickId);
        if (!entry) continue;
        const { pick, item } = entry;
        const unitTransport = transportByOption.get(item.optionId) ?? 0;
        sentTotal += pick.qty;
        receivedTotal += receivedQty;
        if (receivedQty > 0) {
          // The destination batch holds exactly what arrived, at the
          // LANDED cost: source batch cost + this unit's share of the
          // trip's shipping (allocated by kg).
          const [src] = await db
            .select()
            .from(schema.batches)
            .where(eq(schema.batches.id, pick.batchId))
            .limit(1);
          const [nb] = await db
            .insert(schema.batches)
            .values({
              optionId: item.optionId,
              purchaseId: src?.purchaseId ?? null,
              qtyIn: receivedQty,
              qtyRemaining: receivedQty,
              costPrice: pick.costPrice + unitTransport,
              location: t.toLocation,
              expiryDate: pick.expiryDate,
            })
            .returning({ id: schema.batches.id });
          if (!nb) throw new Error("လက်ခံလို့ မရပါ — ပြန်ကြိုးစားပါ");
          statements.push(
            db
              .update(schema.stockTransferItemBatches)
              .set({ destBatchId: nb.id, receivedQty, transportPerUnit: unitTransport })
              .where(eq(schema.stockTransferItemBatches.id, pick.id)),
          );
        } else {
          statements.push(
            db
              .update(schema.stockTransferItemBatches)
              .set({ receivedQty: 0, transportPerUnit: unitTransport })
              .where(eq(schema.stockTransferItemBatches.id, pick.id)),
          );
        }
        if (receivedQty < pick.qty) {
          shortLines.push({
            optionId: item.optionId,
            batchId: pick.batchId,
            sentQty: pick.qty,
            receivedQty,
            // Landed cost: the lost units' loss includes the transport
            // paid for them, so the whole trip cost stays accounted.
            costPrice: pick.costPrice + unitTransport,
            expiryDate: pick.expiryDate,
          });
        }
      }
      const shortfallQty = sentTotal - receivedTotal;

      // Auto Stock Adjustment for the shortfall — a record only (no batch
      // qty changes: the source was deducted at send, the destination
      // batch above holds exactly what arrived). It flows into the Stock
      // Adjustment list/report and the P&L adjustment line like any
      // other adjustment document.
      let adjustmentReferenceNo: string | null = null;
      if (shortfallQty > 0) {
        const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const dayEnd = new Date(dayStart.getTime() + 86400000);
        const todays = await db
          .select({ id: schema.stockAdjustments.id })
          .from(schema.stockAdjustments)
          .where(
            and(
              gte(schema.stockAdjustments.createdAt, dayStart),
              lt(schema.stockAdjustments.createdAt, dayEnd),
            ),
          );
        adjustmentReferenceNo = adjustmentRefFor(now, todays.length + 1);
        const [adj] = await db
          .insert(schema.stockAdjustments)
          .values({
            referenceNo: adjustmentReferenceNo,
            location: t.toLocation,
            reason: "transfer_shortfall",
            note:
              `Transfer ${t.referenceNo} လက်ခံရာမှာ လျော့ — ပို့ ${sentTotal} ခု၊ ရောက် ${receivedTotal} ခု` +
              (args.note ? ` · ${args.note}` : ""),
            transferId: t.id,
            createdBy: receiver?.name ?? "",
            createdAt: now,
          })
          .returning({ id: schema.stockAdjustments.id });
        if (!adj) throw new Error("လက်ခံလို့ မရပါ — ပြန်ကြိုးစားပါ");
        for (const sl of shortLines) {
          statements.push(
            db.insert(schema.stockAdjustmentItems).values({
              adjustmentId: adj.id,
              optionId: sl.optionId,
              batchId: sl.batchId,
              systemQty: sl.sentQty,
              countedQty: sl.receivedQty,
              qtyChange: sl.receivedQty - sl.sentQty,
              costPrice: sl.costPrice,
              expiryDate: sl.expiryDate,
            }),
          );
        }
      }

      statements.push(
        db
          .update(schema.stockTransfers)
          .set({
            status: "completed",
            // Receiver = the verified login (the supervisor who
            // tapped Received); checker = the picked destination
            // staff member who physically checked the goods.
            receivedBy: receiver?.name ?? "",
            receivedByUserId: receiver?.id ?? null,
            receivedAt: now,
            checkerUserId: checker?.id ?? null,
            checkerName: checker?.name ?? "",
            receiveSheetImageBlobKey: sheetImageKey,
            receiveGoodsImageBlobKey: goodsImageKeys[0] ?? null,
            receiveGoodsImageBlobKey2: goodsImageKeys[1] ?? null,
            receiveGoodsImageBlobKey3: goodsImageKeys[2] ?? null,
          })
          .where(eq(schema.stockTransfers.id, t.id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Website sync: stock landed at the destination.
      await queueWebsiteSyncForTransfer(ctx, t.id);
      ctx.invalidateQueries();
      return {
        ok: true as const,
        referenceNo: t.referenceNo,
        shortfallQty,
        adjustmentReferenceNo,
      };
    },
  }),

  updateTransfer: defineAction({
    description:
      "Edits a stock transfer from its edit form. While the transfer is Pending, its lines (products + picked batches, each optionally carrying a weightKg that saves back to the product), from/to locations, shipping, the picked mover (moverUserId, re-validated against source staff) and note can be edited freely — the creator stamp never changes (a NORMAL transfer's edited shipping re-syncs its auto Delivery expense row) — but the save may NOT move it forward: Pending → In Transit happens only through approveTransfer (owner-approval gate, 2026-12-09), Pending → Completed is likewise refused, and editing a rejected transfer clears its rejection stamp (resubmitted; the decision stays in the approval log). Edit rule (Pyae, 2026-12-11): a non-Admin login may edit ONLY while the transfer is Pending — once an Admin has approved the send (In Transit / Completed) every edit from a non-Admin login is refused here server-side (the client hides the Edit option entirely instead of opening a locked form); an Admin login keeps editing at every status, where the document stays locked to note + status change (move it back to Pending to edit the lines again). In Transit → Completed is refused here: receipt is confirmed only via receiveTransfer (checker pick + sheet/goods photos), never by changing Status in this form. Moving OUT of Completed (to Pending or In Transit) is Admin-only: the request must carry adminApproval (phone + PIN of a staff user holding the Admin role), verified server-side — that approval is the authorization for that move, so it also passes the non-Admin edit refusal above. Every other edit is permission-gated: the login in viewerAuth must hold the stock.transfer permission (the Admin role always does).",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      transferId: z.number().int().positive(),
      note: z.string().trim().max(500).optional(),
      status: z.enum(schema.TRANSFER_STATUSES).optional(),
      adminApproval: adminApproval.optional(),
      fromLocation: stockLocation.optional(),
      toLocation: stockLocation.optional(),
      shippingCharges: z.number().int().min(0).max(100000000).optional(),
      shippingPaidBy: z.enum(["company", "other"]).optional(),
      // Mover re-pick (Pending edit only): staff user id from the
      // source location's active staff, re-validated server-side.
      // The creator never changes on edit and is never client-sent.
      moverUserId: z.number().int().positive().optional(),
      viewerAuth,
      items: z
        .array(
          z.object({
            optionId: z.number().int().positive(),
            weightKg: z.number().min(0).max(10000).optional(),
            batches: z
              .array(
                z.object({
                  batchId: z.number().int().positive(),
                  qty: z.number().int().positive().max(1000000),
                }),
              )
              .min(1)
              .max(100),
          }),
        )
        .min(1)
        .max(100)
        .optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [t] = await db
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, args.transferId))
        .limit(1);
      if (!t) throw new Error("Transfer မတွေ့ပါ");
      const fullEdit =
        args.items !== undefined ||
        args.fromLocation !== undefined ||
        args.toLocation !== undefined ||
        args.shippingCharges !== undefined ||
        args.shippingPaidBy !== undefined ||
        args.moverUserId !== undefined;
      if (fullEdit && t.status !== "pending")
        throw new Error(
          "In Transit / Received transfer ရဲ့ ပစ္စည်းစာရင်းကို ပြင်လို့ မရပါ — အရင် Pending ပြန်ပြောင်းပြီးမှ ပြင်ပါ (Status နဲ့ မှတ်ချက်ကတော့ ပြင်လို့ ရပါတယ်)",
        );
      const targetStatus = args.status ?? t.status;
      // Owner-approval gate (2026-12-09): an edit save never sends a
      // Pending transfer — approveTransfer is the only way forward.
      if (t.status === "pending" && targetStatus !== "pending")
        throw new Error(
          "ဒီ transfer က Admin ခွင့်ပြုချက် စောင့်နေပါတယ် — Admin account နဲ့ login ဝင်ပြီး «ခွင့်ပြုမယ်» နှိပ်မှ In Transit ဖြစ်ပါမယ် (ဒီမှာ Status ပြောင်းပြီး သိမ်းလို့ မရပါ)",
        );
      // Edit rule (Pyae, 2026-12-11): a non-Admin may edit only while
      // Pending — once approved (In Transit / Completed) the edit is
      // Admin-only, refused here even if a client still shows the
      // form. The one exception is the existing Admin-approved move
      // OUT of Completed (adminApproval phone+PIN, verified below):
      // that approval is its own authorization. Setup mode counts as
      // Admin (viewerIsAdmin), like every other gate.
      if (
        t.status !== "pending" &&
        !(await viewerIsAdmin(ctx, args.viewerAuth)) &&
        !(
          t.status === "completed" &&
          targetStatus !== "completed" &&
          args.adminApproval !== undefined
        )
      )
        throw new Error(
          "Admin ခွင့်ပြုပြီးသား transfer ကို ပြင်လို့ မရပါ — Pending (ခွင့်ပြုစောင့်) အချိန်မှာပဲ ပြင်လို့ ရပါတယ်၊ ခွင့်ပြုပြီးရင် Admin ပဲ ပြင်လို့ ရပါတယ်",
        );
      // Permission gate: every edit except the Admin-approved move OUT
      // of Completed needs the caller's own stock.transfer permission
      // (that move is authorized by the verified adminApproval below).
      if (!(t.status === "completed" && targetStatus !== "completed"))
        await requirePermission(ctx, args.viewerAuth, "stock.transfer", "Stock Transfer ပြင်ခွင့်");
      const fromLocation = args.fromLocation ?? t.fromLocation;
      const toLocation = args.toLocation ?? t.toLocation;
      if (fromLocation === toLocation)
        throw new Error("နေရာ အတူတူကို ရွှေ့လို့ မရပါ — တခြားနေရာ ရွေးပါ");
      if (args.fromLocation !== undefined)
        await requireStockLocation(ctx, args.fromLocation);
      if (args.toLocation !== undefined)
        await requireStockLocation(ctx, args.toLocation);
      const shippingCharges = args.shippingCharges ?? t.shippingCharges;
      const shippingPaidBy = args.shippingPaidBy ?? t.shippingPaidBy;
      // Pending full edit re-validates the mover pick against the
      // (possibly changed) source location — a legacy transfer with
      // no mover yet must pick one on its next edit. Note/status-only
      // saves on a locked transfer never touch the mover.
      const mover =
        fullEdit && t.status === "pending"
          ? await requirePickedStaff(
              ctx,
              args.moverUserId ?? t.moverUserId ?? undefined,
              fromLocation,
              "ရွှေ့သူ/ထုတ်ပေးသူ",
            )
          : null;

      const statements: BatchItem<"pg">[] = [];

      if (args.items !== undefined) {
        // Pending full edit: validate the new picks against live stock,
        // then replace lines + batch picks wholesale.
        const catalog = await loadCatalog(ctx);
        const nameByOption = new Map<number, string>();
        for (const p of catalog)
          for (const o of p.options)
            nameByOption.set(o.id, o.name ? `${p.name} (${o.name})` : p.name);
        const seenBatch = new Set<number>();
        type NewPick = {
          batchId: number;
          qty: number;
          costPrice: number;
          expiryDate: string | null;
          purchaseId: number | null;
        };
        const newLines: { optionId: number; qty: number; picks: NewPick[] }[] = [];
        for (const item of args.items) {
          if (!nameByOption.has(item.optionId))
            throw new Error("ပစ္စည်း တစ်ခုခု မတွေ့ပါ — ပြန်စစ်ပေးပါ");
          const picks: NewPick[] = [];
          let lineQty = 0;
          for (const pick of item.batches) {
            if (seenBatch.has(pick.batchId))
              throw new Error("Batch တစ်ခုတည်း နှစ်ခါ ရွေးထားပါတယ် — ပြန်စစ်ပေးပါ");
            seenBatch.add(pick.batchId);
            const [b] = await db
              .select()
              .from(schema.batches)
              .where(eq(schema.batches.id, pick.batchId))
              .limit(1);
            if (!b || b.optionId !== item.optionId || b.location !== fromLocation)
              throw new Error(
                `${nameByOption.get(item.optionId)} — ရွေးထားတဲ့ batch က ${locLabel(fromLocation)} မှာ မရှိပါ`,
              );
            if (pick.qty > b.qtyRemaining)
              throw new Error(
                `${nameByOption.get(item.optionId)} — batch မှာ ${b.qtyRemaining} ပဲ ကျန်ပါတယ်၊ ${pick.qty} ရွှေ့လို့ မရပါ`,
              );
            picks.push({
              batchId: b.id,
              qty: pick.qty,
              costPrice: b.costPrice,
              expiryDate: b.expiryDate,
              purchaseId: b.purchaseId,
            });
            lineQty += pick.qty;
          }
          newLines.push({ optionId: item.optionId, qty: lineQty, picks });
        }
        // Weights typed on the lines save back to the products; the
        // by-kg transport shares are settled for a save that lands the
        // goods directly at Completed (otherwise receipt settles them)
        // — MLM transfers only; a normal transfer gets zero shares.
        await applyWeightOverrides(ctx, args.items);
        const transportByOption = await computeTransportPerUnit(
          ctx,
          { id: t.id, shippingCharges, shippingPaidBy, fromLocation, toLocation },
          newLines.flatMap((l) =>
            l.picks.map((p) => ({ optionId: l.optionId, qty: p.qty })),
          ),
        );
        const oldItems = await db
          .select()
          .from(schema.stockTransferItems)
          .where(eq(schema.stockTransferItems.transferId, t.id));
        for (const oi of oldItems) {
          statements.push(
            db
              .delete(schema.stockTransferItemBatches)
              .where(eq(schema.stockTransferItemBatches.itemId, oi.id)),
          );
        }
        // Delete the OLD items by id, not by transferId: the new lines
        // are inserted below BEFORE this batch runs, so a transferId
        // delete would take the new items (and break their picks' FK).
        if (oldItems.length > 0)
          statements.push(
            db
              .delete(schema.stockTransferItems)
              .where(
                inArray(
                  schema.stockTransferItems.id,
                  oldItems.map((oi) => oi.id),
                ),
              ),
          );
        // Insert the new lines now (ids needed for their batch picks);
        // when the same save completes the transfer, each destination
        // batch is created now too so the pick can record its id.
        for (const line of newLines) {
          const [itemRow] = await db
            .insert(schema.stockTransferItems)
            .values({ transferId: t.id, optionId: line.optionId, qty: line.qty })
            .returning({ id: schema.stockTransferItems.id });
          if (!itemRow) throw new Error("Transfer ပြင်လို့ မရပါ — ပြန်ကြိုးစားပါ");
          for (const pick of line.picks) {
            const unitTransport = transportByOption.get(line.optionId) ?? 0;
            let destBatchId: number | null = null;
            if (targetStatus === "completed") {
              const [nb] = await db
                .insert(schema.batches)
                .values({
                  optionId: line.optionId,
                  purchaseId: pick.purchaseId,
                  qtyIn: pick.qty,
                  qtyRemaining: pick.qty,
                  costPrice: pick.costPrice + unitTransport,
                  location: toLocation,
                  expiryDate: pick.expiryDate,
                })
                .returning({ id: schema.batches.id });
              if (!nb) throw new Error("Transfer ပြင်လို့ မရပါ — ပြန်ကြိုးစားပါ");
              destBatchId = nb.id;
            }
            await db.insert(schema.stockTransferItemBatches).values({
              itemId: itemRow.id,
              batchId: pick.batchId,
              qty: pick.qty,
              costPrice: pick.costPrice,
              expiryDate: pick.expiryDate,
              // A Pending edit saved straight to Completed = full receipt.
              receivedQty: targetStatus === "completed" ? pick.qty : null,
              destBatchId,
              transportPerUnit: targetStatus === "completed" ? unitTransport : 0,
            });
            if (targetStatus !== "pending") {
              statements.push(
                db
                  .update(schema.batches)
                  .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} - ${pick.qty}` })
                  .where(eq(schema.batches.id, pick.batchId)),
              );
            }
          }
        }
        // Shipping money follows the route (Pyae, 2026-12-04): an MLM
        // transfer's company-paid transport is allocated by kg into
        // the destination batch costs when the goods land, and it
        // never carries a Delivery expense row; a NORMAL transfer's
        // auto Delivery expense row is re-synced to the edited
        // shipping after the batch below (syncTransferDeliveryExpense
        // — a no-op for MLM transfers, and it also preserves the
        // legacy guard: a transfer carrying an expense row is never
        // allocated, so nothing double-counts).
        // Step log for a Pending edit saved forward: In Transit stamps
        // the sender, Completed stamps sender + receiver (full receipt).
        const editNow = new Date();
        const editorName = await verifiedLoginName(ctx, args.viewerAuth);
        statements.push(
          db
            .update(schema.stockTransfers)
            .set({
              fromLocation,
              toLocation,
              shippingCharges,
              shippingPaidBy,
              status: targetStatus,
              ...(targetStatus !== "pending"
                ? { sentBy: mover?.name || editorName, sentAt: editNow }
                : {}),
              ...(targetStatus === "completed"
                ? { receivedBy: editorName, receivedAt: editNow }
                : {}),
              ...(args.note !== undefined ? { note: args.note } : {}),
              ...(mover
                ? { moverUserId: mover.id, moverName: mover.name }
                : {}),
              // Resubmitted after a rejection: the header stamp clears
              // (the decision itself stays in the approval log).
              rejectedBy: "",
              rejectedAt: null,
              rejectReason: "",
            })
            .where(eq(schema.stockTransfers.id, t.id)),
        );
      } else {
        // Locked (or note/status-only) save: status movement goes through
        // the shared reversible transition; the note updates alongside.
        // Leaving Completed is Admin-only (verified server-side) and
        // stamps the approving Admin; otherwise the actor is the
        // verified login name (never client-sent).
        if (args.status !== undefined && args.status !== t.status) {
          let actorName = await verifiedLoginName(ctx, args.viewerAuth);
          if (t.status === "completed")
            actorName =
              (await requireAdminApproval(ctx, args.adminApproval)) ||
              actorName;
          statements.push(
            ...(await transitionStatements(ctx, t, args.status, actorName)),
          );
        }
        if (args.note !== undefined || mover) {
          statements.push(
            db
              .update(schema.stockTransfers)
              .set({
                ...(args.note !== undefined ? { note: args.note } : {}),
                ...(mover
                  ? { moverUserId: mover.id, moverName: mover.name }
                  : {}),
                // A mover-only edit of a rejected transfer is also a
                // resubmit — clear the rejection stamp like a full edit.
                ...(mover && t.status === "pending"
                  ? { rejectedBy: "", rejectedAt: null, rejectReason: "" }
                  : {}),
              })
              .where(eq(schema.stockTransfers.id, t.id)),
          );
        }
      }

      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // A full (Pending) edit may have changed the shipping or the
      // route — re-sync the auto Delivery expense row to match (a
      // no-op for MLM transfers and for note/status-only saves).
      if (fullEdit) {
        await syncTransferDeliveryExpense(ctx, {
          id: t.id,
          referenceNo: t.referenceNo,
          fromLocation,
          toLocation,
          shippingCharges,
          shippingPaidBy,
        });
      }
      // Website sync: a status move inside the edit may have moved
      // Retail stock (payload is built from current Retail qty).
      await queueWebsiteSyncForTransfer(ctx, t.id);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteTransfer: defineAction({
    description:
      "Deletes a stock transfer — Admin-only (Pyae, 2026-12-11): the login in viewerAuth must hold the Admin role (managers do not count, no Roles toggle — the stock.transfer permission alone no longer deletes), re-verified server-side, so the creator cannot delete their own transfer even while it is Pending; the client likewise shows Delete only to Admin logins. Mechanically still ONLY while it is Pending (no stock has moved yet, so nothing needs restoring): In Transit / Completed transfers are refused — an Admin moves the status back to Pending first (or creates a reverse transfer to undo a completed one). The transfer's auto Delivery expense row (a normal transfer's company-paid shipping record; legacy rows included) is removed with it.",
    request: z.object({ transferId: z.number().int().positive(), viewerAuth }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      // Delete rule (Pyae, 2026-12-11): Admin login only — enforced
      // here, not just by hiding the button. Setup mode stays open
      // (requireAdminLogin), like approve/reject.
      await requireAdminLogin(ctx, args.viewerAuth, "Transfer ဖျက်တာ");
      const db = ctx.db<typeof schema>();
      const [t] = await db
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, args.transferId))
        .limit(1);
      if (!t) throw new Error("Transfer မတွေ့ပါ");
      if (t.status !== "pending")
        throw new Error(
          t.status === "completed"
            ? "Received transfer ကို တန်းဖျက်လို့ မရပါ — အရင် Status ကို Pending ပြန်ပြောင်းပြီးမှ ဖျက်ပါ (Received ကနေ Pending ပြန်ပြောင်းတာကို Admin ပဲ လုပ်လို့ ရပါတယ် — ဒါမှမဟုတ် From/To ပြောင်းပြီး reverse transfer လုပ်ပါ)"
            : "In Transit transfer ကို တန်းဖျက်လို့ မရပါ — အရင် Status ကို Pending ပြန်ပြောင်းပြီးမှ ဖျက်ပါ",
        );
      const items = await db
        .select()
        .from(schema.stockTransferItems)
        .where(eq(schema.stockTransferItems.transferId, t.id));
      const statements: BatchItem<"pg">[] = [];
      for (const item of items) {
        statements.push(
          db
            .delete(schema.stockTransferItemBatches)
            .where(eq(schema.stockTransferItemBatches.itemId, item.id)),
        );
      }
      statements.push(
        db
          .delete(schema.stockTransferItems)
          .where(eq(schema.stockTransferItems.transferId, t.id)),
        db
          .delete(schema.stockTransferApprovalLog)
          .where(eq(schema.stockTransferApprovalLog.transferId, t.id)),
        db.delete(schema.expenses).where(eq(schema.expenses.transferId, t.id)),
        db.delete(schema.stockTransfers).where(eq(schema.stockTransfers.id, t.id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  listTransfers: defineAction({
    description:
      "Lists recent stock transfer documents, newest first: reference no, status, from/to locations, shipping charges, notes, the five handover names (creator — login-stamped; mover/issuer picked from source staff; approver; receiving checker picked from destination staff; receiver — the login that tapped Received) with their user ids, the receive evidence photo URLs (sheet photo + up to three goods photos, null slots kept), the step log (sent by/at, received by/at), the owner-approval stamps (approved by/at; latest rejection by/at + reason while a rejected transfer sits Pending) with the full approvalLog (every approve/reject decision, oldest first), and every line with its picked batches (expiry + sent qty + received qty + cost). Each batch carries its pick id and receivedQty (null until receipt is confirmed; on Completed transfers a null legacy value means fully received), and each transfer carries totalReceivedQty on the same basis (null while nothing has been received). Transport-by-kg (MLM transfers only, Pyae, 2026-12-03/04): each line carries its product's unit weightKg, each MLM transfer carries totalWeightKg (Σ sent qty × unit weight) and perKgCost (company-paid shipping ÷ total kg — null on NORMAL transfers, whose shipping is a Delivery expense, and whenever not applicable), and each landed MLM pick carries transportPerUnit — the MMK of shipping inside one unit's destination cost (Admin-view only, like the batch cost). Optional fromMs/toMs bound the list by creation date (the POS Date Range filter). Batch costs and the total value (cost-based) are Admin-view only: null unless viewerAuth verifies as an Admin-role login.",
    request: z.object({
      limit: z.number().int().positive().max(500).default(20),
      fromMs: z.number().int().min(0).optional(),
      toMs: z.number().int().min(0).optional(),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      transfers: z.array(
        z.object({
          id: z.number(),
          referenceNo: z.string(),
          status: z.string(),
          fromLocation: z.string(),
          toLocation: z.string(),
          shippingCharges: z.number(),
          shippingPaidBy: z.string(),
          note: z.string(),
          createdBy: z.string(),
          createdByUserId: z.number().nullable(),
          moverUserId: z.number().nullable(),
          moverName: z.string(),
          checkerUserId: z.number().nullable(),
          checkerName: z.string(),
          receivedByUserId: z.number().nullable(),
          receiveSheetImageUrl: z.string().nullable(),
          receiveGoodsImageUrls: z.array(z.string().nullable()),
          sentBy: z.string(),
          sentAt: z.string().nullable(),
          receivedBy: z.string(),
          receivedAt: z.string().nullable(),
          approvedBy: z.string(),
          approvedAt: z.string().nullable(),
          rejectedBy: z.string(),
          rejectedAt: z.string().nullable(),
          rejectReason: z.string(),
          approvalLog: z.array(
            z.object({
              action: z.string(),
              actorName: z.string(),
              reason: z.string(),
              createdAt: z.string(),
            }),
          ),
          totalQty: z.number(),
          totalReceivedQty: z.number().nullable(),
          totalValue: z.number().nullable(),
          totalWeightKg: z.number(),
          perKgCost: z.number().nullable(),
          createdAt: z.string(),
          items: z.array(
            z.object({
              optionId: z.number(),
              productName: z.string(),
              optionName: z.string(),
              weightKg: z.number(),
              qty: z.number(),
              receivedQty: z.number().nullable(),
              batches: z.array(
                z.object({
                  pickId: z.number(),
                  batchId: z.number(),
                  expiryDate: z.string().nullable(),
                  qty: z.number(),
                  receivedQty: z.number().nullable(),
                  costPrice: z.number().nullable(),
                  transportPerUnit: z.number().nullable(),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const dateConds = [
        ...(args.fromMs !== undefined
          ? [gte(schema.stockTransfers.createdAt, new Date(args.fromMs))]
          : []),
        ...(args.toMs !== undefined
          ? [lt(schema.stockTransfers.createdAt, new Date(args.toMs + 1))]
          : []),
      ];
      const rows = await db
        .select()
        .from(schema.stockTransfers)
        .where(dateConds.length > 0 ? and(...dateConds) : undefined)
        .orderBy(desc(schema.stockTransfers.id))
        .limit(args.limit);
      const catalog = await loadCatalog(ctx);
      const mlmCode = await mlmLocationCode(ctx);
      const nameByOption = new Map<number, { productName: string; optionName: string }>();
      const weightByOption = new Map<number, number>();
      for (const p of catalog)
        for (const o of p.options) {
          nameByOption.set(o.id, { productName: p.name, optionName: o.name });
          weightByOption.set(o.id, o.weightKg);
        }
      const out = [];
      for (const t of rows) {
        const itemRows = await db
          .select()
          .from(schema.stockTransferItems)
          .where(eq(schema.stockTransferItems.transferId, t.id));
        const items = [];
        let totalQty = 0;
        let totalValue = 0;
        let totalWeightKg = 0;
        // Received totals: a pick counts as received once its
        // receivedQty is recorded; on a Completed transfer a legacy
        // null still means the full qty arrived. While nothing has been
        // received the totals stay null (not 0 — nothing counted yet).
        let totalReceivedQty: number | null = null;
        for (const it of itemRows) {
          const picks = await db
            .select()
            .from(schema.stockTransferItemBatches)
            .where(eq(schema.stockTransferItemBatches.itemId, it.id));
          totalQty += it.qty;
          // Total weight is an MLM-outbound figure only (Pyae,
          // 2026-12-04): a normal transfer reports 0 even when its
          // products carry saved weights — no kg math exists on that
          // route, so no kg total is shown for it.
          if (t.fromLocation === mlmCode)
            totalWeightKg += it.qty * (weightByOption.get(it.optionId) ?? 0);
          totalValue += picks.reduce((s, pk) => s + pk.qty * pk.costPrice, 0);
          let itemReceived: number | null = null;
          for (const pk of picks) {
            const r =
              pk.receivedQty ?? (t.status === "completed" ? pk.qty : null);
            if (r !== null) {
              itemReceived = (itemReceived ?? 0) + r;
              totalReceivedQty = (totalReceivedQty ?? 0) + r;
            }
          }
          items.push({
            optionId: it.optionId,
            productName: nameByOption.get(it.optionId)?.productName ?? "(ဖျက်ပြီး)",
            optionName: nameByOption.get(it.optionId)?.optionName ?? "",
            weightKg: weightByOption.get(it.optionId) ?? 0,
            qty: it.qty,
            receivedQty: itemReceived,
            batches: picks.map((pk) => ({
              pickId: pk.id,
              batchId: pk.batchId,
              expiryDate: pk.expiryDate,
              qty: pk.qty,
              receivedQty: pk.receivedQty,
              costPrice: canViewCost ? pk.costPrice : null,
              transportPerUnit: canViewCost ? pk.transportPerUnit : null,
            })),
          });
        }
        const logRows = await db
          .select()
          .from(schema.stockTransferApprovalLog)
          .where(eq(schema.stockTransferApprovalLog.transferId, t.id))
          .orderBy(schema.stockTransferApprovalLog.id);
        out.push({
          id: t.id,
          referenceNo: t.referenceNo,
          status: t.status,
          fromLocation: t.fromLocation,
          toLocation: t.toLocation,
          shippingCharges: t.shippingCharges,
          shippingPaidBy: t.shippingPaidBy,
          note: t.note,
          createdBy: t.createdBy,
          createdByUserId: t.createdByUserId,
          moverUserId: t.moverUserId,
          moverName: t.moverName,
          checkerUserId: t.checkerUserId,
          checkerName: t.checkerName,
          receivedByUserId: t.receivedByUserId,
          receiveSheetImageUrl: await paymentImageUrl(
            ctx,
            t.receiveSheetImageBlobKey,
          ),
          receiveGoodsImageUrls: await Promise.all(
            [
              t.receiveGoodsImageBlobKey,
              t.receiveGoodsImageBlobKey2,
              t.receiveGoodsImageBlobKey3,
            ].map((key) => paymentImageUrl(ctx, key)),
          ),
          sentBy: t.sentBy,
          sentAt: t.sentAt ? t.sentAt.toISOString() : null,
          receivedBy: t.receivedBy,
          receivedAt: t.receivedAt ? t.receivedAt.toISOString() : null,
          approvedBy: t.approvedBy,
          approvedAt: t.approvedAt ? t.approvedAt.toISOString() : null,
          rejectedBy: t.rejectedBy,
          rejectedAt: t.rejectedAt ? t.rejectedAt.toISOString() : null,
          rejectReason: t.rejectReason,
          approvalLog: logRows.map((l) => ({
            action: l.action,
            actorName: l.actorName,
            reason: l.reason,
            createdAt: l.createdAt.toISOString(),
          })),
          totalQty,
          totalReceivedQty,
          totalValue: canViewCost ? totalValue : null,
          totalWeightKg,
          // The by-kg rate exists only on MLM transfers (Pyae,
          // 2026-12-04): a normal transfer's shipping is a Delivery
          // expense, never a per-kg allocation, even when its products
          // carry weights.
          perKgCost:
            mlmCode !== undefined &&
            t.fromLocation === mlmCode &&
            t.shippingCharges > 0 &&
            t.shippingPaidBy === "company" &&
            totalWeightKg > 0
              ? t.shippingCharges / totalWeightKg
              : null,
          createdAt: t.createdAt.toISOString(),
          items,
        });
      }
      return { canViewCost, transfers: out };
    },
  }),

  getAdjustmentBatches: defineAction({
    description:
      "Lists ALL batches of one product option at one location for the Add Stock Adjustment form — including batches whose system qty is already 0, because a physical count can find MORE than the system shows and the extra units must land on a real batch. FIFO order (earliest expiry first, no-expiry last). Batch cost price is Admin-view only: null unless viewerAuth verifies as an Admin-role login.",
    request: z.object({
      optionId: z.number().int().positive(),
      location: stockLocation,
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      batches: z.array(
        z.object({
          id: z.number(),
          qtyRemaining: z.number(),
          costPrice: z.number().nullable(),
          expiryDate: z.string().nullable(),
          daysToExpiry: z.number().nullable(),
          receivedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.batches)
        .where(
          and(
            eq(schema.batches.optionId, args.optionId),
            eq(schema.batches.location, args.location),
          ),
        )
        .orderBy(
          sql`(${schema.batches.expiryDate} is null)`,
          asc(schema.batches.expiryDate),
          asc(schema.batches.receivedAt),
          asc(schema.batches.id),
        );
      const todayMs = new Date(`${args.today}T00:00:00`).getTime();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      return {
        canViewCost,
        batches: rows.map((b) => ({
          id: b.id,
          qtyRemaining: b.qtyRemaining,
          costPrice: canViewCost ? b.costPrice : null,
          expiryDate: b.expiryDate,
          daysToExpiry: b.expiryDate
            ? Math.round((new Date(`${b.expiryDate}T00:00:00`).getTime() - todayMs) / 86400000)
            : null,
          receivedAt: b.receivedAt.toISOString(),
        })),
      };
    },
  }),

  createStockAdjustment: defineAction({
    description:
      "Creates a stock adjustment document from a physical stock count (monthly count): auto Reference No (SA-YYYYMMDD-NNNN), ONE location, a REQUIRED reason (count_error / damaged / expired / lost / other — 'other' also requires the note), created-by, and one or more lines. Each line names ONE exact batch and the PHYSICAL counted qty; the server reads the batch's live qty as the system qty and computes the difference (counted − system) itself — the +/− is never typed by hand. The change applies to that batch in the same write (increase also grows the batch's qty_in; a decrease is blocked when the counted qty would take the batch below zero, i.e. counted < 0, and when the batch no longer matches). Lines with zero difference are refused — there is nothing to adjust. Cost impact per line is the batch cost × qty change, snapshotted on the record. Permission-gated like voucher Edit: the login in viewerAuth must hold the stock.adjustment permission (the Admin role always does).",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      location: stockLocation,
      reason: z.enum(schema.ADJUSTMENT_REASONS),
      note: z.string().trim().max(500).default(""),
      items: z
        .array(
          z.object({
            optionId: z.number().int().positive(),
            batchId: z.number().int().positive(),
            countedQty: z.number().int().min(0).max(1000000),
          }),
        )
        .min(1)
        .max(100),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      adjustmentId: z.number(),
      referenceNo: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; adjustmentId: number; referenceNo: string }> {
      await requirePermission(ctx, args.viewerAuth, "stock.adjustment", "Stock Adjustment လုပ်ခွင့်");
      await requireStockLocation(ctx, args.location);
      if (args.reason === "other" && args.note === "")
        throw new Error("အကြောင်းရင်း «အခြား» ရွေးထားရင် မှတ်ချက် ရေးပေးပါ — ဘာကြောင့် adjust လုပ်တာလဲ ဆိုတာ မှတ်တမ်းမှာ ရှိရပါမယ်");
      const db = ctx.db<typeof schema>();
      const catalog = await loadCatalog(ctx);
      const nameByOption = new Map<number, string>();
      for (const p of catalog)
        for (const o of p.options)
          nameByOption.set(o.id, o.name ? `${p.name} (${o.name})` : p.name);

      // Validate every line against the LIVE batch before writing
      // anything, so a bad line rejects the whole adjustment.
      type Line = {
        optionId: number;
        batchId: number;
        systemQty: number;
        countedQty: number;
        qtyChange: number;
        costPrice: number;
        expiryDate: string | null;
      };
      const lines: Line[] = [];
      const seenBatch = new Set<number>();
      for (const item of args.items) {
        if (!nameByOption.has(item.optionId))
          throw new Error("ပစ္စည်း တစ်ခုခု မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        if (seenBatch.has(item.batchId))
          throw new Error("Batch တစ်ခုတည်း နှစ်လိုင်း ရွေးထားပါတယ် — ပြန်စစ်ပေးပါ");
        seenBatch.add(item.batchId);
        const [b] = await db
          .select()
          .from(schema.batches)
          .where(eq(schema.batches.id, item.batchId))
          .limit(1);
        if (!b || b.optionId !== item.optionId || b.location !== args.location)
          throw new Error(
            `${nameByOption.get(item.optionId)} — ရွေးထားတဲ့ batch က ${locLabel(args.location)} မှာ မရှိပါ`,
          );
        const qtyChange = item.countedQty - b.qtyRemaining;
        if (qtyChange === 0)
          throw new Error(
            `${nameByOption.get(item.optionId)} — System အရေအတွက်နဲ့ ရေတွက်တာ တူညီနေတယ်၊ adjust လုပ်စရာ မရှိပါ (အဲ့လိုင်းကို ဖယ်ပြီး ပြန်သိမ်းပါ)`,
          );
        lines.push({
          optionId: item.optionId,
          batchId: b.id,
          systemQty: b.qtyRemaining,
          countedQty: item.countedQty,
          qtyChange,
          costPrice: b.costPrice,
          expiryDate: b.expiryDate,
        });
      }

      const now = new Date();
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayEnd = new Date(dayStart.getTime() + 86400000);
      const todays = await db
        .select({ id: schema.stockAdjustments.id })
        .from(schema.stockAdjustments)
        .where(
          and(
            gte(schema.stockAdjustments.createdAt, dayStart),
            lt(schema.stockAdjustments.createdAt, dayEnd),
          ),
        );
      const referenceNo = adjustmentRefFor(now, todays.length + 1);

      const [header] = await db
        .insert(schema.stockAdjustments)
        .values({
          referenceNo,
          location: args.location,
          reason: args.reason,
          note: args.note,
          // Creator = verified login name (Pyae, 2026-12-11).
          createdBy: await verifiedLoginName(ctx, args.viewerAuth),
          createdAt: now,
        })
        .returning({ id: schema.stockAdjustments.id });
      if (!header) throw new Error("Adjustment သိမ်းလို့ မရပါ — ပြန်ကြိုးစားပါ");
      const adjustmentId = header.id;

      const statements: BatchItem<"pg">[] = [];
      for (const line of lines) {
        statements.push(
          db.insert(schema.stockAdjustmentItems).values({
            adjustmentId,
            optionId: line.optionId,
            batchId: line.batchId,
            systemQty: line.systemQty,
            countedQty: line.countedQty,
            qtyChange: line.qtyChange,
            costPrice: line.costPrice,
            expiryDate: line.expiryDate,
          }),
        );
        // Apply the difference to the batch itself: an increase grows
        // both qty_in and qty_remaining (those units really exist now);
        // a decrease only lowers qty_remaining.
        if (line.qtyChange > 0) {
          statements.push(
            db
              .update(schema.batches)
              .set({
                qtyIn: sql`${schema.batches.qtyIn} + ${line.qtyChange}`,
                qtyRemaining: sql`${schema.batches.qtyRemaining} + ${line.qtyChange}`,
              })
              .where(eq(schema.batches.id, line.batchId)),
          );
        } else {
          statements.push(
            db
              .update(schema.batches)
              .set({
                qtyRemaining: sql`${schema.batches.qtyRemaining} + ${line.qtyChange}`,
              })
              .where(eq(schema.batches.id, line.batchId)),
          );
        }
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Website sync: Retail counted qty changed.
      if (args.location === "retail")
        await queueWebsiteSync(
          ctx,
          lines.map((l) => l.optionId),
        );
      ctx.invalidateQueries();
      return { ok: true as const, adjustmentId, referenceNo };
    },
  }),

  listStockAdjustments: defineAction({
    description:
      "Lists stock adjustment documents, newest first: reference no, date, location, reason (+ label), note, created-by, and every line with its product, batch/expiry snapshot, system qty, counted qty, signed qty change and cost impact. Optional fromMs/toMs bound the list by creation date (the POS Date Range filter). Batch costs and cost impacts are Admin-view only: null unless viewerAuth verifies as an Admin-role login; quantities and changes stay visible to staff.",
    request: z.object({
      limit: z.number().int().positive().max(500).default(50),
      fromMs: z.number().int().min(0).optional(),
      toMs: z.number().int().min(0).optional(),
      // Set only by the Reports screen ("adjustment"): then the login
      // must hold reports.view + reports.stock_adjustment. The
      // Adjustment screen omits it and is not report-gated.
      report: z.literal("adjustment").optional(),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      adjustments: z.array(
        z.object({
          id: z.number(),
          referenceNo: z.string(),
          location: z.string(),
          reason: z.string(),
          reasonLabel: z.string(),
          note: z.string(),
          createdBy: z.string(),
          createdAt: z.string(),
          totalChange: z.number(),
          totalCostImpact: z.number().nullable(),
          items: z.array(
            z.object({
              optionId: z.number(),
              productName: z.string(),
              optionName: z.string(),
              batchId: z.number(),
              expiryDate: z.string().nullable(),
              systemQty: z.number(),
              countedQty: z.number(),
              qtyChange: z.number(),
              costPrice: z.number().nullable(),
              costImpact: z.number().nullable(),
            }),
          ),
        }),
      ),
    }),
    async handler(ctx, args) {
      if (args.report) await requireReportPermission(ctx, args.viewerAuth, args.report);
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const dateConds = [
        ...(args.fromMs !== undefined
          ? [gte(schema.stockAdjustments.createdAt, new Date(args.fromMs))]
          : []),
        ...(args.toMs !== undefined
          ? [lt(schema.stockAdjustments.createdAt, new Date(args.toMs + 1))]
          : []),
      ];
      const rows = await db
        .select()
        .from(schema.stockAdjustments)
        .where(dateConds.length > 0 ? and(...dateConds) : undefined)
        .orderBy(desc(schema.stockAdjustments.id))
        .limit(args.limit);
      const catalog = await loadCatalog(ctx);
      const nameByOption = new Map<number, { productName: string; optionName: string }>();
      for (const p of catalog)
        for (const o of p.options)
          nameByOption.set(o.id, { productName: p.name, optionName: o.name });
      const out = [];
      for (const a of rows) {
        const itemRows = await db
          .select()
          .from(schema.stockAdjustmentItems)
          .where(eq(schema.stockAdjustmentItems.adjustmentId, a.id));
        let totalChange = 0;
        let totalCostImpact = 0;
        const items = itemRows.map((it) => {
          totalChange += it.qtyChange;
          const impact = it.qtyChange * it.costPrice;
          totalCostImpact += impact;
          return {
            optionId: it.optionId,
            productName: nameByOption.get(it.optionId)?.productName ?? "(ဖျက်ပြီး)",
            optionName: nameByOption.get(it.optionId)?.optionName ?? "",
            batchId: it.batchId,
            expiryDate: it.expiryDate,
            systemQty: it.systemQty,
            countedQty: it.countedQty,
            qtyChange: it.qtyChange,
            costPrice: canViewCost ? it.costPrice : null,
            costImpact: canViewCost ? impact : null,
          };
        });
        out.push({
          id: a.id,
          referenceNo: a.referenceNo,
          location: a.location,
          reason: a.reason,
          reasonLabel: ADJUSTMENT_REASON_LABELS[a.reason] ?? a.reason,
          note: a.note,
          createdBy: a.createdBy,
          createdAt: a.createdAt.toISOString(),
          totalChange,
          totalCostImpact: canViewCost ? totalCostImpact : null,
          items,
        });
      }
      return { canViewCost, adjustments: out };
    },
  }),

  getStockHistory: defineAction({
    description:
      "Returns one product option's full stock movement history (UltimatePOS-style): summary totals (purchased in, sold out, transfer in/out, adjustment net, current stock) and every movement newest-first with its signed quantity change, the running balance at that movement's location after it, the date, a reference number and the location. Transfer rows carry both endpoints (From → To). Sale rows show the customer name; purchase rows deliberately carry NO supplier name (Pyae's rule). Transfer movements follow the transfer's CURRENT status: pending moves nothing, in_transit counts as out at the source only, completed counts as out at the source and in at the destination. Adjustment rows carry the adjustment's Reference No and its reason label in `party`.",
    request: z.object({ optionId: z.number().int().positive() }),
    response: z.object({
      summary: z.object({
        totalPurchase: z.number(),
        totalSold: z.number(),
        transferIn: z.number(),
        transferOut: z.number(),
        adjustmentNet: z.number(),
        currentStock: z.number(),
      }),
      movements: z.array(
        z.object({
          kind: z.enum(["purchase", "sell", "transfer_out", "transfer_in", "adjustment"]),
          qtyChange: z.number(),
          balance: z.number(),
          at: z.string(),
          date: z.string(),
          refNo: z.string(),
          location: z.string(),
          fromLocation: z.string().nullable(),
          toLocation: z.string().nullable(),
          // Customer name on sale rows; the reason label on adjustment
          // rows; purchase rows never carry a supplier name (Pyae's
          // display rule, 2026-12-01).
          party: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      type Move = {
        kind: "purchase" | "sell" | "transfer_out" | "transfer_in" | "adjustment";
        qtyChange: number;
        atMs: number;
        at: string;
        date: string;
        refNo: string;
        location: StockLocationT;
        fromLocation: StockLocationT | null;
        toLocation: StockLocationT | null;
        party: string;
        seq: number;
      };
      const moves: Move[] = [];
      let seq = 0;

      // Purchases in — quantity and destination location only; the
      // supplier name is intentionally NOT read here.
      const purItems = await db
        .select()
        .from(schema.purchaseItems)
        .where(eq(schema.purchaseItems.optionId, args.optionId));
      for (const it of purItems) {
        const [pur] = await db
          .select()
          .from(schema.purchases)
          .where(eq(schema.purchases.id, it.purchaseId));
        if (!pur) continue;
        const at = pur.createdAt;
        moves.push({
          kind: "purchase",
          qtyChange: it.qty,
          atMs: at.getTime(),
          at: at.toISOString(),
          date: at.toISOString().slice(0, 10),
          refNo: "",
          location: pur.location,
          fromLocation: null,
          toLocation: null,
          party: "",
          seq: seq++,
        });
      }

      // Sales out — completed vouchers only, with the customer name.
      const sItems = await db
        .select()
        .from(schema.saleItems)
        .where(eq(schema.saleItems.optionId, args.optionId));
      for (const it of sItems) {
        const [sale] = await db
          .select()
          .from(schema.sales)
          .where(eq(schema.sales.id, it.saleId));
        if (!sale || sale.status !== "completed") continue;
        const at = sale.createdAt;
        moves.push({
          kind: "sell",
          qtyChange: -it.qty,
          atMs: at.getTime(),
          at: at.toISOString(),
          date: at.toISOString().slice(0, 10),
          refNo: sale.voucherNo,
          location: sale.location,
          fromLocation: null,
          toLocation: null,
          party: sale.customerName,
          seq: seq++,
        });
      }

      // Transfers — the movement follows the document's current status.
      const tItems = await db
        .select()
        .from(schema.stockTransferItems)
        .where(eq(schema.stockTransferItems.optionId, args.optionId));
      for (const it of tItems) {
        const [t] = await db
          .select()
          .from(schema.stockTransfers)
          .where(eq(schema.stockTransfers.id, it.transferId));
        if (!t || t.status === "pending") continue;
        const at = t.createdAt;
        const base = {
          atMs: at.getTime(),
          at: at.toISOString(),
          date: at.toISOString().slice(0, 10),
          refNo: t.referenceNo,
          fromLocation: t.fromLocation,
          toLocation: t.toLocation,
          party: "",
        };
        moves.push({
          ...base,
          kind: "transfer_out",
          qtyChange: -it.qty,
          location: t.fromLocation,
          seq: seq++,
        });
        if (t.status === "completed") {
          moves.push({
            ...base,
            kind: "transfer_in",
            qtyChange: it.qty,
            location: t.toLocation,
            seq: seq++,
          });
        }
      }

      // Adjustments — the signed difference applied to the batch, with
      // the reason label as the row's party text.
      const aItems = await db
        .select()
        .from(schema.stockAdjustmentItems)
        .where(eq(schema.stockAdjustmentItems.optionId, args.optionId));
      for (const it of aItems) {
        const [a] = await db
          .select()
          .from(schema.stockAdjustments)
          .where(eq(schema.stockAdjustments.id, it.adjustmentId));
        if (!a) continue;
        const at = a.createdAt;
        moves.push({
          kind: "adjustment",
          qtyChange: it.qtyChange,
          atMs: at.getTime(),
          at: at.toISOString(),
          date: at.toISOString().slice(0, 10),
          refNo: a.referenceNo,
          location: a.location,
          fromLocation: null,
          toLocation: null,
          party: ADJUSTMENT_REASON_LABELS[a.reason] ?? a.reason,
          seq: seq++,
        });
      }

      // Running balance per location, oldest first; a transfer's out
      // lands before its in at the same instant.
      const KIND_ORDER = { purchase: 0, transfer_out: 1, transfer_in: 2, sell: 3, adjustment: 4 };
      const ascMoves = [...moves].sort(
        (a, b) =>
          a.atMs - b.atMs || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.seq - b.seq,
      );
      const bal = new Map<StockLocationT, number>();
      const balanceOf = new Map<Move, number>();
      for (const m of ascMoves) {
        const next = (bal.get(m.location) ?? 0) + m.qtyChange;
        bal.set(m.location, next);
        balanceOf.set(m, next);
      }

      const summary = {
        totalPurchase: 0,
        totalSold: 0,
        transferIn: 0,
        transferOut: 0,
        adjustmentNet: 0,
        currentStock: 0,
      };
      for (const m of moves) {
        if (m.kind === "purchase") summary.totalPurchase += m.qtyChange;
        else if (m.kind === "sell") summary.totalSold += -m.qtyChange;
        else if (m.kind === "transfer_in") summary.transferIn += m.qtyChange;
        else if (m.kind === "adjustment") summary.adjustmentNet += m.qtyChange;
        else summary.transferOut += -m.qtyChange;
      }
      const stockRows = await db
        .select({
          s: sql<number>`coalesce(sum(${schema.batches.qtyRemaining}), 0)`,
        })
        .from(schema.batches)
        .where(eq(schema.batches.optionId, args.optionId));
      summary.currentStock = stockRows[0]?.s ?? 0;

      const newestFirst = [...ascMoves].reverse();
      return {
        summary,
        movements: newestFirst.map((m) => ({
          kind: m.kind,
          qtyChange: m.qtyChange,
          balance: balanceOf.get(m) ?? 0,
          at: m.at,
          date: m.date,
          refNo: m.refNo,
          location: m.location,
          fromLocation: m.fromLocation,
          toLocation: m.toLocation,
          party: m.party,
        })),
      };
    },
  }),

  completeSale: defineAction({
    description:
      "Completes a sale from one location (retail or wholesale): deducts stock FIFO from batches in that location only (earliest-expiry batch first — or, when a line names batchId, from that expiry batch staff picked in the cart's Exp dropdown, with any remainder continuing to the next batches in expiry order), snapshots real batch costs, and returns the finished voucher. Due-first selling (Pyae, 2026-12-12): EVERY voucher from this action (Retail and Wholesale alike) opens Due with nothing paid — the seller never records money received; Account verifies the money in and records it afterwards with Add Payment (addSalePayment, sell.payment). paymentMethod is the 'Payment by' method staff picked on the Sell screen (a Settings → Payment Methods registry code, or 'credit' for အကြွေး) — it is stored on the voucher and shown in Sell Details / on the printed voucher next to the Due status, and Add Payment preselects it, but it NEVER makes the voucher Paid: amountPaid is always stored 0 and any amountPaid > 0 sent here is REFUSED (the sale does not go through). Website-order confirmation follows the same Due-first rule (Pyae, 2026-12-12): a prepaid website order with a payment screenshot still opens Due in the POS — only Account's Add Payment makes it Paid. Every voucher carries a customer: a picked/typed customer is linked (reused by phone, else created), and when no customer is chosen the sale attaches to the ONE shared Walk-In customer record. The customer's Facebook name is snapshotted onto the voucher at sale time (customerFacebookName overrides the record's name for this voucher and fills the record when it is blank; Walk-In vouchers carry none), so staff can find Messenger customers from the voucher even if the record changes later. Optional sellNote / staffNote are stored on the voucher. Shipping Details (which deli / collection — COLLECTION by default, ROYAL / KKL / SAFE / AWAY / DEF / Other free text) and the delivery fee (ပို့ခ) are stored on the voucher; the fee is NEVER part of the total / due / profit — it is shown separately and paid on delivery, and COLLECTION always carries fee 0. Source records where the order came from: sourceChannel counter (default) / website / messenger, with sourcePage naming the Page for Messenger orders (required then, cleared otherwise; the Page list is Settings-editable) — the same fields the website / Messenger bot will fill automatically when connected. Discounts carry how they were entered — discountType/discountValue for the voucher and lineDiscountType/lineDiscountValue per line ('percent' + entered %, or 'fixed' + Ks) — stored as display metadata only (the Ks amounts stay the money truth) so a % discount prints with its % and a fixed one without. The voucher's Sales Person is stamped automatically from the verified login name in viewerAuth (never a device-remembered name) and prints as 'Sales Person: <name>' on both the Retail thermal and Wholesale A5 vouchers; vouchers cut before this carry no name and stay blank. The returned profit is Admin-view only: null unless viewerAuth verifies as an Admin-role login. Permission-gated (Pyae, 2026-12-09 — the Account role must not sell): the login in viewerAuth must hold the sell.add permission (the Admin role always does; setup mode open).",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      location: saleLocation.default("retail"),
      customerId: z.number().int().positive().optional(),
      customerName: z.string().trim().max(200).default(""),
      customerPhone: z.string().trim().max(50).default(""),
      // Facebook name for THIS voucher's snapshot; empty = take the
      // customer record's Facebook name as it stands at sale time.
      customerFacebookName: z.string().trim().max(200).default(""),
      items: z
        .array(
          z.object({
            optionId: z.number().int().positive(),
            qty: z.number().int().positive().max(100000),
            unitPrice: z.number().int().min(0).max(100000000),
            lineDiscount: z.number().int().min(0).max(100000000).default(0),
            // How this line's discount was entered: "percent" +
            // lineDiscountValue = entered %, "fixed" + Ks. Display
            // metadata only — lineDiscount (Ks) is the money truth.
            lineDiscountType: discountType,
            lineDiscountValue: discountValue,
            // The expiry batch picked in the cart's Exp dropdown
            // (Pyae, 2026-12-09). Omitted = earliest expiry first
            // (the old FIFO behaviour). A pick that no longer holds
            // stock at this location falls back to FIFO instead of
            // failing the sale.
            batchId: z.number().int().positive().optional(),
          }),
        )
        .min(1)
        .max(200),
      discount: z.number().int().min(0).max(100000000).default(0),
      // How the voucher discount was entered ("percent" + entered %
      // in discountValue, or "fixed" + Ks) — display metadata only.
      discountType,
      discountValue,
      // "Payment by" (Pyae, 2026-12-12): the method the customer
      // pays / will pay by — a Payment Methods registry code, or
      // "credit" (အကြွေး). Stored on the voucher for Sell Details /
      // print / Add Payment preselect; it never pays the voucher.
      paymentMethod: paymentMethod.default("credit"),
      // Due-first: a paid amount at sell time is REFUSED in the
      // handler (kept in the request so the refusal is explicit,
      // not a silent schema strip).
      amountPaid: z.number().int().min(0).max(1000000000).default(0),
      // Sell note + Staff note (both optional; `note` is the legacy
      // alias for the sell note, still accepted).
      sellNote: z.string().trim().max(500).default(""),
      staffNote: z.string().trim().max(500).default(""),
      note: z.string().trim().max(500).default(""),
      // Shipping Details + delivery fee (ပို့ခ — never in the total).
      shippingDetails: z.string().trim().max(100).default("COLLECTION"),
      shippingFee: z.number().int().min(0).max(100000000).default(0),
      // Source: channel + Messenger Page (page required for messenger).
      sourceChannel: z.enum(["counter", "website", "messenger"]).default("counter"),
      sourcePage: z.string().trim().max(100).default(""),
      // Legacy fallback only: the Sales Person stamped on the voucher
      // is the verified LOGIN name (viewerAuth), resolved server-side
      // in the handler — this client-sent name is used only when no
      // login verifies (setup mode).
      createdBy: z.string().trim().max(100).default(""),
      viewerAuth,
    }),
    response: z.object({
      saleId: z.number(),
      voucherNo: z.string(),
      total: z.number(),
      changeGiven: z.number(),
      profit: z.number().nullable(),
    }),
    async handler(ctx, args) {
      // Selling needs the sell.add role permission (Pyae, 2026-12-09):
      // roles without it (Account, Stock Keeper) cannot complete a
      // sale even though the Sell tab is visible — Admin always can.
      await requirePermission(ctx, args.viewerAuth, "sell.add", "ရောင်းခွင့်");
      // Sales Person (Pyae, 2026-12-10): the logged-in staff name,
      // re-verified from viewerAuth here — not the device-remembered
      // name the client used to send, so the voucher shows who cut it
      // on any device. Setup mode (no login) falls back to the
      // client-sent name, usually "".
      const salesPerson =
        (await verifiedLoginName(ctx, args.viewerAuth)) || args.createdBy;
      // Due-first (Pyae, 2026-12-12): no money is recorded at sell
      // time — an amountPaid > 0 is refused outright, before anything
      // is written. The "Payment by" method IS stored (validated
      // against the registry; "credit" is the Sell screen's own
      // အကြွေး choice, never a registry entry), but the voucher
      // still opens Due with amountPaid 0 whatever method was picked.
      if (args.amountPaid > 0)
        throw new Error(
          "ရောင်းချိန်မှာ ငွေ ပမာဏ မှတ်လို့ မရပါ — voucher က Due နဲ့ ဖွင့်ပြီး Account က ငွေဝင်တာ စစ်ပြီးမှ Add Payment နဲ့ မှတ်ရပါမယ်",
        );
      if (args.paymentMethod !== "credit")
        await requirePaymentMethod(ctx, args.paymentMethod);
      const db = ctx.db<typeof schema>();
      await requireSaleLocation(ctx, args.location);
      // Validate discount display metadata before anything is written.
      const voucherDiscMeta = normalizeDiscountMeta(
        args.discountType,
        args.discountValue,
        args.discount,
      );
      for (const it of args.items)
        normalizeDiscountMeta(
          it.lineDiscountType,
          it.lineDiscountValue,
          it.lineDiscount,
        );
      const catalog = await loadCatalog(ctx);
      const optionInfo = new Map<
        number,
        { productName: string; optionName: string; stock: number }
      >();
      for (const p of catalog)
        for (const o of p.options)
          optionInfo.set(o.id, {
            productName: p.name,
            optionName: o.name,
            stock: stockAt(catalog, o.id, args.location),
          });

      // Merge duplicate lines for the same option (the first line's
      // expiry pick wins; a later duplicate only fills an absent one).
      const merged = new Map<number, (typeof args.items)[number]>();
      for (const it of args.items) {
        const prev = merged.get(it.optionId);
        if (prev) {
          const meta = mergeDiscountMeta(
            {
              type: prev.lineDiscountType,
              value: prev.lineDiscountValue,
              amountKs: prev.lineDiscount,
            },
            {
              type: it.lineDiscountType,
              value: it.lineDiscountValue,
              amountKs: it.lineDiscount,
            },
          );
          prev.qty += it.qty;
          prev.lineDiscount += it.lineDiscount;
          prev.lineDiscountType = meta.type;
          prev.lineDiscountValue = meta.value;
          if (prev.batchId === undefined) prev.batchId = it.batchId;
        } else merged.set(it.optionId, { ...it });
      }
      const lines = [...merged.values()];

      // FIFO plan per line, inside the sale's location only. When the
      // line names a picked expiry batch, deduction starts there and
      // continues through the following batches in expiry order
      // (wrapping to the earlier ones last), so a short pick never
      // blocks the sale while stock exists.
      type Alloc = { batchId: number; qty: number; costPrice: number };
      const plans: { line: (typeof lines)[number]; allocs: Alloc[]; cogs: number }[] = [];
      let subtotal = 0;
      let totalCogs = 0;
      for (const line of lines) {
        const info = optionInfo.get(line.optionId);
        if (!info) throw new Error("ပစ္စည်း မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        if (info.stock < line.qty)
          throw new Error(
            `Stock မလုံလောက်ပါ — ${info.productName}${info.optionName ? ` (${info.optionName})` : ""}: ${locLabel(args.location)} မှာ လက်ကျန် ${info.stock} ပဲ ရှိပါတယ်`,
          );
        const batchRows = await db
          .select()
          .from(schema.batches)
          .where(
            and(
              eq(schema.batches.optionId, line.optionId),
              eq(schema.batches.location, args.location),
              sql`${schema.batches.qtyRemaining} > 0`,
            ),
          )
          .orderBy(
            sql`(${schema.batches.expiryDate} is null)`,
            asc(schema.batches.expiryDate),
            asc(schema.batches.receivedAt),
            asc(schema.batches.id),
          );
        // Rotate the FEFO list to start at the picked batch. A pick
        // that is gone / empty / at another location is not in the
        // list, so the plain FEFO order stands.
        const pickIdx =
          line.batchId === undefined
            ? -1
            : batchRows.findIndex((b) => b.id === line.batchId);
        const ordered =
          pickIdx > 0
            ? [...batchRows.slice(pickIdx), ...batchRows.slice(0, pickIdx)]
            : batchRows;
        let need = line.qty;
        const allocs: Alloc[] = [];
        let cogs = 0;
        for (const b of ordered) {
          if (need <= 0) break;
          const take = Math.min(need, b.qtyRemaining);
          allocs.push({ batchId: b.id, qty: take, costPrice: b.costPrice });
          cogs += take * b.costPrice;
          need -= take;
        }
        if (need > 0) throw new Error("Stock မလုံလောက်ပါ — ပြန်စစ်ပေးပါ");
        const lineTotal = line.qty * line.unitPrice - line.lineDiscount;
        subtotal += lineTotal;
        totalCogs += cogs;
        plans.push({ line, allocs, cogs });
      }
      const total = Math.max(0, subtotal - args.discount);
      // Due-first: nothing is paid at sell time, so there is never
      // change to give.
      const changeGiven = 0;
      const profit = total - totalCogs;

      // Customer (Pyae, 2026-12-09): every voucher carries one. A picked
      // customer wins; a typed name reuses by phone else creates; a
      // phone-only entry reuses/creates by that phone; and when staff
      // chose nobody (or typed "Walk-In") the sale attaches to the ONE
      // shared Walk-In record — never a fresh customer per sale.
      let customerId = args.customerId ?? null;
      let customerName = args.customerName;
      // Facebook name snapshot for this voucher (Pyae, 2026-12-09):
      // the record's name as it stands now, unless the caller passed
      // one for this voucher. Walk-In never carries one.
      let customerFacebookName = "";
      let customerRecordFacebookName = "";
      if (customerId) {
        const [c] = await db
          .select()
          .from(schema.customers)
          .where(eq(schema.customers.id, customerId))
          .limit(1);
        if (c) {
          customerName = isWalkInName(c.name) ? WALK_IN_NAME : c.name;
          if (!isWalkInName(c.name)) {
            customerFacebookName = c.facebookName;
            customerRecordFacebookName = c.facebookName;
          }
        } else customerId = null; // stale id — falls through to Walk-In below
      } else if (isWalkInName(args.customerName)) {
        const walkIn = await ensureWalkInCustomer(ctx);
        customerId = walkIn.id;
        customerName = walkIn.name;
      } else if (args.customerName || args.customerPhone) {
        const custPhone = normalizePhone(args.customerPhone);
        if (custPhone) {
          const found = await db
            .select()
            .from(schema.customers)
            .where(
              or(
                eq(schema.customers.phone, custPhone),
                eq(schema.customers.secondPhone, custPhone),
              ),
            )
            .limit(1);
          if (found[0]) {
            customerId = found[0].id;
            customerName = isWalkInName(found[0].name)
              ? WALK_IN_NAME
              : found[0].name;
            if (!isWalkInName(found[0].name)) {
              customerFacebookName = found[0].facebookName;
              customerRecordFacebookName = found[0].facebookName;
            }
          }
        }
        if (!customerId) {
          // Phone-only entry: the phone itself is the record's name
          // until staff rename it in Contacts — the voucher still
          // carries a real, reusable customer.
          const ins = await db
            .insert(schema.customers)
            .values({
              name: args.customerName || custPhone,
              phone: custPhone,
              facebookName: args.customerFacebookName,
            })
            .returning({ id: schema.customers.id });
          customerId = ins[0]?.id ?? null;
          if (!customerName) customerName = custPhone;
        }
      }
      if (!customerId) {
        const walkIn = await ensureWalkInCustomer(ctx);
        customerId = walkIn.id;
        customerName = walkIn.name;
        customerFacebookName = "";
      }
      // An explicitly passed Facebook name wins for this voucher, and
      // fills the customer record when it has none yet (never
      // overwrites a name staff already recorded there).
      if (args.customerFacebookName && customerName !== WALK_IN_NAME) {
        customerFacebookName = args.customerFacebookName;
        if (!customerRecordFacebookName)
          await db
            .update(schema.customers)
            .set({ facebookName: args.customerFacebookName })
            .where(eq(schema.customers.id, customerId));
      }

      const now = new Date();
      const voucherNo = await nextVoucherNo(ctx, now);

      const saleIns = await db
        .insert(schema.sales)
        .values({
          voucherNo,
          location: args.location,
          customerId,
          customerName,
          customerFacebookName,
          subtotal,
          discount: args.discount,
          discountType: voucherDiscMeta.type,
          discountValue: voucherDiscMeta.value,
          total,
          cogs: totalCogs,
          profit,
          // "Payment by" method as picked; Due-first, so 0 paid.
          paymentMethod: args.paymentMethod,
          amountPaid: 0,
          changeGiven,
          shippingStatus: "ordered",
          createdBy: salesPerson,
          sellNote: args.sellNote || args.note,
          staffNote: args.staffNote,
          ...normalizeShipping(args.shippingDetails, args.shippingFee),
          ...normalizeSource(args.sourceChannel, args.sourcePage),
        })
        .returning({ id: schema.sales.id });
      const saleId = saleIns[0]?.id;
      if (!saleId) throw new Error("ဘောင်ချာ သိမ်းလို့ မရပါ");

      const statements: BatchItem<"pg">[] = [];
      for (const plan of plans) {
        const info = optionInfo.get(plan.line.optionId);
        const lineTotal = plan.line.qty * plan.line.unitPrice - plan.line.lineDiscount;
        const lineDiscMeta = normalizeDiscountMeta(
          plan.line.lineDiscountType,
          plan.line.lineDiscountValue,
          plan.line.lineDiscount,
        );
        const itemIns = await db
          .insert(schema.saleItems)
          .values({
            saleId,
            optionId: plan.line.optionId,
            productName: info?.productName ?? "",
            optionName: info?.optionName ?? "",
            qty: plan.line.qty,
            unitPrice: plan.line.unitPrice,
            lineDiscount: plan.line.lineDiscount,
            lineDiscountType: lineDiscMeta.type,
            lineDiscountValue: lineDiscMeta.value,
            lineTotal,
            cogs: plan.cogs,
            profit: lineTotal - plan.cogs,
          })
          .returning({ id: schema.saleItems.id });
        const saleItemId = itemIns[0]?.id;
        if (!saleItemId) throw new Error("ဘောင်ချာအသေးစိတ် သိမ်းလို့ မရပါ");
        for (const a of plan.allocs) {
          statements.push(
            db.insert(schema.saleItemBatches).values({
              saleItemId,
              batchId: a.batchId,
              qty: a.qty,
              costPrice: a.costPrice,
            }),
            db
              .update(schema.batches)
              .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} - ${a.qty}` })
              .where(eq(schema.batches.id, a.batchId)),
          );
        }
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Activity log: the voucher's creation — Due-first, so it
      // always starts Due (a 0-total voucher is trivially Paid).
      await logSaleActivity(
        ctx,
        saleId,
        "added",
        salesPerson,
        null,
        salePayStatus(total, 0),
      );
      // Website sync: Retail stock was deducted.
      if (args.location === "retail")
        await queueWebsiteSync(
          ctx,
          args.items.map((i) => i.optionId),
        );
      ctx.invalidateQueries();
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);
      return { saleId, voucherNo, total, changeGiven, profit: canViewProfit ? profit : null };
    },
  }),

  voidSale: defineAction({
    description:
      "Voids a completed sale and returns its quantities to the exact batches (and therefore the exact location) they were deducted from. The void is recorded in the voucher's activity log. Admin-only (Pyae, 2026-12-09): the login in viewerAuth must hold the Admin role — managers/staff cannot void, and there is no Roles toggle for it (the old sell.void key is retired).",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      saleId: z.number().int().positive(),
      byWhom: z.string().trim().max(100).default(""),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<z.infer<typeof voidResponse>> {
      const adminName = await requireAdminLogin(
        ctx,
        args.viewerAuth,
        "ဘောင်ချာ ပယ်ဖျက်တာ",
      );
      const db = ctx.db<typeof schema>();
      const saleRows = await db
        .select()
        .from(schema.sales)
        .where(eq(schema.sales.id, args.saleId))
        .limit(1);
      const sale = saleRows[0];
      if (!sale) throw new Error("ဘောင်ချာ မတွေ့ပါ");
      if (sale.status === "voided") throw new Error("ဒီဘောင်ချာကို ပယ်ဖျက်ပြီးသားပါ");
      const items = await db
        .select()
        .from(schema.saleItems)
        .where(eq(schema.saleItems.saleId, args.saleId));
      const statements: BatchItem<"pg">[] = [
        db
          .update(schema.sales)
          .set({ status: "voided" })
          .where(eq(schema.sales.id, args.saleId)),
      ];
      for (const item of items) {
        const allocs = await db
          .select()
          .from(schema.saleItemBatches)
          .where(eq(schema.saleItemBatches.saleItemId, item.id));
        for (const a of allocs) {
          statements.push(
            db
              .update(schema.batches)
              .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} + ${a.qty}` })
              .where(eq(schema.batches.id, a.batchId)),
          );
        }
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      await logSaleActivity(
        ctx,
        args.saleId,
        "voided",
        adminName || args.byWhom,
        salePayStatus(sale.total, await salePaidTotal(ctx, sale)),
        null,
      );
      // Website sync: voided quantities returned to Retail.
      if (sale.location === "retail")
        await queueWebsiteSync(
          ctx,
          items.map((i) => i.optionId),
        );
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  listVoucherEditStaff: defineAction({
    description:
      "Lists the ACTIVE staff users for the voucher-edit form's requested-by (လုပ်ခိုင်းသူ) dropdown (Pyae, 2026-12-11): id + name only, every location (the person who asked for an edit may be Retail, Wholesale or Admin) — picked, never typed; updateSale re-validates the pick server-side. Permission-gated: sell.edit (the same gate as editing a voucher; setup mode open).",
    request: z.object({ viewerAuth }),
    response: z.object({
      staff: z.array(z.object({ id: z.number(), name: z.string() })),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "sell.edit", "ဘောင်ချာ ပြင်ခွင့်");
      const staff = await activeStaff(ctx);
      return { staff: staff.map((u) => ({ id: u.id, name: u.name })) };
    },
  }),

  listVoucherEditHistory: defineAction({
    description:
      "Voucher Edit History report (ဘောင်ချာ ပြင်ဆင်မှု မှတ်တမ်း, Pyae 2026-12-11): ONLY the voucher-edit activities in the period, newest first — voucher no, customer, location, date/time, who edited (verified login name), who asked for the edit (လုပ်ခိုင်းသူ), the reason (အကြောင်းရင်း) and the item-level change detail. View-only and separately permission-gated: the login must hold reports.voucher_edit_history (its own Roles toggle, default off for every non-Admin role; Admin always holds it) — reports.view is NOT required, so the toggle alone opens this report, and it grants neither the full Activity Log (reports.activity) nor voucher editing (sell.edit). Toggle-holders see ALL voucher edits, so a supervisor can review the editor's work.",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      location: saleLocation.optional(),
      viewerAuth,
    }),
    response: z.object({
      rows: z.array(
        z.object({
          id: z.number(),
          saleId: z.number(),
          voucherNo: z.string(),
          customerName: z.string(),
          location: z.string(),
          editedBy: z.string(),
          requestedByName: z.string(),
          editReason: z.string(),
          detail: z.string(),
          statusFrom: z.string().nullable(),
          statusTo: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "reports.voucher_edit_history",
        "Voucher edit history ကြည့်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const actRows = await db
        .select()
        .from(schema.saleActivities)
        .where(
          and(
            eq(schema.saleActivities.action, "edited"),
            gte(schema.saleActivities.createdAt, new Date(args.fromMs)),
            lt(schema.saleActivities.createdAt, new Date(args.toMs)),
          ),
        )
        .orderBy(desc(schema.saleActivities.id))
        .limit(500);
      const saleIds = [...new Set(actRows.map((a) => a.saleId))];
      const saleById = new Map<number, typeof schema.sales.$inferSelect>();
      if (saleIds.length > 0) {
        const ss = await db
          .select()
          .from(schema.sales)
          .where(inArray(schema.sales.id, saleIds));
        for (const sale of ss) saleById.set(sale.id, sale);
      }
      return {
        rows: actRows
          .filter((a) => {
            if (!args.location) return true;
            const sale = saleById.get(a.saleId);
            return sale ? sale.location === args.location : false;
          })
          .map((a) => ({
            id: a.id,
            saleId: a.saleId,
            voucherNo: saleById.get(a.saleId)?.voucherNo ?? "",
            customerName: saleById.get(a.saleId)?.customerName ?? "",
            location: saleById.get(a.saleId)?.location ?? "",
            editedBy: a.byWhom,
            requestedByName: a.requestedByName,
            editReason: a.editReason,
            detail: a.note,
            statusFrom: a.statusFrom,
            statusTo: a.statusTo,
            createdAt: a.createdAt.toISOString(),
          })),
      };
    },
  }),

  updateSale: defineAction({
    description:
      "Edits a completed voucher (the Edit action in the Sales list / Sell Details): replaces its lines (products, qty, per-voucher unit price, item discount), customer, the voucher's Facebook name snapshot (customerFacebookName — omitted keeps the snapshot, or re-snapshots from the newly picked customer; clearing the customer to Walk-In clears it; a non-empty value also fills the customer record when it has none), voucher discount, sell note, staff note, Shipping Details and delivery fee (ပို့ခ, never part of the total; omitted shipping fields keep the voucher's current values; Source channel + Messenger Page (omitted keeps the voucher's current Source, so a legacy voucher stays unset unless staff picks one); clearing the customer attaches the voucher to the shared Walk-In customer). The original stock deductions are restored to their exact batches first, then the new lines are re-deducted FIFO at the SAME sale location, and totals / COGS / profit are recomputed from the real batch costs. Permission-gated: the login in viewerAuth must hold the sell.edit permission (the Admin role always does). Voided vouchers cannot be edited. Payments are never touched — the counter payment and every recorded sale payment stay exactly as they are, so Paid / Due / payment status simply follow the new total against the same recorded payments. Discount type/value (voucher + per line) are stored as display metadata exactly as entered; sending an empty type keeps a legacy voucher's legacy discount display. Audit trail (2026-12-11): requestedByUserId (who asked for the edit, picked from active staff) and editReason are REQUIRED — the save is refused without either — and every edit auto-writes an 'edited' activity carrying the item-level changes (added/removed, qty/price/discount old → new, total change), the editor (verified login name), the requested-by name snapshot and the reason.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      saleId: z.number().int().positive(),
      customerId: z.number().int().positive().optional(),
      customerName: z.string().trim().max(200).default(""),
      customerPhone: z.string().trim().max(50).default(""),
      // The voucher's Facebook name snapshot — optional: omitted keeps
      // the current snapshot (re-snapshotted from a newly picked
      // customer), a string (even "") sets it exactly.
      customerFacebookName: z.string().trim().max(200).optional(),
      items: z
        .array(
          z.object({
            optionId: z.number().int().positive(),
            qty: z.number().int().positive().max(100000),
            unitPrice: z.number().int().min(0).max(100000000),
            lineDiscount: z.number().int().min(0).max(100000000).default(0),
            // How this line's discount was entered ("percent" +
            // entered %, or "fixed" + Ks); "" keeps a legacy line's
            // legacy display. Display metadata only.
            lineDiscountType: discountType,
            lineDiscountValue: discountValue,
          }),
        )
        .min(1)
        .max(200),
      discount: z.number().int().min(0).max(100000000).default(0),
      // How the voucher discount was entered; "" keeps a legacy
      // voucher's legacy display. Display metadata only.
      discountType,
      discountValue,
      // Sell note + Staff note (`note` = legacy sell-note alias).
      sellNote: z.string().trim().max(500).default(""),
      staffNote: z.string().trim().max(500).default(""),
      note: z.string().trim().max(500).default(""),
      // Shipping Details + delivery fee — optional: omitted keeps the
      // voucher's current values (older clients editing a voucher must
      // not wipe its deli / fee).
      shippingDetails: z.string().trim().max(100).optional(),
      shippingFee: z.number().int().min(0).max(100000000).optional(),
      // Source — optional: omitted keeps the voucher's current values
      // ("" channel = legacy unset, kept only when sent as-is).
      sourceChannel: z.enum(["", "counter", "website", "messenger"]).optional(),
      sourcePage: z.string().trim().max(100).optional(),
      // Staff cleared the customer field in voucher edit → the voucher
      // goes to the shared Walk-In customer (never customerless).
      clearCustomer: z.boolean().default(false),
      // Voucher-edit audit trail (Pyae, 2026-12-11) — REQUIRED, no
      // defaults: who asked for this edit (လုပ်ခိုင်းသူ, a staff user
      // id picked from the active staff list, re-validated below)
      // and the short reason (အကြောင်းရင်း). Missing either one
      // refuses the save here AND in the edit form, so the record
      // is written at edit time and can never be forgotten.
      requestedByUserId: z.number().int().positive(),
      editReason: z.string().trim().min(1).max(500),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      saleId: z.number(),
      total: z.number(),
      profit: z.number().nullable(),
    }),
    async handler(ctx, args) {
      if (!(await viewerHasPermission(ctx, args.viewerAuth, "sell.edit")))
        throw new Error(
          "ဘောင်ချာ ပြင်ခွင့် မရှိပါ — sell.edit permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ပြင်လို့ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
        );
      const db = ctx.db<typeof schema>();
      const [sale] = await db
        .select()
        .from(schema.sales)
        .where(eq(schema.sales.id, args.saleId))
        .limit(1);
      if (!sale) throw new Error("ဘောင်ချာ မတွေ့ပါ");
      if (sale.status !== "completed")
        throw new Error("ပယ်ဖျက်ပြီးသား ဘောင်ချာကို ပြင်လို့ မရပါ");

      // Audit trail gate (Pyae, 2026-12-11): the requested-by pick
      // must be a current ACTIVE staff member (any location — the
      // person who asked may be Retail, Wholesale or Admin); the
      // reason's non-empty check is in the request schema. Both are
      // refused here before anything is written.
      const requestedBy = (await activeStaff(ctx)).find(
        (u) => u.id === args.requestedByUserId,
      );
      if (!requestedBy)
        throw new Error(
          "လုပ်ခိုင်းသူ ကို ဝန်ထမ်း စာရင်းထဲက ရွေးပေးပါ — ရွေးထားတဲ့သူက active ဝန်ထမ်း မဟုတ်ပါ၊ စာရင်းထဲက ပြန်ရွေးပေးပါ",
        );

      // The original deductions, per batch — they are restored before the
      // new lines are planned, so the new plan can use them again.
      const oldItems = await db
        .select()
        .from(schema.saleItems)
        .where(eq(schema.saleItems.saleId, sale.id));
      const restoredByBatch = new Map<number, number>();
      const restoredByOption = new Map<number, number>();
      for (const it of oldItems) {
        const allocs = await db
          .select()
          .from(schema.saleItemBatches)
          .where(eq(schema.saleItemBatches.saleItemId, it.id));
        for (const a of allocs) {
          restoredByBatch.set(a.batchId, (restoredByBatch.get(a.batchId) ?? 0) + a.qty);
          restoredByOption.set(it.optionId, (restoredByOption.get(it.optionId) ?? 0) + a.qty);
        }
      }

      const catalog = await loadCatalog(ctx);
      const optionInfo = new Map<
        number,
        { productName: string; optionName: string; stock: number }
      >();
      for (const p of catalog)
        for (const o of p.options)
          optionInfo.set(o.id, {
            productName: p.name,
            optionName: o.name,
            stock: stockAt(catalog, o.id, sale.location),
          });

      // Validate discount display metadata before anything is written.
      const voucherDiscMeta = normalizeDiscountMeta(
        args.discountType,
        args.discountValue,
        args.discount,
      );
      for (const it of args.items)
        normalizeDiscountMeta(
          it.lineDiscountType,
          it.lineDiscountValue,
          it.lineDiscount,
        );

      // Merge duplicate lines for the same option (same as completeSale).
      const merged = new Map<number, (typeof args.items)[number]>();
      for (const it of args.items) {
        const prev = merged.get(it.optionId);
        if (prev) {
          const meta = mergeDiscountMeta(
            {
              type: prev.lineDiscountType,
              value: prev.lineDiscountValue,
              amountKs: prev.lineDiscount,
            },
            {
              type: it.lineDiscountType,
              value: it.lineDiscountValue,
              amountKs: it.lineDiscount,
            },
          );
          prev.qty += it.qty;
          prev.lineDiscount += it.lineDiscount;
          prev.lineDiscountType = meta.type;
          prev.lineDiscountValue = meta.value;
        } else merged.set(it.optionId, { ...it });
      }
      const lines = [...merged.values()];

      // FIFO plan per line against (live stock + this voucher's restored
      // units) at the sale's own location — nothing is written yet, so a
      // failed check leaves the voucher exactly as it was.
      type Alloc = { batchId: number; qty: number; costPrice: number };
      const plans: { line: (typeof lines)[number]; allocs: Alloc[]; cogs: number }[] = [];
      let subtotal = 0;
      let totalCogs = 0;
      for (const line of lines) {
        const info = optionInfo.get(line.optionId);
        if (!info) throw new Error("ပစ္စည်း မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        const available = info.stock + (restoredByOption.get(line.optionId) ?? 0);
        if (available < line.qty)
          throw new Error(
            `Stock မလုံလောက်ပါ — ${info.productName}${info.optionName ? ` (${info.optionName})` : ""}: ${locLabel(sale.location)} မှာ လက်ကျန် ${available} ပဲ ရှိပါတယ် (ဒီ ဘောင်ချာက ပြန်ဝင်မယ့် အရေအတွက် အပါအဝင်)`,
          );
        const batchRows = await db
          .select()
          .from(schema.batches)
          .where(
            and(
              eq(schema.batches.optionId, line.optionId),
              eq(schema.batches.location, sale.location),
            ),
          )
          .orderBy(
            sql`(${schema.batches.expiryDate} is null)`,
            asc(schema.batches.expiryDate),
            asc(schema.batches.receivedAt),
            asc(schema.batches.id),
          );
        let need = line.qty;
        const allocs: Alloc[] = [];
        let cogs = 0;
        for (const b of batchRows) {
          if (need <= 0) break;
          const effective = b.qtyRemaining + (restoredByBatch.get(b.id) ?? 0);
          if (effective <= 0) continue;
          const take = Math.min(need, effective);
          allocs.push({ batchId: b.id, qty: take, costPrice: b.costPrice });
          cogs += take * b.costPrice;
          need -= take;
        }
        if (need > 0) throw new Error("Stock မလုံလောက်ပါ — ပြန်စစ်ပေးပါ");
        const lineTotal = line.qty * line.unitPrice - line.lineDiscount;
        subtotal += lineTotal;
        totalCogs += cogs;
        plans.push({ line, allocs, cogs });
      }
      const total = Math.max(0, subtotal - args.discount);
      const profit = total - totalCogs;

      // Customer: a picked customer wins; a typed name resolves exactly
      // like completeSale (reuse by phone, else create; "Walk-In" maps
      // to the shared record); clearCustomer (staff emptied the field)
      // attaches the shared Walk-In; nothing sent keeps the voucher's
      // current customer.
      let customerId = sale.customerId;
      let customerName = sale.customerName;
      // Facebook name snapshot: starts as the voucher's own; picking a
      // different customer re-snapshots from that record, Walk-In
      // clears it, and an explicitly passed value (the voucher-edit
      // field) wins over both — see below.
      let customerFacebookName = sale.customerFacebookName;
      let customerRecordFacebookName = "";
      if (args.clearCustomer) {
        const walkIn = await ensureWalkInCustomer(ctx);
        customerId = walkIn.id;
        customerName = walkIn.name;
        customerFacebookName = "";
      } else if (args.customerId) {
        const [c] = await db
          .select()
          .from(schema.customers)
          .where(eq(schema.customers.id, args.customerId))
          .limit(1);
        if (c) {
          customerId = c.id;
          customerName = c.name;
          customerRecordFacebookName = isWalkInName(c.name)
            ? ""
            : c.facebookName;
          if (c.id !== sale.customerId)
            customerFacebookName = customerRecordFacebookName;
        }
      } else if (isWalkInName(args.customerName)) {
        const walkIn = await ensureWalkInCustomer(ctx);
        customerId = walkIn.id;
        customerName = walkIn.name;
        customerFacebookName = "";
      } else if (args.customerName) {
        customerName = args.customerName;
        customerId = null;
        const custPhone = normalizePhone(args.customerPhone);
        if (custPhone) {
          const found = await db
            .select()
            .from(schema.customers)
            .where(
              or(
                eq(schema.customers.phone, custPhone),
                eq(schema.customers.secondPhone, custPhone),
              ),
            )
            .limit(1);
          if (found[0]) {
            customerId = found[0].id;
            customerName = found[0].name;
            customerRecordFacebookName = isWalkInName(found[0].name)
              ? ""
              : found[0].facebookName;
            customerFacebookName = customerRecordFacebookName;
          }
        }
        if (!customerId) {
          const ins = await db
            .insert(schema.customers)
            .values({
              name: args.customerName,
              phone: custPhone,
              facebookName: args.customerFacebookName ?? "",
            })
            .returning({ id: schema.customers.id });
          customerId = ins[0]?.id ?? null;
          customerFacebookName = args.customerFacebookName ?? "";
          customerRecordFacebookName = customerFacebookName;
        }
      }

      if (!customerId) {
        // Legacy customerless voucher: editing it attaches Walk-In, so
        // every voucher carries a customer from here on.
        const walkIn = await ensureWalkInCustomer(ctx);
        customerId = walkIn.id;
        customerName = walkIn.name;
        customerFacebookName = "";
      }
      // The voucher-edit Facebook name field, when sent, is the exact
      // snapshot to store (Walk-In always clears it). A non-empty
      // value also fills the customer record when it has none yet —
      // correcting the voucher never overwrites a recorded name.
      if (args.customerFacebookName !== undefined) {
        customerFacebookName =
          customerName === WALK_IN_NAME ? "" : args.customerFacebookName;
        if (customerFacebookName && !customerRecordFacebookName) {
          const [rec] = await db
            .select()
            .from(schema.customers)
            .where(eq(schema.customers.id, customerId))
            .limit(1);
          if (rec && !rec.facebookName && !isWalkInName(rec.name))
            await db
              .update(schema.customers)
              .set({ facebookName: customerFacebookName })
              .where(eq(schema.customers.id, customerId));
        }
      }

      const paidBefore = await salePaidTotal(ctx, sale);
      const statusFrom = salePayStatus(sale.total, paidBefore);

      // Replace the lines: old item/batch rows go, new ones are inserted
      // (ids needed, so inserts run inline like completeSale); the stock
      // restore + re-deduct run as one ordered batch afterwards.
      for (const it of oldItems) {
        await db
          .delete(schema.saleItemBatches)
          .where(eq(schema.saleItemBatches.saleItemId, it.id));
      }
      await db.delete(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
      const statements: BatchItem<"pg">[] = [];
      for (const [batchId, qty] of restoredByBatch) {
        statements.push(
          db
            .update(schema.batches)
            .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} + ${qty}` })
            .where(eq(schema.batches.id, batchId)),
        );
      }
      for (const plan of plans) {
        const info = optionInfo.get(plan.line.optionId);
        const lineTotal = plan.line.qty * plan.line.unitPrice - plan.line.lineDiscount;
        const lineDiscMeta = normalizeDiscountMeta(
          plan.line.lineDiscountType,
          plan.line.lineDiscountValue,
          plan.line.lineDiscount,
        );
        const itemIns = await db
          .insert(schema.saleItems)
          .values({
            saleId: sale.id,
            optionId: plan.line.optionId,
            productName: info?.productName ?? "",
            optionName: info?.optionName ?? "",
            qty: plan.line.qty,
            unitPrice: plan.line.unitPrice,
            lineDiscount: plan.line.lineDiscount,
            lineDiscountType: lineDiscMeta.type,
            lineDiscountValue: lineDiscMeta.value,
            lineTotal,
            cogs: plan.cogs,
            profit: lineTotal - plan.cogs,
          })
          .returning({ id: schema.saleItems.id });
        const saleItemId = itemIns[0]?.id;
        if (!saleItemId) throw new Error("ဘောင်ချာအသေးစိတ် သိမ်းလို့ မရပါ");
        for (const a of plan.allocs) {
          statements.push(
            db.insert(schema.saleItemBatches).values({
              saleItemId,
              batchId: a.batchId,
              qty: a.qty,
              costPrice: a.costPrice,
            }),
            db
              .update(schema.batches)
              .set({ qtyRemaining: sql`${schema.batches.qtyRemaining} - ${a.qty}` })
              .where(eq(schema.batches.id, a.batchId)),
          );
        }
      }
      statements.push(
        db
          .update(schema.sales)
          .set({
            customerId,
            customerName,
            customerFacebookName,
            subtotal,
            discount: args.discount,
            discountType: voucherDiscMeta.type,
            discountValue: voucherDiscMeta.value,
            total,
            cogs: totalCogs,
            profit,
            sellNote: args.sellNote || args.note,
            staffNote: args.staffNote,
            ...normalizeShipping(
              args.shippingDetails ?? sale.shippingDetails,
              args.shippingFee ?? sale.shippingFee,
            ),
            ...normalizeSource(
              args.sourceChannel ?? sale.sourceChannel,
              args.sourcePage ?? sale.sourcePage,
            ),
          })
          .where(eq(schema.sales.id, sale.id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Audit trail (Pyae, 2026-12-11): the item-level detail is
      // computed from the OLD lines (captured before the replace)
      // vs the new merged lines, and stored with the editor
      // (verified login name), the requested-by pick and the reason.
      await logSaleActivity(
        ctx,
        sale.id,
        "edited",
        await verifiedLoginName(ctx, args.viewerAuth),
        statusFrom,
        salePayStatus(total, paidBefore),
        voucherEditDetail(
          oldItems.map((it) => ({
            optionId: it.optionId,
            label: it.optionName
              ? `${it.productName} — ${it.optionName}`
              : it.productName,
            qty: it.qty,
            unitPrice: it.unitPrice,
            lineDiscount: it.lineDiscount,
          })),
          lines.map((l) => {
            const info = optionInfo.get(l.optionId);
            return {
              optionId: l.optionId,
              label: info
                ? info.optionName
                  ? `${info.productName} — ${info.optionName}`
                  : info.productName
                : `Option ${l.optionId}`,
              qty: l.qty,
              unitPrice: l.unitPrice,
              lineDiscount: l.lineDiscount,
            };
          }),
          sale.discount,
          args.discount,
          sale.total,
          total,
        ),
        {
          requestedByUserId: requestedBy.id,
          requestedByName: requestedBy.name,
          editReason: args.editReason,
        },
      );
      // Website sync: Retail deductions were restored + re-deducted.
      if (sale.location === "retail")
        await queueWebsiteSync(ctx, [
          ...oldItems.map((i) => i.optionId),
          ...plans.map((pl) => pl.line.optionId),
        ]);
      ctx.invalidateQueries();
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);
      return {
        ok: true as const,
        saleId: sale.id,
        total,
        profit: canViewProfit ? profit : null,
      };
    },
  }),

  getSale: defineAction({
    description:
      "Returns one voucher in full — header (including its sale location), lines and the batches each line was costed from — for the receipt view, including every sale-time info field the printed voucher shows when filled: customer phone(s) / address / business name / ACN (blank on Walk-In), Source channel + Page, sell note, staff note, customer note (the customer's own website note, read-only, empty on counter/Messenger vouchers), shipping details + fee, shipping status, added-by, and the remaining due. COGS, profit and batch cost prices are Admin-view only: null (with canViewProfit false) unless viewerAuth verifies as an Admin-role login; the receipt itself never prints them.",
    request: z.object({
      saleId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({
      canViewProfit: z.boolean(),
      sale: z.object({
        id: z.number(),
        voucherNo: z.string(),
        location: z.string(),
        customerName: z.string(),
        customerPhone: z.string(),
        customerSecondPhone: z.string(),
        customerAddress: z.string(),
        customerBusinessName: z.string(),
        customerFacebookName: z.string(),
        subtotal: z.number(),
        discount: z.number(),
        discountType: z.string(),
        discountValue: z.number(),
        total: z.number(),
        cogs: z.number().nullable(),
        profit: z.number().nullable(),
        paymentMethod: z.string(),
        amountPaid: z.number(),
        changeGiven: z.number(),
        dueAmount: z.number(),
        status: z.string(),
        shippingStatus: z.string(),
        addedBy: z.string(),
        sellNote: z.string(),
        staffNote: z.string(),
        customerNote: z.string(),
        shippingDetails: z.string(),
        shippingFee: z.number(),
        sourceChannel: z.string(),
        sourcePage: z.string(),
        websiteOrderNo: z.string(),
        createdAt: z.string(),
        items: z.array(
          z.object({
            productName: z.string(),
            optionName: z.string(),
            qty: z.number(),
            unitPrice: z.number(),
            lineDiscount: z.number(),
            lineDiscountType: z.string(),
            lineDiscountValue: z.number(),
            lineTotal: z.number(),
            cogs: z.number().nullable(),
            profit: z.number().nullable(),
            batches: z.array(
              z.object({ qty: z.number(), costPrice: z.number().nullable(), expiryDate: z.string().nullable() }),
            ),
          }),
        ),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);
      const rows = await db
        .select()
        .from(schema.sales)
        .where(eq(schema.sales.id, args.saleId))
        .limit(1);
      const s = rows[0];
      if (!s) throw new Error("ဘောင်ချာ မတွေ့ပါ");
      const items = await db
        .select()
        .from(schema.saleItems)
        .where(eq(schema.saleItems.saleId, s.id));
      const outItems = [];
      for (const it of items) {
        const allocs = await db
          .select({
            qty: schema.saleItemBatches.qty,
            costPrice: schema.saleItemBatches.costPrice,
            expiryDate: schema.batches.expiryDate,
          })
          .from(schema.saleItemBatches)
          .innerJoin(schema.batches, eq(schema.saleItemBatches.batchId, schema.batches.id))
          .where(eq(schema.saleItemBatches.saleItemId, it.id));
        outItems.push({
          productName: it.productName,
          optionName: it.optionName,
          qty: it.qty,
          unitPrice: it.unitPrice,
          lineDiscount: it.lineDiscount,
          lineDiscountType: it.lineDiscountType,
          lineDiscountValue: it.lineDiscountValue,
          lineTotal: it.lineTotal,
          cogs: canViewProfit ? it.cogs : null,
          profit: canViewProfit ? it.profit : null,
          batches: allocs.map((a) => ({
            qty: a.qty,
            costPrice: canViewProfit ? a.costPrice : null,
            expiryDate: a.expiryDate,
          })),
        });
      }
      // Sale-time info for the printed voucher's info block: the linked
      // customer's phone(s) / address / business name (Walk-In prints
      // none of them — its shared 09000001111 is not a real contact),
      // who rang the sale up, and what is still due after every
      // recorded payment.
      let customerPhone = "";
      let customerSecondPhone = "";
      let customerAddress = "";
      let customerBusinessName = "";
      if (s.customerId && !isWalkInName(s.customerName)) {
        const [c] = await db
          .select()
          .from(schema.customers)
          .where(eq(schema.customers.id, s.customerId))
          .limit(1);
        customerPhone = c?.phone ?? "";
        customerSecondPhone = c?.secondPhone ?? "";
        customerAddress = c?.address ?? "";
        customerBusinessName = c?.businessName ?? "";
      }
      const paidTotal = Math.min(await salePaidTotal(ctx, s), s.total);
      const dueAmount =
        s.status === "completed" ? Math.max(0, s.total - paidTotal) : 0;
      return {
        canViewProfit,
        sale: {
          id: s.id,
          voucherNo: s.voucherNo,
          location: s.location,
          customerName: s.customerName,
          customerPhone,
          customerSecondPhone,
          customerAddress,
          customerBusinessName,
          customerFacebookName: s.customerFacebookName,
          subtotal: s.subtotal,
          discount: s.discount,
          discountType: s.discountType,
          discountValue: s.discountValue,
          total: s.total,
          cogs: canViewProfit ? s.cogs : null,
          profit: canViewProfit ? s.profit : null,
          paymentMethod: s.paymentMethod,
          amountPaid: s.amountPaid,
          changeGiven: s.changeGiven,
          dueAmount,
          status: s.status,
          shippingStatus: s.shippingStatus,
          addedBy: await saleAddedBy(ctx, s),
          sellNote: s.sellNote,
          staffNote: s.staffNote,
          customerNote: s.customerNote,
          shippingDetails: s.shippingDetails,
          shippingFee: s.shippingFee,
          sourceChannel: s.sourceChannel,
          sourcePage: s.sourcePage,
          websiteOrderNo: s.websiteOrderNo,
          createdAt: s.createdAt.toISOString(),
          items: outItems,
        },
      };
    },
  }),

  listSales: defineAction({
    description:
      "Lists vouchers in a time range (newest first) for the Sell list: date, invoice no, customer name + phone + the Facebook name snapshotted on the voucher at sale time, sale location, total, total paid, sell due, payment status in both forms (paid/due for badges and the 3-state due/partial/paid), shipping status (ordered/delivered), total items, added-by, sell note, staff note, customer note, Shipping Details (which deli / collection), delivery fee (ပို့ခ, separate from the total), and Source (channel counter/website/messenger + Messenger Page; empty channel on legacy vouchers). Optionally filtered to one sale location. Total paid counts the counter payment plus linked sale payments, capped at the payable; credit sales are the ones that carry a due. Per-voucher profit is Admin-view only: null unless viewerAuth verifies as an Admin-role login.",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      location: saleLocation.optional(),
      limit: z.number().int().positive().max(500).default(100),
      viewerAuth,
    }),
    response: z.object({
      canViewProfit: z.boolean(),
      sales: z.array(
        z.object({
          id: z.number(),
          voucherNo: z.string(),
          location: z.string(),
          customerName: z.string(),
          customerPhone: z.string(),
          customerFacebookName: z.string(),
          total: z.number(),
          profit: z.number().nullable(),
          paymentMethod: z.string(),
          status: z.string(),
          paidAmount: z.number(),
          dueAmount: z.number(),
          paymentStatus: z.enum(["paid", "due"]),
          paymentStatusDetail: z.enum(["due", "partial", "paid"]),
          shippingStatus: z.string(),
          addedBy: z.string(),
          sellNote: z.string(),
          staffNote: z.string(),
          customerNote: z.string(),
          shippingDetails: z.string(),
          shippingFee: z.number(),
          sourceChannel: z.string(),
          sourcePage: z.string(),
          websiteOrderNo: z.string(),
          itemCount: z.number(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const conds = [
        gte(schema.sales.createdAt, new Date(args.fromMs)),
        lt(schema.sales.createdAt, new Date(args.toMs)),
      ];
      if (args.location) conds.push(eq(schema.sales.location, args.location));
      const rows = await db
        .select()
        .from(schema.sales)
        .where(and(...conds))
        .orderBy(desc(schema.sales.id))
        .limit(args.limit);
      const payMap = await salePaidMap(
        ctx,
        rows.map((r) => r.id),
      );
      // Customer phones for the Sell list rows (one query, mapped).
      const custIds = [
        ...new Set(rows.map((r) => r.customerId).filter((x): x is number => x !== null)),
      ];
      const phoneByCustomer = new Map<number, string>();
      if (custIds.length > 0) {
        const custs = await db
          .select()
          .from(schema.customers)
          .where(inArray(schema.customers.id, custIds));
        for (const c of custs) phoneByCustomer.set(c.id, c.phone);
      }
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);
      const out = [];
      for (const s of rows) {
        const cnt = await db
          .select({ c: sql<number>`coalesce(sum(${schema.saleItems.qty}), 0)` })
          .from(schema.saleItems)
          .where(eq(schema.saleItems.saleId, s.id));
        const paidAmount = Math.min(
          s.amountPaid + (payMap.get(s.id) ?? 0),
          s.total,
        );
        const dueAmount =
          s.status === "completed" ? Math.max(0, s.total - paidAmount) : 0;
        out.push({
          id: s.id,
          voucherNo: s.voucherNo,
          location: s.location,
          customerName: s.customerName,
          customerPhone: s.customerId
            ? (phoneByCustomer.get(s.customerId) ?? "")
            : "",
          customerFacebookName: s.customerFacebookName,
          total: s.total,
          profit: canViewProfit ? s.profit : null,
          paymentMethod: s.paymentMethod,
          status: s.status,
          paidAmount,
          dueAmount,
          paymentStatus: (dueAmount <= 0 ? "paid" : "due") as "paid" | "due",
          paymentStatusDetail: salePayStatus(s.total, paidAmount),
          shippingStatus: s.shippingStatus,
          addedBy: await saleAddedBy(ctx, s),
          sellNote: s.sellNote,
          staffNote: s.staffNote,
          customerNote: s.customerNote,
          shippingDetails: s.shippingDetails,
          shippingFee: s.shippingFee,
          sourceChannel: s.sourceChannel,
          sourcePage: s.sourcePage,
          websiteOrderNo: s.websiteOrderNo,
          itemCount: cnt[0]?.c ?? 0,
          createdAt: s.createdAt.toISOString(),
        });
      }
      return { canViewProfit, sales: out };
    },
  }),

  getSaleDetail: defineAction({
    privileged: [websiteSyncContracts.fetchWebsiteOrderScreenshot],
    description:
      "Returns everything the Sell Details popup shows for one sold voucher (UltimatePOS-style, trimmed to this POS): header (invoice no, Final/voided status, payment status, customer name + mobile + delivery address from the linked customer record + the Facebook name snapshotted on the voucher at sale time, date, location, shipping status, added-by), the product lines (qty, unit price, line discount, subtotal — no tax anywhere), every payment (the counter payment is reported separately as amountPaidAtSale; linked sale payments carry their SP reference nos), totals (total, discount, total payable, total paid, total remaining — no order tax, no round off; the delivery fee ပို့ခ is reported separately and never enters the payable — it is paid on delivery), the sell note, staff note, Shipping Details (which deli / collection), delivery fee, Source (channel + Messenger Page; empty on legacy vouchers), the customer's website payment screenshot when the voucher came from a prepaid website order (hasWebsitePaymentScreenshot + a viewable image URL resolved through the confirmed website-order row, fetched/cached best-effort — Account checks it here before recording Add Payment; the voucher itself opened Due regardless), and the activity log (creation + every payment add/edit/delete with its Due → Partial → Paid transition + shipping changes). Vouchers sold before the activity log existed get their creation entry synthesized from the sale itself.",
    request: z.object({ saleId: z.number().int().positive() }),
    response: z.object({
      sale: z.object({
        id: z.number(),
        voucherNo: z.string(),
        location: z.string(),
        status: z.string(),
        customerId: z.number().nullable(),
        customerName: z.string(),
        customerPhone: z.string(),
        customerSecondPhone: z.string(),
        customerFacebookName: z.string(),
        customerAddress: z.string(),
        customerBusinessName: z.string(),
        subtotal: z.number(),
        discount: z.number(),
        discountType: z.string(),
        discountValue: z.number(),
        total: z.number(),
        amountPaidAtSale: z.number(),
        paymentMethod: z.string(),
        changeGiven: z.number(),
        paidTotal: z.number(),
        dueAmount: z.number(),
        paymentStatus: z.enum(["paid", "due"]),
        paymentStatusDetail: z.enum(["due", "partial", "paid"]),
        shippingStatus: z.string(),
        addedBy: z.string(),
        sellNote: z.string(),
        staffNote: z.string(),
        customerNote: z.string(),
        shippingDetails: z.string(),
        shippingFee: z.number(),
        sourceChannel: z.string(),
        sourcePage: z.string(),
        websiteOrderNo: z.string(),
        hasWebsitePaymentScreenshot: z.boolean(),
        websitePaymentScreenshotUrl: z.string().nullable(),
        createdAt: z.string(),
        items: z.array(
          z.object({
            optionId: z.number(),
            productName: z.string(),
            optionName: z.string(),
            qty: z.number(),
            unitPrice: z.number(),
            lineDiscount: z.number(),
            lineDiscountType: z.string(),
            lineDiscountValue: z.number(),
            lineTotal: z.number(),
          }),
        ),
      }),
      payments: z.array(paymentOut),
      activities: z.array(
        z.object({
          id: z.number(),
          action: z.string(),
          byWhom: z.string(),
          note: z.string(),
          // Voucher-edit audit (2026-12-11): set on "edited" rows.
          requestedByName: z.string(),
          editReason: z.string(),
          statusFrom: z.string().nullable(),
          statusTo: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [s] = await db
        .select()
        .from(schema.sales)
        .where(eq(schema.sales.id, args.saleId))
        .limit(1);
      if (!s) throw new Error("ဘောင်ချာ မတွေ့ပါ");
      const items = await db
        .select()
        .from(schema.saleItems)
        .where(eq(schema.saleItems.saleId, s.id));
      let customerPhone = "";
      let customerSecondPhone = "";
      let customerAddress = "";
      let customerBusinessName = "";
      if (s.customerId) {
        const [c] = await db
          .select()
          .from(schema.customers)
          .where(eq(schema.customers.id, s.customerId))
          .limit(1);
        customerPhone = c?.phone ?? "";
        customerSecondPhone = c?.secondPhone ?? "";
        customerAddress = c?.address ?? "";
        customerBusinessName = c?.businessName ?? "";
      }
      const payRows = await db
        .select()
        .from(schema.salePayments)
        .where(eq(schema.salePayments.saleId, s.id))
        .orderBy(desc(schema.salePayments.paidAt), desc(schema.salePayments.id));
      // Customer payment screenshot (prepaid website order): it
      // stays attached to the voucher through the confirmed
      // website-order row so Account can check it here before
      // recording Add Payment — the voucher opened Due even with
      // the screenshot (Pyae, 2026-12-12). Best-effort fetch/cache
      // (switch OFF = cached copy only, no network call).
      let hasWebsitePaymentScreenshot = false;
      let websitePaymentScreenshotUrl: string | null = null;
      if (s.websiteOrderNo) {
        const [wo] = await db
          .select()
          .from(schema.websiteOrders)
          .where(eq(schema.websiteOrders.confirmedSaleId, s.id))
          .limit(1);
        if (wo && (wo.paymentScreenshotUrl.trim() || wo.paymentScreenshotBlobKey)) {
          hasWebsitePaymentScreenshot = true;
          const key = await ensureWebsiteOrderScreenshot(ctx, wo);
          websitePaymentScreenshotUrl = key
            ? await ctx.blobs.getUrl(key)
            : null;
        }
      }
      // Displayed paid total is capped at the payable: a counter payment
      // can exceed the total (the excess came back as change), and the
      // Sell Details totals must read paid + remaining = payable.
      const rawPaid = s.amountPaid + payRows.reduce((sum, p) => sum + p.amount, 0);
      const paidTotal =
        s.status === "completed" ? Math.min(rawPaid, s.total) : rawPaid;
      const dueAmount =
        s.status === "completed" ? Math.max(0, s.total - paidTotal) : 0;
      const detail = salePayStatus(s.total, paidTotal);
      const actRows = await db
        .select()
        .from(schema.saleActivities)
        .where(eq(schema.saleActivities.saleId, s.id))
        .orderBy(desc(schema.saleActivities.id));
      const activities = actRows.map((a) => ({
        id: a.id,
        action: a.action,
        byWhom: a.byWhom,
        note: a.note,
        requestedByName: a.requestedByName,
        editReason: a.editReason,
        statusFrom: a.statusFrom,
        statusTo: a.statusTo,
        createdAt: a.createdAt.toISOString(),
      }));
      if (activities.length === 0) {
        // Sold before the activity log existed: synthesize the creation
        // entry from the sale itself — Due unless money was actually
        // paid at sale time (a "Payment by" method alone, e.g. KPay,
        // still opened Due).
        activities.push({
          id: 0,
          action: "added",
          byWhom: "",
          note: "",
          requestedByName: "",
          editReason: "",
          statusFrom: null,
          statusTo: salePayStatus(s.total, Math.min(s.amountPaid, s.total)),
          createdAt: s.createdAt.toISOString(),
        });
      }
      return {
        sale: {
          id: s.id,
          voucherNo: s.voucherNo,
          location: s.location,
          status: s.status,
          customerId: s.customerId,
          customerName: s.customerName,
          customerPhone,
          customerSecondPhone,
          customerFacebookName: s.customerFacebookName,
          customerAddress,
          customerBusinessName,
          subtotal: s.subtotal,
          discount: s.discount,
          discountType: s.discountType,
          discountValue: s.discountValue,
          total: s.total,
          amountPaidAtSale: s.amountPaid,
          paymentMethod: s.paymentMethod,
          changeGiven: s.changeGiven,
          paidTotal,
          dueAmount,
          paymentStatus: (dueAmount <= 0 ? "paid" : "due") as "paid" | "due",
          paymentStatusDetail: detail,
          shippingStatus: s.shippingStatus,
          addedBy: await saleAddedBy(ctx, s),
          sellNote: s.sellNote,
          staffNote: s.staffNote,
          customerNote: s.customerNote,
          shippingDetails: s.shippingDetails,
          shippingFee: s.shippingFee,
          sourceChannel: s.sourceChannel,
          sourcePage: s.sourcePage,
          websiteOrderNo: s.websiteOrderNo,
          hasWebsitePaymentScreenshot,
          websitePaymentScreenshotUrl,
          createdAt: s.createdAt.toISOString(),
          items: items.map((it) => ({
            optionId: it.optionId,
            productName: it.productName,
            optionName: it.optionName,
            qty: it.qty,
            unitPrice: it.unitPrice,
            lineDiscount: it.lineDiscount,
            lineDiscountType: it.lineDiscountType,
            lineDiscountValue: it.lineDiscountValue,
            lineTotal: it.lineTotal,
          })),
        },
        payments: await Promise.all(
          payRows.map(async (p) => ({
            id: p.id,
            referenceNo: p.referenceNo,
            amount: p.amount,
            method: p.method,
            note: p.note,
            paidAt: p.paidAt.toISOString(),
            imageUrl: await paymentImageUrl(ctx, p.imageBlobKey),
            statementImageUrl: await paymentImageUrl(
              ctx,
              p.statementImageBlobKey,
            ),
            aiCheckStatus: p.aiCheckStatus,
            aiCheck: parseStoredAiCheck(p.aiCheckResult),
            aiOverrideBy: p.aiOverrideBy,
          })),
        ),
        activities,
      };
    },
  }),

  checkSalePaymentAi: defineAction({
    privileged: [websiteSyncContracts.readPaymentImagesAi],
    description:
      "AI cross-check for ONE Banking sale payment before it is recorded (Pyae, 2026-12-12 — preview approved): Account attaches the customer transfer screenshot + the bank statement line photo in the Add Payment form and this reads both with Anthropic Claude vision (privileged handler; key from ANTHROPIC_API_KEY env only, model ANTHROPIC_MODEL, default claude-sonnet-5-5), extracts screenshot amount/date-time/receiver name+account/sender/txn and statement credit amount/date/reference, then compares deterministically: screenshot amount vs the payment amount being recorded, receiver name vs the Settings receiver-name list (default Htet Htet Aung / Pyae Phyo Win), statement amount/date vs the screenshot, and duplicate evidence (same image hash or same extracted fingerprint already used on another voucher payment — red, naming the previous voucher + date). Returns verdict match (green) / mismatch (red, every problem listed) / duplicate (red). It NEVER records or marks anything Paid — Account still saves, and may save past red (the override is stamped at save). Cash is refused (cash-book check later). Gates before any API call: verified login + sell.payment (unauthenticated is refused outright), payments.ai_check permission, Settings AI payment check toggle (default ON, inert without the key) and API key presence — toggle OFF / no permission / no key returns that status with a Burmese note, makes NO API call, spends no credit, and manual checking + save work exactly as before. Attempts are logged (who/when/voucher/outcome, never the images or key).",
    request: z.object({
      saleId: z.number().int().positive(),
      amount: z.number().int().positive().max(1000000000),
      method: paymentMethod.default("cash"),
      screenshot: z.object({
        dataBase64: z.string().min(1).max(14000000),
        mimeType: z.string(),
      }),
      statement: z.object({
        dataBase64: z.string().min(1).max(14000000),
        mimeType: z.string(),
      }),
      // SHA-256 hex of the ORIGINAL evidence files, computed by
      // the client — the check-time duplicate lookup matches the
      // hashes saves stored from the actual bytes. Optional: the
      // extracted fingerprint still catches reuse without them.
      screenshotHash: z.string().trim().max(64).optional(),
      statementHash: z.string().trim().max(64).optional(),
      viewerAuth,
    }),
    response: z.object({
      status: z.enum([
        "ok",
        "disabled",
        "no_key",
        "no_permission",
        "not_photo",
        "failed",
      ]),
      note: z.string(),
      result: z
        .object({
          extracted: aiPaymentExtracted,
          verdict: z.enum(["match", "mismatch", "duplicate"]),
          problems: z.array(
            z.object({ code: z.string(), message: z.string() }),
          ),
          model: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx, args) {
      // Unauthenticated is refused outright (no status payload):
      // this spends credit and sends customer evidence out.
      const login = await verifiedLoginUser(ctx, args.viewerAuth);
      if (!login && !(await inSetupMode(ctx)))
        throw new Error(
          "AI နဲ့ စစ်ဖို့ Login ဝင်ထားရပါမယ် — Login session ကုန်သွားရင် Logout လုပ်ပြီး ပြန် Login ဝင်ပါ။ ပုံတွေကို ကိုယ်တိုင် စစ်ပြီး Save လုပ်လို့လည်း ရပါတယ်။",
        );
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.payment",
        "Payment ထည့်ခွင့်",
      );
      if (args.method === "cash")
        throw new Error(
          "Cash payment က AI မစစ်ပါ — Banking (KBZPay / CB Pay / AYA Pay / Bank Transfer) ပဲ စစ်ပါတယ်",
        );
      await requirePaymentMethod(ctx, args.method);
      const by = login?.name ?? "";
      const refuse = async (
        status:
          | "disabled"
          | "no_key"
          | "no_permission"
          | "not_photo"
          | "failed",
        note: string,
        logOutcome?: string,
      ) => {
        await logAiPaymentAttempt(ctx, {
          by: by || "(setup)",
          saleId: args.saleId,
          outcome: (logOutcome ?? status).slice(0, 400),
        });
        return { status, note, result: null };
      };
      const perms = await viewerPermissions(ctx, args.viewerAuth);
      if (!perms.has("payments.ai_check"))
        return refuse(
          "no_permission",
          "AI နဲ့ တိုက်စစ်ခွင့် မရှိပါ — payments.ai_check permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)။ ပုံတွေကို ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။",
        );
      const settings = await loadAiPaymentSettings(ctx);
      if (!settings.enabled)
        return refuse(
          "disabled",
          "AI payment စစ်တာ ပိတ်ထားပါတယ် (Settings → AI Payment Check မှာ ပြန်ဖွင့်လို့ရတယ်) — ပုံတွေကို ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။ Credit လုံးဝ မကုန်ပါ။",
        );
      // Media sniff + size guard, same as the attendance read:
      // the client downscales for AI; this is the backstop, and a
      // refusal here makes no API call.
      const scr = prepareAiImage(args.screenshot);
      const stmt = prepareAiImage(args.statement);
      for (const [label, prepared] of [
        ["Customer screenshot", scr],
        ["Bank statement", stmt],
      ] as const) {
        if (!prepared.ok && prepared.reason === "not_image")
          return refuse(
            "not_photo",
            `${label} ပုံက ပုံဖိုင် မဟုတ်လို့ AI မစစ်ပါ — JPG/PNG ပုံ ပြန်ရွေးပါ၊ ဒါမှမဟုတ် ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။`,
          );
        if (!prepared.ok)
          return refuse(
            "failed",
            `${label} ပုံက AI စစ်ဖို့ ကြီးလွန်းပါတယ် (${(prepared.bytes / 1048576).toFixed(1)} MB) — ပုံကို ပြန်ရွေးပြီး စမ်းပါ (app က AI အတွက် အလိုအလျောက် ချုံ့ပေးပါတယ်)၊ ဒါမှမဟုတ် ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။`,
            `failed image_too_large bytes=${prepared.bytes}`,
          );
      }
      if (!scr.ok || !stmt.ok)
        return refuse("failed", "ပုံ ပြင်လို့ မရပါ — ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။");
      const res = await ctx.executePrivileged(
        websiteSyncContracts.readPaymentImagesAi,
        {
          screenshot: { dataBase64: scr.dataBase64, mimeType: scr.mimeType },
          statement: {
            dataBase64: stmt.dataBase64,
            mimeType: stmt.mimeType,
          },
          prompt: buildPaymentAiPrompt(),
        },
      );
      if (!res.configured)
        return refuse(
          "no_key",
          "API key မထည့်ရသေးဘူး — server (Render) မှာ ANTHROPIC_API_KEY ထည့်ပြီးမှ AI စစ်လို့ ရပါမယ်။ အခုတော့ ပုံတွေကို ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။",
        );
      if (res.status < 200 || res.status >= 300) {
        const detail = parseAnthropicErrorDetail(res.body);
        const detailText = detail
          ? `${detail.type ? `${detail.type}: ` : ""}${detail.message}`
          : res.status === 0 && res.body.trim()
            ? res.body.trim().slice(0, 300)
            : "";
        return refuse(
          "failed",
          `AI စစ်တာ မအောင်မြင်ပါ (server အဖြေ ${res.status || "ဆက်သွယ်မရ"})${detailText ? ` — အကြောင်းရင်း: ${detailText}` : ""} — ထပ်စမ်းကြည့်ပါ၊ ဒါမှမဟုတ် ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။`,
          `failed status=${res.status} model=${res.model}${detailText ? ` ${detailText}` : ""}`,
        );
      }
      const extracted: AiPaymentExtracted | null =
        parseAnthropicPaymentBody(res.body);
      if (!extracted) {
        const stopReason = anthropicStopReason(res.body);
        return refuse(
          "failed",
          `AI အဖြေ ဖတ်လို့ မရပါ${stopReason ? ` (stop_reason: ${stopReason})` : ""} (ပုံ မှုန်နေလား စစ်ပါ) — ထပ်စမ်းကြည့်ပါ၊ ဒါမှမဟုတ် ကိုယ်တိုင် စစ်ပြီး Save လုပ်ပါ။`,
          `failed unparseable model=${res.model} stop_reason=${stopReason || "-"}`,
        );
      }
      const hex64 = (v: string | undefined) =>
        v && /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : "";
      const duplicates = await findPaymentDuplicates(ctx, {
        screenshotHash: hex64(args.screenshotHash),
        statementHash: hex64(args.statementHash),
        fingerprint: screenshotFingerprint(extracted.screenshot),
        statementFingerprint: statementFingerprint(extracted.statement),
      });
      const { verdict, problems } = comparePaymentCheck({
        extracted,
        paymentAmount: args.amount,
        receiverNames: settings.receiverNames,
        duplicates,
      });
      await logAiPaymentAttempt(ctx, {
        by: by || "(setup)",
        saleId: args.saleId,
        outcome: `ok verdict=${verdict}`,
      });
      return {
        status: "ok" as const,
        note:
          verdict === "match"
            ? "✅ ကိုက်တယ် — Paid လုပ်လို့ရပြီ"
            : verdict === "duplicate"
              ? "❌ ဒီပုံ / ဒီစာကြောင်း သုံးပြီးသား ဖြစ်နေပါတယ်"
              : "❌ မကိုက်ပါ — အောက်က အချက်တွေ စစ်ပါ",
        result: { extracted, verdict, problems, model: res.model },
      };
    },
  }),

  addSalePayment: defineAction({
    description:
      "Records a payment against ONE voucher (the Add payment form in Sell Details / View Payments — how a credit sale's due gets paid down): amount (prefilled client-side with the remaining due), method (a code from the Settings → Payment Methods registry), paid-on date, note, an optional payment screenshot / receipt photo (image, JPEG/PNG — stored as an owned blob). The activity log stamps the verified LOGIN name server-side (Pyae, 2026-12-11) — nobody types who did it. Split transfers (Pyae, 2026-12-10): pass `lines` (2–10 entries, each with its own amount/method/paid-on/note/screenshot) to record several payment lines in ONE save — each line becomes its own payment record with its own reference no, and the lines' total may not exceed the remaining due; without `lines` the single amount/method/note/paidAt/image fields are used. Payments are partial-friendly: any total up to the remaining due is accepted; the save is logged once with its Due → Partial → Paid transition. Each payment gets an auto reference no (SP-YYYYMMDD-NNNN). Banking lines may also carry statementImage (the bank statement line photo, second evidence slot) and aiCheck (the checkSalePaymentAi record Account saw): the verdict is recomputed server-side at save (amount / receiver list / duplicate lookup), stored on the payment with the extracted fields, and saving past a red verdict stamps the login as aiOverrideBy — visible in payment history. Cash lines store no verdict. Permission-gated like voucher Edit: the login in viewerAuth must hold the sell.payment permission (the Admin role always does).",
    request: z.object({
      saleId: z.number().int().positive(),
      amount: z.number().int().positive().max(1000000000),
      method: paymentMethod.default("cash"),
      note: z.string().trim().max(500).default(""),
      paidAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      image: paymentImage,
      statementImage: paymentImage,
      aiCheck: aiPaymentCheckPayload,
      lines: paymentLines,
      viewerAuth,
    }),
    response: z.object({
      id: z.number(),
      referenceNo: z.string(),
      ids: z.array(z.number()),
      referenceNos: z.array(z.string()),
      paidTotal: z.number(),
      dueAmount: z.number(),
      paymentStatus: z.enum(["paid", "due"]),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "sell.payment", "Payment ထည့်ခွင့်");
      const lines =
        args.lines && args.lines.length > 0
          ? args.lines
          : [
              {
                amount: args.amount,
                method: args.method,
                note: args.note,
                paidAt: args.paidAt,
                image: args.image,
                statementImage: args.statementImage,
                aiCheck: args.aiCheck,
              },
            ];
      for (const line of lines) await requirePaymentMethod(ctx, line.method);
      const db = ctx.db<typeof schema>();
      const [s] = await db
        .select()
        .from(schema.sales)
        .where(eq(schema.sales.id, args.saleId))
        .limit(1);
      if (!s) throw new Error("ဘောင်ချာ မတွေ့ပါ");
      if (s.status !== "completed")
        throw new Error("ပယ်ဖျက်ပြီးသား ဘောင်ချာမှာ payment ထည့်လို့ မရပါ");
      const paidBefore = await salePaidTotal(ctx, s);
      const dueBefore = Math.max(0, s.total - paidBefore);
      if (dueBefore <= 0)
        throw new Error("ဒီ ဘောင်ချာက ငွေ အကုန် ရပြီးသားပါ — ကျန်ငွေ မရှိပါ");
      const linesTotal = lines.reduce((sum, l) => sum + l.amount, 0);
      if (linesTotal > dueBefore)
        throw new Error(
          lines.length > 1
            ? `ရငွေ စုစုပေါင်း ${linesTotal.toLocaleString("en-US")} Ks က ကျန်ငွေ ${dueBefore.toLocaleString("en-US")} Ks ထက် များနေပါတယ် — လိုင်းတွေ ပြန်စစ်ပေးပါ`
            : `ရငွေ က ကျန်ငွေ ${dueBefore.toLocaleString("en-US")} Ks ထက် များနေပါတယ် — ကျန်ငွေ အတိအကျ ပဲ ထည့်ပါ`,
        );
      // Validate + store every line's evidence photos BEFORE
      // inserting any line, so a bad image can't leave a
      // half-entered split behind.
      const imageBlobKeys: (string | null)[] = [];
      const statementBlobKeys: (string | null)[] = [];
      for (const line of lines) {
        imageBlobKeys.push(await storePaymentImage(ctx, "sale", line.image));
        statementBlobKeys.push(
          await storePaymentImage(ctx, "sale", line.statementImage),
        );
      }
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      const ids: number[] = [];
      const referenceNos: string[] = [];
      const aiNotes: string[] = [];
      for (const [i, line] of lines.entries()) {
        // Counted from today's rows, so generating each ref right
        // before its insert keeps the sequence unique across lines.
        const referenceNo = await nextPaymentRef(ctx, "sale");
        const paidAt = line.paidAt
          ? new Date(`${line.paidAt}T12:00:00`)
          : new Date();
        // AI record per line, computed right before its insert so
        // an earlier line of the same split already counts for
        // duplicate detection.
        const aiRecord = await aiPaymentRecordForSave(ctx, {
          amount: line.amount,
          method: line.method,
          image: line.image,
          statementImage: line.statementImage,
          aiCheck: line.aiCheck,
          loginName,
        });
        if (aiRecord.aiCheckStatus === "match")
          aiNotes.push("AI စစ် ✅ ကိုက်တယ်");
        else if (aiRecord.aiCheckStatus)
          aiNotes.push(
            `AI စစ် ❌ ${aiRecord.aiCheckStatus === "duplicate" ? "သုံးပြီးသား" : "မကိုက်"} — ${loginName} က ဒါပေမယ့် Paid လုပ်တယ်`,
          );
        const ins = await db
          .insert(schema.salePayments)
          .values({
            saleId: s.id,
            amount: line.amount,
            method: line.method,
            note: line.note,
            imageBlobKey: imageBlobKeys[i] ?? null,
            statementImageBlobKey: statementBlobKeys[i] ?? null,
            ...aiRecord,
            referenceNo,
            paidAt,
          })
          .returning({ id: schema.salePayments.id });
        const id = ins[0]?.id;
        if (!id) throw new Error("ငွေပေးချေမှု သိမ်းလို့ မရပါ");
        ids.push(id);
        referenceNos.push(referenceNo);
      }
      const paidTotal = paidBefore + linesTotal;
      const dueAmount = Math.max(0, s.total - paidTotal);
      await logSaleActivity(
        ctx,
        s.id,
        "payment_added",
        loginName,
        salePayStatus(s.total, paidBefore),
        salePayStatus(s.total, paidTotal),
        [
          lines.length > 1 ? `Payment ${lines.length} ကြောင်း` : "",
          ...aiNotes,
        ]
          .filter(Boolean)
          .join(" · "),
      );
      ctx.invalidateQueries();
      return {
        id: ids[0] ?? 0,
        referenceNo: referenceNos[0] ?? "",
        ids,
        referenceNos,
        paidTotal,
        dueAmount,
        paymentStatus: (dueAmount <= 0 ? "paid" : "due") as "paid" | "due",
      };
    },
  }),

  updateSalePayment: defineAction({
    description:
      "Edits one sale payment (amount, method, paid-on date, note, screenshot photo — a sent image replaces it, removeImage clears it; likewise the bank statement line photo via statementImage / removeStatementImage) from Sell Details. A sent aiCheck recomputes + stores the AI verdict like addSalePayment (duplicate lookup excludes this payment itself); replacing/removing evidence without a fresh check clears the stored verdict so history never shows a check for photos that are no longer attached. The new amount may not push the voucher's total paid above its total payable. The edit is recorded in the activity log with the payment-status transition it caused. Permission-gated: the login in viewerAuth must hold the sell.payment permission (the Admin role always does).",
    request: z.object({
      paymentId: z.number().int().positive(),
      amount: z.number().int().positive().max(1000000000),
      method: paymentMethod.default("cash"),
      note: z.string().trim().max(500).default(""),
      paidAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      image: paymentImage,
      removeImage: z.boolean().default(false),
      statementImage: paymentImage,
      removeStatementImage: z.boolean().default(false),
      aiCheck: aiPaymentCheckPayload,
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "sell.payment", "Payment ပြင်ခွင့်");
      await requirePaymentMethod(ctx, args.method);
      const db = ctx.db<typeof schema>();
      const [pay] = await db
        .select()
        .from(schema.salePayments)
        .where(eq(schema.salePayments.id, args.paymentId))
        .limit(1);
      if (!pay) throw new Error("Payment မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      const [s] = await db
        .select()
        .from(schema.sales)
        .where(eq(schema.sales.id, pay.saleId))
        .limit(1);
      if (!s) throw new Error("ဘောင်ချာ မတွေ့ပါ");
      const paidBefore = await salePaidTotal(ctx, s);
      const paidAfter = paidBefore - pay.amount + args.amount;
      if (paidAfter > s.total)
        throw new Error(
          `ရငွေ ပြင်လိုက်ရင် စုစုပေါင်း ရပြီးငွေ က ဘောင်ချာ စုစုပေါင်း ${s.total.toLocaleString("en-US")} Ks ထက် ကျော်သွားပါမယ်`,
        );
      const newImageKey = await storePaymentImage(ctx, "sale", args.image);
      const newStatementKey = await storePaymentImage(
        ctx,
        "sale",
        args.statementImage,
      );
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      const evidenceChanged =
        !!newImageKey ||
        args.removeImage ||
        !!newStatementKey ||
        args.removeStatementImage;
      // Fresh check → recompute + store. Evidence changed without
      // one → clear the verdict (hashes follow the new photos).
      // Neither → the stored AI record stands untouched.
      const aiFields =
        args.aiCheck || evidenceChanged
          ? await aiPaymentRecordForSave(ctx, {
              amount: args.amount,
              method: args.method,
              image: args.image,
              statementImage: args.statementImage,
              existingScreenshotHash: args.removeImage
                ? ""
                : pay.aiScreenshotHash,
              existingStatementHash: args.removeStatementImage
                ? ""
                : pay.aiStatementHash,
              aiCheck: args.aiCheck,
              loginName,
              excludePaymentId: pay.id,
            })
          : {};
      await db
        .update(schema.salePayments)
        .set({
          amount: args.amount,
          method: args.method,
          note: args.note,
          ...(newImageKey
            ? { imageBlobKey: newImageKey }
            : args.removeImage
              ? { imageBlobKey: null }
              : {}),
          ...(newStatementKey
            ? { statementImageBlobKey: newStatementKey }
            : args.removeStatementImage
              ? { statementImageBlobKey: null }
              : {}),
          ...aiFields,
          ...(args.paidAt ? { paidAt: new Date(`${args.paidAt}T12:00:00`) } : {}),
        })
        .where(eq(schema.salePayments.id, args.paymentId));
      await logSaleActivity(
        ctx,
        s.id,
        "payment_edited",
        await verifiedLoginName(ctx, args.viewerAuth),
        salePayStatus(s.total, paidBefore),
        salePayStatus(s.total, paidAfter),
      );
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteSalePayment: defineAction({
    description:
      "Deletes one sale payment from Sell Details; the voucher's remaining due grows back by that amount and the deletion is recorded in the activity log with its payment-status transition. Permission-gated: the login in viewerAuth must hold the sell.payment permission (the Admin role always does).",
    request: z.object({
      paymentId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "sell.payment", "Payment ဖျက်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [pay] = await db
        .select()
        .from(schema.salePayments)
        .where(eq(schema.salePayments.id, args.paymentId))
        .limit(1);
      if (!pay) throw new Error("Payment မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      const [s] = await db
        .select()
        .from(schema.sales)
        .where(eq(schema.sales.id, pay.saleId))
        .limit(1);
      if (!s) throw new Error("ဘောင်ချာ မတွေ့ပါ");
      const paidBefore = await salePaidTotal(ctx, s);
      await db
        .delete(schema.salePayments)
        .where(eq(schema.salePayments.id, args.paymentId));
      await logSaleActivity(
        ctx,
        s.id,
        "payment_deleted",
        await verifiedLoginName(ctx, args.viewerAuth),
        salePayStatus(s.total, paidBefore),
        salePayStatus(s.total, paidBefore - pay.amount),
      );
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  updateSaleShippingStatus: defineAction({
    description:
      "Changes a voucher's shipping status — tapped from the Sell list badge or inside Sell Details. Counter / Messenger vouchers flip ordered ↔ delivered as always; a website-order voucher (Phase 3) steps ordered → delivering (ပို့နေပြီ) → delivered (ရောက်ပြီ), and each flip pushes the matching status to the website (delivering / delivered; flipping back to ordered pushes confirmed) so the customer's order page follows. A failed or switch-OFF push is recorded on the queue row and retried on the next poll — the flip itself never rolls back. Completed vouchers only; the change is recorded in the voucher's activity log with the verified login name (viewerAuth), stamped server-side.",
    privileged: [websiteSyncContracts.pushWebsiteOrderStatus],
    request: z.object({
      saleId: z.number().int().positive(),
      shippingStatus: z.enum(["ordered", "delivering", "delivered"]),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      shippingStatus: z.string(),
      websiteStatusPushed: z.boolean().nullable(),
      websiteStatusError: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: true;
      shippingStatus: string;
      websiteStatusPushed: boolean | null;
      websiteStatusError: string;
    }> {
      const db = ctx.db<typeof schema>();
      const [s] = await db
        .select()
        .from(schema.sales)
        .where(eq(schema.sales.id, args.saleId))
        .limit(1);
      if (!s) throw new Error("ဘောင်ချာ မတွေ့ပါ");
      if (s.status !== "completed")
        throw new Error("ပယ်ဖျက်ပြီးသား ဘောင်ချာရဲ့ shipping status ပြောင်းလို့ မရပါ");
      if (s.shippingStatus === args.shippingStatus)
        throw new Error("Shipping status က အတူတူပဲ ဖြစ်နေပါတယ်");
      await db
        .update(schema.sales)
        .set({ shippingStatus: args.shippingStatus })
        .where(eq(schema.sales.id, s.id));
      const label = (v: string) =>
        v === "delivered"
          ? "Delivered"
          : v === "delivering"
            ? "Delivering (ပို့နေပြီ)"
            : "Ordered";
      await logSaleActivity(
        ctx,
        s.id,
        "shipping_changed",
        await verifiedLoginName(ctx, args.viewerAuth),
        null,
        null,
        `Shipping: ${label(s.shippingStatus)} → ${label(args.shippingStatus)}`,
      );
      // Phase 3: a voucher cut from a website order pushes its
      // delivery state back to the website. Manually-created
      // website-source vouchers have no queue row and push nothing.
      let websiteStatusPushed: boolean | null = null;
      let websiteStatusError = "";
      const [linkedOrder] = await db
        .select()
        .from(schema.websiteOrders)
        .where(eq(schema.websiteOrders.confirmedSaleId, s.id))
        .limit(1);
      if (linkedOrder) {
        const pushStatus: WebsiteOrderStatusPush =
          args.shippingStatus === "delivering"
            ? "delivering"
            : args.shippingStatus === "delivered"
              ? "delivered"
              : "confirmed";
        const push = await attemptWebsiteOrderStatusPush(
          ctx,
          linkedOrder.id,
          pushStatus,
        );
        websiteStatusPushed = push.pushed;
        websiteStatusError = push.error;
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        shippingStatus: args.shippingStatus,
        websiteStatusPushed,
        websiteStatusError,
      };
    },
  }),

  getStockReport: defineAction({
    description:
      "Returns every live batch grouped by product/option and location (FIFO order within each location), plus expired, expiring-within-90-days and low-stock alerts and the stock value per location. Batch cost prices and the stock values (which are cost-based) are Admin-view only: null (with canViewCost false) unless viewerAuth verifies as an Admin-role login; quantities and expiry stay visible to staff.",
    request: z.object({
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      // Set only by the Reports screen ("stock" / "expiry"): then the
      // login must hold reports.view + that report's own key. The
      // Stock and MLM screens omit it and are not report-gated.
      report: z.enum(["stock", "expiry"]).optional(),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      groups: z.array(
        z.object({
          productId: z.number(),
          productName: z.string(),
          brand: z.string(),
          optionId: z.number(),
          optionName: z.string(),
          location: z.string(),
          totalStock: z.number(),
          lowStock: z.boolean(),
          batches: z.array(
            z.object({
              id: z.number(),
              qtyIn: z.number(),
              qtyRemaining: z.number(),
              costPrice: z.number().nullable(),
              expiryDate: z.string().nullable(),
              receivedAt: z.string(),
              daysToExpiry: z.number().nullable(),
            }),
          ),
        }),
      ),
      expiredCount: z.number(),
      expiringSoonCount: z.number(),
      lowStockCount: z.number(),
      stockValue: z.number().nullable(),
      stockValueRetail: z.number().nullable(),
      stockValueWholesale: z.number().nullable(),
      stockValueWarehouse: z.number().nullable(),
      // Cost value per location code for every registered location
      // (empty object when the login may not view costs).
      stockValueByLocation: z.record(z.string(), z.number()),
    }),
    async handler(ctx, args) {
      if (args.report) await requireReportPermission(ctx, args.viewerAuth, args.report);
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const catalog = await loadCatalog(ctx);
      const registry = await ensureLocations(ctx);
      const saleLocCodes = registry.filter((l) => l.kind === "sale").map((l) => l.code);
      const batchRows = await db
        .select()
        .from(schema.batches)
        .where(sql`${schema.batches.qtyRemaining} > 0`)
        .orderBy(
          sql`(${schema.batches.expiryDate} is null)`,
          asc(schema.batches.expiryDate),
          asc(schema.batches.receivedAt),
        );
      const todayMs = new Date(`${args.today}T00:00:00`).getTime();
      const dayMs = 86400000;
      const keyOf = (optionId: number, loc: string) => `${optionId}:${loc}`;
      const byKey = new Map<string, typeof batchRows>();
      for (const b of batchRows) {
        const k = keyOf(b.optionId, b.location);
        const list = byKey.get(k) ?? [];
        list.push(b);
        byKey.set(k, list);
      }
      let expiredCount = 0;
      let expiringSoonCount = 0;
      let lowStockCount = 0;
      let stockValue = 0;
      const valueByLoc = new Map<string, number>();
      const presence = await batchPresence(ctx);
      // Locations to report: every registered location, plus any code
      // that still holds batches (defensive — a code removed from the
      // registry must not hide live stock).
      const locCodes: string[] = registry.map((l) => l.code);
      for (const b of batchRows)
        if (!locCodes.includes(b.location)) locCodes.push(b.location);
      const groups = [];
      for (const p of catalog) {
        for (const o of p.options) {
          // Low stock is judged per selling location (a stock-only
          // location's buffer does not hide an empty shop shelf).
          const lowAtSale = saleLocCodes.some((loc) =>
            isLowAt(presence, o.id, loc, o.stockByLocation[loc] ?? 0, p.lowStockThreshold),
          );
          if (p.active && lowAtSale) lowStockCount += 1;
          for (const loc of locCodes) {
            const locStock = o.stockByLocation[loc] ?? 0;
            const list = byKey.get(keyOf(o.id, loc)) ?? [];
            const batches = list.map((b) => {
              const daysToExpiry = b.expiryDate
                ? Math.round((new Date(`${b.expiryDate}T00:00:00`).getTime() - todayMs) / dayMs)
                : null;
              if (daysToExpiry !== null && daysToExpiry < 0) expiredCount += b.qtyRemaining;
              if (daysToExpiry !== null && daysToExpiry >= 0 && daysToExpiry <= 90)
                expiringSoonCount += b.qtyRemaining;
              const v = b.qtyRemaining * b.costPrice;
              stockValue += v;
              valueByLoc.set(loc, (valueByLoc.get(loc) ?? 0) + v);
              return {
                id: b.id,
                qtyIn: b.qtyIn,
                qtyRemaining: b.qtyRemaining,
                costPrice: canViewCost ? b.costPrice : null,
                expiryDate: b.expiryDate,
                receivedAt: b.receivedAt.toISOString(),
                daysToExpiry,
              };
            });
            if (batches.length > 0 || locStock === 0) {
              groups.push({
                productId: p.id,
                productName: p.name,
                brand: p.brand,
                optionId: o.id,
                optionName: o.name,
                location: loc,
                totalStock: locStock,
                lowStock: saleLocCodes.includes(loc)
                  ? isLowAt(presence, o.id, loc, locStock, p.lowStockThreshold)
                  : false,
                batches,
              });
            }
          }
        }
      }
      return {
        canViewCost,
        groups,
        expiredCount,
        expiringSoonCount,
        lowStockCount,
        stockValue: canViewCost ? stockValue : null,
        stockValueRetail: canViewCost ? (valueByLoc.get("retail") ?? 0) : null,
        stockValueWholesale: canViewCost ? (valueByLoc.get("wholesale") ?? 0) : null,
        stockValueWarehouse: canViewCost ? (valueByLoc.get("warehouse") ?? 0) : null,
        stockValueByLocation: canViewCost
          ? Object.fromEntries(locCodes.map((c) => [c, valueByLoc.get(c) ?? 0]))
          : {},
      };
    },
  }),

  getBatchCostReport: defineAction({
    description:
      "Batch ဝယ်ဈေး Report (Pyae, 2026-12-11): EVERY live batch (qty remaining > 0) across all locations — Retail / Wholesale / Warehouse / MLM Warehouse and any location added later — in one list: product + option, SKU, location, expiry, remaining qty, unit cost (ဝယ်ဈေး) and batch value (remaining qty × unit cost), with the filtered totals (total qty + total stock value) at the bottom. Sorted by expiry, soonest first, batches with no expiry date last. Location, brand and search (product / option / SKU / brand) filters combine server-side, and the totals follow the same filter; the brand + location lists for the filter dropdowns come back unfiltered. Stationery batches are a separate system and never appear here. Permission-gated like every report: the login must hold reports.view + reports.batch_cost (its own Roles toggle, default off for every non-Admin role) or the call is refused. Unit cost, batch value and the total value are Admin-view only (canViewCost): a non-Admin login — even one holding the toggle — gets them as null, so no cost figure ever reaches a staff client or its export.",
    request: z.object({
      // Filter params are free-form like the other report filters:
      // an unknown location code simply matches nothing. Brand ""
      // means products with no brand entered; omitted = all brands.
      location: stockLocation.optional(),
      brand: z.string().trim().max(200).optional(),
      search: z.string().trim().max(200).default(""),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      rows: z.array(
        z.object({
          batchId: z.number(),
          productName: z.string(),
          optionName: z.string(),
          brand: z.string(),
          sku: z.string(),
          location: z.string(),
          expiryDate: z.string().nullable(),
          qtyRemaining: z.number(),
          unitCost: z.number().nullable(),
          batchValue: z.number().nullable(),
        }),
      ),
      totalQty: z.number(),
      totalValue: z.number().nullable(),
      // Unfiltered filter-dropdown sources: every brand / location
      // code that currently holds a live batch.
      brands: z.array(z.string()),
      locations: z.array(z.string()),
    }),
    async handler(ctx, args) {
      await requireReportPermission(ctx, args.viewerAuth, "batchCost");
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      // Live batches only, soonest expiry first and no-expiry last
      // (the FIFO order the sale engine uses); product / location /
      // batch id break ties so the list is stable between loads.
      const all = await db
        .select({
          batchId: schema.batches.id,
          productName: schema.products.name,
          optionName: schema.productOptions.name,
          brand: schema.products.brand,
          sku: schema.productOptions.sku,
          location: schema.batches.location,
          expiryDate: schema.batches.expiryDate,
          qtyRemaining: schema.batches.qtyRemaining,
          costPrice: schema.batches.costPrice,
        })
        .from(schema.batches)
        .innerJoin(
          schema.productOptions,
          eq(schema.batches.optionId, schema.productOptions.id),
        )
        .innerJoin(
          schema.products,
          eq(schema.productOptions.productId, schema.products.id),
        )
        .where(sql`${schema.batches.qtyRemaining} > 0`)
        .orderBy(
          sql`(${schema.batches.expiryDate} is null)`,
          asc(schema.batches.expiryDate),
          asc(schema.products.name),
          asc(schema.batches.location),
          asc(schema.batches.id),
        );
      const brands = [...new Set(all.map((r) => r.brand.trim()))].sort((a, b) =>
        a === "" ? 1 : b === "" ? -1 : a.localeCompare(b),
      );
      const locations = [...new Set(all.map((r) => r.location))];
      const q = args.search.toLowerCase();
      const filtered = all.filter((r) => {
        if (args.location && r.location !== args.location) return false;
        if (args.brand !== undefined && r.brand.trim() !== args.brand)
          return false;
        if (
          q !== "" &&
          ![r.productName, r.optionName, r.sku, r.brand, r.location].some((f) =>
            f.toLowerCase().includes(q),
          )
        )
          return false;
        return true;
      });
      const totalQty = filtered.reduce((sum, r) => sum + r.qtyRemaining, 0);
      const totalValue = filtered.reduce(
        (sum, r) => sum + r.qtyRemaining * r.costPrice,
        0,
      );
      return {
        canViewCost,
        rows: filtered.map((r) => ({
          batchId: r.batchId,
          productName: r.productName,
          optionName: r.optionName,
          brand: r.brand,
          sku: r.sku,
          location: r.location,
          expiryDate: r.expiryDate,
          qtyRemaining: r.qtyRemaining,
          unitCost: canViewCost ? r.costPrice : null,
          batchValue: canViewCost ? r.qtyRemaining * r.costPrice : null,
        })),
        totalQty,
        totalValue: canViewCost ? totalValue : null,
        brands,
        locations,
      };
    },
  }),

  listExpenses: defineAction({
    description:
      "Expense list for the Expense section (Pyae, 2026-12-02): every expense whose EFFECTIVE date (entered expense_date; creation day for auto Delivery rows) falls in [fromMs, toMs), newest first — manual entries plus the auto Delivery rows written by company-paid NORMAL (Yangon internal) transfers (isAuto: managed by their transfer, not editable here; MLM transfers allocate shipping by kg into item cost and write no expense row). Opening the list first materializes any due monthly repeats for the client's local `today`, so a recurring rent set once simply appears each month. Also returns the category dropdown list (seeded once with the usual categories, staff-extensible) and canManage — whether this login may add / edit / delete (expense.manage permission; the server enforces it again on every write).",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      viewerAuth,
    }),
    response: z.object({
      expenses: z.array(
        z.object({
          id: z.number(),
          date: z.string(),
          category: z.string(),
          amount: z.number(),
          method: z.string(),
          note: z.string(),
          isAuto: z.boolean(),
          recurring: z.boolean(),
          isRepeatInstance: z.boolean(),
          imageUrl: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
      categories: z.array(z.string()),
      canManage: z.boolean(),
      total: z.number(),
    }),
    async handler(ctx, args) {
      await ensureExpenseCategories(ctx);
      await materializeRecurringExpenses(ctx, args.today);
      const db = ctx.db<typeof schema>();
      const rows = (await db.select().from(schema.expenses))
        .filter((e) => expenseInRange(e, args.fromMs, args.toMs))
        .sort((a, b) =>
          expenseDay(a) === expenseDay(b)
            ? b.id - a.id
            : expenseDay(b).localeCompare(expenseDay(a)),
        );
      const cats = await db
        .select()
        .from(schema.expenseCategories)
        .orderBy(asc(schema.expenseCategories.name));
      const page = rows.slice(0, 500);
      // Resolve each attached voucher/receipt photo's blob URL once.
      const imageUrls = new Map<number, string | null>();
      for (const e of page) {
        imageUrls.set(
          e.id,
          e.imageBlobKey ? await ctx.blobs.getUrl(e.imageBlobKey) : null,
        );
      }
      return {
        expenses: page.map((e) => ({
          id: e.id,
          date: expenseDay(e),
          category: e.category,
          amount: e.amount,
          method: e.method,
          note: e.note,
          isAuto: e.transferId !== null,
          recurring: e.recurring,
          isRepeatInstance: e.recurringSourceId !== null,
          imageUrl: imageUrls.get(e.id) ?? null,
          createdAt: e.createdAt.toISOString(),
        })),
        categories: cats.map((c) => c.name),
        canManage: await viewerHasPermission(ctx, args.viewerAuth, "expense.manage"),
        total: rows.reduce((s, e) => s + e.amount, 0),
      };
    },
  }),

  createExpense: defineAction({
    description:
      "Records one expense (Expense section, Pyae 2026-12-02): date (the day it belongs to), category (a name from the editable category list — a NEW name is added to that list in the same write, which is how staff add a category), amount, payment method, note, and an optional monthly repeat: with repeatMonthly the row becomes a template and an identical expense is materialized on the same day each following month (rent-style). Permission-gated: expense.manage (Admin always; Manager seeded; other roles only when enabled in the Roles editor).",
    request: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      category: z.string().trim().min(1).max(60),
      amount: z.number().int().min(1).max(1000000000),
      method: paymentMethod,
      note: z.string().trim().max(300).default(""),
      repeatMonthly: z.boolean().default(false),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), expenseId: z.number() }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; expenseId: number }> {
      await requirePermission(ctx, args.viewerAuth, "expense.manage", "အသုံးစရိတ် ထည့်ခွင့်");
      await requirePaymentMethod(ctx, args.method);
      await ensureExpenseCategories(ctx);
      const db = ctx.db<typeof schema>();
      // A category name not in the list yet joins the list (staff can
      // add a category) — matched case-insensitively so "rent" reuses
      // the seeded "Rent" instead of creating a near-duplicate.
      const cats = await db.select().from(schema.expenseCategories);
      const existing = cats.find(
        (c) => c.name.toLowerCase() === args.category.toLowerCase(),
      );
      const categoryName = existing ? existing.name : args.category;
      const statements: BatchItem<"pg">[] = [];
      if (!existing) {
        statements.push(
          db.insert(schema.expenseCategories).values({ name: args.category }),
        );
      }
      statements.push(
        db.insert(schema.expenses).values({
          category: categoryName,
          amount: args.amount,
          method: args.method,
          note: args.note,
          expenseDate: args.date,
          recurring: args.repeatMonthly,
          nextRepeatDate: args.repeatMonthly ? addMonthsStr(args.date, 1) : null,
        }),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      const [row] = await db
        .select({ id: schema.expenses.id })
        .from(schema.expenses)
        .orderBy(desc(schema.expenses.id))
        .limit(1);
      return { ok: true, expenseId: row?.id ?? 0 };
    },
  }),

  updateExpense: defineAction({
    description:
      "Edits one manually-entered expense (date / category / amount / method / note / monthly-repeat on-off). Auto Delivery rows from transfers are refused — they follow their transfer. Turning the repeat off stops future monthly instances (past instances stay); turning it on (re)starts the repeat from the edited date. Permission-gated: expense.manage.",
    request: z.object({
      expenseId: z.number().int().positive(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      category: z.string().trim().min(1).max(60),
      amount: z.number().int().min(1).max(1000000000),
      method: paymentMethod,
      note: z.string().trim().max(300).default(""),
      repeatMonthly: z.boolean().default(false),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "expense.manage", "အသုံးစရိတ် ပြင်ခွင့်");
      await requirePaymentMethod(ctx, args.method);
      await ensureExpenseCategories(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.expenses)
        .where(eq(schema.expenses.id, args.expenseId))
        .limit(1);
      if (!row) throw new Error("အသုံးစရိတ် မတွေ့ပါ");
      if (row.transferId !== null)
        throw new Error("ဒါက Transfer က အလိုအလျောက် ဝင်တဲ့ Delivery expense ပါ — Transfer မှာပဲ ပြင်လို့ရပါတယ်");
      const cats = await db.select().from(schema.expenseCategories);
      const existing = cats.find(
        (c) => c.name.toLowerCase() === args.category.toLowerCase(),
      );
      const categoryName = existing ? existing.name : args.category;
      const statements: BatchItem<"pg">[] = [];
      if (!existing) {
        statements.push(
          db.insert(schema.expenseCategories).values({ name: args.category }),
        );
      }
      statements.push(
        db
          .update(schema.expenses)
          .set({
            category: categoryName,
            amount: args.amount,
            method: args.method,
            note: args.note,
            expenseDate: args.date,
            recurring: args.repeatMonthly,
            nextRepeatDate: args.repeatMonthly
              ? row.recurring && row.nextRepeatDate && expenseDay(row) === args.date
                ? row.nextRepeatDate
                : addMonthsStr(args.date, 1)
              : null,
          })
          .where(eq(schema.expenses.id, args.expenseId)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      return { ok: true };
    },
  }),

  setExpenseImage: defineAction({
    description:
      "Sets or clears the voucher / receipt photo attached to one expense (Pyae, 2026-12-02). The client sends the picked photo as base64 (JPEG/PNG only, camera or gallery); the bytes are stored as an owned blob and only its key is kept on the expense row. Passing no image clears the photo. Auto Delivery rows from transfers are refused — they follow their transfer. Permission-gated: expense.manage.",
    request: z.object({
      expenseId: z.number().int().positive(),
      image: z
        .object({ dataBase64: z.string().min(1).max(14000000), mimeType: z.string() })
        .optional(),
      viewerAuth,
    }),
    response: z.object({ imageUrl: z.string().nullable() }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "expense.manage", "အသုံးစရိတ် ပုံ ထည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.expenses)
        .where(eq(schema.expenses.id, args.expenseId))
        .limit(1);
      if (!row) throw new Error("အသုံးစရိတ် မတွေ့ပါ");
      if (row.transferId !== null)
        throw new Error("ဒါက Transfer က အလိုအလျောက် ဝင်တဲ့ Delivery expense ပါ — Transfer မှာပဲ ပြင်လို့ရပါတယ်");
      if (!args.image) {
        await db
          .update(schema.expenses)
          .set({ imageBlobKey: null })
          .where(eq(schema.expenses.id, args.expenseId));
        ctx.invalidateQueries();
        return { imageUrl: null };
      }
      if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png")
        throw new Error("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
      const binary = atob(args.image.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const ext = args.image.mimeType === "image/png" ? "png" : "jpg";
      const key = `expense-images/${args.expenseId}-${Date.now()}.${ext}`;
      await ctx.blobs.put(key, bytes, { contentType: args.image.mimeType });
      await db
        .update(schema.expenses)
        .set({ imageBlobKey: key })
        .where(eq(schema.expenses.id, args.expenseId));
      ctx.invalidateQueries();
      return { imageUrl: await ctx.blobs.getUrl(key) };
    },
  }),

  deleteExpense: defineAction({
    description:
      "Deletes one manually-entered expense. Deleting a monthly-repeat template stops its future instances (instances already created stay — delete those individually if needed). Auto Delivery rows from transfers are refused. Permission-gated: expense.manage.",
    request: z.object({
      expenseId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "expense.manage", "အသုံးစရိတ် ဖျက်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.expenses)
        .where(eq(schema.expenses.id, args.expenseId))
        .limit(1);
      if (!row) throw new Error("အသုံးစရိတ် မတွေ့ပါ");
      if (row.transferId !== null)
        throw new Error("ဒါက Transfer က အလိုအလျောက် ဝင်တဲ့ Delivery expense ပါ — Transfer ကို ဖျက်မှ ပျက်ပါမယ်");
      await db.delete(schema.expenses).where(eq(schema.expenses.id, args.expenseId));
      return { ok: true };
    },
  }),

  listExpenseCategories: defineAction({
    description:
      "The expense category dropdown list (seeded once with the usual categories — Rent, Salary, Electricity, Internet, Phone Bill, Water, Transport, Food, Stationery, Advertisement, Delivery, Decoration, Car/Motorbike, Donation, Other — then staff-extensible), sorted by name.",
    request: z.object({}),
    response: z.object({ categories: z.array(z.string()) }),
    async handler(ctx) {
      await ensureExpenseCategories(ctx);
      const db = ctx.db<typeof schema>();
      const cats = await db
        .select()
        .from(schema.expenseCategories)
        .orderBy(asc(schema.expenseCategories.name));
      return { categories: cats.map((c) => c.name) };
    },
  }),

  addExpenseCategory: defineAction({
    description:
      "Adds a new category to the expense dropdown list (categories are editable — Pyae, 2026-12-02). Duplicate names (any case) are refused. Permission-gated: expense.manage.",
    request: z.object({
      name: z.string().trim().min(1).max(60),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "expense.manage", "Category ထည့်ခွင့်");
      await ensureExpenseCategories(ctx);
      const db = ctx.db<typeof schema>();
      const cats = await db.select().from(schema.expenseCategories);
      if (cats.some((c) => c.name.toLowerCase() === args.name.toLowerCase()))
        throw new Error("ဒီ Category နာမည် ရှိပြီးသားပါ");
      await db.insert(schema.expenseCategories).values({ name: args.name });
      return { ok: true };
    },
  }),

  getSettings: defineAction({
    description:
      "Everything the Settings tab and the printouts need (Pyae, 2026-12-02): the business profile (name / address / phone / hours / logo URL — defaults are the values the receipt used to hard-code), the per-layout voucher remarks (wholesaleRemark for the A5 voucher — pre-filled with the old wholesale terms; retailRemark for the thermal voucher; receiptFooter is kept as a legacy alias of retailRemark), the receipt paper size, the voucher number format (read-only info), the Shipping Details dropdown list (delivery methods for the Sell screen), the Messenger Page list (voucher Source picker), the Payment Methods registry (code + label + hidden per method — cash / KBZPay / CB Pay / AYA Pay / Bank Transfer built in; every payment picker reads it), the website↔POS master switch state (websiteSyncEnabled, OFF by default), and the Business Locations registry — four seeded locations (retail / wholesale / warehouse / mlm_warehouse; Retail is the Thuwana shop — Tamwe is closed and is not a location; MLM Warehouse is stock-only), plus any Admin added later, each with its kind (sale / stock), its invoice layout, live stock qty and lifetime sale count. canEdit says whether this login may change settings (settings.access permission; Admin always). Open to every login because receipts print the business profile for all staff.",
    privileged: [
      websiteSyncContracts.websiteSyncEnvInfo,
      websiteSyncContracts.anthropicEnvInfo,
    ],
    request: z.object({ viewerAuth }),
    response: z.object({
      businessName: z.string(),
      businessAddress: z.string(),
      businessPhone: z.string(),
      businessHours: z.string(),
      logoUrl: z.string().nullable(),
      receiptFooter: z.string(),
      wholesaleRemark: z.string(),
      retailRemark: z.string(),
      receiptPaper: z.string(),
      voucherFormat: z.string(),
      shippingMethods: z.array(z.string()),
      messengerPages: z.array(z.string()),
      paymentMethods: z.array(
        z.object({
          code: z.string(),
          label: z.string(),
          hidden: z.boolean(),
        }),
      ),
      websiteSyncEnabled: z.boolean(),
      // Banking AI payment check (2026-12-12): Settings toggle
      // state, the receiver-name list screenshots must match,
      // whether ANTHROPIC_API_KEY is set + the model (key itself
      // never leaves the privileged handler), and whether THIS
      // login holds payments.ai_check (the Add Payment form shows
      // the two evidence slots + result panel only then).
      aiPaymentCheck: z.object({
        enabled: z.boolean(),
        receiverNames: z.array(z.string()),
        keyConfigured: z.boolean(),
        model: z.string(),
        canUse: z.boolean(),
      }),
      // Sync target base URL from Settings ("" = not configured).
      // Only sent to logins that can edit settings; the env override
      // (WEBSITE_SYNC_URL) is reported as a flag, never its value
      // mixed into the field. The secret is never returned.
      websiteSyncUrl: z.string(),
      websiteSyncUrlFromEnv: z.boolean(),
      canEdit: z.boolean(),
      locations: z.array(
        z.object({
          id: z.number(),
          code: z.string(),
          name: z.string(),
          kind: z.string(),
          invoiceLayout: z.string(),
          isActive: z.boolean(),
          isBuiltin: z.boolean(),
          stockQty: z.number(),
          saleCount: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const map = await loadSettingsMap(ctx);
      const registry = await ensureLocations(ctx);
      const logoKey = map.get("business_logo_key");
      let logoUrl: string | null = null;
      if (logoKey) {
        try {
          logoUrl = await ctx.blobs.getUrl(logoKey);
        } catch {
          logoUrl = null;
        }
      }
      const stockRows = await db
        .select({
          location: schema.batches.location,
          qty: sql<number>`coalesce(sum(${schema.batches.qtyRemaining}), 0)`,
        })
        .from(schema.batches)
        .groupBy(schema.batches.location);
      const stockByLoc = new Map(stockRows.map((r) => [r.location, r.qty]));
      const saleRows = await db
        .select({
          location: schema.sales.location,
          c: sql<number>`count(*)`,
        })
        .from(schema.sales)
        .groupBy(schema.sales.location);
      const salesByLoc = new Map(saleRows.map((r) => [r.location, r.c]));
      return {
        businessName: settingValue(map, "business_name"),
        businessAddress: settingValue(map, "business_address"),
        businessPhone: settingValue(map, "business_phone"),
        businessHours: settingValue(map, "business_hours"),
        logoUrl,
        // Retail remark inherits a previously saved receipt footer
        // until retail_remark is set explicitly (2026-12-10 split).
        receiptFooter:
          map.get("retail_remark") ?? settingValue(map, "receipt_footer"),
        wholesaleRemark: settingValue(map, "wholesale_remark"),
        retailRemark:
          map.get("retail_remark") ?? settingValue(map, "receipt_footer"),
        receiptPaper: settingValue(map, "receipt_paper"),
        voucherFormat: "BM2027-50000",
        shippingMethods: shippingMethodsFrom(map),
        messengerPages: messengerPagesFrom(map),
        paymentMethods: paymentMethodsFrom(map),
        websiteSyncEnabled: await isWebsiteSyncEnabled(ctx),
        aiPaymentCheck: await (async () => {
          const aiSettings = await loadAiPaymentSettings(ctx);
          let keyConfigured = false;
          let model = "";
          try {
            const info = await ctx.executePrivileged(
              websiteSyncContracts.anthropicEnvInfo,
              {},
            );
            keyConfigured = info.keyConfigured;
            model = info.model;
          } catch {
            // Env info unavailable — report not configured.
          }
          return {
            enabled: aiSettings.enabled,
            receiverNames: aiSettings.receiverNames,
            keyConfigured,
            model,
            canUse: await viewerHasPermission(
              ctx,
              args.viewerAuth,
              "payments.ai_check",
            ),
          };
        })(),
        websiteSyncUrl: (await viewerHasPermission(
          ctx,
          args.viewerAuth,
          "settings.access",
        ))
          ? (map.get("website_sync_url") ?? "")
          : "",
        websiteSyncUrlFromEnv: await (async () => {
          try {
            const info = await ctx.executePrivileged(
              websiteSyncContracts.websiteSyncEnvInfo,
              {},
            );
            return info.urlFromEnv;
          } catch {
            return false;
          }
        })(),
        canEdit: await viewerHasPermission(ctx, args.viewerAuth, "settings.access"),
        locations: registry.map((l) => ({
          id: l.id,
          code: l.code,
          name: l.name,
          kind: l.kind,
          invoiceLayout: l.invoiceLayout,
          isActive: l.isActive,
          isBuiltin: (schema.STOCK_LOCATIONS as readonly string[]).includes(l.code),
          stockQty: stockByLoc.get(l.code) ?? 0,
          saleCount: salesByLoc.get(l.code) ?? 0,
        })),
      };
    },
  }),

  updateBusinessSettings: defineAction({
    description:
      "Saves the Business Settings (shop name, address, phone, opening hours) shown on the receipt / invoice / transfer printouts and the Home header. Permission-gated: settings.access.",
    request: z.object({
      businessName: z.string().trim().min(1).max(200),
      businessAddress: z.string().trim().max(500),
      businessPhone: z.string().trim().max(60),
      businessHours: z.string().trim().max(100),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      await writeSettings(ctx, [
        { key: "business_name", value: args.businessName },
        { key: "business_address", value: args.businessAddress },
        { key: "business_phone", value: args.businessPhone },
        { key: "business_hours", value: args.businessHours },
      ]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setBusinessLogo: defineAction({
    description:
      "Sets or clears the shop logo printed/shown from Business Settings. The client sends the picked image as base64 (JPEG/PNG only); bytes are stored as an owned blob and only the key is kept in app_settings. Passing no image clears the logo. Permission-gated: settings.access.",
    request: z.object({
      image: z
        .object({ dataBase64: z.string().min(1).max(14000000), mimeType: z.string() })
        .optional(),
      viewerAuth,
    }),
    response: z.object({ logoUrl: z.string().nullable() }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      if (!args.image) {
        await writeSettings(ctx, [{ key: "business_logo_key", value: "" }]);
        ctx.invalidateQueries();
        return { logoUrl: null };
      }
      if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png")
        throw new Error("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
      const binary = atob(args.image.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const ext = args.image.mimeType === "image/png" ? "png" : "jpg";
      const key = `business-logo/logo-${Date.now()}.${ext}`;
      await ctx.blobs.put(key, bytes, { contentType: args.image.mimeType });
      await writeSettings(ctx, [{ key: "business_logo_key", value: key }]);
      ctx.invalidateQueries();
      return { logoUrl: await ctx.blobs.getUrl(key) };
    },
  }),

  updateInvoiceSettings: defineAction({
    description:
      "Saves the Invoice Settings (Pyae, 2026-12-02; remarks split 2026-12-10): the Wholesale remark (prints at the foot of the A5 voucher) and the Retail remark (prints at the foot of the thermal voucher) — each voucher automatically carries its own layout's remark, staff pick nothing — and EACH location's invoice layout (retail | wholesale). A sale's printed voucher follows the layout of the sale's own location: Wholesale layout prints A5, Retail layout prints thermal. Discount % display follows the discount type stored on the voucher (percent shows its %, fixed shows none), not the layout. Permission-gated: settings.access.",
    request: z.object({
      // Legacy alias of retailRemark (older cached clients); when
      // retailRemark is omitted this still saves as the retail remark.
      receiptFooter: z.string().trim().max(300).optional(),
      wholesaleRemark: z.string().trim().max(1000).optional(),
      retailRemark: z.string().trim().max(1000).optional(),
      layouts: z
        .array(
          z.object({
            locationId: z.number().int().positive(),
            invoiceLayout: z.enum(["retail", "wholesale"]),
          }),
        )
        .max(50),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const db = ctx.db<typeof schema>();
      const remarkEntries: { key: string; value: string }[] = [];
      if (args.wholesaleRemark !== undefined)
        remarkEntries.push({ key: "wholesale_remark", value: args.wholesaleRemark });
      const retailRemark = args.retailRemark ?? args.receiptFooter;
      if (retailRemark !== undefined) {
        remarkEntries.push({ key: "retail_remark", value: retailRemark });
        // Keep the legacy key in step for any older cached client.
        remarkEntries.push({ key: "receipt_footer", value: retailRemark });
      }
      if (remarkEntries.length > 0) await writeSettings(ctx, remarkEntries);
      const statements: BatchItem<"pg">[] = args.layouts.map((l) =>
        db
          .update(schema.businessLocations)
          .set({ invoiceLayout: l.invoiceLayout })
          .where(eq(schema.businessLocations.id, l.locationId)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateReceiptSettings: defineAction({
    description:
      "Saves the Receipt Printers choice: the thermal paper size the voucher prints on (80mm or 58mm). The Test Print in Settings uses the same sheet. Permission-gated: settings.access.",
    request: z.object({
      receiptPaper: z.enum(["80mm", "58mm"]),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      await writeSettings(ctx, [{ key: "receipt_paper", value: args.receiptPaper }]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateShippingMethods: defineAction({
    description:
      "Saves the Shipping Details dropdown list (Settings → Shipping Methods — Pyae, 2026-12-09): the delivery methods staff pick from on the Sell screen (defaults COLLECTION / ROYAL / KKL / SAFE / AWAY / DEF). Renaming or removing a method never rewrites old vouchers — each voucher snapshots the text it was sold with. 'Other' is reserved for the free-text choice and cannot be a list entry. Permission-gated: settings.access.",
    request: z.object({
      methods: z.array(z.string().trim().min(1).max(60)).min(1).max(50),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), shippingMethods: z.array(z.string()) }),
    async handler(ctx, args): Promise<{ ok: true; shippingMethods: string[] }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const seen = new Set<string>();
      for (const m of args.methods) {
        const key = m.toLowerCase();
        if (key === "other")
          throw new Error("“Other” က ကိုယ်တိုင်ရိုက်ရန် အတွက် သီးသန့်ပါ — list ထဲ ထည့်လို့ မရပါ");
        if (seen.has(key))
          throw new Error(`“${m}” က list ထဲမှာ ထပ်နေပါတယ်`);
        seen.add(key);
      }
      await writeSettings(ctx, [
        { key: "shipping_methods", value: JSON.stringify(args.methods) },
      ]);
      ctx.invalidateQueries();
      return { ok: true as const, shippingMethods: args.methods };
    },
  }),

  updateMessengerPages: defineAction({
    description:
      "Saves the Messenger Page list (Settings → Messenger Pages — Pyae, 2026-12-09): the Pages staff pick from when a voucher's Source channel is Messenger (defaults BeBreeze / P.Calm / ANUA / Kundal / Beauty & Me). Renaming or removing a Page never rewrites old vouchers — each voucher snapshots the text it was sold with. Permission-gated: settings.access.",
    request: z.object({
      pages: z.array(z.string().trim().min(1).max(60)).min(1).max(50),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), messengerPages: z.array(z.string()) }),
    async handler(ctx, args): Promise<{ ok: true; messengerPages: string[] }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const seen = new Set<string>();
      for (const pg of args.pages) {
        const key = pg.toLowerCase();
        if (seen.has(key))
          throw new Error(`“${pg}” က list ထဲမှာ ထပ်နေပါတယ်`);
        seen.add(key);
      }
      await writeSettings(ctx, [
        { key: "messenger_pages", value: JSON.stringify(args.pages) },
      ]);
      ctx.invalidateQueries();
      return { ok: true as const, messengerPages: args.pages };
    },
  }),

  updatePaymentMethods: defineAction({
    description:
      "Saves the Payment Methods registry (Settings → Payment Methods — Pyae, 2026-12-10): the methods staff pick from wherever money is recorded (Sell screen, Add payment for sale + purchase, supplier Pay Due, Expense). Each entry is {code, label, hidden} — the code is what payment rows store, so renaming a label changes the display everywhere without rewriting history grouping; hidden (ဖျောက်ထားတယ်) removes a method from every picker while old records keep showing its label. The five built-ins (cash / kbzpay / cbpay / ayapay / bank) can be renamed or hidden but never removed; a new entry sent with an empty code gets one generated from its label. At least one method must stay visible. Permission-gated: settings.access.",
    request: z.object({
      methods: z
        .array(
          z.object({
            code: z.string().trim().max(60),
            label: z.string().trim().min(1).max(60),
            hidden: z.boolean().default(false),
          }),
        )
        .min(1)
        .max(50),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      paymentMethods: z.array(
        z.object({
          code: z.string(),
          label: z.string(),
          hidden: z.boolean(),
        }),
      ),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; paymentMethods: PaymentMethodEntry[] }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const usedCodes = new Set<string>(["credit"]);
      const usedLabels = new Set<string>();
      const list: PaymentMethodEntry[] = [];
      for (const m of args.methods) {
        const labelKey = m.label.toLowerCase();
        if (usedLabels.has(labelKey))
          throw new Error(`“${m.label}” က list ထဲမှာ ထပ်နေပါတယ်`);
        usedLabels.add(labelKey);
        let code = m.code;
        if (!code) {
          // New method: generate a stable code from the label
          // (ASCII slug; Burmese-only labels fall back to "method").
          const base =
            m.label
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "_")
              .replace(/^_+|_+$/g, "")
              .slice(0, 40) || "method";
          code = base;
          let n = 2;
          while (usedCodes.has(code)) code = `${base}_${n++}`;
        }
        if (!/^[a-z0-9][a-z0-9_]*$/.test(code))
          throw new Error(`Payment method code "${code}" ပုံစံ မမှန်ပါ`);
        if (usedCodes.has(code))
          throw new Error(`“${m.label}” က list ထဲမှာ ထပ်နေပါတယ်`);
        usedCodes.add(code);
        list.push({ code, label: m.label, hidden: m.hidden });
      }
      for (const b of BUILTIN_PAYMENT_METHODS)
        if (!usedCodes.has(b.code))
          throw new Error(
            `“${b.label}” က အခြေခံ payment method ပါ — ဖျက်လို့ မရပါ (ဖျောက်ထားလို့တော့ ရပါတယ်)`,
          );
      if (!list.some((m) => !m.hidden))
        throw new Error("Payment method အနည်းဆုံး ၁ ခု ပြထားရပါမယ် — အကုန် ဖျောက်လို့ မရပါ");
      await writeSettings(ctx, [
        { key: "payment_methods", value: JSON.stringify(list) },
      ]);
      ctx.invalidateQueries();
      return { ok: true as const, paymentMethods: list };
    },
  }),

  updateAiPaymentSettings: defineAction({
    description:
      "Saves the Banking AI payment check settings (Settings → AI Payment Check — Pyae, 2026-12-12): the on/off toggle (default ON but inert until ANTHROPIC_API_KEY is set on the server; OFF = checkSalePaymentAi refuses before any API call, zero credit, manual checking only) and the shop receiver-name list a customer screenshot's receiver must match (default Htet Htet Aung / Pyae Phyo Win — names only, no account numbers stored). At least one receiver name is required. Permission-gated: settings.access.",
    request: z.object({
      enabled: z.boolean(),
      receiverNames: z
        .array(z.string().trim().min(1).max(100))
        .min(1)
        .max(20),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      enabled: z.boolean(),
      receiverNames: z.array(z.string()),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; enabled: boolean; receiverNames: string[] }> {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "settings.access",
        "Settings ပြင်ခွင့်",
      );
      const seen = new Set<string>();
      const names: string[] = [];
      for (const name of args.receiverNames) {
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        names.push(name);
      }
      if (names.length === 0)
        throw new Error("လက်ခံသူ နာမည် အနည်းဆုံး ၁ ခု ထည့်ပါ");
      await writeSettings(ctx, [
        {
          key: AI_PAYMENT_ENABLED_KEY,
          value: args.enabled ? "on" : "off",
        },
        {
          key: AI_PAYMENT_RECEIVERS_KEY,
          value: JSON.stringify(names),
        },
      ]);
      ctx.invalidateQueries();
      return { ok: true as const, enabled: args.enabled, receiverNames: names };
    },
  }),

  updateWebsiteSync: defineAction({
    description:
      "Flips the website↔POS connection master switch (Settings → Website ချိတ်ဆက်မှု — Pyae, 2026-12-09). Stored in app_settings as website_sync_enabled, OFF by default. OFF = nothing is enqueued or sent, website orders are never polled, and the website works standalone exactly as today; ON = POS product price / Retail in-stock / paused changes are pushed to the website via the sync outbox, a newly saved POS product is auto-created on the website (name / brand / category / description / photo / options at retail price), and website orders poll into the POS queue (Phase 3). The first switch-ON also stamps the website-order poll watermark to now, so orders the website handled standalone before the connection never flood the queue. Permission-gated: settings.access (Admin-only Settings tab; no separate Roles toggle).",
    request: z.object({
      enabled: z.boolean(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), websiteSyncEnabled: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; websiteSyncEnabled: boolean }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const entries = [
        { key: "website_sync_enabled", value: args.enabled ? "true" : "false" },
      ];
      // Phase 3: first switch-ON stamps the order-poll watermark so
      // only orders placed from the connection moment queue up. An
      // existing watermark is kept — re-enabling after a pause polls
      // from where it left off (dedupe makes the overlap safe).
      if (args.enabled) {
        const map = await loadSettingsMap(ctx);
        if (!map.get(WEBSITE_ORDERS_WATERMARK_KEY))
          entries.push({
            key: WEBSITE_ORDERS_WATERMARK_KEY,
            value: new Date().toISOString(),
          });
      }
      await writeSettings(ctx, entries);
      ctx.invalidateQueries();
      return { ok: true as const, websiteSyncEnabled: await isWebsiteSyncEnabled(ctx) };
    },
  }),

  updateWebsiteSyncUrl: defineAction({
    description:
      "Saves the website sync target base URL (Settings → Website ချိတ်ဆက်မှု, Phase 2): stored in app_settings as website_sync_url; empty means not configured (sync attempts log 'not configured' and send nothing). the server env WEBSITE_SYNC_URL overrides this field when set. The sync secret is never stored here — it comes from the server env WEBSITE_SYNC_SECRET only. Permission-gated: settings.access.",
    request: z.object({
      websiteSyncUrl: z.string().trim().max(500),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), websiteSyncUrl: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; websiteSyncUrl: string }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const url = args.websiteSyncUrl.replace(/\/+$/, "");
      if (url && !/^https?:\/\//i.test(url))
        throw new Error("Website URL က http:// သို့မဟုတ် https:// နဲ့ စရပါမယ်");
      await writeSettings(ctx, [{ key: "website_sync_url", value: url }]);
      ctx.invalidateQueries();
      return { ok: true as const, websiteSyncUrl: url };
    },
  }),

  syncWebsiteNow: defineAction({
    description:
      "Manual full re-sync (Settings → Website ချိတ်ဆက်မှု → Sync now, Phase 2): queues EVERY product-option SKU (retail price, Retail-location in_stock, paused — never sale_price) into the sync outbox and sends immediately, also retrying anything already waiting (including product auto-create payloads — created counts products newly created on the website). When the master switch is OFF nothing is enqueued or sent and enabled comes back false. Permission-gated: settings.access.",
    privileged: [
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({ viewerAuth }),
    response: z.object({
      ok: z.literal(true),
      enabled: z.boolean(),
      queued: z.number(),
      attempted: z.number(),
      created: z.number(),
      updated: z.number(),
      skipped: z.number(),
      failed: z.number(),
      pending: z.number(),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      if (!(await isWebsiteSyncEnabled(ctx)))
        return {
          ok: true as const,
          enabled: false,
          queued: 0,
          attempted: 0,
          created: 0,
          updated: 0,
          skipped: 0,
          failed: 0,
          pending: 0,
        };
      const queued = await enqueueWebsiteSync(ctx, null);
      const flushed = await flushWebsiteSync(ctx);
      const db = ctx.db<typeof schema>();
      const waiting = await db
        .select({ c: sql<number>`count(*)` })
        .from(schema.websiteSyncOutbox)
        .where(inArray(schema.websiteSyncOutbox.status, ["pending", "failed"]));
      ctx.invalidateQueries();
      return {
        ok: true as const,
        enabled: true,
        queued,
        attempted: flushed.attempted,
        created: flushed.created,
        updated: flushed.updated,
        skipped: flushed.skipped,
        failed: flushed.failed,
        pending: waiting[0]?.c ?? 0,
      };
    },
  }),

  listWebsiteSyncLog: defineAction({
    description:
      "Latest 50 website sync log entries (Settings → Website ချိတ်ဆက်မှု, Phase 2): what was sent, when, and the result — created (product auto-created on the website), updated, skipped, or failed with the website response / error. kind sku entries carry price / in_stock / paused; kind product entries are auto-create payloads (sku shows the product name). Also returns how many rows are still waiting in the outbox. Permission-gated: settings.access.",
    request: z.object({ viewerAuth }),
    response: z.object({
      pendingCount: z.number(),
      entries: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          sku: z.string(),
          price: z.number().nullable(),
          inStock: z.boolean().nullable(),
          paused: z.boolean().nullable(),
          result: z.string(),
          response: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.websiteSyncLog)
        .orderBy(desc(schema.websiteSyncLog.id))
        .limit(50);
      const waiting = await db
        .select({ c: sql<number>`count(*)` })
        .from(schema.websiteSyncOutbox)
        .where(inArray(schema.websiteSyncOutbox.status, ["pending", "failed"]));
      return {
        pendingCount: waiting[0]?.c ?? 0,
        entries: rows.map((r) => {
          let price: number | null = null;
          let inStock: boolean | null = null;
          let paused: boolean | null = null;
          // Product auto-create entries show the product name where
          // SKU entries show the SKU.
          let label = r.sku;
          try {
            const parsed = JSON.parse(r.payload) as {
              price?: unknown;
              in_stock?: unknown;
              paused?: unknown;
              name?: unknown;
            };
            if (r.kind === "product") {
              if (typeof parsed.name === "string" && parsed.name)
                label = parsed.name;
            } else {
              if (typeof parsed.price === "number") price = parsed.price;
              if (typeof parsed.in_stock === "boolean")
                inStock = parsed.in_stock;
              if (typeof parsed.paused === "boolean") paused = parsed.paused;
            }
          } catch {
            // Corrupt payload — show the row without the figures.
          }
          return {
            id: r.id,
            kind: r.kind,
            sku: label,
            price,
            inStock,
            paused,
            result: r.result,
            response: r.response,
            createdAt: r.createdAt.toISOString(),
          };
        }),
      };
    },
  }),

  getMuseConnection: defineAction({
    description:
      "Muse read-only connection state (Settings → Muse Connection — Pyae, 2026-12-12): the on/off switch (default OFF), whether a Bearer token exists and who/when generated it, the last time Muse read a report (time + endpoint), and the latest 10 API calls (endpoint + HTTP status + time). The token itself and its hash are NEVER returned — the token is shown once at generate time only. Permission-gated: settings.muse_connection (Admin always).",
    request: z.object({ viewerAuth }),
    response: z.object({
      enabled: z.boolean(),
      hasToken: z.boolean(),
      tokenCreatedAt: z.string().nullable(),
      tokenCreatedBy: z.string(),
      lastUsedAt: z.string().nullable(),
      lastEndpoint: z.string(),
      recentCalls: z.array(
        z.object({
          endpoint: z.string(),
          status: z.number(),
          at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        MUSE_PERMISSION_KEY,
        "Muse Connection စီမံခွင့်",
      );
      return loadMuseConnectionState(ctx);
    },
  }),

  updateMuseConnection: defineAction({
    description:
      "Flips the Muse read-only connection master switch (Settings → Muse Connection — Pyae, 2026-12-12). Stored in app_settings as muse_connection_enabled, OFF by default. OFF = the production POS refuses every GET /api/muse/* call with 403, token or not; ON = Muse may read reports with the Bearer token, only when Pyae asks it in chat (nothing scheduled or proactive, no write endpoints exist). Permission-gated: settings.muse_connection (Admin always).",
    request: z.object({
      enabled: z.boolean(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), enabled: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; enabled: boolean }> {
      await requirePermission(
        ctx,
        args.viewerAuth,
        MUSE_PERMISSION_KEY,
        "Muse Connection စီမံခွင့်",
      );
      await setMuseConnectionEnabled(ctx, args.enabled);
      ctx.invalidateQueries();
      return { ok: true as const, enabled: args.enabled };
    },
  }),

  generateMuseToken: defineAction({
    description:
      "Generates a NEW Muse read-only Bearer token (Settings → Muse Connection — Pyae, 2026-12-12) and returns it ONCE for the Admin to copy into Muse; only its SHA-256 hash is stored server-side, so it can never be shown again. Regenerating kills the previous token immediately. Permission-gated: settings.muse_connection (Admin always).",
    request: z.object({ viewerAuth }),
    response: z.object({ ok: z.literal(true), token: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; token: string }> {
      await requirePermission(
        ctx,
        args.viewerAuth,
        MUSE_PERMISSION_KEY,
        "Muse Connection စီမံခွင့်",
      );
      const createdBy = await verifiedLoginName(ctx, args.viewerAuth);
      const token = await generateAndStoreMuseToken(ctx, createdBy);
      ctx.invalidateQueries();
      return { ok: true as const, token };
    },
  }),

  revokeMuseToken: defineAction({
    description:
      "Revokes the Muse read-only Bearer token (Settings → Muse Connection — Pyae, 2026-12-12): the stored hash is cleared, so every presented token is refused from the next call. The on/off switch is left as it is; generate a new token to reconnect Muse. Permission-gated: settings.muse_connection (Admin always).",
    request: z.object({ viewerAuth }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(
        ctx,
        args.viewerAuth,
        MUSE_PERMISSION_KEY,
        "Muse Connection စီမံခွင့်",
      );
      await revokeMuseToken(ctx);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  pollWebsiteOrders: defineAction({
    description:
      "Polls the website for new orders (Phase 3 — GET /api/pos-sync/orders?since=<watermark>) and queues them in the Website Orders queue, deduped by website order no.; newly queued orders fire the Telegram alert (when TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID env are set — missing env skips quietly and logs), and any website status push still waiting is retried. MASTER SWITCH GATE: when website_sync_enabled is OFF this is a complete no-op — no network call, nothing queued — and enabled comes back false; when the URL/secret config is missing, configured comes back false and again no network call is made. Called when the POS opens, when the queue screen opens, on manual refresh, and every 2 minutes by the production server. Permission-gated: sell.website_orders (Admin always).",
    privileged: [
      websiteSyncContracts.fetchWebsiteOrders,
      websiteSyncContracts.pushWebsiteOrderStatus,
      websiteSyncContracts.sendTelegramMessage,
    ],
    request: z.object({ viewerAuth }),
    response: z.object({
      ok: z.literal(true),
      enabled: z.boolean(),
      configured: z.boolean(),
      missing: z.string(),
      fetched: z.number(),
      inserted: z.number(),
      duplicates: z.number(),
      skipped: z.number(),
      pendingCount: z.number(),
      telegramSent: z.number(),
      telegramSkipped: z.number(),
      statusPushed: z.number(),
      statusPushFailed: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.website_orders",
        "Website order စီမံခွင့်",
      );
      const r = await pollWebsiteOrdersCore(ctx);
      return { ok: true as const, ...r };
    },
  }),

  importWebsiteOrders: defineAction({
    description:
      "Manually imports website orders in the exact contract payload shape into the Website Orders queue (deduped by order no., Telegram alert for newly queued orders) — the fallback path if polling is ever unavailable, and how a sample payload is tested before the January connection. Same master-switch gate as polling: switch OFF = nothing is queued and enabled comes back false. Permission-gated: sell.website_orders (Admin always).",
    privileged: [websiteSyncContracts.sendTelegramMessage],
    request: z.object({
      orders: z.array(websiteOrderPayload).min(1).max(100),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      enabled: z.boolean(),
      inserted: z.number(),
      duplicates: z.number(),
      skipped: z.number(),
      pendingCount: z.number(),
      telegramSent: z.number(),
      telegramSkipped: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.website_orders",
        "Website order စီမံခွင့်",
      );
      if (!(await isWebsiteSyncEnabled(ctx))) {
        return {
          ok: true as const,
          enabled: false,
          inserted: 0,
          duplicates: 0,
          skipped: 0,
          pendingCount: await pendingWebsiteOrderCount(ctx),
          telegramSent: 0,
          telegramSkipped: 0,
          message:
            "Website ချိတ်ဆက်မှု switch ပိတ်ထားပါတယ် — order တွေ queue ထဲ မထည့်ပါ",
        };
      }
      const ingested = await ingestWebsiteOrders(
        ctx,
        args.orders,
        "Website (manual import)",
      );
      let telegramSent = 0;
      let telegramSkipped = 0;
      if (ingested.inserted.length > 0) {
        const tg = await notifyTelegramNewWebsiteOrders(ctx, ingested.inserted);
        telegramSent = tg.sent;
        telegramSkipped = tg.skipped;
        ctx.invalidateQueries();
      }
      return {
        ok: true as const,
        enabled: true,
        inserted: ingested.inserted.length,
        duplicates: ingested.duplicates,
        skipped: ingested.skipped,
        pendingCount: await pendingWebsiteOrderCount(ctx),
        telegramSent,
        telegramSkipped,
        message:
          ingested.inserted.length > 0
            ? `Website order အသစ် ${ingested.inserted.length} ခု queue ထဲ ဝင်လာပါတယ်`
            : "Order အသစ် မဝင်ပါ (ရှိပြီးသား / ပယ်ဖျက်ပြီးသား ဖြစ်နိုင်ပါတယ်)",
      };
    },
  }),

  getWebsiteOrdersBadge: defineAction({
    description:
      "Pending website-order count for the nav badge (\"Website order အသစ် N\") plus the master-switch state. Permission-gated: sell.website_orders — logins without the toggle never see the badge and this action refuses them.",
    request: z.object({ viewerAuth }),
    response: z.object({
      pendingCount: z.number(),
      enabled: z.boolean(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.website_orders",
        "Website order စီမံခွင့်",
      );
      return {
        pendingCount: await pendingWebsiteOrderCount(ctx),
        enabled: await isWebsiteSyncEnabled(ctx),
      };
    },
  }),

  listWebsiteOrders: defineAction({
    description:
      "The Website Orders queue: pending orders oldest-first (staff work them in arrival order), confirmed/cancelled newest-first — order no, customer, phone, items, total, delivery fee (separate, paid on delivery), payment method, payment screenshot URL, note, status, the confirmed voucher no, and any website status push still waiting. Also returns the pending count and the master-switch state so the screen can say when the connection is still switched off. Permission-gated: sell.website_orders (Admin always).",
    request: z.object({
      status: z
        .enum(["pending", "confirmed", "cancelled", "all"])
        .default("pending"),
      viewerAuth,
    }),
    response: z.object({
      orders: z.array(websiteOrderOut),
      pendingCount: z.number(),
      enabled: z.boolean(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.website_orders",
        "Website order စီမံခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.websiteOrders)
        .where(
          args.status === "all"
            ? undefined
            : eq(schema.websiteOrders.status, args.status),
        )
        .orderBy(desc(schema.websiteOrders.id))
        .limit(300);
      const sorted = [...rows].sort((a, b) => {
        if (a.status === "pending" && b.status === "pending")
          return (
            a.receivedAt.getTime() - b.receivedAt.getTime() || a.id - b.id
          );
        if (a.status === "pending") return -1;
        if (b.status === "pending") return 1;
        return b.id - a.id;
      });
      const voucherNos = await voucherNoMapForOrders(ctx, sorted);
      return {
        orders: sorted.map((r) => shapeWebsiteOrder(r, voucherNos)),
        pendingCount: await pendingWebsiteOrderCount(ctx),
        enabled: await isWebsiteSyncEnabled(ctx),
      };
    },
  }),

  getWebsiteOrder: defineAction({
    description:
      "One website order in full for the review screen: customer block, item lines at the website's prices/discounts, subtotal / discount / total, the delivery fee as its own line (paid on delivery), payment method + screenshot URL, note, queue status, confirmed voucher link, and confirm/cancel stamps. Permission-gated: sell.website_orders (Admin always).",
    request: z.object({
      orderId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({
      order: websiteOrderOut,
      enabled: z.boolean(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.website_orders",
        "Website order စီမံခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.websiteOrders)
        .where(eq(schema.websiteOrders.id, args.orderId))
        .limit(1);
      if (!row) throw new Error("Website order မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပါ");
      const voucherNos = await voucherNoMapForOrders(ctx, [row]);
      return {
        order: shapeWebsiteOrder(row, voucherNos),
        enabled: await isWebsiteSyncEnabled(ctx),
      };
    },
  }),

  getWebsiteOrderScreenshot: defineAction({
    description:
      "The payment screenshot for one website order, as a viewable POS photo URL. The website's screenshot endpoint is secret-gated (a browser img cannot send the secret header), so the POS server fetches the bytes with the header on first view and caches them as an owned blob; later views serve the cached copy. Master switch OFF or missing config = no network call and available comes back false (a previously cached copy still shows). Permission-gated: sell.website_orders (Admin always).",
    privileged: [websiteSyncContracts.fetchWebsiteOrderScreenshot],
    request: z.object({
      orderId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({
      available: z.boolean(),
      imageUrl: z.string().nullable(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.website_orders",
        "Website order စီမံခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.websiteOrders)
        .where(eq(schema.websiteOrders.id, args.orderId))
        .limit(1);
      if (!row) throw new Error("Website order မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပါ");
      if (!row.paymentScreenshotUrl.trim() && !row.paymentScreenshotBlobKey)
        return {
          available: false,
          imageUrl: null,
          message: "Payment screenshot မပါပါ (COD)",
        };
      const key = await ensureWebsiteOrderScreenshot(ctx, row);
      if (!key)
        return {
          available: false,
          imageUrl: null,
          message:
            "Payment screenshot ကို website ကနေ ဆွဲလို့ မရသေးပါ — ချိတ်ဆက်မှု switch / config စစ်ပြီး ပြန်ဖွင့်ကြည့်ပါ",
        };
      return {
        available: true,
        imageUrl: await ctx.blobs.getUrl(key),
        message: "",
      };
    },
  }),

  confirmWebsiteOrder: defineAction({
    description:
      "Confirms a queued website order after staff check the payment screenshot: cuts the sale voucher (Retail, Source=Website locked, website order no. stamped) at the website's own item prices/discounts — never recomputed — deducts Retail stock FIFO with real batch costs, finds-or-creates the customer by normalized phone, and ALWAYS opens the voucher Due (Pyae, 2026-12-12) — even a prepaid order with a customer payment screenshot: a screenshot is not proof the money arrived, so Account verifies it landed and records Add Payment (sell.payment) before the voucher turns Paid, exactly like every counter/wholesale voucher. The website-picked method is stored as the voucher's Payment by (COD maps to Cash; Add Payment preselects it) and the customer screenshot stays attached to the voucher for Account to check in Sell Details. The customer-facing website/app Paid display and the status pushes are untouched. Admin fields ride the confirm (Pyae, 2026-12-11): shippingDetails is REQUIRED with no default (Settings registry method or Other free text — blank refuses, order stays pending; COLLECTION forces the fee to 0), shippingFee is pre-filled from the website order's delivery fee and staff-correctable (never in the voucher total; omitted = the order's fee), sellNote / staffNote start blank (staff's own) and land on the voucher here so it never needs a re-edit for notes; the customer's website note is copied verbatim into the voucher's own read-only customerNote field, never into sellNote. The confirming login's name is stamped on the voucher and its activity log automatically. Then status confirmed is pushed to the website; a failed or switch-OFF push is recorded and retried on the next poll, never rolling the voucher back. Refuses (order stays pending) when no shipping is picked, on an unknown SKU, or on short Retail stock. Permission-gated: sell.website_orders (Admin always).",
    privileged: [
      websiteSyncContracts.pushWebsiteOrderStatus,
      websiteSyncContracts.fetchWebsiteOrderScreenshot,
      websiteSyncContracts.pushWebsiteSync,
      websiteSyncContracts.pushWebsiteSyncProductCreate,
    ],
    request: z.object({
      orderId: z.number().int().positive(),
      // Admin fields (Pyae, 2026-12-11). shippingDetails has NO
      // default on purpose: "" reaches the core, which refuses with
      // a staff-readable message (a schema min(1) would only say
      // "too small"). Channel is not a field — it is locked Website.
      shippingDetails: z.string().trim().max(100).default(""),
      shippingFee: z.number().int().min(0).max(100000000).optional(),
      sellNote: z.string().trim().max(500).optional(),
      staffNote: z.string().trim().max(500).optional(),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      saleId: z.number(),
      voucherNo: z.string(),
      total: z.number(),
      paid: z.boolean(),
      paymentMethod: z.string(),
      hasPaymentScreenshot: z.boolean(),
      sourceChannel: z.string(),
      websiteOrderNo: z.string(),
      shippingDetails: z.string(),
      shippingFee: z.number(),
      sellNote: z.string(),
      staffNote: z.string(),
      customerNote: z.string(),
      websiteStatusPushed: z.boolean(),
      websiteStatusError: z.string(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.website_orders",
        "Website order စီမံခွင့်",
      );
      const actorName = await verifiedLoginName(ctx, args.viewerAuth);
      const confirmed = await confirmWebsiteOrderCore(
        ctx,
        args.orderId,
        actorName,
        {
          shippingDetails: args.shippingDetails,
          shippingFee: args.shippingFee,
          sellNote: args.sellNote,
          staffNote: args.staffNote,
        },
      );
      const push = await attemptWebsiteOrderStatusPush(
        ctx,
        args.orderId,
        "confirmed",
      );
      ctx.invalidateQueries();
      return {
        ok: true as const,
        saleId: confirmed.saleId,
        voucherNo: confirmed.voucherNo,
        total: confirmed.total,
        paid: confirmed.paid,
        paymentMethod: confirmed.paymentMethodCode,
        hasPaymentScreenshot: confirmed.hasPaymentScreenshot,
        sourceChannel: confirmed.sourceChannel,
        websiteOrderNo: confirmed.websiteOrderNo,
        shippingDetails: confirmed.shippingDetails,
        shippingFee: confirmed.shippingFee,
        sellNote: confirmed.sellNote,
        staffNote: confirmed.staffNote,
        customerNote: confirmed.customerNote,
        websiteStatusPushed: push.pushed,
        websiteStatusError: push.error,
      };
    },
  }),

  cancelWebsiteOrder: defineAction({
    description:
      "Cancels a queued (still pending) website order with a short reason: the queue row becomes cancelled with the cancelling login's name stamped, and status cancelled is pushed to the website so it auto-cancels there too. No voucher was ever cut for a pending order, so no stock moves. A failed or switch-OFF push is recorded and retried on the next poll. Confirmed orders cannot be cancelled here (void the voucher instead). Permission-gated: sell.website_orders (Admin always).",
    privileged: [websiteSyncContracts.pushWebsiteOrderStatus],
    request: z.object({
      orderId: z.number().int().positive(),
      reason: z.string().trim().min(1).max(500),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      websiteStatusPushed: z.boolean(),
      websiteStatusError: z.string(),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "sell.website_orders",
        "Website order စီမံခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const [order] = await db
        .select()
        .from(schema.websiteOrders)
        .where(eq(schema.websiteOrders.id, args.orderId))
        .limit(1);
      if (!order) throw new Error("Website order မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပါ");
      if (order.status === "confirmed")
        throw new Error(
          "အတည်ပြုပြီး voucher ဖြတ်ပြီးသား order ကို ဒီက ပယ်ဖျက်လို့ မရပါ — voucher ကို void လုပ်ပါ",
        );
      if (order.status === "cancelled")
        throw new Error("ဒီ order ကို ပယ်ဖျက်ပြီးသားပါ");
      const actorName = await verifiedLoginName(ctx, args.viewerAuth);
      const now = new Date();
      await db
        .update(schema.websiteOrders)
        .set({
          status: "cancelled",
          cancelReason: args.reason,
          cancelledBy: actorName,
          cancelledAt: now,
          updatedAt: now,
        })
        .where(eq(schema.websiteOrders.id, order.id));
      const push = await attemptWebsiteOrderStatusPush(
        ctx,
        order.id,
        "cancelled",
      );
      ctx.invalidateQueries();
      return {
        ok: true as const,
        websiteStatusPushed: push.pushed,
        websiteStatusError: push.error,
      };
    },
  }),

  addLocation: defineAction({
    description:
      "Adds a NEW business location to the registry (Settings → Business Locations — Pyae, 2026-12-02; four locations are seeded, more addable when needed). kind 'sale' = a selling counter (appears in the Sell location dropdown, priced at the one retail price like every sale location); kind 'stock' = stock-only (purchase in / transfer / adjustment, no selling). The code is generated from the name and stays fixed afterwards; the name can be renamed later. Permission-gated: settings.access.",
    request: z.object({
      name: z.string().trim().min(1).max(100),
      kind: z.enum(["sale", "stock"]),
      invoiceLayout: z.enum(["retail", "wholesale"]).default("retail"),
      viewerAuth,
    }),
    response: z.object({ id: z.number(), code: z.string() }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const db = ctx.db<typeof schema>();
      const registry = await ensureLocations(ctx);
      if (registry.some((l) => l.name.toLowerCase() === args.name.toLowerCase()))
        throw new Error("ဒီ နာမည်နဲ့ location ရှိပြီးသားပါ");
      const base = locationCodeFromName(args.name);
      let code = base;
      let n = 2;
      while (registry.some((l) => l.code === code)) {
        code = `${base}_${n}`;
        n += 1;
      }
      const maxSort = registry.reduce((m, l) => Math.max(m, l.sortOrder), 0);
      const [row] = await db
        .insert(schema.businessLocations)
        .values({
          code,
          name: args.name,
          kind: args.kind,
          invoiceLayout: args.invoiceLayout,
          isActive: true,
          sortOrder: maxSort + 1,
        })
        .returning({ id: schema.businessLocations.id });
      if (!row) throw new Error("Location ထည့်လို့ မရပါ — ပြန်စမ်းပါ");
      ctx.invalidateQueries();
      return { id: row.id, code };
    },
  }),

  updateLocation: defineAction({
    description:
      "Edits a business location: rename it, change its kind (sale / stock), switch its invoice layout, or activate / deactivate it. The three built-in locations (retail / wholesale / warehouse) can be renamed and re-kinded but NEVER deactivated — the engine's defaults point at them. Deactivation is also refused while the location still holds stock. Permission-gated: settings.access.",
    request: z.object({
      locationId: z.number().int().positive(),
      name: z.string().trim().min(1).max(100),
      kind: z.enum(["sale", "stock"]),
      invoiceLayout: z.enum(["retail", "wholesale"]),
      isActive: z.boolean(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "settings.access", "Settings ပြင်ခွင့်");
      const db = ctx.db<typeof schema>();
      const registry = await ensureLocations(ctx);
      const loc = registry.find((l) => l.id === args.locationId);
      if (!loc) throw new Error("Location မတွေ့ပါ");
      if (
        registry.some(
          (l) => l.id !== loc.id && l.name.toLowerCase() === args.name.toLowerCase(),
        )
      )
        throw new Error("ဒီ နာမည်နဲ့ location ရှိပြီးသားပါ");
      const isBuiltin = (schema.STOCK_LOCATIONS as readonly string[]).includes(loc.code);
      if (isBuiltin && !args.isActive)
        throw new Error(
          `${loc.name} က အခြေခံ location ပါ — ပိတ်လို့ မရပါ (နာမည်တော့ ပြောင်းလို့ ရပါတယ်)`,
        );
      if (!args.isActive && loc.isActive) {
        const [held] = await db
          .select({
            qty: sql<number>`coalesce(sum(${schema.batches.qtyRemaining}), 0)`,
          })
          .from(schema.batches)
          .where(eq(schema.batches.location, loc.code));
        if ((held?.qty ?? 0) > 0)
          throw new Error(
            `${loc.name} မှာ stock ${held?.qty} ခု ကျန်နေသေးတယ် — အရင် ရွှေ့/ရောင်းပြီးမှ ပိတ်လို့ ရပါမယ်`,
          );
      }
      await db
        .update(schema.businessLocations)
        .set({
          name: args.name,
          kind: args.kind,
          invoiceLayout: args.invoiceLayout,
          isActive: args.isActive,
        })
        .where(eq(schema.businessLocations.id, loc.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  runRecurringExpenses: defineAction({
    description:
      "Materializes due monthly-repeat expenses (rent-style): for each recurring template whose next repeat date has arrived, inserts that month's instance and advances the template. Runs daily on a silent schedule; listExpenses also runs the same materialization for the client's local today, so opening the Expense list is always up to date. `today` (YYYY-MM-DD) is optional — omitted, the server's local date is used.",
    request: z.object({
      today: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
    }),
    response: z.object({ ok: z.literal(true), created: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; created: number }> {
      const now = new Date();
      const today =
        args.today ??
        `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const created = await materializeRecurringExpenses(ctx, today);
      return { ok: true, created };
    },
  }),

  getReport: defineAction({
    description:
      "Profit & Loss for a period (Pyae, 2026-12-02 — the UltimatePOS P&L sample, steered): Total Sales, Closing stock at purchase price (current live batches valued at batch cost; the sale-price value rides along), COGS from the FIFO batch costs actually deducted (never opening + purchases − closing), Gross Profit, then Net Profit = Gross − Total Expense (ALL expense rows in the period, any category) − Total Payroll (null while no HRM/payroll source exists — the line is hidden, never shown as 0) + Stock Adjustment net (negative changes are the adjustment loss). Deliberately NO Tax / Sell Return / Purchase Return / round-off / customer-reward / Stock Recovered lines — those flows do not exist in this POS. Profit-by breakdowns: products, categories, brands, locations, invoice (voucher), date, weekday, customer and Source (channel + Messenger Page; legacy vouchers group under empty channel) (NO service-staff breakdown — no commission tracking). Optionally filtered to one sale location (closing stock and adjustments follow the same location). Every COGS / profit / cost-valued figure is Admin-view only: null (with canViewProfit false) unless viewerAuth verifies as an Admin-role login; revenue and expense totals stay visible to staff. Per-report permission-gated (2026-12-09): `report` names the report being viewed (pnl / purchaseSale / trending / productSell) and the login must hold reports.view + that report's own key (pnl = reports.profit) or the call is refused.",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      location: saleLocation.optional(),
      // Which report is being viewed — the login must hold
      // reports.view + that report's own key (pnl = reports.profit).
      report: z.enum(["pnl", "purchaseSale", "trending", "productSell"]),
      viewerAuth,
    }),
    response: z.object({
      revenue: z.number(),
      cogs: z.number().nullable(),
      grossProfit: z.number().nullable(),
      deliveryExpense: z.number(),
      totalExpense: z.number(),
      totalPayroll: z.number().nullable(),
      adjustmentNet: z.number().nullable(),
      adjustmentLoss: z.number().nullable(),
      closingStockCost: z.number().nullable(),
      closingStockSale: z.number().nullable(),
      netProfit: z.number().nullable(),
      canViewProfit: z.boolean(),
      voucherCount: z.number(),
      itemsSold: z.number(),
      byDay: z.array(
        z.object({ day: z.string(), revenue: z.number(), profit: z.number().nullable(), vouchers: z.number() }),
      ),
      byWeekday: z.array(
        z.object({ weekday: z.number(), revenue: z.number(), profit: z.number().nullable(), vouchers: z.number() }),
      ),
      byProduct: z.array(
        z.object({
          name: z.string(),
          qty: z.number(),
          revenue: z.number(),
          cogs: z.number().nullable(),
          profit: z.number().nullable(),
        }),
      ),
      byCategory: z.array(
        z.object({
          name: z.string(),
          qty: z.number(),
          revenue: z.number(),
          cogs: z.number().nullable(),
          profit: z.number().nullable(),
        }),
      ),
      byBrand: z.array(
        z.object({
          name: z.string(),
          qty: z.number(),
          revenue: z.number(),
          cogs: z.number().nullable(),
          profit: z.number().nullable(),
        }),
      ),
      byInvoice: z.array(
        z.object({
          voucherNo: z.string(),
          date: z.string(),
          customerName: z.string(),
          location: z.string(),
          revenue: z.number(),
          cogs: z.number().nullable(),
          profit: z.number().nullable(),
        }),
      ),
      byCustomer: z.array(
        z.object({
          name: z.string(),
          phone: z.string(),
          revenue: z.number(),
          profit: z.number().nullable(),
          vouchers: z.number(),
        }),
      ),
      byPayment: z.array(
        z.object({ method: z.string(), revenue: z.number(), vouchers: z.number() }),
      ),
      byLocation: z.array(
        z.object({
          location: z.string(),
          revenue: z.number(),
          profit: z.number().nullable(),
          vouchers: z.number(),
        }),
      ),
      bySource: z.array(
        z.object({
          channel: z.string(),
          page: z.string(),
          revenue: z.number(),
          profit: z.number().nullable(),
          vouchers: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await requireReportPermission(ctx, args.viewerAuth, args.report);
      const db = ctx.db<typeof schema>();
      const conds = [
        gte(schema.sales.createdAt, new Date(args.fromMs)),
        lt(schema.sales.createdAt, new Date(args.toMs)),
        eq(schema.sales.status, "completed"),
      ];
      if (args.location) conds.push(eq(schema.sales.location, args.location));
      const rows = await db
        .select()
        .from(schema.sales)
        .where(and(...conds))
        .orderBy(asc(schema.sales.createdAt));
      let revenue = 0;
      let cogs = 0;
      let itemsSold = 0;
      const dayMap = new Map<string, { revenue: number; profit: number; vouchers: number }>();
      const payMap = new Map<string, { revenue: number; vouchers: number }>();
      const custMap = new Map<string, { revenue: number; profit: number; vouchers: number }>();
      const locMap = new Map<string, { revenue: number; profit: number; vouchers: number }>();
      const srcMap = new Map<string, { channel: string; page: string; revenue: number; profit: number; vouchers: number }>();
      for (const s of rows) {
        revenue += s.total;
        cogs += s.cogs;
        const day = s.createdAt.toISOString().slice(0, 10);
        const d = dayMap.get(day) ?? { revenue: 0, profit: 0, vouchers: 0 };
        d.revenue += s.total;
        d.profit += s.profit;
        d.vouchers += 1;
        dayMap.set(day, d);
        const pm = payMap.get(s.paymentMethod) ?? { revenue: 0, vouchers: 0 };
        pm.revenue += s.total;
        pm.vouchers += 1;
        payMap.set(s.paymentMethod, pm);
        const cu = custMap.get(s.customerName) ?? { revenue: 0, profit: 0, vouchers: 0 };
        cu.revenue += s.total;
        cu.profit += s.profit;
        cu.vouchers += 1;
        custMap.set(s.customerName, cu);
        const lo = locMap.get(s.location) ?? { revenue: 0, profit: 0, vouchers: 0 };
        lo.revenue += s.total;
        lo.profit += s.profit;
        lo.vouchers += 1;
        locMap.set(s.location, lo);
        const srcKey = `${s.sourceChannel}|${s.sourcePage}`;
        const so = srcMap.get(srcKey) ?? {
          channel: s.sourceChannel,
          page: s.sourcePage,
          revenue: 0,
          profit: 0,
          vouchers: 0,
        };
        so.revenue += s.total;
        so.profit += s.profit;
        so.vouchers += 1;
        srcMap.set(srcKey, so);
      }
      const saleIds = rows.map((r) => r.id);
      const prodMap = new Map<
        string,
        { qty: number; revenue: number; cogs: number; profit: number }
      >();
      // Category / brand of each sold line come from the product master
      // (sale_items snapshot only the names): option → product lookup.
      const catMap = new Map<string, { qty: number; revenue: number; cogs: number; profit: number }>();
      const brandMap = new Map<string, { qty: number; revenue: number; cogs: number; profit: number }>();
      if (saleIds.length > 0) {
        const optRows = await db.select().from(schema.productOptions);
        const prodRows = await db.select().from(schema.products);
        const prodById = new Map(prodRows.map((p) => [p.id, p]));
        const metaByOption = new Map<number, { category: string; brand: string }>();
        for (const o of optRows) {
          const p = prodById.get(o.productId);
          metaByOption.set(o.id, {
            category: p?.category || "(Category မရှိ)",
            brand: p?.brand || "(Brand မရှိ)",
          });
        }
        const items = await db
          .select()
          .from(schema.saleItems)
          .where(inArray(schema.saleItems.saleId, saleIds));
        for (const it of items) {
          itemsSold += it.qty;
          const key = it.optionName ? `${it.productName} (${it.optionName})` : it.productName;
          const e = prodMap.get(key) ?? { qty: 0, revenue: 0, cogs: 0, profit: 0 };
          e.qty += it.qty;
          e.revenue += it.lineTotal;
          e.cogs += it.cogs;
          e.profit += it.profit;
          prodMap.set(key, e);
          const meta = metaByOption.get(it.optionId) ?? { category: "(Category မရှိ)", brand: "(Brand မရှိ)" };
          const ce = catMap.get(meta.category) ?? { qty: 0, revenue: 0, cogs: 0, profit: 0 };
          ce.qty += it.qty;
          ce.revenue += it.lineTotal;
          ce.cogs += it.cogs;
          ce.profit += it.profit;
          catMap.set(meta.category, ce);
          const be = brandMap.get(meta.brand) ?? { qty: 0, revenue: 0, cogs: 0, profit: 0 };
          be.qty += it.qty;
          be.revenue += it.lineTotal;
          be.cogs += it.cogs;
          be.profit += it.profit;
          brandMap.set(meta.brand, be);
        }
      }
      // Profit by weekday (0 = Sunday … 6 = Saturday, UTC to match the
      // byDay buckets above) — all seven days, zeros included.
      const wdMap = new Map<number, { revenue: number; profit: number; vouchers: number }>();
      for (let i = 0; i < 7; i++) wdMap.set(i, { revenue: 0, profit: 0, vouchers: 0 });
      for (const s of rows) {
        const w = wdMap.get(s.createdAt.getUTCDay()) ?? { revenue: 0, profit: 0, vouchers: 0 };
        w.revenue += s.total;
        w.profit += s.profit;
        w.vouchers += 1;
        wdMap.set(s.createdAt.getUTCDay(), w);
      }
      // ALL expenses in the period, any category — the auto Delivery
      // rows (company-paid shipping of NORMAL transfers; MLM transfer
      // shipping never reaches this table — it sits in batch costs and
      // reaches Net Profit through COGS instead) plus every manually
      // entered expense.
      // Period membership uses each row's EFFECTIVE
      // date (its entered expense_date; creation day for legacy rows).
      const expRows = (await db.select().from(schema.expenses)).filter((e) =>
        expenseInRange(e, args.fromMs, args.toMs),
      );
      const totalExpense = expRows.reduce((s, e) => s + e.amount, 0);
      const deliveryExpense = expRows
        .filter((e) => e.category.toLowerCase() === "delivery")
        .reduce((s, e) => s + e.amount, 0);
      // Stock Adjustment net for the period (cost impact of the counted
      // differences): negative = stock lost (the adjustment loss the Net
      // Profit subtracts), positive = stock found. Follows the location
      // filter like the rest of the P&L.
      const adjConds = [
        gte(schema.stockAdjustments.createdAt, new Date(args.fromMs)),
        lt(schema.stockAdjustments.createdAt, new Date(args.toMs)),
      ];
      if (args.location) adjConds.push(eq(schema.stockAdjustments.location, args.location));
      const adjDocs = await db
        .select()
        .from(schema.stockAdjustments)
        .where(and(...adjConds));
      let adjustmentNet = 0;
      let adjustmentLoss = 0;
      if (adjDocs.length > 0) {
        const adjItems = await db
          .select()
          .from(schema.stockAdjustmentItems)
          .where(
            inArray(
              schema.stockAdjustmentItems.adjustmentId,
              adjDocs.map((a) => a.id),
            ),
          );
        for (const it of adjItems) {
          const impact = it.qtyChange * it.costPrice;
          adjustmentNet += impact;
          if (impact < 0) adjustmentLoss += -impact;
        }
      }
      // Closing stock — CURRENT live batches valued at batch cost (and,
      // alongside, at the retail selling price — the one price). A state, not a period
      // sum; the location filter narrows it to that location's batches.
      const liveBatches = await db
        .select()
        .from(schema.batches)
        .where(sql`${schema.batches.qtyRemaining} > 0`);
      const optPrice = new Map<number, number>();
      {
        const opts = await db.select().from(schema.productOptions);
        for (const o of opts) optPrice.set(o.id, o.price);
      }
      let closingStockCost = 0;
      let closingStockSale = 0;
      for (const b of liveBatches) {
        if (args.location && b.location !== args.location) continue;
        closingStockCost += b.qtyRemaining * b.costPrice;
        const sellPrice = optPrice.get(b.optionId) ?? 0;
        closingStockSale += b.qtyRemaining * sellPrice;
      }
      // Total Payroll: no HRM / payroll source exists in this POS yet —
      // null means "no such line", and the client hides it entirely
      // (never a 0 MMK row). When payroll lands it feeds this figure and
      // Net Profit subtracts it.
      const totalPayroll: number | null = null;
      const grossProfit = revenue - cogs;
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);
      const mask = (n: number): number | null => (canViewProfit ? n : null);
      const byGroup = (m: Map<string, { qty: number; revenue: number; cogs: number; profit: number }>) =>
        [...m.entries()]
          .sort((a, b) => b[1].profit - a[1].profit)
          .slice(0, 50)
          .map(([name, v]) => ({
            name,
            qty: v.qty,
            revenue: v.revenue,
            cogs: mask(v.cogs),
            profit: mask(v.profit),
          }));
      // Customer phone for the profit-by-customer rows (Pyae, 2026-12-02 —
      // the P&L search box matches a customer by name OR phone). Sales
      // snapshot only the name, so the phone comes from the customers
      // table via the sale's customerId; walk-in sales have none.
      const custPhone = new Map<string, string>();
      if (custMap.size > 0) {
        const custRows = await db.select().from(schema.customers);
        const phoneById = new Map(custRows.map((c) => [c.id, c.phone]));
        for (const s of rows) {
          if (s.customerId && !custPhone.has(s.customerName)) {
            custPhone.set(s.customerName, phoneById.get(s.customerId) ?? "");
          }
        }
      }
      return {
        revenue,
        cogs: mask(cogs),
        grossProfit: mask(grossProfit),
        deliveryExpense,
        totalExpense,
        totalPayroll,
        adjustmentNet: mask(adjustmentNet),
        adjustmentLoss: mask(adjustmentLoss),
        closingStockCost: mask(closingStockCost),
        closingStockSale: mask(closingStockSale),
        netProfit: mask(grossProfit - totalExpense - (totalPayroll ?? 0) + adjustmentNet),
        canViewProfit,
        voucherCount: rows.length,
        itemsSold,
        byDay: [...dayMap.entries()]
          .map(([day, v]) => ({ day, revenue: v.revenue, profit: mask(v.profit), vouchers: v.vouchers }))
          .sort((a, b) => a.day.localeCompare(b.day)),
        byWeekday: [...wdMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([weekday, v]) => ({
            weekday,
            revenue: v.revenue,
            profit: mask(v.profit),
            vouchers: v.vouchers,
          })),
        byProduct: byGroup(prodMap),
        byCategory: byGroup(catMap),
        byBrand: byGroup(brandMap),
        byInvoice: [...rows]
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, 200)
          .map((s) => ({
            voucherNo: s.voucherNo,
            date: s.createdAt.toISOString(),
            customerName: s.customerName,
            location: s.location,
            revenue: s.total,
            cogs: mask(s.cogs),
            profit: mask(s.profit),
          })),
        byCustomer: [...custMap.entries()]
          .sort((a, b) => b[1].profit - a[1].profit)
          .slice(0, 20)
          .map(([name, v]) => ({
            name,
            phone: custPhone.get(name) ?? "",
            revenue: v.revenue,
            profit: mask(v.profit),
            vouchers: v.vouchers,
          })),
        byPayment: [...payMap.entries()].map(([method, v]) => ({ method, ...v })),
        byLocation: [...locMap.entries()].map(([location, v]) => ({
          location,
          revenue: v.revenue,
          profit: mask(v.profit),
          vouchers: v.vouchers,
        })),
        bySource: [...srcMap.values()]
          .sort((a, b) => b.revenue - a.revenue)
          .map((v) => ({
            channel: v.channel,
            page: v.page,
            revenue: v.revenue,
            profit: mask(v.profit),
            vouchers: v.vouchers,
          })),
      };
    },
  }),

  getReportsHub: defineAction({
    description:
      "Data for the Reports hub beyond the P&L (Pyae, 2026-12-02 — the approved 13-report restructure): Purchase & Sale period totals, Product Purchase Report (one row per purchase line — date, Reference No, product + option, SKU, supplier, location, qty, unit cost, subtotal — plus filtered totals; purchases only, never Stock Adjustment lines; an MLM purchase line splits into a landed segment for the qty already received in Yangon, priced at MLM cost + kg-allocated transport = Yangon-arrival unit cost with that breakdown, and a remaining segment at the plain MLM cost marked still-in-MLM — display only, no purchase/batch/due record changes), Purchase Payment Report (per-purchase payments + supplier-level payments — together they are all the money paid out to suppliers in the period, each counted once), Sell Payment Report (counter receipts at sale time + recorded due payments — all money received from customers in the period), Supplier & Customer Report (every supplier's computed due/advance and every customer's lifetime spend + current outstanding due; totals match the Home screen's due figures), Expense Report (ALL expense rows in the period grouped by category — future expense categories flow in automatically), and the Activity Log (voucher activities in the period, newest first). Supplier names and cost-valued fields are Admin-view only (null / empty for staff logins); money due / paid totals are operational and stay visible. Per-report permission-gated (2026-12-09): `report` names the report being viewed and the login must hold reports.view + that report's own key or the call is refused; sections for reports the role may not view come back blanked.",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      location: saleLocation.optional(),
      // Product Purchase Report supplier filter (Pyae, 2026-12-11):
      // the opaque key from productPurchase.suppliers ("id:<n>" /
      // "name:<encoded>" / "none"). Admin-only in effect — a
      // non-Admin login's supplierKey is ignored outright, so the
      // filter can never be used to probe which supplier a
      // purchase came from.
      supplierKey: z.string().trim().max(240).optional(),
      // Which report is being viewed — the login must hold
      // reports.view + that report's own key, and every other
      // section comes back blanked (zeros / empty) so one report's
      // grant never leaks another report's data in the payload.
      report: z.enum([
        "purchaseSale",
        "productPurchase",
        "purchasePayment",
        "sellPayment",
        "supplierCustomer",
        "expense",
        "activity",
      ]),
      viewerAuth,
    }),
    response: z.object({
      canViewProfit: z.boolean(),
      purchaseSale: z.object({
        purchaseTotal: z.number(),
        purchaseCount: z.number(),
        purchaseQty: z.number(),
        saleTotal: z.number(),
        saleVouchers: z.number(),
        saleQty: z.number(),
        saleDiscount: z.number(),
      }),
      productPurchase: productPurchaseReportOut,
      purchasePayments: z.object({
        total: z.number(),
        count: z.number(),
        byMethod: z.array(z.object({ method: z.string(), amount: z.number(), count: z.number() })),
        rows: z.array(
          z.object({
            id: z.number(),
            kind: z.string(),
            referenceNo: z.string(),
            purchaseRef: z.string(),
            party: z.string(),
            amount: z.number(),
            method: z.string(),
            note: z.string(),
            paidAt: z.string(),
          }),
        ),
      }),
      sellPayments: z.object({
        total: z.number(),
        count: z.number(),
        byMethod: z.array(z.object({ method: z.string(), amount: z.number(), count: z.number() })),
        rows: z.array(
          z.object({
            id: z.number(),
            kind: z.string(),
            referenceNo: z.string(),
            voucherNo: z.string(),
            customerName: z.string(),
            amount: z.number(),
            method: z.string(),
            note: z.string(),
            paidAt: z.string(),
          }),
        ),
      }),
      supplierCustomer: z.object({
        totalSupplierDue: z.number(),
        totalCustomerDue: z.number(),
        suppliers: z.array(
          z.object({
            id: z.number(),
            businessName: z.string(),
            mobile: z.string(),
            totalPurchased: z.number(),
            totalPaid: z.number(),
            due: z.number(),
            advance: z.number(),
            purchaseCount: z.number(),
          }),
        ),
        customers: z.array(
          z.object({
            id: z.number(),
            name: z.string(),
            phone: z.string(),
            totalSpent: z.number(),
            vouchers: z.number(),
            due: z.number(),
          }),
        ),
      }),
      expenses: z.object({
        total: z.number(),
        count: z.number(),
        byCategory: z.array(z.object({ category: z.string(), amount: z.number(), count: z.number() })),
        rows: z.array(
          z.object({
            id: z.number(),
            category: z.string(),
            amount: z.number(),
            method: z.string(),
            date: z.string(),
            note: z.string(),
            transferRef: z.string(),
            createdAt: z.string(),
          }),
        ),
      }),
      activities: z.array(
        z.object({
          id: z.number(),
          saleId: z.number(),
          voucherNo: z.string(),
          customerName: z.string(),
          action: z.string(),
          byWhom: z.string(),
          note: z.string(),
          requestedByName: z.string(),
          editReason: z.string(),
          statusFrom: z.string().nullable(),
          statusTo: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const reportPerms = await requireReportPermission(ctx, args.viewerAuth, args.report);
      const db = ctx.db<typeof schema>();
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);
      const from = new Date(args.fromMs);
      const to = new Date(args.toMs);
      // Sections the login's role may not view come back blanked, so
      // holding one report's key never exposes another report's data.
      const canSection = (id: string) =>
        reportPerms.has(REPORT_PERMISSION_BY_ID[id]?.key ?? "");

      // ---- Purchase & Sale + Product Purchase ----
      const purConds = [gte(schema.purchases.createdAt, from), lt(schema.purchases.createdAt, to)];
      if (args.location) purConds.push(eq(schema.purchases.location, args.location));
      const purRows = await db
        .select()
        .from(schema.purchases)
        .where(and(...purConds));
      const saleConds = [
        gte(schema.sales.createdAt, from),
        lt(schema.sales.createdAt, to),
        eq(schema.sales.status, "completed"),
      ];
      if (args.location) saleConds.push(eq(schema.sales.location, args.location));
      const saleRows = await db
        .select()
        .from(schema.sales)
        .where(and(...saleConds));
      let purchaseQty = 0;
      if (purRows.length > 0) {
        const items = await db
          .select()
          .from(schema.purchaseItems)
          .where(
            inArray(
              schema.purchaseItems.purchaseId,
              purRows.map((p) => p.id),
            ),
          );
        for (const it of items) purchaseQty += it.qty;
      }

      // ---- Product Purchase Report (Pyae, 2026-12-11) ----
      // One row per PURCHASE LINE from purchases + purchase_items
      // ONLY — Stock Adjustment lines never enter this report
      // (adjustments keep their own report), and stationery
      // purchases live in their own tables, so neither can leak in.
      // Date filters the purchase header; location filters the
      // line's destination; the supplier filter applies only for
      // an Admin login (canViewCost) — a staff login gets supplier
      // / unit cost / subtotal as null and no supplier options.
      // MLM lines split landed / remaining (see
      // mlmLandedByBatch): the arrived qty prices at its Yangon
      // landed cost (MLM cost + kg-allocated transport), the rest
      // at the MLM cost — display only, the purchase record, its
      // supplier due and every batch cost stay exactly as booked.
      let productPurchase = emptyProductPurchaseReport();
      if (canSection("productPurchase")) {
        const canViewCost = canViewProfit;
        const supplierRows = await db.select().from(schema.suppliers);
        const supplierNameById = new Map(
          supplierRows.map((s) => [s.id, s.businessName]),
        );
        const suppliers = canViewCost
          ? purchaseSupplierOptions(
              await db
                .select({
                  supplier: schema.purchases.supplier,
                  supplierId: schema.purchases.supplierId,
                })
                .from(schema.purchases),
              supplierNameById,
            )
          : [];
        const reportPurchases = (
          await db
            .select()
            .from(schema.purchases)
            .where(
              and(
                gte(schema.purchases.createdAt, from),
                lt(schema.purchases.createdAt, to),
              ),
            )
        ).filter(
          (pur) =>
            !canViewCost ||
            !args.supplierKey ||
            args.supplierKey === "all" ||
            purchaseSupplierKey(pur) === args.supplierKey,
        );
        const purchaseById = new Map(reportPurchases.map((p) => [p.id, p]));
        const reportItems =
          reportPurchases.length > 0
            ? (
                await db
                  .select()
                  .from(schema.purchaseItems)
                  .where(
                    inArray(
                      schema.purchaseItems.purchaseId,
                      reportPurchases.map((p) => p.id),
                    ),
                  )
              ).filter(
                (it) => !args.location || it.location === args.location,
              )
            : [];
        const labelByOption = await purchaseOptionLabels(ctx, [
          ...new Set(reportItems.map((it) => it.optionId)),
        ]);
        // MLM landed split: which of these lines were bought into
        // MLM Warehouse, and how much of each batch has since been
        // received in Yangon (mlmLandedByBatch). The location
        // filter above already scoped the lines, so an MLM line
        // only reaches here when the filter allows MLM (or All).
        const mlmCode = await mlmLocationCode(ctx);
        const landedByBatch =
          mlmCode !== undefined
            ? await mlmLandedByBatch(ctx, [
                ...new Set(
                  reportItems
                    .filter((it) => it.location === mlmCode)
                    .map((it) => it.batchId),
                ),
              ])
            : new Map<number, { receivedQty: number; landedValue: number }>();
        const rows = reportItems
          .flatMap((it) => {
            const pur = purchaseById.get(it.purchaseId);
            if (!pur) return [];
            const label = labelByOption.get(it.optionId);
            const base = {
              id: it.id,
              purchaseId: pur.id,
              date: pur.createdAt.toISOString(),
              referenceNo: purchaseRefNo(pur.id, pur.createdAt),
              productName: label?.productName ?? "(ဖျက်ပြီး)",
              optionName: label?.optionName ?? "",
              sku: label?.sku ?? "",
              supplier: canViewCost
                ? purchaseSupplierKey(pur) === "none"
                  ? ""
                  : purchaseSupplierLabel(pur, supplierNameById)
                : null,
              location: it.location,
              sortMs: pur.createdAt.getTime(),
            };
            if (mlmCode === undefined || it.location !== mlmCode) {
              const standard: ProductPurchaseRow & {
                sortMs: number;
                segOrder: number;
              } = {
                ...base,
                segment: "standard",
                segOrder: 0,
                qty: it.qty,
                unitCost: canViewCost ? it.costPrice : null,
                mlmUnitCost: null,
                transportPerUnit: null,
                subtotal: canViewCost ? it.qty * it.costPrice : null,
              };
              return [standard];
            }
            // MLM line: arrived qty at landed cost + not-yet-arrived
            // qty at the MLM cost. The landed qty is capped at the
            // purchased qty (a batch topped up by a count adjustment
            // can ship more than was purchased — the extra units are
            // not this purchase's), so the segments always sum back
            // to the line qty and the footer total stays the sum of
            // what is shown. Shortfall / in-transit units sit in the
            // remaining segment at MLM cost, never in landed.
            const agg = landedByBatch.get(it.batchId);
            const receivedQty = agg?.receivedQty ?? 0;
            const landedQty = Math.min(it.qty, receivedQty);
            const remainingQty = it.qty - landedQty;
            const segments: (ProductPurchaseRow & {
              sortMs: number;
              segOrder: number;
            })[] = [];
            if (landedQty > 0 && agg) {
              // Weighted-average destination batch cost across every
              // transfer that landed units of this batch, rounded to
              // whole kyat; transport is what is left above the MLM
              // cost, so MLM + transport = landed exactly as shown
              // and qty × unit cost = subtotal.
              const landedUnitCost = Math.round(
                agg.landedValue / receivedQty,
              );
              segments.push({
                ...base,
                segment: "mlm_landed" as const,
                segOrder: 0,
                qty: landedQty,
                unitCost: canViewCost ? landedUnitCost : null,
                mlmUnitCost: canViewCost ? it.costPrice : null,
                transportPerUnit: canViewCost
                  ? landedUnitCost - it.costPrice
                  : null,
                subtotal: canViewCost ? landedQty * landedUnitCost : null,
              });
            }
            if (remainingQty > 0) {
              segments.push({
                ...base,
                segment: "mlm_remaining" as const,
                segOrder: 1,
                qty: remainingQty,
                unitCost: canViewCost ? it.costPrice : null,
                mlmUnitCost: canViewCost ? it.costPrice : null,
                transportPerUnit: canViewCost ? 0 : null,
                subtotal: canViewCost ? remainingQty * it.costPrice : null,
              });
            }
            return segments;
          })
          .sort(
            (a, b) =>
              b.sortMs - a.sortMs ||
              b.purchaseId - a.purchaseId ||
              a.id - b.id ||
              a.segOrder - b.segOrder,
          )
          .map(({ sortMs: _sortMs, segOrder: _segOrder, ...row }) => row);
        productPurchase = {
          canViewCost,
          suppliers,
          rows,
          totalQty: rows.reduce((sum, r) => sum + r.qty, 0),
          totalSubtotal: canViewCost
            ? rows.reduce((sum, r) => sum + (r.subtotal ?? 0), 0)
            : null,
        };
      }
      let saleQty = 0;
      if (saleRows.length > 0) {
        const sItems = await db
          .select()
          .from(schema.saleItems)
          .where(
            inArray(
              schema.saleItems.saleId,
              saleRows.map((s) => s.id),
            ),
          );
        for (const it of sItems) saleQty += it.qty;
      }

      // ---- Purchase Payment Report ----
      const ppRows = await db
        .select()
        .from(schema.purchasePayments)
        .where(and(gte(schema.purchasePayments.paidAt, from), lt(schema.purchasePayments.paidAt, to)))
        .orderBy(desc(schema.purchasePayments.paidAt), desc(schema.purchasePayments.id));
      const spRows = await db
        .select()
        .from(schema.supplierPayments)
        .where(and(gte(schema.supplierPayments.paidAt, from), lt(schema.supplierPayments.paidAt, to)))
        .orderBy(desc(schema.supplierPayments.paidAt), desc(schema.supplierPayments.id));
      const purById = new Map<number, typeof schema.purchases.$inferSelect>();
      if (ppRows.length > 0) {
        const ps = await db
          .select()
          .from(schema.purchases)
          .where(
            inArray(
              schema.purchases.id,
              [...new Set(ppRows.map((p) => p.purchaseId))],
            ),
          );
        for (const p of ps) purById.set(p.id, p);
      }
      const supById = new Map<number, typeof schema.suppliers.$inferSelect>();
      if (spRows.length > 0) {
        const ss = await db
          .select()
          .from(schema.suppliers)
          .where(
            inArray(
              schema.suppliers.id,
              [...new Set(spRows.map((p) => p.supplierId))],
            ),
          );
        for (const s of ss) supById.set(s.id, s);
      }
      const ppMethod = new Map<string, { amount: number; count: number }>();
      const addMethod = (
        m: Map<string, { amount: number; count: number }>,
        method: string,
        amount: number,
      ) => {
        const e = m.get(method) ?? { amount: 0, count: 0 };
        e.amount += amount;
        e.count += 1;
        m.set(method, e);
      };
      let ppTotal = 0;
      for (const p of ppRows) {
        ppTotal += p.amount;
        addMethod(ppMethod, p.method, p.amount);
      }
      for (const p of spRows) {
        ppTotal += p.amount;
        addMethod(ppMethod, p.method, p.amount);
      }
      const ppOut = [
        ...ppRows.map((p) => {
          const pur = purById.get(p.purchaseId);
          return {
            id: p.id,
            kind: "purchase",
            referenceNo: p.referenceNo,
            purchaseRef: pur ? purchaseRefNo(p.purchaseId, pur.createdAt) : "",
            party: pur?.supplier ?? "",
            amount: p.amount,
            method: p.method,
            note: p.note,
            paidAt: p.paidAt.toISOString(),
          };
        }),
        ...spRows.map((p) => ({
          id: p.id,
          kind: "supplier",
          referenceNo: "",
          purchaseRef: "",
          party: supById.get(p.supplierId)?.businessName ?? "",
          amount: p.amount,
          method: p.method,
          note: p.note,
          paidAt: p.paidAt.toISOString(),
        })),
      ]
        .sort((a, b) => b.paidAt.localeCompare(a.paidAt))
        .slice(0, 200);

      // ---- Sell Payment Report ----
      // Counter receipts: the net amount paid at sale time on each
      // completed voucher in the period (credit sales paid 0 at the
      // counter, so they only appear via their recorded due payments).
      const sellMethod = new Map<string, { amount: number; count: number }>();
      let sellTotal = 0;
      let sellCount = 0;
      const counterRows: {
        id: number;
        kind: string;
        referenceNo: string;
        voucherNo: string;
        customerName: string;
        amount: number;
        method: string;
        note: string;
        paidAt: string;
      }[] = [];
      for (const s of saleRows) {
        const net = Math.min(s.total, Math.max(0, s.amountPaid - s.changeGiven));
        if (net <= 0 || s.paymentMethod === "credit") continue;
        sellTotal += net;
        sellCount += 1;
        addMethod(sellMethod, s.paymentMethod, net);
        counterRows.push({
          id: s.id,
          kind: "counter",
          referenceNo: s.voucherNo,
          voucherNo: s.voucherNo,
          customerName: s.customerName,
          amount: net,
          method: s.paymentMethod,
          note: "ရောင်းချိန်မှာ ပေးပြီး",
          paidAt: s.createdAt.toISOString(),
        });
      }
      const duePayRows = await db
        .select()
        .from(schema.salePayments)
        .where(and(gte(schema.salePayments.paidAt, from), lt(schema.salePayments.paidAt, to)))
        .orderBy(desc(schema.salePayments.paidAt), desc(schema.salePayments.id));
      const saleById = new Map<number, typeof schema.sales.$inferSelect>();
      if (duePayRows.length > 0) {
        const ss = await db
          .select()
          .from(schema.sales)
          .where(
            inArray(
              schema.sales.id,
              [...new Set(duePayRows.map((p) => p.saleId))],
            ),
          );
        for (const s of ss) saleById.set(s.id, s);
      }
      const dueOut: typeof counterRows = [];
      for (const p of duePayRows) {
        const s = saleById.get(p.saleId);
        if (args.location && s && s.location !== args.location) continue;
        sellTotal += p.amount;
        sellCount += 1;
        addMethod(sellMethod, p.method, p.amount);
        dueOut.push({
          id: p.id,
          kind: "due",
          referenceNo: p.referenceNo,
          voucherNo: s?.voucherNo ?? "",
          customerName: s?.customerName ?? "",
          amount: p.amount,
          method: p.method,
          note: p.note,
          paidAt: p.paidAt.toISOString(),
        });
      }
      const sellOut = [...counterRows, ...dueOut]
        .sort((a, b) => b.paidAt.localeCompare(a.paidAt))
        .slice(0, 200);

      // ---- Supplier & Customer Report ----
      const supRows = await db
        .select()
        .from(schema.suppliers)
        .orderBy(asc(schema.suppliers.businessName));
      const suppliersOut = [];
      let totalSupplierDue = 0;
      for (const s of supRows) {
        const money = await supplierMoney(ctx, s.id, s.openingBalance);
        totalSupplierDue += money.due;
        suppliersOut.push({
          id: s.id,
          businessName: s.businessName,
          mobile: s.mobile,
          totalPurchased: money.totalPurchased,
          totalPaid: money.totalPaid,
          due: money.due,
          advance: money.advance,
          purchaseCount: money.purchaseCount,
        });
      }
      // Customer due is a CURRENT state over every completed voucher
      // (location-filtered like the Home screen), not a period sum.
      const dueConds = [eq(schema.sales.status, "completed")];
      if (args.location) dueConds.push(eq(schema.sales.location, args.location));
      const allSales = await db
        .select()
        .from(schema.sales)
        .where(and(...dueConds));
      const paidBySale = await salePaidMap(
        ctx,
        allSales.map((s) => s.id),
      );
      let totalCustomerDue = 0;
      const dueByCustomer = new Map<number, number>();
      for (const s of allSales) {
        const paid =
          Math.min(s.total, Math.max(0, s.amountPaid - s.changeGiven)) +
          (paidBySale.get(s.id) ?? 0);
        const due = Math.max(0, s.total - paid);
        totalCustomerDue += due;
        if (s.customerId && due > 0)
          dueByCustomer.set(s.customerId, (dueByCustomer.get(s.customerId) ?? 0) + due);
      }
      const custRows = await db
        .select()
        .from(schema.customers)
        .orderBy(desc(schema.customers.id))
        .limit(200);
      const customersOut = [];
      for (const c of custRows) {
        const agg = await db
          .select({
            spent: sql<number>`coalesce(sum(${schema.sales.total}), 0)`,
            vouchers: sql<number>`count(*)`,
          })
          .from(schema.sales)
          .where(
            and(eq(schema.sales.customerId, c.id), eq(schema.sales.status, "completed")),
          );
        customersOut.push({
          id: c.id,
          name: c.name,
          phone: c.phone,
          totalSpent: agg[0]?.spent ?? 0,
          vouchers: agg[0]?.vouchers ?? 0,
          due: dueByCustomer.get(c.id) ?? 0,
        });
      }

      // ---- Expense Report (all categories — future ones flow in;
      // period membership by each row's effective expense date) ----
      const expRows = (await db.select().from(schema.expenses))
        .filter((e) => expenseInRange(e, from.getTime(), to.getTime()))
        .sort((a, b) =>
          expenseDay(a) === expenseDay(b)
            ? b.id - a.id
            : expenseDay(b).localeCompare(expenseDay(a)),
        );
      const expCat = new Map<string, { amount: number; count: number }>();
      for (const e of expRows) addMethod(expCat, e.category, e.amount);
      const transferRefById = new Map<number, string>();
      const expTransferIds = [
        ...new Set(expRows.map((e) => e.transferId).filter((x): x is number => x !== null)),
      ];
      if (expTransferIds.length > 0) {
        const ts = await db
          .select()
          .from(schema.stockTransfers)
          .where(inArray(schema.stockTransfers.id, expTransferIds));
        for (const t of ts) transferRefById.set(t.id, t.referenceNo);
      }

      // ---- Activity Log (voucher activities in the period) ----
      const actRows = await db
        .select()
        .from(schema.saleActivities)
        .where(
          and(
            gte(schema.saleActivities.createdAt, from),
            lt(schema.saleActivities.createdAt, to),
          ),
        )
        .orderBy(desc(schema.saleActivities.id))
        .limit(300);
      const actSaleIds = [...new Set(actRows.map((a) => a.saleId))];
      const actSaleById = new Map<number, typeof schema.sales.$inferSelect>();
      if (actSaleIds.length > 0) {
        const ss = await db
          .select()
          .from(schema.sales)
          .where(inArray(schema.sales.id, actSaleIds));
        for (const s of ss) actSaleById.set(s.id, s);
      }
      const activities = actRows
        .filter((a) => {
          if (!args.location) return true;
          const s = actSaleById.get(a.saleId);
          return s ? s.location === args.location : false;
        })
        .slice(0, 200)
        .map((a) => ({
          id: a.id,
          saleId: a.saleId,
          voucherNo: actSaleById.get(a.saleId)?.voucherNo ?? "",
          customerName: actSaleById.get(a.saleId)?.customerName ?? "",
          action: a.action,
          byWhom: a.byWhom,
          note: a.note,
          requestedByName: a.requestedByName,
          editReason: a.editReason,
          statusFrom: a.statusFrom,
          statusTo: a.statusTo,
          createdAt: a.createdAt.toISOString(),
        }));

      return {
        canViewProfit,
        purchaseSale: canSection("purchaseSale")
          ? {
              purchaseTotal: purRows.reduce((s, p) => s + p.totalCost, 0),
              purchaseCount: purRows.length,
              purchaseQty,
              saleTotal: saleRows.reduce((s, x) => s + x.total, 0),
              saleVouchers: saleRows.length,
              saleQty,
              saleDiscount: saleRows.reduce((s, x) => s + x.discount, 0),
            }
          : {
              purchaseTotal: 0,
              purchaseCount: 0,
              purchaseQty: 0,
              saleTotal: 0,
              saleVouchers: 0,
              saleQty: 0,
              saleDiscount: 0,
            },
        productPurchase,
        purchasePayments: canSection("purchasePayment")
          ? {
              total: ppTotal,
              count: ppRows.length + spRows.length,
              byMethod: [...ppMethod.entries()].map(([method, v]) => ({ method, ...v })),
              rows: ppOut,
            }
          : { total: 0, count: 0, byMethod: [], rows: [] },
        sellPayments: canSection("sellPayment")
          ? {
              total: sellTotal,
              count: sellCount,
              byMethod: [...sellMethod.entries()].map(([method, v]) => ({ method, ...v })),
              rows: sellOut,
            }
          : { total: 0, count: 0, byMethod: [], rows: [] },
        supplierCustomer: canSection("supplierCustomer")
          ? {
              totalSupplierDue,
              totalCustomerDue,
              suppliers: suppliersOut,
              customers: customersOut,
            }
          : { totalSupplierDue: 0, totalCustomerDue: 0, suppliers: [], customers: [] },
        expenses: canSection("expense")
          ? {
              total: expRows.reduce((s, e) => s + e.amount, 0),
              count: expRows.length,
              byCategory: [...expCat.entries()].map(([category, v]) => ({ category, ...v })),
              rows: expRows.slice(0, 200).map((e) => ({
                id: e.id,
                category: e.category,
                amount: e.amount,
                method: e.method,
                date: expenseDay(e),
                note: e.note,
                transferRef: e.transferId ? (transferRefById.get(e.transferId) ?? "") : "",
                createdAt: e.createdAt.toISOString(),
              })),
            }
          : { total: 0, count: 0, byCategory: [], rows: [] },
        activities: canSection("activity") ? activities : [],
      };
    },
  }),

  getPurchaseReportDetail: defineAction({
    description:
      "One purchase's full detail for the Product Purchase Report Reference No tap (Pyae, 2026-12-11): date, Reference No, location, every line (product + option, SKU, qty, unit cost, subtotal, expiry), totals, who recorded / edited it, and the supplier invoice photos. Gated by the SAME existing report permission as the report itself (reports.view + reports.product_purchase — no new Roles toggle, and purchase.view is not required, so a staff login granted only this report can still open the detail). Supplier, note, unit costs, subtotals, the money total and the invoice photos are Admin-view only: null / empty for every non-Admin login, so nothing supplier- or cost-bearing reaches a staff client.",
    request: z.object({
      purchaseId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      purchase: z.object({
        id: z.number(),
        referenceNo: z.string(),
        date: z.string(),
        location: z.string(),
        supplier: z.string().nullable(),
        note: z.string().nullable(),
        createdBy: z.string(),
        editedBy: z.string(),
        editedAt: z.string().nullable(),
        totalQty: z.number(),
        totalSubtotal: z.number().nullable(),
        imageUrls: z.array(z.string()),
        items: z.array(
          z.object({
            id: z.number(),
            productName: z.string(),
            optionName: z.string(),
            sku: z.string(),
            qty: z.number(),
            unitCost: z.number().nullable(),
            subtotal: z.number().nullable(),
            expiryDate: z.string().nullable(),
          }),
        ),
      }),
    }),
    async handler(ctx, args) {
      await requireReportPermission(ctx, args.viewerAuth, "productPurchase");
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const [pur] = await db
        .select()
        .from(schema.purchases)
        .where(eq(schema.purchases.id, args.purchaseId))
        .limit(1);
      if (!pur) throw new Error("Purchase မတွေ့ပါ — report ကို refresh လုပ်ပြီး ပြန်စမ်းပါ");
      const items = await db
        .select()
        .from(schema.purchaseItems)
        .where(eq(schema.purchaseItems.purchaseId, pur.id))
        .orderBy(asc(schema.purchaseItems.id));
      const labelByOption = await purchaseOptionLabels(ctx, [
        ...new Set(items.map((it) => it.optionId)),
      ]);
      let supplier: string | null = null;
      if (canViewCost) {
        const supplierNameById = new Map<number, string>();
        if (pur.supplierId !== null) {
          const [sup] = await db
            .select()
            .from(schema.suppliers)
            .where(eq(schema.suppliers.id, pur.supplierId))
            .limit(1);
          if (sup) supplierNameById.set(sup.id, sup.businessName);
        }
        supplier =
          purchaseSupplierKey(pur) === "none"
            ? ""
            : purchaseSupplierLabel(pur, supplierNameById);
      }
      const imageUrls = canViewCost
        ? (await purchaseImageUrls(ctx, pur)).filter(
            (u): u is string => u !== null,
          )
        : [];
      return {
        canViewCost,
        purchase: {
          id: pur.id,
          referenceNo: purchaseRefNo(pur.id, pur.createdAt),
          date: pur.createdAt.toISOString(),
          location: pur.location,
          supplier,
          note: canViewCost ? pur.note : null,
          createdBy: pur.createdBy,
          editedBy: pur.editedBy,
          editedAt: pur.editedAt ? pur.editedAt.toISOString() : null,
          totalQty: items.reduce((sum, it) => sum + it.qty, 0),
          totalSubtotal: canViewCost
            ? items.reduce((sum, it) => sum + it.qty * it.costPrice, 0)
            : null,
          imageUrls,
          items: items.map((it) => {
            const label = labelByOption.get(it.optionId);
            return {
              id: it.id,
              productName: label?.productName ?? "(ဖျက်ပြီး)",
              optionName: label?.optionName ?? "",
              sku: label?.sku ?? "",
              qty: it.qty,
              unitCost: canViewCost ? it.costPrice : null,
              subtotal: canViewCost ? it.qty * it.costPrice : null,
              expiryDate: it.expiryDate,
            };
          }),
        },
      };
    },
  }),

  getDashboard: defineAction({
    description:
      "Today's counter summary: revenue split by sale location (retail / wholesale), gross profit, voucher count, plus low-stock / expiring / expired alert counts and the awaiting-approval transfer counts for the header (pendingTransferCount = Yangon transfers sitting Pending, pendingMlmTransferCount = MLM ones — the owner-approval queue, 2026-12-09). Profit is Admin-view only: it comes back null (with canViewProfit false) unless viewerAuth verifies as a staff user holding the Admin role.",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      viewerAuth,
    }),
    response: z.object({
      revenue: z.number(),
      retailRevenue: z.number(),
      wholesaleRevenue: z.number(),
      profit: z.number().nullable(),
      canViewProfit: z.boolean(),
      vouchers: z.number(),
      lowStockCount: z.number(),
      expiringSoonCount: z.number(),
      expiredCount: z.number(),
      pendingTransferCount: z.number(),
      pendingMlmTransferCount: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          revenue: sql<number>`coalesce(sum(${schema.sales.total}), 0)`,
          retailRevenue: sql<number>`coalesce(sum(case when ${schema.sales.location} = 'retail' then ${schema.sales.total} else 0 end), 0)`,
          wholesaleRevenue: sql<number>`coalesce(sum(case when ${schema.sales.location} = 'wholesale' then ${schema.sales.total} else 0 end), 0)`,
          profit: sql<number>`coalesce(sum(${schema.sales.profit}), 0)`,
          vouchers: sql<number>`count(*)`,
        })
        .from(schema.sales)
        .where(
          and(
            gte(schema.sales.createdAt, new Date(args.fromMs)),
            lt(schema.sales.createdAt, new Date(args.toMs)),
            eq(schema.sales.status, "completed"),
          ),
        );
      const catalog = await loadCatalog(ctx);
      const presence = await batchPresence(ctx);
      let lowStockCount = 0;
      for (const p of catalog) {
        if (!p.active) continue;
        for (const o of p.options)
          if (
            isLowAt(presence, o.id, "retail", o.stockRetail, p.lowStockThreshold) ||
            isLowAt(presence, o.id, "wholesale", o.stockWholesale, p.lowStockThreshold)
          )
            lowStockCount += 1;
      }
      const live = await db
        .select({
          optionId: schema.batches.optionId,
          expiryDate: schema.batches.expiryDate,
          qty: schema.batches.qtyRemaining,
        })
        .from(schema.batches)
        .where(sql`${schema.batches.qtyRemaining} > 0`);
      const todayMs = new Date(`${args.today}T00:00:00`).getTime();
      // Count OPTIONS needing attention (not units) so the header badge
      // matches the low-stock option count it is summed with.
      const expiringOptions = new Set<number>();
      const expiredOptions = new Set<number>();
      for (const b of live) {
        if (!b.expiryDate) continue;
        const days = Math.round(
          (new Date(`${b.expiryDate}T00:00:00`).getTime() - todayMs) / 86400000,
        );
        if (days < 0) expiredOptions.add(b.optionId);
        else if (days <= 90) expiringOptions.add(b.optionId);
      }
      const expiringSoonCount = expiringOptions.size;
      const expiredCount = expiredOptions.size;
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);
      // Awaiting-approval queue (owner-approval gate, 2026-12-09):
      // Pending transfers, split the same way the lists are scoped —
      // MLM-involving ones live in the MLM tab, the rest in Stock.
      const mlmCode = await mlmLocationCode(ctx);
      const pendingRows = await db
        .select({
          fromLocation: schema.stockTransfers.fromLocation,
          toLocation: schema.stockTransfers.toLocation,
        })
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.status, "pending"));
      const pendingMlmTransferCount = pendingRows.filter(
        (r) =>
          mlmCode !== undefined &&
          (r.fromLocation === mlmCode || r.toLocation === mlmCode),
      ).length;
      return {
        revenue: rows[0]?.revenue ?? 0,
        retailRevenue: rows[0]?.retailRevenue ?? 0,
        wholesaleRevenue: rows[0]?.wholesaleRevenue ?? 0,
        profit: canViewProfit ? (rows[0]?.profit ?? 0) : null,
        canViewProfit,
        vouchers: rows[0]?.vouchers ?? 0,
        lowStockCount,
        expiringSoonCount,
        expiredCount,
        pendingTransferCount: pendingRows.length - pendingMlmTransferCount,
        pendingMlmTransferCount,
      };
    },
  }),

  getHomeSummary: defineAction({
    description:
      "Home screen summary (Pyae, 2026-12-01 — the UltimatePOS dashboard sample, trimmed): for the picked date range and optional sale location — total sales + voucher count, the period's expenses, and Net profit (gross profit at real batch cost minus the period's expenses). Plus the two CURRENT outstanding figures, which are states, not period sums: Customer Due (every completed voucher's unpaid remainder, location-filtered like the rest) and Purchase Due (every supplier's computed due plus the dues of purchases not linked to a supplier). Plus the chart series: the last 30 days starting at chartFromMs (the client's local start-of-day 29 days ago), one bucket per day with retail and wholesale revenue — always both locations, it is a comparison chart. Plus the Sales Current Financial Year series (Pyae, 2026-12-01 — added later so months can be compared): 12 month buckets for one calendar year, bounded by fyStartsMs (13 client-local month-start instants: Jan 1 of the picked year through Jan 1 of the next), retail and wholesale revenue per month — again always both locations and independent of the picked date range / location filter, so any past year can be viewed for comparison. Net profit is Admin-view only: null (with canViewProfit false) unless viewerAuth verifies as an Admin-role login; every other figure is operational and visible to staff.",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      location: saleLocation.optional(),
      chartFromMs: z.number().int().min(0),
      fyStartsMs: z.array(z.number().int().min(0)).length(13),
      viewerAuth,
    }),
    response: z.object({
      totalSales: z.number(),
      vouchers: z.number(),
      netProfit: z.number().nullable(),
      canViewProfit: z.boolean(),
      customerDue: z.number(),
      purchaseDue: z.number(),
      expense: z.number(),
      chart: z.array(
        z.object({
          offset: z.number(),
          retail: z.number(),
          wholesale: z.number(),
        }),
      ),
      fyMonths: z.array(
        z.object({
          month: z.number(),
          retail: z.number(),
          wholesale: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);

      // Period figures: completed sales inside the range (+ location).
      const conds = [
        gte(schema.sales.createdAt, new Date(args.fromMs)),
        lt(schema.sales.createdAt, new Date(args.toMs)),
        eq(schema.sales.status, "completed"),
      ];
      if (args.location) conds.push(eq(schema.sales.location, args.location));
      const rows = await db
        .select()
        .from(schema.sales)
        .where(and(...conds));
      let totalSales = 0;
      let grossProfit = 0;
      for (const s of rows) {
        totalSales += s.total;
        grossProfit += s.profit;
      }
      // Period expenses by EFFECTIVE date (entered expense_date;
      // creation day for legacy auto rows) — same rule as the P&L.
      const expRows = (await db.select().from(schema.expenses)).filter((e) =>
        expenseInRange(e, args.fromMs, args.toMs),
      );
      const expense = expRows.reduce((sum, e) => sum + e.amount, 0);

      // Customer Due: outstanding NOW on every completed voucher (the
      // counter payment net of change, plus every recorded sale payment).
      const dueConds = [eq(schema.sales.status, "completed")];
      if (args.location)
        dueConds.push(eq(schema.sales.location, args.location));
      const allSales = await db
        .select()
        .from(schema.sales)
        .where(and(...dueConds));
      const paidMap = await salePaidMap(
        ctx,
        allSales.map((s) => s.id),
      );
      let customerDue = 0;
      for (const s of allSales) {
        const paid =
          Math.max(0, s.amountPaid - s.changeGiven) + (paidMap.get(s.id) ?? 0);
        customerDue += Math.max(0, s.total - paid);
      }

      // Purchase Due: every supplier's computed due (opening balance +
      // linked purchases − all payments) plus the dues of purchases not
      // linked to any supplier.
      let purchaseDue = 0;
      const sups = await db.select().from(schema.suppliers);
      for (const sup of sups) {
        const money = await supplierMoney(ctx, sup.id, sup.openingBalance);
        purchaseDue += money.due;
      }
      const unlinked = await db
        .select()
        .from(schema.purchases)
        .where(isNull(schema.purchases.supplierId));
      const purPaid = await purchasePaidMap(
        ctx,
        unlinked.map((p) => p.id),
      );
      for (const p of unlinked)
        purchaseDue += Math.max(0, p.totalCost - (purPaid.get(p.id) ?? 0));

      // Chart: 30 day-buckets from chartFromMs, both sale locations.
      const chartEndMs = args.chartFromMs + 30 * 86400000;
      const chartRows = await db
        .select()
        .from(schema.sales)
        .where(
          and(
            gte(schema.sales.createdAt, new Date(args.chartFromMs)),
            lt(schema.sales.createdAt, new Date(chartEndMs)),
            eq(schema.sales.status, "completed"),
          ),
        );
      const chart = Array.from({ length: 30 }, (_, i) => ({
        offset: i,
        retail: 0,
        wholesale: 0,
      }));
      for (const s of chartRows) {
        const off = Math.floor(
          (s.createdAt.getTime() - args.chartFromMs) / 86400000,
        );
        const bucket = chart[off];
        if (!bucket) continue;
        if (s.location === "retail") bucket.retail += s.total;
        else if (s.location === "wholesale") bucket.wholesale += s.total;
      }

      // Financial Year chart: 12 month-buckets for the picked calendar
      // year, bounded by the client's local month-start instants so
      // the buckets match the viewer's calendar exactly. Both sale
      // locations, like the 30-day chart — it is a comparison chart.
      const fyFromMs = args.fyStartsMs[0] ?? 0;
      const fyToMs = args.fyStartsMs[12] ?? fyFromMs;
      const fyRows = await db
        .select()
        .from(schema.sales)
        .where(
          and(
            gte(schema.sales.createdAt, new Date(fyFromMs)),
            lt(schema.sales.createdAt, new Date(fyToMs)),
            eq(schema.sales.status, "completed"),
          ),
        );
      const fyMonths = Array.from({ length: 12 }, (_, i) => ({
        month: i + 1,
        retail: 0,
        wholesale: 0,
      }));
      for (const s of fyRows) {
        const t = s.createdAt.getTime();
        let idx = -1;
        for (let i = 0; i < 12; i++) {
          const start = args.fyStartsMs[i] ?? 0;
          const end = args.fyStartsMs[i + 1] ?? 0;
          if (t >= start && t < end) {
            idx = i;
            break;
          }
        }
        const bucket = idx >= 0 ? fyMonths[idx] : undefined;
        if (!bucket) continue;
        if (s.location === "retail") bucket.retail += s.total;
        else if (s.location === "wholesale") bucket.wholesale += s.total;
      }

      return {
        totalSales,
        vouchers: rows.length,
        netProfit: canViewProfit ? grossProfit - expense : null,
        canViewProfit,
        customerDue,
        purchaseDue,
        expense,
        chart,
        fyMonths,
      };
    },
  }),

  listCustomers: defineAction({
    description: "Lists customers (name, phone + second phone, Facebook name, business name, email, delivery note, address) with their lifetime spend and profit, most recent first. Lifetime profit is Admin-view only: null (with canViewProfit false) unless viewerAuth verifies as an Admin-role login.",
    request: z.object({
      limit: z.number().int().positive().max(2000).default(100),
      viewerAuth,
    }),
    response: z.object({
      canViewProfit: z.boolean(),
      customers: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          phone: z.string(),
          secondPhone: z.string(),
          facebookName: z.string(),
          businessName: z.string(),
          email: z.string(),
          note: z.string(),
          address: z.string(),
          totalSpent: z.number(),
          totalProfit: z.number().nullable(),
          vouchers: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const canViewProfit = await viewerIsAdmin(ctx, args.viewerAuth);
      const rows = await db
        .select()
        .from(schema.customers)
        .orderBy(desc(schema.customers.id))
        .limit(args.limit);
      // One grouped aggregate for every customer (the import brings
      // ~950 customers — a query per customer would crawl).
      const aggRows = await db
        .select({
          customerId: schema.sales.customerId,
          spent: sql<number>`coalesce(sum(${schema.sales.total}), 0)`,
          profit: sql<number>`coalesce(sum(${schema.sales.profit}), 0)`,
          vouchers: sql<number>`count(*)`,
        })
        .from(schema.sales)
        .where(eq(schema.sales.status, "completed"))
        .groupBy(schema.sales.customerId);
      const aggByCustomer = new Map(
        aggRows
          .filter((r) => r.customerId !== null)
          .map((r) => [r.customerId as number, r]),
      );
      const out = rows.map((c) => {
        const agg = aggByCustomer.get(c.id);
        return {
          id: c.id,
          name: c.name,
          phone: c.phone,
          secondPhone: c.secondPhone,
          facebookName: c.facebookName,
          businessName: c.businessName,
          email: c.email,
          note: c.note,
          address: c.address,
          totalSpent: agg?.spent ?? 0,
          totalProfit: canViewProfit ? (agg?.profit ?? 0) : null,
          vouchers: agg?.vouchers ?? 0,
        };
      });
      return { canViewProfit, customers: out };
    },
  }),

  addCustomer: defineAction({
    description:
      "Adds one customer (name + phone + delivery address — the quick-add from the Sell screen's + button and the Contacts → Customers add form; secondPhone / facebookName / businessName / email / note optional). The Facebook name is how Messenger customers are found in the inbox; it is NOT an identity key — the phone is, normalized to the website's 09... format, and if a customer with the same normalized phone (or second phone) already exists, that existing customer is returned instead of creating a duplicate (existing: true; a Facebook name passed here fills the record only when it has none). Permission-gated: the login in viewerAuth must hold customers.add (the Admin role always does).",
    request: z.object({
      name: z.string().trim().min(1).max(200),
      phone: z.string().trim().max(50).default(""),
      secondPhone: z.string().trim().max(50).default(""),
      facebookName: z.string().trim().max(200).default(""),
      businessName: z.string().trim().max(300).default(""),
      email: z.string().trim().max(300).default(""),
      note: z.string().trim().max(1000).default(""),
      address: z.string().trim().max(1000).default(""),
      viewerAuth,
    }),
    response: z.object({
      existing: z.boolean(),
      customer: z.object({
        id: z.number(),
        name: z.string(),
        phone: z.string(),
        secondPhone: z.string(),
        facebookName: z.string(),
        address: z.string(),
      }),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "customers.add",
        "Customer ထည့်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const phone = normalizePhone(args.phone);
      const secondPhone = normalizePhone(args.secondPhone);
      if (phone) {
        const existing = await db
          .select()
          .from(schema.customers)
          .where(
            or(
              eq(schema.customers.phone, phone),
              eq(schema.customers.secondPhone, phone),
            ),
          )
          .limit(1);
        const found = existing[0];
        if (found) {
          // Same phone = same person: return the record, filling its
          // Facebook name only when it has none yet.
          let facebookName = found.facebookName;
          if (!facebookName && args.facebookName && !isWalkInName(found.name)) {
            facebookName = args.facebookName;
            await db
              .update(schema.customers)
              .set({ facebookName })
              .where(eq(schema.customers.id, found.id));
            ctx.invalidateQueries();
          }
          return {
            existing: true,
            customer: {
              id: found.id,
              name: found.name,
              phone: found.phone,
              secondPhone: found.secondPhone,
              facebookName,
              address: found.address,
            },
          };
        }
      }
      const ins = await db
        .insert(schema.customers)
        .values({
          name: args.name,
          phone,
          secondPhone: secondPhone === phone ? "" : secondPhone,
          facebookName: args.facebookName,
          businessName: args.businessName,
          email: args.email,
          note: args.note,
          address: args.address,
        })
        .returning({ id: schema.customers.id });
      const id = ins[0]?.id;
      if (!id) throw new Error("Customer ထည့်လို့ မရပါ — ပြန်စမ်းပါ");
      ctx.invalidateQueries();
      return {
        existing: false,
        customer: {
          id,
          name: args.name,
          phone,
          secondPhone: secondPhone === phone ? "" : secondPhone,
          facebookName: args.facebookName,
          address: args.address,
        },
      };
    },
  }),

  updateCustomer: defineAction({
    description:
      "Edits one customer record (Contacts → Customers → Edit): name, phone, second phone, Facebook name (how Messenger customers are found in the inbox — not an identity key), business name, email, delivery note and address. Phones are normalized to the website's 09... format; a phone that already belongs to another customer is refused (phone is the identity key — merge by editing that record instead). The shared Walk-In record cannot be edited. Vouchers keep the Facebook name snapshotted at sale time — editing the record never rewrites old vouchers. Permission-gated: the login in viewerAuth must hold customers.edit (the Admin role always does).",
    request: z.object({
      id: z.number().int().positive(),
      name: z.string().trim().min(1).max(200),
      phone: z.string().trim().max(50).default(""),
      secondPhone: z.string().trim().max(50).default(""),
      facebookName: z.string().trim().max(200).default(""),
      businessName: z.string().trim().max(300).default(""),
      email: z.string().trim().max(300).default(""),
      note: z.string().trim().max(1000).default(""),
      address: z.string().trim().max(1000).default(""),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "customers.edit",
        "Customer ပြင်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const [rec] = await db
        .select()
        .from(schema.customers)
        .where(eq(schema.customers.id, args.id))
        .limit(1);
      if (!rec) throw new Error("Customer မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      if (isWalkInName(rec.name) || rec.phone === WALK_IN_PHONE)
        throw new Error(
          "Walk-In customer ကို ပြင်လို့ မရပါ — ဆိုင်လာဝယ်သူအားလုံး သုံးတဲ့ မှတ်တမ်းပါ",
        );
      const phone = normalizePhone(args.phone);
      const secondPhoneRaw = normalizePhone(args.secondPhone);
      const secondPhone = secondPhoneRaw === phone ? "" : secondPhoneRaw;
      // Phone is the identity key: neither number may belong to a
      // different customer record.
      for (const p of [phone, secondPhone]) {
        if (!p) continue;
        const clash = await db
          .select()
          .from(schema.customers)
          .where(
            or(
              eq(schema.customers.phone, p),
              eq(schema.customers.secondPhone, p),
            ),
          )
          .limit(1);
        const other = clash[0];
        if (other && other.id !== args.id)
          throw new Error(
            `ဖုန်းနံပါတ် ${p} က ${other.name} ရဲ့ မှတ်တမ်းမှာ ရှိနေပြီးသားပါ — အဲ့ဒီ မှတ်တမ်းကိုပဲ ပြင်ပေးပါ`,
          );
      }
      await db
        .update(schema.customers)
        .set({
          name: args.name,
          phone,
          secondPhone,
          facebookName: args.facebookName,
          businessName: args.businessName,
          email: args.email,
          note: args.note,
          address: args.address,
        })
        .where(eq(schema.customers.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  importCustomers: defineAction({
    description:
      "Imports customers from parsed spreadsheet rows (Contacts → Customers → Import; the old-POS Customers export). Each row carries name, phone (the raw Mobile cell — may hold two numbers separated by a comma), optional secondPhone, facebookName, businessName, email, address, addressDetail (old POS Custom Field 1) and note (Custom Field 2, the delivery note). Phones are normalized to the website's 09... format (959... → 09...) and rows are MERGED by normalized primary phone, keeping the most complete name/address, the first second phone and every distinct note. SKIP-WITH-REPORT, never all-or-nothing: footer/blank rows are skipped and listed, odd phones (not 09 + 7–9 digits, e.g. foreign numbers) import as-is and are listed under flagged. Total Sale Due is NOT imported — dues arrive with the voucher import. mode preview is a dry run returning the counts and lists; mode apply writes (new customers inserted, a phone already in the POS merges into that record filling blank fields). Permission-gated: the login in viewerAuth must hold customers.import (the Admin role always does).",
    request: z.object({
      mode: z.enum(["preview", "apply"]),
      rows: z
        .array(
          z.object({
            name: z.string().trim().max(300).default(""),
            phone: z.string().trim().max(100).default(""),
            secondPhone: z.string().trim().max(100).default(""),
            facebookName: z.string().trim().max(200).default(""),
            businessName: z.string().trim().max(300).default(""),
            email: z.string().trim().max(300).default(""),
            address: z.string().trim().max(1000).default(""),
            addressDetail: z.string().trim().max(1000).default(""),
            note: z.string().trim().max(1000).default(""),
          }),
        )
        .max(5000),
      viewerAuth,
    }),
    response: z.object({
      mode: z.enum(["preview", "apply"]),
      totalRows: z.number(),
      validRows: z.number(),
      uniqueCustomers: z.number(),
      newCustomers: z.number(),
      existingCustomers: z.number(),
      mergedDuplicateRows: z.number(),
      skippedRows: z.number(),
      flaggedCount: z.number(),
      flaggedSecondCount: z.number(),
      withSecondPhone: z.number(),
      withBusinessName: z.number(),
      withNote: z.number(),
      withEmail: z.number(),
      importedCustomers: z.number(),
      updatedCustomers: z.number(),
      skipped: z.array(
        z.object({
          rowNo: z.number(),
          name: z.string(),
          phone: z.string(),
          reason: z.string(),
        }),
      ),
      flagged: z.array(
        z.object({
          name: z.string(),
          phone: z.string(),
          field: z.string(),
          reason: z.string(),
        }),
      ),
      duplicateGroups: z.array(
        z.object({ name: z.string(), phone: z.string(), rows: z.number() }),
      ),
    }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "customers.import",
        "Customer Import လုပ်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const plan = planCustomerImport(args.rows);
      // Who is already in the POS? Match the merged primary phone
      // against stored phones AND second phones, normalized both ways
      // (a record typed in as 959... still matches its 09... import).
      const existingRows = await db.select().from(schema.customers);
      const existingByPhone = new Map<string, (typeof existingRows)[number]>();
      for (const c of existingRows) {
        for (const p of [normalizePhone(c.phone), normalizePhone(c.secondPhone)]) {
          if (p && !existingByPhone.has(p)) existingByPhone.set(p, c);
        }
      }
      let newCustomers = 0;
      let existingCustomers = 0;
      for (const m of plan.merged) {
        if (existingByPhone.has(m.phone)) existingCustomers++;
        else newCustomers++;
      }

      let importedCustomers = 0;
      let updatedCustomers = 0;
      if (args.mode === "apply") {
        const statements: BatchItem<"pg">[] = [];
        for (const m of plan.merged) {
          const existing = existingByPhone.get(m.phone);
          if (!existing) {
            importedCustomers++;
            statements.push(
              db.insert(schema.customers).values({
                name: m.name,
                phone: m.phone,
                secondPhone: m.secondPhone,
                facebookName: m.facebookName,
                businessName: m.businessName,
                email: m.email,
                note: m.note,
                address: m.address,
              }),
            );
          } else {
            // Merge into the record already here: fill blanks from the
            // import, keep what staff already typed, append a delivery
            // note only when it is not already there, and store the
            // phone normalized.
            updatedCustomers++;
            const note =
              m.note && !existing.note.includes(m.note)
                ? existing.note
                  ? `${existing.note} · ${m.note}`
                  : m.note
                : existing.note;
            statements.push(
              db
                .update(schema.customers)
                .set({
                  phone:
                    normalizePhone(existing.phone) === m.phone
                      ? m.phone
                      : existing.phone,
                  secondPhone:
                    existing.secondPhone ||
                    (m.secondPhone && m.secondPhone !== existing.phone
                      ? m.secondPhone
                      : existing.secondPhone),
                  facebookName: existing.facebookName || m.facebookName,
                  businessName: existing.businessName || m.businessName,
                  email: existing.email || m.email,
                  note,
                  address: existing.address || m.address,
                })
                .where(eq(schema.customers.id, existing.id)),
            );
          }
        }
        // Chunked batch writes (947 inserts in one batch is a lot for
        // one statement list).
        for (let i = 0; i < statements.length; i += 200) {
          const chunk = statements.slice(i, i + 200);
          const [first, ...rest] = chunk;
          if (first) await db.batch([first, ...rest]);
        }
      }

      return {
        mode: args.mode,
        totalRows: args.rows.length,
        validRows: plan.validRows,
        uniqueCustomers: plan.merged.length,
        newCustomers,
        existingCustomers,
        mergedDuplicateRows: plan.validRows - plan.merged.length,
        skippedRows: plan.skipped.length,
        flaggedCount: plan.flagged.filter((f) => f.field === "phone").length,
        flaggedSecondCount: plan.flagged.filter((f) => f.field === "secondPhone")
          .length,
        withSecondPhone: plan.merged.filter((m) => m.secondPhone).length,
        withBusinessName: plan.merged.filter((m) => m.businessName).length,
        withNote: plan.merged.filter((m) => m.note).length,
        withEmail: plan.merged.filter((m) => m.email).length,
        importedCustomers,
        updatedCustomers,
        skipped: plan.skipped,
        flagged: plan.flagged,
        duplicateGroups: plan.duplicateGroups,
      };
    },
  }),

  listSuppliers: defineAction({
    description:
      "Lists all suppliers (Contacts) with contact info, payment accounts, brands supplied, and computed money: lifetime purchased, total paid, purchase due and advance balance (due = opening balance + linked purchases − payments, never a stored total).",
    request: z.object({}),
    response: z.object({ suppliers: z.array(supplierOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.suppliers)
        .orderBy(asc(schema.suppliers.businessName));
      const out = [];
      for (const s of rows) out.push(await toSupplierOut(ctx, s));
      return { suppliers: out };
    },
  }),

  saveSupplier: defineAction({
    description:
      "Creates a supplier or updates an existing one: business name (required, must be unique), contact person, mobile (required), optional email, address / city / country, pay term, opening balance, brands supplied, payment accounts to pay the supplier (bank + KBZPay / CB Pay / AYA Pay) and a note.",
    request: z.object({
      id: z.number().int().positive().optional(),
      businessName: z.string().trim().min(1).max(200),
      contactName: z.string().trim().max(200).default(""),
      mobile: z.string().trim().min(3).max(30),
      email: z.string().trim().max(200).optional(),
      address: z.string().trim().max(500).default(""),
      city: z.string().trim().max(100).default(""),
      country: z.string().trim().max(100).default(""),
      payTerm: z.string().trim().max(50).default("Cash"),
      openingBalance: z.number().int().min(0).max(1000000000).default(0),
      brands: z.string().trim().max(300).default(""),
      bankName: z.string().trim().max(100).default(""),
      bankAccountName: z.string().trim().max(200).default(""),
      bankAccountNumber: z.string().trim().max(60).default(""),
      kbzpayPhone: z.string().trim().max(30).default(""),
      cbpayPhone: z.string().trim().max(30).default(""),
      ayapayPhone: z.string().trim().max(30).default(""),
      note: z.string().trim().max(1000).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const dup = await db
        .select()
        .from(schema.suppliers)
        .where(eq(schema.suppliers.businessName, args.businessName))
        .limit(1);
      if (dup[0] && dup[0].id !== args.id)
        throw new Error("ဒီ business name နဲ့ supplier ရှိပြီးသားပါ — တခြားနာမည် သုံးပါ");
      const email = args.email && args.email.trim() !== "" ? args.email.trim() : null;
      const base = {
        businessName: args.businessName,
        contactName: args.contactName,
        mobile: args.mobile,
        email,
        address: args.address,
        city: args.city,
        country: args.country,
        payTerm: args.payTerm,
        openingBalance: args.openingBalance,
        brands: args.brands,
        bankName: args.bankName,
        bankAccountName: args.bankAccountName,
        bankAccountNumber: args.bankAccountNumber,
        kbzpayPhone: args.kbzpayPhone,
        cbpayPhone: args.cbpayPhone,
        ayapayPhone: args.ayapayPhone,
        note: args.note,
        updatedAt: new Date(),
      };
      if (args.id) {
        const existing = await db
          .select()
          .from(schema.suppliers)
          .where(eq(schema.suppliers.id, args.id))
          .limit(1);
        if (!existing[0]) throw new Error("Supplier မတွေ့ပါ");
        await db
          .update(schema.suppliers)
          .set(base)
          .where(eq(schema.suppliers.id, args.id));
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const ins = await db
        .insert(schema.suppliers)
        .values(base)
        .returning({ id: schema.suppliers.id });
      const id = ins[0]?.id;
      if (!id) throw new Error("Supplier သိမ်းလို့ မရပါ");
      ctx.invalidateQueries();
      return { id };
    },
  }),

  deleteSupplier: defineAction({
    description:
      "Deletes a supplier. Refused while any purchase is linked to the supplier (their purchase history and due must stay intact) — the error says how many purchases are linked.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<z.infer<typeof voidResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.suppliers)
        .where(eq(schema.suppliers.id, args.id))
        .limit(1);
      if (!rows[0]) throw new Error("Supplier မတွေ့ပါ");
      const linked = await db
        .select({ c: sql<number>`count(*)` })
        .from(schema.purchases)
        .where(eq(schema.purchases.supplierId, args.id));
      const count = linked[0]?.c ?? 0;
      if (count > 0)
        throw new Error(
          `ဒီ supplier နဲ့ ချိတ်ထားတဲ့ ဝယ်ယူမှု ${count} ခု ရှိပါတယ် — ဝယ်ယူမှု မှတ်တမ်း ပျက်မှာမို့ ဖျက်လို့ မရပါ`,
        );
      await db
        .delete(schema.supplierPayments)
        .where(eq(schema.supplierPayments.supplierId, args.id));
      await db.delete(schema.suppliers).where(eq(schema.suppliers.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  getSupplierDetail: defineAction({
    description:
      "Returns one supplier in full: contact info and payment accounts, the computed money summary (due, advance, opening balance, lifetime purchased, total paid), purchase history from this supplier, the products they have supplied (with quantities), and the payment history. The payment history merges supplier-level payments (purchaseReference null) with payments recorded against this supplier's individual purchases (purchaseReference set), newest first.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      supplier: supplierOut,
      purchases: z.array(
        z.object({
          id: z.number(),
          location: z.string(),
          totalCost: z.number(),
          note: z.string(),
          itemCount: z.number(),
          createdAt: z.string(),
        }),
      ),
      productsSupplied: z.array(
        z.object({
          productName: z.string(),
          optionName: z.string(),
          totalQty: z.number(),
          totalCost: z.number(),
        }),
      ),
      payments: z.array(
        z.object({
          id: z.number(),
          amount: z.number(),
          method: z.string(),
          note: z.string(),
          paidAt: z.string(),
          purchaseReference: z.string().nullable(),
          imageUrl: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.suppliers)
        .where(eq(schema.suppliers.id, args.id))
        .limit(1);
      const s = rows[0];
      if (!s) throw new Error("Supplier မတွေ့ပါ");
      const supplier = await toSupplierOut(ctx, s);
      const purRows = await db
        .select()
        .from(schema.purchases)
        .where(eq(schema.purchases.supplierId, args.id))
        .orderBy(desc(schema.purchases.id));
      const purchases = [];
      for (const p of purRows) {
        const cnt = await db
          .select({ c: sql<number>`coalesce(sum(${schema.purchaseItems.qty}), 0)` })
          .from(schema.purchaseItems)
          .where(eq(schema.purchaseItems.purchaseId, p.id));
        purchases.push({
          id: p.id,
          location: p.location,
          totalCost: p.totalCost,
          note: p.note,
          itemCount: cnt[0]?.c ?? 0,
          createdAt: p.createdAt.toISOString(),
        });
      }
      const catalog = await loadCatalog(ctx);
      const nameByOption = new Map<number, { productName: string; optionName: string }>();
      for (const p of catalog)
        for (const o of p.options)
          nameByOption.set(o.id, { productName: p.name, optionName: o.name });
      const itemRows = await db
        .select({
          optionId: schema.purchaseItems.optionId,
          qty: schema.purchaseItems.qty,
          costPrice: schema.purchaseItems.costPrice,
        })
        .from(schema.purchaseItems)
        .innerJoin(
          schema.purchases,
          eq(schema.purchaseItems.purchaseId, schema.purchases.id),
        )
        .where(eq(schema.purchases.supplierId, args.id));
      const prodMap = new Map<
        number,
        { productName: string; optionName: string; totalQty: number; totalCost: number }
      >();
      for (const it of itemRows) {
        const e = prodMap.get(it.optionId) ?? {
          productName: nameByOption.get(it.optionId)?.productName ?? "(ဖျက်ပြီး)",
          optionName: nameByOption.get(it.optionId)?.optionName ?? "",
          totalQty: 0,
          totalCost: 0,
        };
        e.totalQty += it.qty;
        e.totalCost += it.qty * it.costPrice;
        prodMap.set(it.optionId, e);
      }
      const payRows = await db
        .select()
        .from(schema.supplierPayments)
        .where(eq(schema.supplierPayments.supplierId, args.id))
        .orderBy(desc(schema.supplierPayments.paidAt), desc(schema.supplierPayments.id));
      // Payments recorded against this supplier's individual purchases
      // belong in the same history, tagged with their purchase ref.
      const purPayRows = await db
        .select({
          p: schema.purchasePayments,
          pur: schema.purchases,
        })
        .from(schema.purchasePayments)
        .innerJoin(
          schema.purchases,
          eq(schema.purchasePayments.purchaseId, schema.purchases.id),
        )
        .where(eq(schema.purchases.supplierId, args.id));
      const mergedPayments = [
        ...payRows.map((p) => ({
          id: p.id,
          amount: p.amount,
          method: p.method as string,
          note: p.note,
          paidAt: p.paidAt.toISOString(),
          paidMs: p.paidAt.getTime(),
          purchaseReference: null as string | null,
          imageBlobKey: p.imageBlobKey,
        })),
        ...purPayRows.map(({ p, pur }) => ({
          id: p.id,
          amount: p.amount,
          method: p.method as string,
          note: p.note,
          paidAt: p.paidAt.toISOString(),
          paidMs: p.paidAt.getTime(),
          purchaseReference: purchaseRefNo(pur.id, pur.createdAt),
          imageBlobKey: p.imageBlobKey,
        })),
      ].sort((a, b) => b.paidMs - a.paidMs || b.id - a.id);
      return {
        supplier,
        purchases,
        productsSupplied: [...prodMap.values()].sort((a, b) => b.totalCost - a.totalCost),
        payments: await Promise.all(
          mergedPayments.map(async ({ paidMs: _paidMs, imageBlobKey, ...p }) => ({
            ...p,
            imageUrl: await paymentImageUrl(ctx, imageBlobKey),
          })),
        ),
      };
    },
  }),

  recordSupplierPayment: defineAction({
    description:
      "Records a payment made to a supplier (Pay Due): amount, method (a code from the Settings → Payment Methods registry), the date paid and an optional payment screenshot / receipt photo (image, JPEG/PNG — the same blob key rides on every allocated row, so it shows in each purchase's View Payments too). The payment ALLOCATES oldest-due first: the opening balance's unpaid remainder is covered first (that portion stays a supplier-level payment), then each portion becomes a per-purchase payment on the oldest purchase still due (so that purchase's own Paid/Due status moves too), and any remainder stays supplier-level as advance. Returns the first recorded payment's id plus the supplier's new due / advance. Permission-gated like the other payment actions: the login in viewerAuth must hold the suppliers.pay permission (the Admin role always does).",
    request: z.object({
      supplierId: z.number().int().positive(),
      amount: z.number().int().positive().max(1000000000),
      method: paymentMethod.default("cash"),
      note: z.string().trim().max(500).default(""),
      paidAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      image: paymentImage,
      viewerAuth,
    }),
    response: z.object({ id: z.number(), due: z.number(), advance: z.number() }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "suppliers.pay", "Supplier ငွေပေးခွင့်");
      await requirePaymentMethod(ctx, args.method);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.suppliers)
        .where(eq(schema.suppliers.id, args.supplierId))
        .limit(1);
      const s = rows[0];
      if (!s) throw new Error("Supplier မတွေ့ပါ");
      const paidAt = args.paidAt ? new Date(`${args.paidAt}T12:00:00`) : new Date();
      const imageBlobKey = await storePaymentImage(ctx, "supplier", args.image);
      let remaining = args.amount;

      // 1) Opening balance first — its unpaid part is whatever the
      // supplier-level payments so far have not covered.
      const supPaidRows = await db
        .select({
          total: sql<number>`coalesce(sum(${schema.supplierPayments.amount}), 0)`,
        })
        .from(schema.supplierPayments)
        .where(eq(schema.supplierPayments.supplierId, args.supplierId));
      const openingDue = Math.max(
        0,
        s.openingBalance - (supPaidRows[0]?.total ?? 0),
      );
      const openingPortion = Math.min(remaining, openingDue);
      remaining -= openingPortion;

      // 2) Then the oldest purchases still due, oldest first.
      const purs = await db
        .select()
        .from(schema.purchases)
        .where(eq(schema.purchases.supplierId, args.supplierId))
        .orderBy(asc(schema.purchases.id));
      const paidMap = await purchasePaidMap(
        ctx,
        purs.map((p) => p.id),
      );
      const allocations: { purchaseId: number; amount: number }[] = [];
      for (const p of purs) {
        if (remaining <= 0) break;
        const due = p.totalCost - (paidMap.get(p.id) ?? 0);
        if (due <= 0) continue;
        const a = Math.min(remaining, due);
        allocations.push({ purchaseId: p.id, amount: a });
        remaining -= a;
      }

      // 3) Opening portion + any leftover (advance) stay supplier-level,
      // as one supplier payment row.
      const supplierPortion = openingPortion + remaining;
      let firstId: number | null = null;
      if (supplierPortion > 0) {
        const ins = await db
          .insert(schema.supplierPayments)
          .values({
            supplierId: args.supplierId,
            amount: supplierPortion,
            method: args.method,
            note: args.note,
            imageBlobKey,
            paidAt,
          })
          .returning({ id: schema.supplierPayments.id });
        firstId = ins[0]?.id ?? null;
      }
      for (const a of allocations) {
        const referenceNo = await nextPaymentRef(ctx, "purchase");
        const ins = await db
          .insert(schema.purchasePayments)
          .values({
            purchaseId: a.purchaseId,
            amount: a.amount,
            method: args.method,
            note: args.note,
            imageBlobKey,
            referenceNo,
            paidAt,
          })
          .returning({ id: schema.purchasePayments.id });
        if (firstId === null) firstId = ins[0]?.id ?? null;
      }
      if (firstId === null) throw new Error("ငွေပေးချေမှု သိမ်းလို့ မရပါ");
      const money = await supplierMoney(ctx, args.supplierId, s.openingBalance);
      ctx.invalidateQueries();
      return { id: firstId, due: money.due, advance: money.advance };
    },
  }),

  listPermissionSections: defineAction({
    description:
      "Returns the permission checklist definition (sections and keys with Burmese labels) that the role editor renders — the single source of truth for permission keys.",
    request: z.object({}),
    response: z.object({
      sections: z.array(
        z.object({
          section: z.string(),
          label: z.string(),
          keys: z.array(z.object({ key: z.string(), label: z.string() })),
        }),
      ),
    }),
    async handler() {
      return { sections: PERMISSION_SECTIONS };
    },
  }),

  listRoles: defineAction({
    description:
      "Lists staff roles with their permission keys. On first use (empty roles table) seeds the starter roles — Admin (all permissions), Manager (only its 12 operational permissions, incl. just the three stock reports), Cashier, Stock Keeper (no Purchase), Wholesale Staff, Account (sale payments + stationery + expenses + Sell Payment/Expense reports only, 11 permissions — no selling, no purchase view/payment, no cost/profit). A database seeded before Account existed gets that role inserted once on the first call after deploy (one-time flag, so later Roles-editor edits/deletes stick). Permission-gated (Pyae, 2026-12-09 — user/role management is Admin-only in practice): the login in viewerAuth must hold roles.view, which only the Admin role carries by default; setup mode (no users yet) is open so the first Admin can be created.",
    request: z.object({ viewerAuth }),
    response: z.object({ roles: z.array(roleOut) }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "roles.view", "Role ကြည့်ခွင့်");
      await ensureSeedRoles(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.roles).orderBy(asc(schema.roles.id));
      const counts = await db
        .select({
          roleId: schema.staffUsers.roleId,
          c: sql<number>`count(*)`,
        })
        .from(schema.staffUsers)
        .groupBy(schema.staffUsers.roleId);
      const countByRole = new Map<number, number>();
      for (const r of counts) if (r.roleId) countByRole.set(r.roleId, r.c);
      return {
        roles: rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          // Admin always holds every key (incl. keys added after the
          // role was seeded, e.g. reports.voucher_edit_history) —
          // report it that way so the Roles editor shows them ticked.
          permissions:
            r.name === BUILTIN_ADMIN_NAME
              ? [...ALL_PERMISSION_KEYS]
              : parsePermissions(r.permissions),
          userCount: countByRole.get(r.id) ?? 0,
          isBuiltinAdmin: r.name === BUILTIN_ADMIN_NAME,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  saveRole: defineAction({
    description:
      "Creates a role or updates an existing one (name, description and the permission-key checklist). Role names must be unique; unknown permission keys are rejected (the retired sell.void key is silently dropped). Permission-gated: roles.add to create, roles.edit to update — only the Admin role carries them by default.",
    request: z.object({
      id: z.number().int().positive().optional(),
      name: z.string().trim().min(1).max(100),
      description: z.string().trim().max(500).default(""),
      permissions: z.array(z.string().max(60)).max(200).default([]),
      viewerAuth,
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        args.id ? "roles.edit" : "roles.add",
        args.id ? "Role ပြင်ခွင့်" : "Role ထည့်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      await ensureSeedRoles(ctx);
      const perms = [...new Set(args.permissions)].filter((k) => k !== "sell.void");
      for (const p of perms)
        if (!ALL_PERMISSION_KEYS.has(p)) throw new Error(`Permission မရှိပါ: ${p}`);
      const dup = await db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.name, args.name))
        .limit(1);
      if (dup[0] && dup[0].id !== args.id)
        throw new Error("ဒီ role နာမည် ရှိပြီးသားပါ — တခြားနာမည် ရွေးပါ");
      if (args.id) {
        const existing = await db
          .select()
          .from(schema.roles)
          .where(eq(schema.roles.id, args.id))
          .limit(1);
        if (!existing[0]) throw new Error("Role မတွေ့ပါ");
        if (existing[0].name === BUILTIN_ADMIN_NAME && args.name !== BUILTIN_ADMIN_NAME)
          throw new Error("Admin role နာမည် ပြောင်းလို့ မရပါ");
        await db
          .update(schema.roles)
          .set({
            name: args.name,
            description: args.description,
            permissions: JSON.stringify(perms),
            updatedAt: new Date(),
          })
          .where(eq(schema.roles.id, args.id));
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const ins = await db
        .insert(schema.roles)
        .values({
          name: args.name,
          description: args.description,
          permissions: JSON.stringify(perms),
        })
        .returning({ id: schema.roles.id });
      const id = ins[0]?.id;
      if (!id) throw new Error("Role သိမ်းလို့ မရပါ");
      ctx.invalidateQueries();
      return { id };
    },
  }),

  deleteRole: defineAction({
    description:
      "Deletes a role. Refused for the built-in Admin role and for any role that still has staff users assigned — reassign those users first. Permission-gated: roles.delete (Admin role only by default).",
    request: z.object({ id: z.number().int().positive(), viewerAuth }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<z.infer<typeof voidResponse>> {
      await requirePermission(ctx, args.viewerAuth, "roles.delete", "Role ဖျက်ခွင့်");
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.id, args.id))
        .limit(1);
      const role = rows[0];
      if (!role) throw new Error("Role မတွေ့ပါ");
      if (role.name === BUILTIN_ADMIN_NAME)
        throw new Error("Admin role ကို ဖျက်လို့ မရပါ");
      const assigned = await db
        .select({ c: sql<number>`count(*)` })
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.roleId, args.id));
      if ((assigned[0]?.c ?? 0) > 0)
        throw new Error(
          `ဒီ role သုံးနေတဲ့ user ${assigned[0]?.c} ယောက် ရှိသေးတယ် — အရင် role ပြောင်းပေးပြီးမှ ဖျက်ပါ`,
        );
      await db.delete(schema.roles).where(eq(schema.roles.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  listUsers: defineAction({
    description:
      "Lists staff users (name, phone login ID, optional email, role, access locations, primary location, login/active flags, whether a password/PIN is set, salary and payment details). Password and PIN hashes are never returned. Permission-gated (Pyae, 2026-12-09 — user management is Admin-only in practice): users.view, which only the Admin role carries by default; setup mode (no users yet) is open.",
    request: z.object({ viewerAuth }),
    response: z.object({ users: z.array(staffUserOut) }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "users.view", "User ကြည့်ခွင့်");
      await ensureSeedRoles(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.staffUsers)
        .orderBy(asc(schema.staffUsers.name));
      const roleRows = await db.select().from(schema.roles);
      const roleName = new Map(roleRows.map((r) => [r.id, r.name]));
      return {
        users: rows.map((u) => ({
          id: u.id,
          name: u.name,
          phone: u.phone,
          email: u.email,
          roleId: u.roleId,
          roleName: u.roleId ? (roleName.get(u.roleId) ?? "") : "",
          accessLocations: parseLocations(u.accessLocations),
          primaryLocation: u.primaryLocation,
          allowLogin: u.allowLogin,
          isActive: u.isActive,
          hasPassword: u.passwordHash !== null && u.passwordHash !== "",
          hasPin: u.pinHash !== null && u.pinHash !== "",
          basicSalary: u.basicSalary,
          joinDate: u.joinDate,
          bankName: u.bankName,
          bankAccountName: u.bankAccountName,
          bankAccountNumber: u.bankAccountNumber,
          kbzpayPhone: u.kbzpayPhone,
          cbpayPhone: u.cbpayPhone,
          ayapayPhone: u.ayapayPhone,
          createdAt: u.createdAt.toISOString(),
          updatedAt: u.updatedAt.toISOString(),
        })),
      };
    },
  }),

  saveUser: defineAction({
    description:
      "Creates a staff user or updates an existing one. Phone is the unique login ID; email is optional. Password and PIN are optional when editing (blank keeps the existing one); a PIN must be exactly 4 digits. Password and PIN are stored only as PBKDF2-SHA256 salted hashes. No sales section (max discount / commission) — deferred by request. Permission-gated: users.add to create, users.edit to update — only the Admin role carries them by default; setup mode (no users yet) is open for the first Admin.",
    request: z.object({
      id: z.number().int().positive().optional(),
      name: z.string().trim().min(1).max(200),
      phone: z.string().trim().min(3).max(30),
      email: z.string().trim().max(200).optional(),
      password: z.string().min(4).max(100).optional(),
      pin: z
        .string()
        .regex(/^\d{4}$/, "PIN က ဂဏန်း 4 လုံး အတိအကျ ဖြစ်ရပါမယ်")
        .optional(),
      roleId: z.number().int().positive(),
      accessLocations: z.array(stockLocation).max(50).default([]),
      primaryLocation: stockLocation.default("retail"),
      allowLogin: z.boolean().default(true),
      isActive: z.boolean().default(true),
      basicSalary: z.number().int().min(0).max(1000000000).nullable().optional(),
      joinDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
      bankName: z.string().trim().max(100).default(""),
      bankAccountName: z.string().trim().max(200).default(""),
      bankAccountNumber: z.string().trim().max(60).default(""),
      kbzpayPhone: z.string().trim().max(30).default(""),
      cbpayPhone: z.string().trim().max(30).default(""),
      ayapayPhone: z.string().trim().max(30).default(""),
      viewerAuth,
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      await requirePermission(
        ctx,
        args.viewerAuth,
        args.id ? "users.edit" : "users.add",
        args.id ? "User ပြင်ခွင့်" : "User ထည့်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      await ensureSeedRoles(ctx);
      const role = await db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.id, args.roleId))
        .limit(1);
      if (!role[0]) throw new Error("Role မတွေ့ပါ — role အရင် ရွေးပါ");
      // Access / primary locations must be registered locations.
      const knownCodes = new Set((await ensureLocations(ctx)).map((l) => l.code));
      for (const code of [...args.accessLocations, args.primaryLocation])
        if (!knownCodes.has(code))
          throw new Error(`နေရာ "${code}" မရှိပါ — Settings → Business Locations မှာ အရင် ထည့်ပါ`);
      const dup = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.phone, args.phone))
        .limit(1);
      if (dup[0] && dup[0].id !== args.id)
        throw new Error("ဒီဖုန်းနံပါတ်နဲ့ user ရှိပြီးသားပါ — ဖုန်းက login ID မို့ ထပ်လို့ မရပါ");
      const email =
        args.email && args.email.trim() !== "" ? args.email.trim() : null;
      const base = {
        name: args.name,
        phone: args.phone,
        email,
        roleId: args.roleId,
        accessLocations: JSON.stringify([...new Set(args.accessLocations)]),
        primaryLocation: args.primaryLocation,
        allowLogin: args.allowLogin,
        isActive: args.isActive,
        basicSalary: args.basicSalary ?? null,
        joinDate: args.joinDate ?? null,
        bankName: args.bankName,
        bankAccountName: args.bankAccountName,
        bankAccountNumber: args.bankAccountNumber,
        kbzpayPhone: args.kbzpayPhone,
        cbpayPhone: args.cbpayPhone,
        ayapayPhone: args.ayapayPhone,
        updatedAt: new Date(),
      };
      if (args.id) {
        const existing = await db
          .select()
          .from(schema.staffUsers)
          .where(eq(schema.staffUsers.id, args.id))
          .limit(1);
        if (!existing[0]) throw new Error("User မတွေ့ပါ");
        const patch: Partial<typeof base> & {
          passwordHash?: string;
          pinHash?: string;
        } = { ...base };
        if (args.password) patch.passwordHash = await hashSecret(args.password);
        if (args.pin) patch.pinHash = await hashSecret(args.pin);
        await db
          .update(schema.staffUsers)
          .set(patch)
          .where(eq(schema.staffUsers.id, args.id));
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const ins = await db
        .insert(schema.staffUsers)
        .values({
          ...base,
          passwordHash: args.password ? await hashSecret(args.password) : null,
          pinHash: args.pin ? await hashSecret(args.pin) : null,
        })
        .returning({ id: schema.staffUsers.id });
      const id = ins[0]?.id;
      if (!id) throw new Error("User သိမ်းလို့ မရပါ");
      ctx.invalidateQueries();
      return { id };
    },
  }),

  setUserActive: defineAction({
    description:
      "Activates or deactivates a staff user. Deactivating also blocks login and PIN entry; the record (and its salary/payment details) is kept. Permission-gated: users.delete (Admin role only by default).",
    request: z.object({
      id: z.number().int().positive(),
      isActive: z.boolean(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<z.infer<typeof voidResponse>> {
      await requirePermission(ctx, args.viewerAuth, "users.delete", "User ပိတ်ခွင့်");
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, args.id))
        .limit(1);
      if (!rows[0]) throw new Error("User မတွေ့ပါ");
      await db
        .update(schema.staffUsers)
        .set({ isActive: args.isActive, updatedAt: new Date() })
        .where(eq(schema.staffUsers.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteUser: defineAction({
    description:
      "Removes a staff user by deactivating them (soft delete): isActive off and login blocked, record kept so history and salary records stay intact. Permission-gated: users.delete (Admin role only by default).",
    request: z.object({ id: z.number().int().positive(), viewerAuth }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<z.infer<typeof voidResponse>> {
      await requirePermission(ctx, args.viewerAuth, "users.delete", "User ဖျက်/ပိတ်ခွင့်");
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, args.id))
        .limit(1);
      if (!rows[0]) throw new Error("User မတွေ့ပါ");
      await db
        .update(schema.staffUsers)
        .set({ isActive: false, allowLogin: false, updatedAt: new Date() })
        .where(eq(schema.staffUsers.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  verifyPin: defineAction({
    description:
      "The POS login check (PIN form): verifies a staff user's 4-digit PIN by phone number and returns the user summary plus their role's permissions (never any hash). The client keeps the returned user + the entered credentials as its login session and sends the credentials as viewerAuth on later calls, where the server re-verifies them; the Users screen's test panel uses the same check.",
    request: z.object({
      phone: z.string().trim().min(3).max(30),
      pin: z.string().regex(/^\d{4}$/, "PIN က ဂဏန်း 4 လုံး အတိအကျ ဖြစ်ရပါမယ်"),
    }),
    response: authResult,
    async handler(ctx, args): Promise<z.infer<typeof authResult>> {
      const db = ctx.db<typeof schema>();
      const fail = (message: string): z.infer<typeof authResult> => ({
        ok: false,
        message,
        user: null,
      });
      const rows = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.phone, args.phone))
        .limit(1);
      const u = rows[0];
      if (!u) return fail("ဒီဖုန်းနံပါတ်နဲ့ user မရှိပါ");
      if (!u.isActive) return fail("ဒီ user ကို ပိတ်ထားပါတယ် — Admin ကို ပြောပါ");
      if (!u.allowLogin) return fail("ဒီ user က login ဝင်ခွင့် မရှိပါ");
      if (!u.pinHash) return fail("ဒီ user အတွက် PIN မသတ်မှတ်ရသေးပါ");
      const okPin = await verifySecret(args.pin, u.pinHash);
      if (!okPin) return fail("PIN မှားနေပါတယ် — ပြန်စစ်ပြီး ထပ်ရိုက်ပါ");
      // One-time Admin-only role trim runs before permissions are
      // handed to the client, so a trimmed Manager/Stock Keeper
      // login immediately loses its Purchase/Settings controls.
      await ensureSeedRoles(ctx);
      const role = u.roleId
        ? (await db.select().from(schema.roles).where(eq(schema.roles.id, u.roleId)).limit(1))[0]
        : undefined;
      return {
        ok: true,
        message: "PIN မှန်ပါတယ်",
        user: {
          id: u.id,
          name: u.name,
          phone: u.phone,
          roleId: u.roleId,
          roleName: role?.name ?? "",
          // The built-in Admin role effectively holds EVERY permission
          // key, including keys added after the role was seeded.
          permissions: role
            ? role.name === BUILTIN_ADMIN_NAME
              ? [...ALL_PERMISSION_KEYS]
              : parsePermissions(role.permissions)
            : [],
          accessLocations: parseLocations(u.accessLocations),
          primaryLocation: u.primaryLocation,
        },
      };
    },
  }),

  verifyLogin: defineAction({
    description:
      "The POS login check (password form): verifies a staff user's password by phone number and returns the user summary plus their role's permissions (never any hash). The client keeps the returned user + the entered credentials as its login session and sends the credentials as viewerAuth on later calls, where the server re-verifies them.",
    request: z.object({
      phone: z.string().trim().min(3).max(30),
      password: z.string().min(1).max(100),
    }),
    response: authResult,
    async handler(ctx, args): Promise<z.infer<typeof authResult>> {
      const db = ctx.db<typeof schema>();
      const fail = (message: string): z.infer<typeof authResult> => ({
        ok: false,
        message,
        user: null,
      });
      const rows = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.phone, args.phone))
        .limit(1);
      const u = rows[0];
      if (!u) return fail("ဒီဖုန်းနံပါတ်နဲ့ user မရှိပါ");
      if (!u.isActive) return fail("ဒီ user ကို ပိတ်ထားပါတယ် — Admin ကို ပြောပါ");
      if (!u.allowLogin) return fail("ဒီ user က login ဝင်ခွင့် မရှိပါ");
      if (!u.passwordHash) return fail("ဒီ user အတွက် password မသတ်မှတ်ရသေးပါ");
      const okPw = await verifySecret(args.password, u.passwordHash);
      if (!okPw) return fail("Password မှားနေပါတယ် — ပြန်စစ်ပြီး ထပ်ရိုက်ပါ");
      await ensureSeedRoles(ctx);
      const role = u.roleId
        ? (await db.select().from(schema.roles).where(eq(schema.roles.id, u.roleId)).limit(1))[0]
        : undefined;
      return {
        ok: true,
        message: "Login မှန်ပါတယ်",
        user: {
          id: u.id,
          name: u.name,
          phone: u.phone,
          roleId: u.roleId,
          roleName: role?.name ?? "",
          permissions: role
            ? role.name === BUILTIN_ADMIN_NAME
              ? [...ALL_PERMISSION_KEYS]
              : parsePermissions(role.permissions)
            : [],
          accessLocations: parseLocations(u.accessLocations),
          primaryLocation: u.primaryLocation,
        },
      };
    },
  }),

  // ---------- stationery control actions (Pyae, 2026-12-02) ----------

  listStationeryItems: defineAction({
    description:
      "The Stationery section's item list: every stationery item (own tables — never selling products) with its live stock in the dedicated Stationery store, reorder level, low-stock flag (stock ≤ reorder level), track mode (issue = record every issue-out; count = monthly-count consumable), category, the item's editable purchase price (ဝယ်ဈေး) and its attached voucher photo URL when one is set. Opening the section seeds the 69-item starter catalog from Pyae's list ONCE when the table is empty (SKUs STN-0001..STN-0069 with their opening stock). Batch costs / stock values are Admin-view only (null for staff logins); also returns which stationery writes this login may do (issue / purchase / adjust / manage permission keys).",
    request: z.object({ viewerAuth }),
    response: z.object({
      canViewCost: z.boolean(),
      canIssue: z.boolean(),
      canPurchase: z.boolean(),
      canAdjust: z.boolean(),
      canManage: z.boolean(),
      lowStockCount: z.number(),
      totalStockValue: z.number().nullable(),
      categories: z.array(z.string()),
      items: z.array(stationeryItemOut),
    }),
    async handler(ctx, args) {
      await ensureStationerySeed(ctx);
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const rows = await db
        .select()
        .from(schema.stationeryItems)
        .orderBy(asc(schema.stationeryItems.sku));
      const stockMap = await stationeryStockMap(ctx);
      let lowStockCount = 0;
      let totalStockValue = 0;
      const items = await Promise.all(
        rows.map(async (it) => {
          const s = stockMap.get(it.id) ?? { stock: 0, lastCost: 0, stockValue: 0 };
          const lowStock = s.stock <= it.reorderLevel;
          if (lowStock && it.active) lowStockCount += 1;
          totalStockValue += s.stockValue;
          return {
            id: it.id,
            sku: it.sku,
            name: it.name,
            category: it.category,
            unit: it.unit,
            reorderLevel: it.reorderLevel,
            trackMode: it.trackMode,
            active: it.active,
            stock: s.stock,
            lowStock,
            lastCost: canViewCost ? s.lastCost : null,
            stockValue: canViewCost ? s.stockValue : null,
            purchasePrice: it.purchasePrice,
            imageUrl: it.imageBlobKey ? await ctx.blobs.getUrl(it.imageBlobKey) : null,
          };
        }),
      );
      return {
        canViewCost,
        canIssue: await viewerHasPermission(ctx, args.viewerAuth, "stationery.issue"),
        canPurchase: await viewerHasPermission(ctx, args.viewerAuth, "stationery.purchase"),
        canAdjust: await viewerHasPermission(ctx, args.viewerAuth, "stationery.adjust"),
        canManage: await viewerHasPermission(ctx, args.viewerAuth, "stationery.manage"),
        lowStockCount,
        totalStockValue: canViewCost ? totalStockValue : null,
        categories: [...schema.STATIONERY_CATEGORIES],
        items,
      };
    },
  }),

  saveStationeryItem: defineAction({
    description:
      "Adds a new stationery item (SKU auto-generated as the next STN-#### number) or edits an existing one (name / category / unit / reorder level / track mode / active / purchase price ဝယ်ဈေး). The purchase price is editable per item (Pyae, 2026-12-02 — the 69 opening items start at 0 because his list had no prices); saving a price also writes it onto the item's opening batches (purchase_id NULL) so issue-outs out of opening stock post their Expense at that price. Omitting purchasePrice on an edit keeps the stored price; batches bought later keep their own per-purchase cost. The voucher photo is set separately via setStationeryItemImage. Permission-gated: stationery.manage. Stationery items live only in the stationery tables — they can never be sold, so there is no selling price here.",
    request: z.object({
      id: z.number().int().positive().optional(),
      name: z.string().trim().min(1).max(200),
      category: z.string().trim().min(1).max(60),
      unit: z.string().trim().min(1).max(20).default("Pcs"),
      reorderLevel: z.number().int().min(0).max(100000),
      trackMode: z.enum(["issue", "count"]),
      purchasePrice: z.number().int().min(0).max(100000000).optional(),
      active: z.boolean().default(true),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), itemId: z.number(), sku: z.string() }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; itemId: number; sku: string }> {
      await requirePermission(ctx, args.viewerAuth, "stationery.manage", "Stationery ပစ္စည်း ထည့်/ပြင်ခွင့်");
      const db = ctx.db<typeof schema>();
      if (args.id !== undefined) {
        const [row] = await db
          .select()
          .from(schema.stationeryItems)
          .where(eq(schema.stationeryItems.id, args.id))
          .limit(1);
        if (!row) throw new Error("Stationery ပစ္စည်း မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        const purchasePrice = args.purchasePrice ?? row.purchasePrice;
        await db
          .update(schema.stationeryItems)
          .set({
            name: args.name,
            category: args.category,
            unit: args.unit,
            reorderLevel: args.reorderLevel,
            trackMode: args.trackMode,
            purchasePrice,
            active: args.active,
          })
          .where(eq(schema.stationeryItems.id, args.id));
        // A (re)set purchase price values the item's opening stock:
        // opening batches (no purchase behind them) take the price so
        // issue-outs out of them post Expense at it. Purchased batches
        // keep the cost they were actually bought at.
        if (args.purchasePrice !== undefined && args.purchasePrice !== row.purchasePrice) {
          await db
            .update(schema.stationeryBatches)
            .set({ costPrice: args.purchasePrice })
            .where(
              and(
                eq(schema.stationeryBatches.itemId, args.id),
                isNull(schema.stationeryBatches.purchaseId),
              ),
            );
        }
        ctx.invalidateQueries();
        return { ok: true as const, itemId: row.id, sku: row.sku };
      }
      const all = await db.select({ sku: schema.stationeryItems.sku }).from(schema.stationeryItems);
      let maxN = 0;
      for (const r of all) {
        const m = /^STN-(\d+)$/.exec(r.sku);
        if (m) maxN = Math.max(maxN, Number(m[1]));
      }
      const sku = `STN-${String(maxN + 1).padStart(4, "0")}`;
      const [row] = await db
        .insert(schema.stationeryItems)
        .values({
          sku,
          name: args.name,
          category: args.category,
          unit: args.unit,
          reorderLevel: args.reorderLevel,
          trackMode: args.trackMode,
          purchasePrice: args.purchasePrice ?? 0,
          active: args.active,
        })
        .returning({ id: schema.stationeryItems.id });
      if (!row) throw new Error("Stationery ပစ္စည်း သိမ်းလို့ မရပါ — ပြန်ကြိုးစားပါ");
      ctx.invalidateQueries();
      return { ok: true as const, itemId: row.id, sku };
    },
  }),

  setStationeryItemImage: defineAction({
    description:
      "Sets or clears the voucher / receipt photo attached to one stationery item (Pyae, 2026-12-02). The client sends the picked photo as base64 (JPEG/PNG only — snapped with the camera or picked from the gallery); the bytes are stored as an owned blob and only its key is kept on the item row. Passing no image clears the photo. The photo shows on the item detail in the Stationery item list. Permission-gated: stationery.manage.",
    request: z.object({
      itemId: z.number().int().positive(),
      image: z
        .object({ dataBase64: z.string().min(1).max(14000000), mimeType: z.string() })
        .optional(),
      viewerAuth,
    }),
    response: z.object({ imageUrl: z.string().nullable() }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "stationery.manage", "Stationery ပစ္စည်း ပုံ ထည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.stationeryItems)
        .where(eq(schema.stationeryItems.id, args.itemId))
        .limit(1);
      if (!row) throw new Error("Stationery ပစ္စည်း မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      if (!args.image) {
        await db
          .update(schema.stationeryItems)
          .set({ imageBlobKey: null })
          .where(eq(schema.stationeryItems.id, args.itemId));
        ctx.invalidateQueries();
        return { imageUrl: null };
      }
      if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png")
        throw new Error("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
      const binary = atob(args.image.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const ext = args.image.mimeType === "image/png" ? "png" : "jpg";
      const key = `stationery-images/${args.itemId}-${Date.now()}.${ext}`;
      await ctx.blobs.put(key, bytes, { contentType: args.image.mimeType });
      await db
        .update(schema.stationeryItems)
        .set({ imageBlobKey: key })
        .where(eq(schema.stationeryItems.id, args.itemId));
      ctx.invalidateQueries();
      return { imageUrl: await ctx.blobs.getUrl(key) };
    },
  }),

  createStationeryPurchase: defineAction({
    description:
      "Records a stationery purchase (stock-in for the Stationery store): supplier free text, note, and lines of item / qty / unit cost. Each line becomes a stationery batch with its own cost, so later issues value at the real batch cost (FIFO). A stationery purchase is ONLY stock — it never creates a supplier due, never touches product COGS, and is not an expense (the expense happens when an item is issued out). The purchase voucher / receipt photos (up to three) attach afterwards via setStationeryPurchaseImage, exactly like the main Purchase invoice photos. Permission-gated: stationery.purchase.",
    request: z.object({
      supplier: z.string().trim().max(200).default(""),
      note: z.string().trim().max(500).default(""),
      items: z
        .array(
          z.object({
            itemId: z.number().int().positive(),
            qty: z.number().int().min(1).max(1000000),
            costPrice: z.number().int().min(0).max(100000000),
          }),
        )
        .min(1)
        .max(100),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      purchaseId: z.number(),
      totalCost: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; purchaseId: number; totalCost: number }> {
      await requirePermission(ctx, args.viewerAuth, "stationery.purchase", "Stationery ဝယ်သွင်းခွင့်");
      const db = ctx.db<typeof schema>();
      const itemRows = await db.select().from(schema.stationeryItems);
      const byId = new Map(itemRows.map((r) => [r.id, r]));
      for (const line of args.items) {
        const it = byId.get(line.itemId);
        if (!it) throw new Error("Stationery ပစ္စည်း တစ်ခုခု မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        if (!it.active) throw new Error(`${it.name} ကို ပိတ်ထားပါတယ် — အရင် ပြန်ဖွင့်ပါ`);
      }
      const totalCost = args.items.reduce((s, l) => s + l.qty * l.costPrice, 0);
      const [header] = await db
        .insert(schema.stationeryPurchases)
        .values({
          supplier: args.supplier,
          note: args.note,
          totalCost,
          createdBy: await verifiedLoginName(ctx, args.viewerAuth),
        })
        .returning({ id: schema.stationeryPurchases.id });
      if (!header) throw new Error("Stationery purchase သိမ်းလို့ မရပါ — ပြန်ကြိုးစားပါ");
      for (const line of args.items) {
        const [batch] = await db
          .insert(schema.stationeryBatches)
          .values({
            itemId: line.itemId,
            purchaseId: header.id,
            qtyIn: line.qty,
            qtyRemaining: line.qty,
            costPrice: line.costPrice,
          })
          .returning({ id: schema.stationeryBatches.id });
        if (!batch) throw new Error("Stationery batch သိမ်းလို့ မရပါ — ပြန်ကြိုးစားပါ");
        await db.insert(schema.stationeryPurchaseItems).values({
          purchaseId: header.id,
          itemId: line.itemId,
          batchId: batch.id,
          qty: line.qty,
          costPrice: line.costPrice,
        });
      }
      ctx.invalidateQueries();
      return { ok: true as const, purchaseId: header.id, totalCost };
    },
  }),

  setStationeryPurchaseImage: defineAction({
    description:
      "Attaches or removes ONE of a stationery purchase's voucher / receipt photos — up to THREE photos per purchase (Pyae, 2026-12-10: a receipt is sometimes 2–3 pages; exactly the main Purchase invoice-photo pattern). The client sends the picked photo as base64 (JPEG/PNG only — snapped with the rear camera or picked from the gallery); the bytes are stored as an owned blob and only its key is kept on the stationery purchase row. With no slot, a sent photo goes into the first empty slot (it never replaces an attached photo; a fourth is refused) and passing no image clears ALL photos. With slot (1–3), the sent photo replaces that exact slot and passing no image clears only that slot — how the UI removes one photo of three. Permission-gated: stationery.purchase (the same gate as Add Purchase — no new permission).",
    request: z.object({
      purchaseId: z.number().int().positive(),
      slot: z.number().int().min(1).max(3).optional(),
      image: z
        .object({ dataBase64: z.string().min(1).max(14000000), mimeType: z.string() })
        .optional(),
      viewerAuth,
    }),
    response: z.object({
      imageUrl: z.string().nullable(),
      imageUrls: z.array(z.string().nullable()),
    }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "stationery.purchase", "Stationery အဝယ် ဘောင်ချာ ပုံ ထည့်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.stationeryPurchases)
        .where(eq(schema.stationeryPurchases.id, args.purchaseId))
        .limit(1);
      if (!row) throw new Error("Stationery အဝယ် မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      const keys = purchaseImageKeys(row);
      // Which slot this call writes: the named slot, else (attaching)
      // the first empty one — a new pick never replaces a kept photo.
      let slotIdx: number | null = null;
      if (args.slot !== undefined) {
        slotIdx = args.slot - 1;
      } else if (args.image) {
        slotIdx = keys.findIndex((k) => k === null);
        if (slotIdx === -1)
          throw new Error(
            "ဘောင်ချာ ပုံ ၃ ပုံအထိပဲ တွဲလို့ရပါတယ် — အသစ် ထည့်ချင်ရင် ရှိပြီးသား ပုံတစ်ပုံ အရင် ဖယ်ပါ",
          );
      }
      if (!args.image) {
        // No image: clear the named slot, or every slot when unnamed.
        if (slotIdx === null) keys.fill(null);
        else keys[slotIdx] = null;
      } else {
        if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png")
          throw new Error("ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်");
        const binary = atob(args.image.dataBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const ext = args.image.mimeType === "image/png" ? "png" : "jpg";
        const key = `stationery-purchase-images/${args.purchaseId}-${Date.now()}.${ext}`;
        await ctx.blobs.put(key, bytes, { contentType: args.image.mimeType });
        // slotIdx is set whenever an image is sent (named or first empty).
        if (slotIdx !== null) keys[slotIdx] = key;
      }
      await db
        .update(schema.stationeryPurchases)
        .set({
          imageBlobKey: keys[0] ?? null,
          imageBlobKey2: keys[1] ?? null,
          imageBlobKey3: keys[2] ?? null,
        })
        .where(eq(schema.stationeryPurchases.id, args.purchaseId));
      ctx.invalidateQueries();
      const imageUrls = await purchaseImageUrls(ctx, {
        imageBlobKey: keys[0] ?? null,
        imageBlobKey2: keys[1] ?? null,
        imageBlobKey3: keys[2] ?? null,
      });
      return {
        imageUrl: imageUrls.find((u) => u !== null) ?? null,
        imageUrls,
      };
    },
  }),

  listStationeryPurchases: defineAction({
    description:
      "Lists stationery purchases (stock-ins to the Stationery store), newest first, with their lines (item name / SKU, qty, unit cost). Unit costs and totals are Admin-view only (null for staff logins), matching how selling purchase costs are gated. Each purchase also resolves its voucher / receipt photos (up to three — a receipt is sometimes 2–3 pages): imageUrls carries the three slots in order (null for an empty slot) and imageUrl is the first attached photo (null when none).",
    request: z.object({
      limit: z.number().int().positive().max(500).default(50),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      purchases: z.array(
        z.object({
          id: z.number(),
          supplier: z.string(),
          note: z.string(),
          createdBy: z.string(),
          createdAt: z.string(),
          totalCost: z.number().nullable(),
          totalQty: z.number(),
          imageUrl: z.string().nullable(),
          imageUrls: z.array(z.string().nullable()),
          items: z.array(
            z.object({
              itemId: z.number(),
              sku: z.string(),
              name: z.string(),
              qty: z.number(),
              costPrice: z.number().nullable(),
            }),
          ),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const rows = await db
        .select()
        .from(schema.stationeryPurchases)
        .orderBy(desc(schema.stationeryPurchases.id))
        .limit(args.limit);
      const itemRows = await db.select().from(schema.stationeryItems);
      const byId = new Map(itemRows.map((r) => [r.id, r]));
      const out = [];
      for (const p of rows) {
        const lines = await db
          .select()
          .from(schema.stationeryPurchaseItems)
          .where(eq(schema.stationeryPurchaseItems.purchaseId, p.id));
        const imageUrls = await purchaseImageUrls(ctx, p);
        out.push({
          id: p.id,
          supplier: p.supplier,
          note: p.note,
          createdBy: p.createdBy,
          createdAt: p.createdAt.toISOString(),
          totalCost: canViewCost ? p.totalCost : null,
          totalQty: lines.reduce((s, l) => s + l.qty, 0),
          imageUrl: imageUrls.find((u) => u !== null) ?? null,
          imageUrls,
          items: lines.map((l) => ({
            itemId: l.itemId,
            sku: byId.get(l.itemId)?.sku ?? "",
            name: byId.get(l.itemId)?.name ?? "(ဖျက်ပြီး)",
            qty: l.qty,
            costPrice: canViewCost ? l.costPrice : null,
          })),
        });
      }
      return { canViewCost, purchases: out };
    },
  }),

  issueStationeryItem: defineAction({
    description:
      "Issues stationery out to a person (the Issue flow for countable / valuable items): item, qty, WHO took it (required), purpose (optional). Stock deducts FIFO from the item's stationery batches and the batch cost consumed posts to Expense in the same write — a Stationery-category expense row dated `today`, noting the item, qty and who took it (an issue whose batches carry no recorded cost — opening stock — posts NO expense row and says so in the result). Refused when the Stationery store holds less than the qty. Permission-gated: stationery.issue.",
    request: z.object({
      itemId: z.number().int().positive(),
      qty: z.number().int().min(1).max(1000000),
      takenBy: z.string().trim().min(1).max(100),
      purpose: z.string().trim().max(300).default(""),
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      issueId: z.number(),
      referenceNo: z.string(),
      costTotal: z.number(),
      expensePosted: z.boolean(),
      remainingStock: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: true;
      issueId: number;
      referenceNo: string;
      costTotal: number;
      expensePosted: boolean;
      remainingStock: number;
    }> {
      await requirePermission(ctx, args.viewerAuth, "stationery.issue", "Stationery ထုတ်ပေးခွင့်");
      const db = ctx.db<typeof schema>();
      const [item] = await db
        .select()
        .from(schema.stationeryItems)
        .where(eq(schema.stationeryItems.id, args.itemId))
        .limit(1);
      if (!item) throw new Error("Stationery ပစ္စည်း မတွေ့ပါ — ပြန်စစ်ပေးပါ");
      if (!item.active) throw new Error(`${item.name} ကို ပိတ်ထားပါတယ် — ထုတ်ပေးလို့ မရပါ`);
      const batches = await db
        .select()
        .from(schema.stationeryBatches)
        .where(
          and(
            eq(schema.stationeryBatches.itemId, item.id),
            sql`${schema.stationeryBatches.qtyRemaining} > 0`,
          ),
        )
        .orderBy(asc(schema.stationeryBatches.receivedAt), asc(schema.stationeryBatches.id));
      const available = batches.reduce((s, b) => s + b.qtyRemaining, 0);
      if (available < args.qty)
        throw new Error(
          `${item.name} — Stationery stock ${available} ခုပဲ ကျန်ပါတယ်၊ ${args.qty} ခု ထုတ်ပေးလို့ မရပါ`,
        );
      // FIFO plan: oldest batch first.
      type Take = { batchId: number; qty: number; costPrice: number };
      const takes: Take[] = [];
      let need = args.qty;
      let costTotal = 0;
      for (const b of batches) {
        if (need <= 0) break;
        const take = Math.min(need, b.qtyRemaining);
        takes.push({ batchId: b.id, qty: take, costPrice: b.costPrice });
        costTotal += take * b.costPrice;
        need -= take;
      }

      // Post the expense FIRST (the issue header links to it). A
      // zero-cost issue (opening stock, no recorded purchase price)
      // writes no expense row — there is no cost to book yet.
      let expenseId: number | null = null;
      if (costTotal > 0) {
        await ensureExpenseCategories(ctx);
        const [exp] = await db
          .insert(schema.expenses)
          .values({
            category: "Stationery",
            amount: costTotal,
            method: "cash",
            note: `Stationery ထုတ်ပေး — ${item.name} (${item.sku}) × ${args.qty} → ${args.takenBy}${args.purpose ? ` · ${args.purpose}` : ""}`,
            expenseDate: args.today,
          })
          .returning({ id: schema.expenses.id });
        expenseId = exp?.id ?? null;
      }

      const now = new Date();
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayEnd = new Date(dayStart.getTime() + 86400000);
      const todays = await db
        .select({ id: schema.stationeryIssues.id })
        .from(schema.stationeryIssues)
        .where(
          and(
            gte(schema.stationeryIssues.createdAt, dayStart),
            lt(schema.stationeryIssues.createdAt, dayEnd),
          ),
        );
      const referenceNo = stationeryIssueRefFor(now, todays.length + 1);
      const [header] = await db
        .insert(schema.stationeryIssues)
        .values({
          referenceNo,
          itemId: item.id,
          qty: args.qty,
          costTotal,
          takenBy: args.takenBy,
          purpose: args.purpose,
          expenseId,
          createdBy: await verifiedLoginName(ctx, args.viewerAuth),
          createdAt: now,
        })
        .returning({ id: schema.stationeryIssues.id });
      if (!header) throw new Error("Issue သိမ်းလို့ မရပါ — ပြန်ကြိုးစားပါ");

      const statements: BatchItem<"pg">[] = [];
      for (const t of takes) {
        statements.push(
          db.insert(schema.stationeryIssueBatches).values({
            issueId: header.id,
            batchId: t.batchId,
            qty: t.qty,
            costPrice: t.costPrice,
          }),
        );
        statements.push(
          db
            .update(schema.stationeryBatches)
            .set({
              qtyRemaining: sql`${schema.stationeryBatches.qtyRemaining} - ${t.qty}`,
            })
            .where(eq(schema.stationeryBatches.id, t.batchId)),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        ok: true as const,
        issueId: header.id,
        referenceNo,
        costTotal,
        expensePosted: expenseId !== null,
        remainingStock: available - args.qty,
      };
    },
  }),

  listStationeryIssues: defineAction({
    description:
      "Lists stationery issue-out records in [fromMs, toMs), newest first: reference no, item, qty, who took it, purpose, who recorded it, the batch cost consumed and whether that cost was posted to Expense (false when the issued stock was opening stock with no recorded purchase cost).",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      limit: z.number().int().positive().max(500).default(200),
    }),
    response: z.object({
      issues: z.array(
        z.object({
          id: z.number(),
          referenceNo: z.string(),
          itemId: z.number(),
          sku: z.string(),
          name: z.string(),
          qty: z.number(),
          costTotal: z.number(),
          expensePosted: z.boolean(),
          takenBy: z.string(),
          purpose: z.string(),
          createdBy: z.string(),
          createdAt: z.string(),
        }),
      ),
      totalQty: z.number(),
      totalCost: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.stationeryIssues)
        .where(
          and(
            gte(schema.stationeryIssues.createdAt, new Date(args.fromMs)),
            lt(schema.stationeryIssues.createdAt, new Date(args.toMs + 1)),
          ),
        )
        .orderBy(desc(schema.stationeryIssues.id))
        .limit(args.limit);
      const itemRows = await db.select().from(schema.stationeryItems);
      const byId = new Map(itemRows.map((r) => [r.id, r]));
      return {
        issues: rows.map((r) => ({
          id: r.id,
          referenceNo: r.referenceNo,
          itemId: r.itemId,
          sku: byId.get(r.itemId)?.sku ?? "",
          name: byId.get(r.itemId)?.name ?? "(ဖျက်ပြီး)",
          qty: r.qty,
          costTotal: r.costTotal,
          expensePosted: r.expenseId !== null,
          takenBy: r.takenBy,
          purpose: r.purpose,
          createdBy: r.createdBy,
          createdAt: r.createdAt.toISOString(),
        })),
        totalQty: rows.reduce((s, r) => s + r.qty, 0),
        totalCost: rows.reduce((s, r) => s + r.costTotal, 0),
      };
    },
  }),

  createStationeryAdjustment: defineAction({
    description:
      "Creates a stationery count adjustment from a physical count (the monthly count for cheap consumables — pens, tape, A4…): auto Reference No (STA-YYYYMMDD-NNNN), a REQUIRED reason (count_error / damaged / expired / lost / other — 'other' also requires the note), created-by, and one line per counted item carrying only the PHYSICAL counted qty; the server reads the item's live total as the system qty and computes the difference itself. A decrease deducts FIFO across the item's batches and records the removed units' batch cost as the (negative) cost impact; an increase lands on the item's newest batch (a fresh zero-cost batch when it has none) valued at its latest batch cost. Lines with zero difference are refused. The cost impact is a stationery record figure only — it is NOT posted as an expense (only issue-outs post expenses). Permission-gated: stationery.adjust.",
    request: z.object({
      reason: z.enum(schema.STATIONERY_ADJUSTMENT_REASONS),
      note: z.string().trim().max(500).default(""),
      items: z
        .array(
          z.object({
            itemId: z.number().int().positive(),
            countedQty: z.number().int().min(0).max(1000000),
          }),
        )
        .min(1)
        .max(200),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      adjustmentId: z.number(),
      referenceNo: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; adjustmentId: number; referenceNo: string }> {
      await requirePermission(ctx, args.viewerAuth, "stationery.adjust", "Stationery Adjustment လုပ်ခွင့်");
      if (args.reason === "other" && args.note === "")
        throw new Error("အကြောင်းရင်း «အခြား» ရွေးထားရင် မှတ်ချက် ရေးပေးပါ — ဘာကြောင့် adjust လုပ်တာလဲ ဆိုတာ မှတ်တမ်းမှာ ရှိရပါမယ်");
      const db = ctx.db<typeof schema>();
      const seen = new Set<number>();
      type Line = {
        itemId: number;
        systemQty: number;
        countedQty: number;
        qtyChange: number;
        costImpact: number;
        takes: { batchId: number; qty: number }[];
        growBatchId: number | null;
        growCost: number;
      };
      const lines: Line[] = [];
      for (const line of args.items) {
        if (seen.has(line.itemId))
          throw new Error("ပစ္စည်း တစ်ခုတည်း နှစ်လိုင်း ထည့်ထားပါတယ် — ပြန်စစ်ပေးပါ");
        seen.add(line.itemId);
        const [item] = await db
          .select()
          .from(schema.stationeryItems)
          .where(eq(schema.stationeryItems.id, line.itemId))
          .limit(1);
        if (!item) throw new Error("Stationery ပစ္စည်း တစ်ခုခု မတွေ့ပါ — ပြန်စစ်ပေးပါ");
        const batches = await db
          .select()
          .from(schema.stationeryBatches)
          .where(eq(schema.stationeryBatches.itemId, item.id))
          .orderBy(asc(schema.stationeryBatches.receivedAt), asc(schema.stationeryBatches.id));
        const systemQty = batches.reduce((s, b) => s + b.qtyRemaining, 0);
        const qtyChange = line.countedQty - systemQty;
        if (qtyChange === 0)
          throw new Error(
            `${item.name} — System အရေအတွက်နဲ့ ရေတွက်တာ တူညီနေတယ်၊ adjust လုပ်စရာ မရှိပါ (အဲ့လိုင်းကို ဖယ်ပြီး ပြန်သိမ်းပါ)`,
          );
        const takes: { batchId: number; qty: number }[] = [];
        let costImpact = 0;
        let growBatchId: number | null = null;
        let growCost = 0;
        if (qtyChange < 0) {
          let need = -qtyChange;
          for (const b of batches) {
            if (need <= 0) break;
            if (b.qtyRemaining <= 0) continue;
            const take = Math.min(need, b.qtyRemaining);
            takes.push({ batchId: b.id, qty: take });
            costImpact -= take * b.costPrice;
            need -= take;
          }
        } else {
          const newest = batches[batches.length - 1];
          growBatchId = newest ? newest.id : null;
          growCost = newest ? newest.costPrice : 0;
          costImpact = qtyChange * growCost;
        }
        lines.push({
          itemId: item.id,
          systemQty,
          countedQty: line.countedQty,
          qtyChange,
          costImpact,
          takes,
          growBatchId,
          growCost,
        });
      }

      const now = new Date();
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayEnd = new Date(dayStart.getTime() + 86400000);
      const todays = await db
        .select({ id: schema.stationeryAdjustments.id })
        .from(schema.stationeryAdjustments)
        .where(
          and(
            gte(schema.stationeryAdjustments.createdAt, dayStart),
            lt(schema.stationeryAdjustments.createdAt, dayEnd),
          ),
        );
      const referenceNo = stationeryAdjRefFor(now, todays.length + 1);
      const [header] = await db
        .insert(schema.stationeryAdjustments)
        .values({
          referenceNo,
          reason: args.reason,
          note: args.note,
          createdBy: await verifiedLoginName(ctx, args.viewerAuth),
          createdAt: now,
        })
        .returning({ id: schema.stationeryAdjustments.id });
      if (!header) throw new Error("Stationery adjustment သိမ်းလို့ မရပါ — ပြန်ကြိုးစားပါ");

      const statements: BatchItem<"pg">[] = [];
      for (const line of lines) {
        statements.push(
          db.insert(schema.stationeryAdjustmentItems).values({
            adjustmentId: header.id,
            itemId: line.itemId,
            systemQty: line.systemQty,
            countedQty: line.countedQty,
            qtyChange: line.qtyChange,
            costImpact: line.costImpact,
          }),
        );
        for (const t of line.takes) {
          statements.push(
            db
              .update(schema.stationeryBatches)
              .set({
                qtyRemaining: sql`${schema.stationeryBatches.qtyRemaining} - ${t.qty}`,
              })
              .where(eq(schema.stationeryBatches.id, t.batchId)),
          );
        }
        if (line.qtyChange > 0 && line.growBatchId !== null) {
          statements.push(
            db
              .update(schema.stationeryBatches)
              .set({
                qtyIn: sql`${schema.stationeryBatches.qtyIn} + ${line.qtyChange}`,
                qtyRemaining: sql`${schema.stationeryBatches.qtyRemaining} + ${line.qtyChange}`,
              })
              .where(eq(schema.stationeryBatches.id, line.growBatchId)),
          );
        }
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // An increase on an item with NO batch at all needs a fresh batch
      // (cannot be expressed in the batch above — its id doesn't exist
      // until inserted).
      for (const line of lines) {
        if (line.qtyChange > 0 && line.growBatchId === null) {
          await db.insert(schema.stationeryBatches).values({
            itemId: line.itemId,
            purchaseId: null,
            qtyIn: line.qtyChange,
            qtyRemaining: line.qtyChange,
            costPrice: 0,
          });
        }
      }
      ctx.invalidateQueries();
      return { ok: true as const, adjustmentId: header.id, referenceNo };
    },
  }),

  listStationeryAdjustments: defineAction({
    description:
      "Lists stationery count-adjustment documents in [fromMs, toMs), newest first: reference no, reason (+ label), note, created-by, and every line (item, system qty, counted qty, signed change, cost impact). Cost impacts are Admin-view only (null for staff logins); quantities stay visible.",
    request: z.object({
      fromMs: z.number().int().min(0).optional(),
      toMs: z.number().int().min(0).optional(),
      limit: z.number().int().positive().max(500).default(50),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      adjustments: z.array(
        z.object({
          id: z.number(),
          referenceNo: z.string(),
          reason: z.string(),
          reasonLabel: z.string(),
          note: z.string(),
          createdBy: z.string(),
          createdAt: z.string(),
          totalChange: z.number(),
          totalCostImpact: z.number().nullable(),
          items: z.array(
            z.object({
              itemId: z.number(),
              sku: z.string(),
              name: z.string(),
              systemQty: z.number(),
              countedQty: z.number(),
              qtyChange: z.number(),
              costImpact: z.number().nullable(),
            }),
          ),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const dateConds = [
        ...(args.fromMs !== undefined
          ? [gte(schema.stationeryAdjustments.createdAt, new Date(args.fromMs))]
          : []),
        ...(args.toMs !== undefined
          ? [lt(schema.stationeryAdjustments.createdAt, new Date(args.toMs + 1))]
          : []),
      ];
      const rows = await db
        .select()
        .from(schema.stationeryAdjustments)
        .where(dateConds.length > 0 ? and(...dateConds) : undefined)
        .orderBy(desc(schema.stationeryAdjustments.id))
        .limit(args.limit);
      const itemRows = await db.select().from(schema.stationeryItems);
      const byId = new Map(itemRows.map((r) => [r.id, r]));
      const out = [];
      for (const a of rows) {
        const lines = await db
          .select()
          .from(schema.stationeryAdjustmentItems)
          .where(eq(schema.stationeryAdjustmentItems.adjustmentId, a.id));
        out.push({
          id: a.id,
          referenceNo: a.referenceNo,
          reason: a.reason,
          reasonLabel: STATIONERY_REASON_LABELS[a.reason] ?? a.reason,
          note: a.note,
          createdBy: a.createdBy,
          createdAt: a.createdAt.toISOString(),
          totalChange: lines.reduce((s, l) => s + l.qtyChange, 0),
          totalCostImpact: canViewCost
            ? lines.reduce((s, l) => s + l.costImpact, 0)
            : null,
          items: lines.map((l) => ({
            itemId: l.itemId,
            sku: byId.get(l.itemId)?.sku ?? "",
            name: byId.get(l.itemId)?.name ?? "(ဖျက်ပြီး)",
            systemQty: l.systemQty,
            countedQty: l.countedQty,
            qtyChange: l.qtyChange,
            costImpact: canViewCost ? l.costImpact : null,
          })),
        });
      }
      return { canViewCost, adjustments: out };
    },
  }),

  getStationeryReport: defineAction({
    description:
      "The monthly stationery report for [fromMs, toMs): totals (purchased in qty + cost, issued out qty + cost consumed, count-adjustment net qty + cost impact, CURRENT remaining stock qty + value), issued per item (with remaining stock), and issued per person (who took what, how much, what it cost). Reads ONLY the stationery tables plus its own purchase/issue/adjustment records — stationery never enters the sales / P&L product figures; the issue costs it reports are the same amounts posted to Expense. Costs are Admin-view only (null for staff logins); quantities stay visible.",
    request: z.object({
      fromMs: z.number().int().min(0),
      toMs: z.number().int().min(0),
      viewerAuth,
    }),
    response: z.object({
      canViewCost: z.boolean(),
      totals: z.object({
        purchasedQty: z.number(),
        purchasedCost: z.number().nullable(),
        issuedQty: z.number(),
        issuedCost: z.number().nullable(),
        adjustmentNetQty: z.number(),
        adjustmentCostImpact: z.number().nullable(),
        remainingQty: z.number(),
        remainingValue: z.number().nullable(),
      }),
      byItem: z.array(
        z.object({
          itemId: z.number(),
          sku: z.string(),
          name: z.string(),
          category: z.string(),
          issuedQty: z.number(),
          issuedCost: z.number().nullable(),
          adjustedQty: z.number(),
          remainingStock: z.number(),
        }),
      ),
      byPerson: z.array(
        z.object({
          takenBy: z.string(),
          issueCount: z.number(),
          qty: z.number(),
          cost: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await ensureStationerySeed(ctx);
      const db = ctx.db<typeof schema>();
      const canViewCost = await viewerIsAdmin(ctx, args.viewerAuth);
      const from = new Date(args.fromMs);
      const to = new Date(args.toMs + 1);
      const inRange = { from, to };
      const purchases = await db
        .select()
        .from(schema.stationeryPurchases)
        .where(
          and(
            gte(schema.stationeryPurchases.createdAt, inRange.from),
            lt(schema.stationeryPurchases.createdAt, inRange.to),
          ),
        );
      let purchasedQty = 0;
      let purchasedCost = 0;
      for (const p of purchases) {
        purchasedCost += p.totalCost;
        const lines = await db
          .select()
          .from(schema.stationeryPurchaseItems)
          .where(eq(schema.stationeryPurchaseItems.purchaseId, p.id));
        purchasedQty += lines.reduce((s, l) => s + l.qty, 0);
      }
      const issues = await db
        .select()
        .from(schema.stationeryIssues)
        .where(
          and(
            gte(schema.stationeryIssues.createdAt, inRange.from),
            lt(schema.stationeryIssues.createdAt, inRange.to),
          ),
        );
      const adjDocs = await db
        .select()
        .from(schema.stationeryAdjustments)
        .where(
          and(
            gte(schema.stationeryAdjustments.createdAt, inRange.from),
            lt(schema.stationeryAdjustments.createdAt, inRange.to),
          ),
        );
      let adjustmentNetQty = 0;
      let adjustmentCostImpact = 0;
      const adjByItem = new Map<number, number>();
      for (const a of adjDocs) {
        const lines = await db
          .select()
          .from(schema.stationeryAdjustmentItems)
          .where(eq(schema.stationeryAdjustmentItems.adjustmentId, a.id));
        for (const l of lines) {
          adjustmentNetQty += l.qtyChange;
          adjustmentCostImpact += l.costImpact;
          adjByItem.set(l.itemId, (adjByItem.get(l.itemId) ?? 0) + l.qtyChange);
        }
      }
      const itemRows = await db
        .select()
        .from(schema.stationeryItems)
        .orderBy(asc(schema.stationeryItems.sku));
      const stockMap = await stationeryStockMap(ctx);
      const issuedByItem = new Map<number, { qty: number; cost: number }>();
      const personMap = new Map<string, { count: number; qty: number; cost: number }>();
      for (const iss of issues) {
        const cur = issuedByItem.get(iss.itemId) ?? { qty: 0, cost: 0 };
        cur.qty += iss.qty;
        cur.cost += iss.costTotal;
        issuedByItem.set(iss.itemId, cur);
        const p = personMap.get(iss.takenBy) ?? { count: 0, qty: 0, cost: 0 };
        p.count += 1;
        p.qty += iss.qty;
        p.cost += iss.costTotal;
        personMap.set(iss.takenBy, p);
      }
      let remainingQty = 0;
      let remainingValue = 0;
      for (const [, s] of stockMap) {
        remainingQty += s.stock;
        remainingValue += s.stockValue;
      }
      return {
        canViewCost,
        totals: {
          purchasedQty,
          purchasedCost: canViewCost ? purchasedCost : null,
          issuedQty: issues.reduce((s, r) => s + r.qty, 0),
          issuedCost: canViewCost ? issues.reduce((s, r) => s + r.costTotal, 0) : null,
          adjustmentNetQty,
          adjustmentCostImpact: canViewCost ? adjustmentCostImpact : null,
          remainingQty,
          remainingValue: canViewCost ? remainingValue : null,
        },
        byItem: itemRows
          .filter(
            (it) =>
              issuedByItem.has(it.id) ||
              adjByItem.has(it.id) ||
              (stockMap.get(it.id)?.stock ?? 0) > 0,
          )
          .map((it) => ({
            itemId: it.id,
            sku: it.sku,
            name: it.name,
            category: it.category,
            issuedQty: issuedByItem.get(it.id)?.qty ?? 0,
            issuedCost: canViewCost ? (issuedByItem.get(it.id)?.cost ?? 0) : null,
            adjustedQty: adjByItem.get(it.id) ?? 0,
            remainingStock: stockMap.get(it.id)?.stock ?? 0,
          })),
        byPerson: [...personMap.entries()]
          .map(([takenBy, p]) => ({
            takenBy,
            issueCount: p.count,
            qty: p.qty,
            cost: canViewCost ? p.cost : null,
          }))
          .sort((a, b) => b.qty - a.qty),
      };
    },
  }),
  verifyHrmPassword: defineAction({
    description:
      "HRM re-authentication gate (Pyae, 2026-12-12): entering the HRM section asks the logged-in account's OWN password again, every time — staff viewing only their own salary and managers/admin viewing payroll alike, and leaving HRM and coming back asks again (the client keeps the unlock only while the HRM screen is mounted and fetches no salary data before this passes). The entered secret is verified server-side against the verified login's stored password hash; an account with no password set falls back to its 4-digit PIN so PIN-only staff are not locked out of their own salary. Setup mode (no staff users yet) passes — there is nobody to re-authenticate and no salary data exists. On success it also issues a short-lived HRM re-auth token (hash stored server-side, 2-hour TTL) that the AI attendance read requires, so that gate is enforced server-side and not only by the client hiding the screen.",
    request: z.object({
      secret: z.string().min(1).max(200),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), hrmToken: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; hrmToken: string }> {
      if (await inSetupMode(ctx)) return { ok: true, hrmToken: "" };
      const login = await verifiedLoginUser(ctx, args.viewerAuth);
      if (!login)
        throw new Error("Login session ကုန်သွားပါပြီ — Logout လုပ်ပြီး ပြန် Login ဝင်ပါ");
      const db = ctx.db<typeof schema>();
      const [u] = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, login.id))
        .limit(1);
      if (!u) throw new Error("Login session ကုန်သွားပါပြီ — Logout လုပ်ပြီး ပြန် Login ဝင်ပါ");
      if (!u.passwordHash && !u.pinHash)
        throw new Error(
          "ဒီ account အတွက် Password / PIN မသတ်မှတ်ရသေးပါ — Admin ကို Users tab မှာ သတ်မှတ်ခိုင်းပါ",
        );
      const okPassword = u.passwordHash
        ? await verifySecret(args.secret, u.passwordHash)
        : false;
      const okPin =
        !okPassword && u.pinHash
          ? await verifySecret(args.secret, u.pinHash)
          : false;
      if (!okPassword && !okPin)
        throw new Error("Password မှားနေပါတယ် — ကိုယ့် account ရဲ့ Password ပြန်ရိုက်ပါ");
      return { ok: true, hrmToken: await issueHrmReauthToken(ctx, login.id) };
    },
  }),

  getHrmHome: defineAction({
    description:
      "Everything the HRM section shows after the password re-auth gate (Pyae, 2026-12-12): the current HRM rules (Late/Time out per-minute rates, 26 work days, Transportation 80% rule, Junior/Senior Time OT + Day OT hourly rates, default 30,000 allowances), the employee salary-setup list and the chosen month's payslips when the login may see them, and ALWAYS the login's own payslips (newest month first) when it holds hrm.my_salary — staff only ever receive their own salary rows, enforced here from the verified login, never from a client-sent user id. A Fine-only login (Manager with hrm.fine but no hrm.view_all/hrm.manage) receives employee names + the month's payslips with every salary amount masked null (amountsMasked) so fines can be entered without seeing pay. Flags say what this login may do (canAttendance = attendance-sheet attach/import, canPayrollList = the Admin Payroll List + Excel export — each its own Roles toggle, hrm.manage opens both, and the list toggle unmasks amounts); every payslip carries its attached attendance-sheet evidence link when one exists (masked logins never receive it; staff receive their own). aiAttendance reports the AI photo-read state for the UI (Admin toggle on/off, whether ANTHROPIC_API_KEY is set on the server, the model name, and whether this login holds hrm.ai_attendance) — the key itself never leaves the privileged handler. Every write re-checks its permission server-side.",
    request: z.object({ period: hrmPeriod, viewerAuth }),
    response: z.object({
      period: z.string(),
      rules: hrmRulesOut,
      me: z.object({ id: z.number(), name: z.string() }).nullable(),
      canMySalary: z.boolean(),
      canViewAll: z.boolean(),
      canManage: z.boolean(),
      canFine: z.boolean(),
      canAttendance: z.boolean(),
      canPayrollList: z.boolean(),
      canLeaveRequest: z.boolean(),
      canLeaveApprove: z.boolean(),
      canLeaveSummary: z.boolean(),
      canLeaveOnBehalf: z.boolean(),
      aiAttendance: z.object({
        enabled: z.boolean(),
        keyConfigured: z.boolean(),
        model: z.string(),
        canUse: z.boolean(),
      }),
      employees: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          roleName: z.string(),
          isActive: z.boolean(),
          basic: z.number().nullable(),
          transportationAllowance: z.number().nullable(),
          attendanceAllowance: z.number().nullable(),
          otLevel: z.enum(["junior", "senior"]),
          isPermanent: z.boolean(),
          leaveStartDate: z.string().nullable(),
        }),
      ),
      // Approved leave's effect on this period per employee, so the
      // payslip editor previews the merge before saving.
      leavePayroll: z.array(
        z.object({
          userId: z.number(),
          paidDays: z.number(),
          unpaidDays: z.number(),
          clinicReimbursement: z.number(),
          hasLeave: z.boolean(),
        }),
      ),
      payslips: z.array(payslipOut),
      myPayslips: z.array(payslipOut),
    }),
    privileged: [websiteSyncContracts.anthropicEnvInfo],
    async handler(ctx, args) {
      const perms = await viewerPermissions(ctx, args.viewerAuth);
      const login = await verifiedLoginUser(ctx, args.viewerAuth);
      const setup = await inSetupMode(ctx);
      const canManage = perms.has("hrm.manage");
      const canViewAll = canManage || perms.has("hrm.view_all");
      const canFine = canManage || perms.has("hrm.fine");
      // Attendance sheet attach/import + Payroll List (2026-12-12):
      // own toggles, hrm.manage opens both. The Payroll List shows
      // amounts, so its toggle also unmasks the month's payslips.
      const canAttendance = canManage || perms.has("hrm.attendance");
      const canPayrollList = canManage || perms.has("hrm.payroll_list");
      const canSeeAmounts = canViewAll || canPayrollList;
      const canMySalary = canManage || canViewAll || perms.has("hrm.my_salary");
      const canLeaveRequest = perms.has("hrm.leave_request");
      const canLeaveApprove = perms.has("hrm.leave_approve");
      const canLeaveSummary = perms.has("hrm.leave_summary");
      const canLeaveOnBehalf = perms.has("hrm.leave_on_behalf");
      if (
        !setup &&
        !canMySalary &&
        !canFine &&
        !canAttendance &&
        !canPayrollList &&
        !canLeaveRequest &&
        !canLeaveApprove &&
        !canLeaveSummary &&
        !canLeaveOnBehalf
      )
        throw new Error(
          "HRM ဝင်ခွင့် မရှိပါ — hrm.my_salary permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
        );
      const db = ctx.db<typeof schema>();
      const rules = await loadHrmRules(ctx);
      const users = await db
        .select()
        .from(schema.staffUsers)
        .orderBy(asc(schema.staffUsers.name));
      const roleRows = await db.select().from(schema.roles);
      const roleNameOf = (roleId: number | null) =>
        roleRows.find((r) => r.id === roleId)?.name ?? "";
      const userById = new Map(users.map((u) => [u.id, u]));
      const showEmployees = canViewAll || canFine || canAttendance || canPayrollList;
      const employees = showEmployees
        ? users.map((u) => ({
            id: u.id,
            name: u.name,
            roleName: roleNameOf(u.roleId),
            isActive: u.isActive,
            basic: canSeeAmounts ? u.basicSalary : null,
            transportationAllowance: canSeeAmounts ? u.transportationAllowance : null,
            attendanceAllowance: canSeeAmounts ? u.attendanceAllowance : null,
            otLevel: u.otLevel,
            isPermanent: canManage ? u.isPermanent : false,
            leaveStartDate: canManage ? u.leaveStartDate : null,
          }))
        : [];
      let payslips: PayslipOut[] = [];
      if (showEmployees) {
        const rows = await db
          .select()
          .from(schema.payslips)
          .where(eq(schema.payslips.period, args.period));
        payslips = (
          await Promise.all(
            rows.map((r) => {
              const u = userById.get(r.userId);
              return toPayslipOut(
                ctx,
                r,
                u?.name ?? `#${r.userId}`,
                roleNameOf(u?.roleId ?? null),
                !canSeeAmounts,
              );
            }),
          )
        ).sort((a, b) => a.userName.localeCompare(b.userName));
      }
      let myPayslips: PayslipOut[] = [];
      if (login && canMySalary) {
        const rows = await db
          .select()
          .from(schema.payslips)
          .where(eq(schema.payslips.userId, login.id))
          .orderBy(desc(schema.payslips.period))
          .limit(36);
        const me = userById.get(login.id);
        myPayslips = await Promise.all(
          rows.map((r) =>
            toPayslipOut(ctx, r, login.name, roleNameOf(me?.roleId ?? null), false),
          ),
        );
      }
      const leaveRows = showEmployees ? await loadLeaveRows(ctx) : [];
      const leavePayroll = showEmployees
        ? users
            .map((u) => ({
              userId: u.id,
              ...leavePayrollForMonth(leaveRows, u.id, args.period),
            }))
            .filter((x) => x.hasLeave)
        : [];
      // AI photo-read state for the UI: toggle + key presence +
      // model (env info via the privileged handler — the key
      // itself never crosses into action code) + this login's
      // hrm.ai_attendance permission.
      const aiEnv = await ctx.executePrivileged(
        websiteSyncContracts.anthropicEnvInfo,
        {},
      );
      return {
        period: args.period,
        rules,
        me: login ? { id: login.id, name: login.name } : null,
        canMySalary,
        canViewAll,
        canManage,
        canFine,
        canAttendance,
        canPayrollList,
        canLeaveRequest,
        canLeaveApprove,
        canLeaveSummary,
        canLeaveOnBehalf,
        leavePayroll,
        aiAttendance: {
          enabled: await loadHrmAiEnabled(ctx),
          keyConfigured: aiEnv.keyConfigured,
          model: aiEnv.model,
          canUse: perms.has("hrm.ai_attendance"),
        },
        employees,
        payslips,
        myPayslips,
      };
    },
  }),

  saveEmployeeSalarySetup: defineAction({
    description:
      "Sets one employee's salary setup in HRM (Pyae, 2026-12-12): Basic salary, Transportation allowance, Attendance allowance and OT tier (junior/senior — decides the Time OT / Day OT hourly rates). Stored on the staff user record, so the Users tab Basic and HRM never disagree; existing payslips keep their snapshot until re-saved. Permission-gated: hrm.manage (Admin always).",
    request: z.object({
      userId: z.number().int().positive(),
      basic: z.number().int().min(0).max(100000000),
      transportationAllowance: z.number().int().min(0).max(100000000),
      attendanceAllowance: z.number().int().min(0).max(100000000),
      otLevel: z.enum(["junior", "senior"]),
      // Leave setup (2026-12-12): permanent flag + leave-start date.
      // Optional for older callers — omitted keeps the stored values.
      isPermanent: z.boolean().optional(),
      leaveStartDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "Leave စရက်က YYYY-MM-DD ပုံစံ ဖြစ်ရပါမယ်")
        .nullable()
        .optional(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "hrm.manage", "လစာ သတ်မှတ်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [u] = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, args.userId))
        .limit(1);
      if (!u) throw new Error("ဝန်ထမ်း မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
      const isPermanent = args.isPermanent ?? u.isPermanent;
      const leaveStartDate =
        args.leaveStartDate === undefined ? u.leaveStartDate : args.leaveStartDate;
      if (isPermanent && !leaveStartDate)
        throw new Error(
          "Permanent သတ်မှတ်ရင် Leave စရက် (leave-start date) ထည့်ရပါမယ် — အဲ့ရက်ကနေ Annual/Medical စစုပါတယ်",
        );
      await db
        .update(schema.staffUsers)
        .set({
          basicSalary: args.basic,
          transportationAllowance: args.transportationAllowance,
          attendanceAllowance: args.attendanceAllowance,
          otLevel: args.otLevel,
          isPermanent,
          leaveStartDate,
          updatedAt: new Date(),
        })
        .where(eq(schema.staffUsers.id, args.userId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveHrmRules: defineAction({
    description:
      "Edits the HRM payroll rules (Pyae, 2026-12-12): Late and Time out (early leave) deduction per minute (50 Ks now), work days per month (26 — the Unpaid Leave divisor and the Transportation 80% base), Transportation minimum attendance percent (80), Junior/Senior Time OT and Day OT hourly rates (2,000/3,000 and 3,000/5,000), and the default Transportation / Attendance allowances (30,000 each) new employees start with. Saved payslips keep their snapshotted rates; a payslip re-save picks the new rules up. Permission-gated: hrm.manage (Admin always).",
    request: z.object({
      lateRatePerMin: z.number().int().min(0).max(100000),
      earlyOutRatePerMin: z.number().int().min(0).max(100000),
      workDaysPerMonth: z.number().int().min(1).max(31),
      transportationMinPercent: z.number().int().min(0).max(100),
      juniorTimeOtRate: z.number().int().min(0).max(1000000),
      juniorDayOtRate: z.number().int().min(0).max(1000000),
      seniorTimeOtRate: z.number().int().min(0).max(1000000),
      seniorDayOtRate: z.number().int().min(0).max(1000000),
      defaultTransportation: z.number().int().min(0).max(100000000),
      defaultAttendance: z.number().int().min(0).max(100000000),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), rules: hrmRulesOut }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "hrm.manage", "HRM rule ပြင်ခွင့်");
      const rules: HrmRules = {
        lateRatePerMin: args.lateRatePerMin,
        earlyOutRatePerMin: args.earlyOutRatePerMin,
        workDaysPerMonth: args.workDaysPerMonth,
        transportationMinPercent: args.transportationMinPercent,
        juniorTimeOtRate: args.juniorTimeOtRate,
        juniorDayOtRate: args.juniorDayOtRate,
        seniorTimeOtRate: args.seniorTimeOtRate,
        seniorDayOtRate: args.seniorDayOtRate,
        defaultTransportation: args.defaultTransportation,
        defaultAttendance: args.defaultAttendance,
      };
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.appSettings)
        .values({ key: HRM_RULES_KEY, value: JSON.stringify(rules) })
        .onConflictDoUpdate({
          target: schema.appSettings.key,
          set: { value: JSON.stringify(rules) },
        });
      ctx.invalidateQueries();
      return { ok: true as const, rules };
    },
  }),

  createPayslipsForMonth: defineAction({
    description:
      "Creates draft payslips for every ACTIVE employee who does not have one yet for the chosen month (YYYY-MM), snapshotting each employee's salary setup (Basic / Transportation / Attendance / OT tier) and the current HRM rules. Attendance inputs start at zero — present days, leave, Late/Time out minutes and OT minutes are then entered per person from the fingerprint attendance sheet, so nothing is paid on guessed attendance. Employees who already have a payslip that month are skipped. Permission-gated: hrm.manage (Admin always).",
    request: z.object({ period: hrmPeriod, viewerAuth }),
    response: z.object({ ok: z.literal(true), created: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; created: number }> {
      await requirePermission(ctx, args.viewerAuth, "hrm.manage", "လစာစာရင်း ဆောက်ခွင့်");
      const db = ctx.db<typeof schema>();
      const rules = await loadHrmRules(ctx);
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      const users = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.isActive, true));
      const existing = await db
        .select({ userId: schema.payslips.userId })
        .from(schema.payslips)
        .where(eq(schema.payslips.period, args.period));
      const have = new Set(existing.map((r) => r.userId));
      const emptyInputs: PayslipInputs = {
        presentDays: 0,
        unpaidLeaveDays: 0,
        paidLeaveDays: 0,
        leavePaidDays: 0,
        leaveUnpaidDays: 0,
        clinicReimbursement: 0,
        annualLeavePayoutAmount: 0,
        lateMinutes: 0,
        earlyOutMinutes: 0,
        timeOtMinutes: 0,
        dayOtMinutes: 0,
        targetBonus: 0,
        extraEarnings: [],
        extraDeductions: [],
        fines: [],
        adjustment: 0,
      };
      const leaveRows = await loadLeaveRows(ctx);
      let created = 0;
      for (const u of users) {
        if (have.has(u.id)) continue;
        const snap = snapshotFor(u, rules);
        const leaveSummary = leavePayrollForMonth(leaveRows, u.id, args.period);
        const inputs: PayslipInputs = {
          ...emptyInputs,
          leavePaidDays: leaveSummary.paidDays,
          leaveUnpaidDays: leaveSummary.unpaidDays,
          clinicReimbursement: leaveSummary.clinicReimbursement,
        };
        const amounts = computePayslip(snap, inputs);
        await db.insert(schema.payslips).values({
          userId: u.id,
          period: args.period,
          ...snap,
          leavePaidDays: inputs.leavePaidDays,
          leaveUnpaidDays: inputs.leaveUnpaidDays,
          clinicReimbursement: inputs.clinicReimbursement,
          ...amounts,
          createdBy: loginName,
          updatedBy: loginName,
        });
        created++;
      }
      ctx.invalidateQueries();
      return { ok: true, created };
    },
  }),

  savePayslip: defineAction({
    description:
      "Creates or edits one employee's payslip for a month (Pyae, 2026-12-12) from the fingerprint attendance sheet inputs: present days, unpaid leave days, paid leave days, Late minutes and Time out (early leave) minutes exactly as the device list shows them, Time OT minutes and Day OT minutes (Day OT only for sheet-marked OT days in a 7-consecutive-day week), manual Target Bonus (filled later, ~the 10th), free extra earning/deduction lines (label + amount), Fine lines (amount + REQUIRED reason; who entered each fine is stamped server-side from the login) and the final Adjustment (±, to round net pay to a thousand). All amounts are computed SERVER-side: Transportation only at ≥80% of 26 days present, Attendance allowance lost with any absent/paid-leave day, Unpaid Leave = Basic ÷ 26 × days, Late/Time out per-minute, OT in 30-minute blocks (floor, >50 min rounds up) at the employee's Junior/Senior rates. The salary setup + rules snapshot refreshes on every save. A PAID payslip is locked — unmark paid first. Permission-gated: hrm.manage (Admin always); Fine-only logins use savePayslipFines instead.",
    request: z.object({
      payslipId: z.number().int().positive().optional(),
      userId: z.number().int().positive(),
      period: hrmPeriod,
      presentDays: z.number().min(0).max(31),
      unpaidLeaveDays: z.number().min(0).max(31),
      paidLeaveDays: z.number().min(0).max(31),
      lateMinutes: z.number().int().min(0).max(100000),
      earlyOutMinutes: z.number().int().min(0).max(100000),
      timeOtMinutes: z.number().int().min(0).max(100000),
      dayOtMinutes: z.number().int().min(0).max(100000),
      targetBonus: z.number().int().min(0).max(100000000),
      extraEarnings: z
        .array(
          z.object({
            label: z.string().trim().min(1).max(80),
            amount: z.number().int().min(1).max(100000000),
          }),
        )
        .max(20)
        .default([]),
      extraDeductions: z
        .array(
          z.object({
            label: z.string().trim().min(1).max(80),
            amount: z.number().int().min(1).max(100000000),
          }),
        )
        .max(20)
        .default([]),
      fines: z
        .array(
          z.object({
            amount: z.number().int().min(1).max(100000000),
            reason: z.string().trim().min(1).max(200),
          }),
        )
        .max(20)
        .default([]),
      adjustment: z.number().int().min(-1000000).max(1000000).default(0),
      note: z.string().trim().max(300).default(""),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), payslip: payslipOut }),
    async handler(ctx, args) {
      await requirePermission(ctx, args.viewerAuth, "hrm.manage", "လစာ တွက်/ပြင်ခွင့်");
      const db = ctx.db<typeof schema>();
      const rules = await loadHrmRules(ctx);
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      const [user] = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, args.userId))
        .limit(1);
      if (!user) throw new Error("ဝန်ထမ်း မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
      let existing: typeof schema.payslips.$inferSelect | undefined;
      if (args.payslipId) {
        const [row] = await db
          .select()
          .from(schema.payslips)
          .where(eq(schema.payslips.id, args.payslipId))
          .limit(1);
        if (!row) throw new Error("လစာစာရင်း မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
        if (row.userId !== args.userId || row.period !== args.period)
          throw new Error("လစာစာရင်း ဝန်ထမ်း/လ မကိုက်ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
        existing = row;
      } else {
        const [row] = await db
          .select()
          .from(schema.payslips)
          .where(
            and(
              eq(schema.payslips.userId, args.userId),
              eq(schema.payslips.period, args.period),
            ),
          )
          .limit(1);
        existing = row;
      }
      if (existing && existing.status === "paid")
        throw new Error(
          "ဒီလစာ ပေးပြီးသားပါ — ပြင်ချင်ရင် Paid အရင် ပြန်ဖြုတ်ပါ (Expense လည်း ပြန်ပျက်ပါမယ်)",
        );
      const snap = snapshotFor(user, rules);
      // Approved leave re-merges on every save (max with the manual
      // summary in computePayslip — never double-counted); the
      // December Annual payout already applied stays as stored.
      const leaveSummary = leavePayrollForMonth(
        await loadLeaveRows(ctx),
        args.userId,
        args.period,
      );
      const inputs: PayslipInputs = {
        presentDays: args.presentDays,
        unpaidLeaveDays: args.unpaidLeaveDays,
        paidLeaveDays: args.paidLeaveDays,
        leavePaidDays: leaveSummary.paidDays,
        leaveUnpaidDays: leaveSummary.unpaidDays,
        clinicReimbursement: leaveSummary.clinicReimbursement,
        annualLeavePayoutAmount: existing?.annualLeavePayoutAmount ?? 0,
        lateMinutes: args.lateMinutes,
        earlyOutMinutes: args.earlyOutMinutes,
        timeOtMinutes: args.timeOtMinutes,
        dayOtMinutes: args.dayOtMinutes,
        targetBonus: args.targetBonus,
        extraEarnings: args.extraEarnings,
        extraDeductions: args.extraDeductions,
        fines: stampFines(
          args.fines,
          existing ? parseFineLines(existing.finesJson) : [],
          loginName,
        ),
        adjustment: args.adjustment,
      };
      const amounts = computePayslip(snap, inputs);
      const values = {
        userId: args.userId,
        period: args.period,
        ...snap,
        presentDays: inputs.presentDays,
        unpaidLeaveDays: inputs.unpaidLeaveDays,
        paidLeaveDays: inputs.paidLeaveDays,
        leavePaidDays: inputs.leavePaidDays,
        leaveUnpaidDays: inputs.leaveUnpaidDays,
        clinicReimbursement: inputs.clinicReimbursement,
        lateMinutes: inputs.lateMinutes,
        earlyOutMinutes: inputs.earlyOutMinutes,
        timeOtMinutes: inputs.timeOtMinutes,
        dayOtMinutes: inputs.dayOtMinutes,
        targetBonus: inputs.targetBonus,
        extraEarningsJson: JSON.stringify(inputs.extraEarnings),
        extraDeductionsJson: JSON.stringify(inputs.extraDeductions),
        finesJson: JSON.stringify(inputs.fines),
        adjustment: inputs.adjustment,
        note: args.note,
        ...amounts,
        updatedBy: loginName,
        updatedAt: new Date(),
      };
      let savedId: number;
      if (existing) {
        await db
          .update(schema.payslips)
          .set(values)
          .where(eq(schema.payslips.id, existing.id));
        savedId = existing.id;
      } else {
        const ins = await db
          .insert(schema.payslips)
          .values({ ...values, createdBy: loginName })
          .returning({ id: schema.payslips.id });
        savedId = ins[0]?.id ?? 0;
      }
      const [saved] = await db
        .select()
        .from(schema.payslips)
        .where(eq(schema.payslips.id, savedId))
        .limit(1);
      if (!saved) throw new Error("လစာစာရင်း သိမ်းလို့ မရပါ — ပြန်စမ်းပါ");
      const roleName = user.roleId
        ? ((await db.select().from(schema.roles).where(eq(schema.roles.id, user.roleId)).limit(1))[0]?.name ?? "")
        : "";
      ctx.invalidateQueries();
      return { ok: true as const, payslip: await toPayslipOut(ctx, saved, user.name, roleName, false) };
    },
  }),

  savePayslipFines: defineAction({
    description:
      "Edits ONLY the Fine lines of one draft payslip (Pyae, 2026-12-12 — managers may add fines): each fine needs an amount and a reason, and who entered a new/changed fine is stamped server-side from the verified login (unchanged fines keep their original stamp). Totals recompute from the payslip's stored snapshot and inputs — nothing else on the payslip can change through this action, and a Fine-only login's response keeps every salary amount masked. A PAID payslip is locked. Permission-gated: hrm.fine or hrm.manage (Admin always).",
    request: z.object({
      // Either an existing payslip, or userId + period to start that
      // month's draft payslip with just the fines (a Manager can record
      // a fine before payroll creates the month's payslips; the draft
      // snapshots the salary setup server-side and the fine survives
      // the later payroll edit).
      payslipId: z.number().int().positive().optional(),
      userId: z.number().int().positive().optional(),
      period: hrmPeriod.optional(),
      fines: z
        .array(
          z.object({
            amount: z.number().int().min(1).max(100000000),
            reason: z.string().trim().min(1).max(200),
          }),
        )
        .max(20),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), payslip: payslipOut }),
    async handler(ctx, args) {
      const perms = await viewerPermissions(ctx, args.viewerAuth);
      if (!perms.has("hrm.fine") && !perms.has("hrm.manage"))
        throw new Error(
          "Fine ထည့်ခွင့် မရှိပါ — hrm.fine permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
        );
      const db = ctx.db<typeof schema>();
      let [row] = args.payslipId
        ? await db
            .select()
            .from(schema.payslips)
            .where(eq(schema.payslips.id, args.payslipId))
            .limit(1)
        : args.userId && args.period
          ? await db
              .select()
              .from(schema.payslips)
              .where(
                and(
                  eq(schema.payslips.userId, args.userId),
                  eq(schema.payslips.period, args.period),
                ),
              )
              .limit(1)
          : [];
      if (!row && args.userId && args.period) {
        const [emp] = await db
          .select()
          .from(schema.staffUsers)
          .where(eq(schema.staffUsers.id, args.userId))
          .limit(1);
        if (!emp) throw new Error("ဝန်ထမ်း မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
        const rules = await loadHrmRules(ctx);
        const snap = snapshotFor(emp, rules);
        const emptyInputs: PayslipInputs = {
          presentDays: 0,
          unpaidLeaveDays: 0,
          paidLeaveDays: 0,
          leavePaidDays: 0,
          leaveUnpaidDays: 0,
          clinicReimbursement: 0,
          annualLeavePayoutAmount: 0,
          lateMinutes: 0,
          earlyOutMinutes: 0,
          timeOtMinutes: 0,
          dayOtMinutes: 0,
          targetBonus: 0,
          extraEarnings: [],
          extraDeductions: [],
          fines: [],
          adjustment: 0,
        };
        const loginName0 = await verifiedLoginName(ctx, args.viewerAuth);
        const leaveSummary = leavePayrollForMonth(
          await loadLeaveRows(ctx),
          emp.id,
          args.period,
        );
        emptyInputs.leavePaidDays = leaveSummary.paidDays;
        emptyInputs.leaveUnpaidDays = leaveSummary.unpaidDays;
        emptyInputs.clinicReimbursement = leaveSummary.clinicReimbursement;
        const ins = await db
          .insert(schema.payslips)
          .values({
            userId: emp.id,
            period: args.period,
            ...snap,
            leavePaidDays: emptyInputs.leavePaidDays,
            leaveUnpaidDays: emptyInputs.leaveUnpaidDays,
            clinicReimbursement: emptyInputs.clinicReimbursement,
            ...computePayslip(snap, emptyInputs),
            createdBy: loginName0,
            updatedBy: loginName0,
          })
          .returning({ id: schema.payslips.id });
        const [created] = await db
          .select()
          .from(schema.payslips)
          .where(eq(schema.payslips.id, ins[0]?.id ?? 0))
          .limit(1);
        row = created;
      }
      if (!row) throw new Error("လစာစာရင်း မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
      if (row.status === "paid")
        throw new Error("ဒီလစာ ပေးပြီးသားပါ — Fine ပြင်လို့ မရတော့ပါ");
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      const inputs = inputsOfRow(row);
      inputs.fines = stampFines(args.fines, inputs.fines, loginName);
      const amounts = computePayslip(snapshotOfRow(row), inputs);
      await db
        .update(schema.payslips)
        .set({
          finesJson: JSON.stringify(inputs.fines),
          ...amounts,
          updatedBy: loginName,
          updatedAt: new Date(),
        })
        .where(eq(schema.payslips.id, row.id));
      const [saved] = await db
        .select()
        .from(schema.payslips)
        .where(eq(schema.payslips.id, row.id))
        .limit(1);
      if (!saved) throw new Error("Fine သိမ်းလို့ မရပါ — ပြန်စမ်းပါ");
      const [user] = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, row.userId))
        .limit(1);
      const mask = !perms.has("hrm.manage") && !perms.has("hrm.view_all");
      ctx.invalidateQueries();
      return {
        ok: true as const,
        payslip: await toPayslipOut(ctx, saved, user?.name ?? `#${row.userId}`, "", mask),
      };
    },
  }),

  deletePayslip: defineAction({
    description:
      "Deletes one DRAFT payslip (a paid payslip must be unmarked first, which also removes its Salary expense). Permission-gated: hrm.manage (Admin always).",
    request: z.object({
      payslipId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "hrm.manage", "လစာစာရင်း ဖျက်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.payslips)
        .where(eq(schema.payslips.id, args.payslipId))
        .limit(1);
      if (!row) throw new Error("လစာစာရင်း မတွေ့ပါ");
      if (row.status === "paid")
        throw new Error("ပေးပြီးသား လစာကို ဖျက်လို့ မရပါ — Paid အရင် ပြန်ဖြုတ်ပါ");
      await db.delete(schema.payslips).where(eq(schema.payslips.id, row.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setPayslipAttendanceSheet: defineAction({
    description:
      "Attaches, replaces or removes the attendance-sheet evidence file on one employee's payslip for a month (Pyae, 2026-12-12 — at month end staff hand in each person's printed fingerprint sheet and it must live with the payslip): photo (JPG/PNG/WebP), PDF or the device Excel/CSV export, stored as an owned blob with only its key/name/mime/who/when on the payslip row. Creates the zero-input draft payslip first when the month has none, so evidence is never lost. Attaching never changes any amount, so even a PAID payslip may gain/replace its sheet; passing no file removes it. Viewable later by Admin/payroll logins and by the staff member on their own payslip; Fine-only masked logins never receive it. Permission-gated: hrm.attendance or hrm.manage (Admin always).",
    request: z.object({
      userId: z.number().int().positive(),
      period: hrmPeriod,
      file: z
        .object({
          dataBase64: z.string().min(1).max(14000000),
          mimeType: z.string().max(120),
          name: z.string().trim().min(1).max(200),
        })
        .optional(),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      sheet: z
        .object({ url: z.string(), name: z.string(), mime: z.string() })
        .nullable(),
    }),
    async handler(ctx, args): Promise<{
      ok: true;
      sheet: { url: string; name: string; mime: string } | null;
    }> {
      await requireAttendancePermission(ctx, args.viewerAuth);
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      const row = await ensurePayslipRow(ctx, args.userId, args.period, loginName);
      const sheet = await storeAttendanceSheet(ctx, row, args.file, loginName);
      ctx.invalidateQueries();
      return { ok: true, sheet };
    },
  }),

  analyzeAttendanceSheet: defineAction({
    description:
      "Attaches a PHOTO of one employee's monthly fingerprint attendance sheet to their payslip (same storage as setPayslipAttendanceSheet) and then, when every AI gate passes, sends the photo to Anthropic Claude vision (privileged handler; key from the ANTHROPIC_API_KEY server env only, model ANTHROPIC_MODEL) to pre-fill the attendance summary as an EDITABLE PREVIEW: present days, unpaid/paid leave days, Late minutes, Time out minutes, Time OT minutes and Day OT days, each with a confidence (low = highlighted for checking) and source (handwritten summary wins — it is the staff-checked figures; printed rows are the cross-check), plus Burmese warnings (MIS missing-punch days whose ~8h LateHrs must never deduct, device OvTim never used as Time OT because lunch is not deducted, handwritten-vs-printed mismatch, employee name/month mismatch). NOTHING is saved from the AI read: the Admin corrects the preview and confirms through the existing payslip save. Gates checked server-side before any API call: verified login + HRM password re-auth token (from verifyHrmPassword) + hrm.ai_attendance permission + Admin on/off toggle in HRM Rules (default ON) + API key present — toggle OFF / key absent / no permission returns aiStatus disabled/no_key/no_permission with a Burmese note, makes NO API call, spends no credit, and manual summary entry works exactly as before. Every attempt is logged (who/when/payslip/outcome, never the image or key). Attach itself is permission-gated hrm.attendance or hrm.manage (Admin always).",
    request: z.object({
      userId: z.number().int().positive(),
      period: hrmPeriod,
      file: z.object({
        dataBase64: z.string().min(1).max(14000000),
        mimeType: z.string().max(120),
        name: z.string().trim().min(1).max(200),
      }),
      // Client-downscaled copy for the AI call only (Anthropic
      // per-image limit); the attached evidence stays the
      // original file. Absent = AI reads the original.
      aiFile: z
        .object({
          dataBase64: z.string().min(1).max(14000000),
          mimeType: z.string().max(120),
          name: z.string().trim().min(1).max(200),
        })
        .optional(),
      hrmToken: z.string().max(200).optional(),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      sheet: z.object({ url: z.string(), name: z.string(), mime: z.string() }),
      aiStatus: z.enum([
        "ok",
        "disabled",
        "no_key",
        "no_permission",
        "reauth_required",
        "not_photo",
        "failed",
      ]),
      ai: aiAttendanceOut.nullable(),
      note: z.string(),
    }),
    privileged: [websiteSyncContracts.readAttendanceSheetAi],
    async handler(ctx, args) {
      await requireAttendancePermission(ctx, args.viewerAuth);
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      const row = await ensurePayslipRow(ctx, args.userId, args.period, loginName);
      const sheet = await storeAttendanceSheet(ctx, row, args.file, loginName);
      if (!sheet) throw new Error("Attendance စာရွက် သိမ်းလို့ မရပါ — ပြန်စမ်းပါ");
      ctx.invalidateQueries();
      const outcome = await runAiAttendanceRead(ctx, {
        userId: args.userId,
        period: args.period,
        payslipId: row.id,
        file: args.aiFile ?? args.file,
        hrmToken: args.hrmToken,
        viewerAuth: args.viewerAuth,
      });
      return {
        ok: true as const,
        sheet,
        aiStatus: outcome.status,
        ai: outcome.ai,
        note:
          outcome.status === "ok"
            ? `ပုံ attach လုပ်ပြီး ${outcome.note}`
            : `ပုံ attach လုပ်ပြီးပါပြီ — ${outcome.note}`,
      };
    },
  }),

  readAttendanceSheetAi: defineAction({
    description:
      "Runs the AI attendance-sheet read WITHOUT attaching anything — the 'AI နဲ့ ဖတ်မယ်' button on an already-attached photo and the retry after a failed read (the client re-sends the photo bytes; ctx.blobs has no read-bytes API). Same gates and preview contract as analyzeAttendanceSheet: verified login + HRM password re-auth token + hrm.ai_attendance + Admin toggle ON + ANTHROPIC_API_KEY present, all checked before any API call (refused = no call, no credit, Burmese note, manual entry unaffected); handwritten summary wins, MIS Late excluded, OvTim never Time OT, low-confidence figures flagged, warnings returned; nothing saves until the Admin confirms the preview through the payslip save. Attempts are logged (who/when/payslip/outcome).",
    request: z.object({
      userId: z.number().int().positive(),
      period: hrmPeriod,
      file: z.object({
        dataBase64: z.string().min(1).max(14000000),
        mimeType: z.string().max(120),
        name: z.string().trim().min(1).max(200),
      }),
      hrmToken: z.string().max(200).optional(),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      aiStatus: z.enum([
        "ok",
        "disabled",
        "no_key",
        "no_permission",
        "reauth_required",
        "not_photo",
        "failed",
      ]),
      ai: aiAttendanceOut.nullable(),
      note: z.string(),
    }),
    privileged: [websiteSyncContracts.readAttendanceSheetAi],
    async handler(ctx, args) {
      await requireAttendancePermission(ctx, args.viewerAuth);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select({ id: schema.payslips.id })
        .from(schema.payslips)
        .where(
          and(
            eq(schema.payslips.userId, args.userId),
            eq(schema.payslips.period, args.period),
          ),
        )
        .limit(1);
      const outcome = await runAiAttendanceRead(ctx, {
        userId: args.userId,
        period: args.period,
        payslipId: row?.id ?? null,
        file: args.file,
        hrmToken: args.hrmToken,
        viewerAuth: args.viewerAuth,
      });
      return {
        ok: true as const,
        aiStatus: outcome.status,
        ai: outcome.ai,
        note: outcome.note,
      };
    },
  }),

  setHrmAiAttendanceEnabled: defineAction({
    description:
      "Admin on/off switch for the AI attendance-sheet photo read (Pyae, 2026-12-12 — 'ပိတ်ခလုတ်ပါပါ ဆောက်ပေး'), shown in HRM Rules. Default ON but inert until ANTHROPIC_API_KEY is set on the server. OFF = the AI read refuses before any API call (zero credit use) and manual summary entry is the only flow; removing the env key disables it fully too. Payslips, attachments and the rest of HRM are unaffected either way, so the feature can be removed later cleanly. Permission-gated: hrm.manage (Admin always).",
    request: z.object({
      enabled: z.boolean(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), enabled: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; enabled: boolean }> {
      await requirePermission(
        ctx,
        args.viewerAuth,
        "hrm.manage",
        "AI auto ဖတ် ပိတ်/ဖွင့် ခွင့်",
      );
      await saveAppSetting(
        ctx,
        HRM_AI_ENABLED_KEY,
        args.enabled ? "on" : "off",
      );
      ctx.invalidateQueries();
      return { ok: true, enabled: args.enabled };
    },
  }),

  markPayslipPaid: defineAction({
    description:
      "Marks one draft payslip PAID (Pyae, 2026-12-12): stamps paid date/method/who from the login and writes ONE Salary expense row for the net pay in the same flow, so payroll lands in the Expense list, Expense Report and P&L automatically. The payslip then locks — edits need unmarkPayslipPaid first (which deletes that expense). Net pay must be above zero. Permission-gated: hrm.manage (Admin always).",
    request: z.object({
      payslipId: z.number().int().positive(),
      method: paymentMethod,
      paidDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "hrm.manage", "လစာ ပေးခွင့်");
      await requirePaymentMethod(ctx, args.method);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.payslips)
        .where(eq(schema.payslips.id, args.payslipId))
        .limit(1);
      if (!row) throw new Error("လစာစာရင်း မတွေ့ပါ");
      if (row.status === "paid") throw new Error("ဒီလစာ ပေးပြီးသားပါ");
      if (row.netPay <= 0)
        throw new Error("Net Pay က 0 အောက် ဖြစ်နေပါတယ် — လစာစာရင်း အရင် ပြန်စစ်ပါ");
      const [user] = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, row.userId))
        .limit(1);
      await ensureExpenseCategories(ctx);
      await db
        .insert(schema.expenseCategories)
        .values({ name: "Salary" })
        .onConflictDoNothing({ target: schema.expenseCategories.name });
      const ins = await db
        .insert(schema.expenses)
        .values({
          category: "Salary",
          amount: row.netPay,
          method: args.method,
          note: `လစာ ${row.period} — ${user?.name ?? `#${row.userId}`}`,
          expenseDate: args.paidDate,
        })
        .returning({ id: schema.expenses.id });
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      await db
        .update(schema.payslips)
        .set({
          status: "paid",
          paidAt: new Date(`${args.paidDate}T12:00:00`),
          paidMethod: args.method,
          paidBy: loginName,
          expenseId: ins[0]?.id ?? null,
          updatedBy: loginName,
          updatedAt: new Date(),
        })
        .where(eq(schema.payslips.id, row.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  unmarkPayslipPaid: defineAction({
    description:
      "Unmarks a PAID payslip back to draft (e.g. Target Bonus filled in around the 10th after salary went out): deletes the Salary expense row written at payment so P&L never double-counts, clears the paid stamps, and unlocks editing. Marking paid again writes a fresh expense at the new net pay. Permission-gated: hrm.manage (Admin always).",
    request: z.object({
      payslipId: z.number().int().positive(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requirePermission(ctx, args.viewerAuth, "hrm.manage", "လစာ Paid ပြန်ဖြုတ်ခွင့်");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.payslips)
        .where(eq(schema.payslips.id, args.payslipId))
        .limit(1);
      if (!row) throw new Error("လစာစာရင်း မတွေ့ပါ");
      if (row.status !== "paid") throw new Error("ဒီလစာ Paid မဖြစ်သေးပါ");
      if (row.expenseId !== null)
        await db.delete(schema.expenses).where(eq(schema.expenses.id, row.expenseId));
      const loginName = await verifiedLoginName(ctx, args.viewerAuth);
      await db
        .update(schema.payslips)
        .set({
          status: "draft",
          paidAt: null,
          paidMethod: "",
          paidBy: "",
          expenseId: null,
          updatedBy: loginName,
          updatedAt: new Date(),
        })
        .where(eq(schema.payslips.id, row.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getLeaveHome: defineAction({
    description:
      "HRM Leave home (Pyae, 2026-12-12): the login's own Annual/Medical balances for the chosen year (accrued 0.5/month + December top-up = 7/yr each, paid days used, unpaid excess, remaining), own leave requests with status and paid/unpaid split (including who submitted on their behalf, when an Admin/Manager did), the pending-approval queue when the login holds hrm.leave_approve (Manager/Admin — requester, dates, type, days, reason, projected paid/unpaid split, clinic fee + reimbursement state, the clinic-paper photo and the on-behalf submitter stamp; NO salary amounts ever), the Leave Summary when the login holds hrm.leave_summary (one row per permanent staff: Annual/Medical accrued/used/remaining, unpaid excess, clinic reimbursement paid that year, pending count, plus that year's leave history per person for the tap-to-expand view and Excel/CSV export), and the on-behalf staff picker when the login holds hrm.leave_on_behalf (active permanent staff with their Annual/Medical balances for the year, shown before submitting leave for them). Staff without those toggles receive only their own balance/history. Requires the HRM password re-auth token; permanent status comes from Salary Setup.",
    request: z.object({
      year: z.number().int().min(2020).max(2100),
      hrmToken: z.string().max(200).optional(),
      viewerAuth,
    }),
    response: z.object({
      year: z.number(),
      me: z.object({
        id: z.number(),
        name: z.string(),
        isPermanent: z.boolean(),
        leaveStartDate: z.string().nullable(),
      }),
      canRequest: z.boolean(),
      canApprove: z.boolean(),
      canSummary: z.boolean(),
      canManage: z.boolean(),
      canOnBehalf: z.boolean(),
      annual: leaveBalanceOut,
      medical: leaveBalanceOut,
      myRequests: z.array(leaveRequestOut),
      pendingApprovals: z.array(leaveRequestOut),
      // On-behalf picker (hrm.leave_on_behalf only): active permanent
      // staff + their balances for the chosen year.
      onBehalfStaff: z.array(
        z.object({
          userId: z.number(),
          userName: z.string(),
          annual: leaveBalanceOut,
          medical: leaveBalanceOut,
        }),
      ),
      summary: z.array(
        z.object({
          userId: z.number(),
          userName: z.string(),
          isActive: z.boolean(),
          annual: leaveBalanceOut,
          medical: leaveBalanceOut,
          unpaidExcessDays: z.number(),
          clinicReimbursementTotal: z.number(),
          pendingCount: z.number(),
          history: z.array(leaveRequestOut),
        }),
      ),
    }),
    async handler(ctx, args) {
      const login = await requireHrmLogin(ctx, args.viewerAuth, args.hrmToken);
      const perms = await viewerPermissions(ctx, args.viewerAuth);
      const canRequest = perms.has("hrm.leave_request");
      const canApprove = perms.has("hrm.leave_approve");
      const canSummary = perms.has("hrm.leave_summary");
      const canManage = perms.has("hrm.manage");
      const canOnBehalf = perms.has("hrm.leave_on_behalf");
      if (!canRequest && !canApprove && !canSummary && !canOnBehalf)
        throw new Error(
          "Leave ဝင်ခွင့် မရှိပါ — hrm.leave_request permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
        );
      const db = ctx.db<typeof schema>();
      const users = await db
        .select()
        .from(schema.staffUsers)
        .orderBy(asc(schema.staffUsers.name));
      const userById = new Map(users.map((u) => [u.id, u]));
      const me = userById.get(login.id);
      if (!me)
        throw new Error("Login session ကုန်သွားပါပြီ — Logout လုပ်ပြီး ပြန် Login ဝင်ပါ");
      const rows = await loadLeaveRows(ctx);
      const now = new Date();
      const asOfMonth =
        args.year < now.getFullYear()
          ? 12
          : args.year === now.getFullYear()
            ? now.getMonth() + 1
            : 0;
      const inYear = (r: LeaveRow) => Number(r.startDate.slice(0, 4)) === args.year;
      const myRequests = await Promise.all(
        rows
          .filter((r) => r.userId === me.id && inYear(r))
          .map((r) => toLeaveOut(ctx, r, me, rows)),
      );
      const pendingApprovals = canApprove
        ? await Promise.all(
            rows
              .filter((r) => r.status === "pending")
              .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id - b.id)
              .map((r) => {
                const u = userById.get(r.userId) ?? me;
                return toLeaveOut(ctx, r, u, rows);
              }),
          )
        : [];
      const summary = canSummary
        ? await Promise.all(
            users
              .filter((u) => u.isPermanent)
              .map(async (u) => {
                const annual = leaveBalance(u, rows, "annual", args.year, asOfMonth);
                const medical = leaveBalance(u, rows, "medical", args.year, asOfMonth);
                let clinicTotal = 0;
                for (let m = 1; m <= 12; m++) {
                  const period = `${args.year}-${String(m).padStart(2, "0")}`;
                  clinicTotal += clinicClaimOfMonth(rows, u.id, period)?.amount ?? 0;
                }
                const history = await Promise.all(
                  rows
                    .filter((r) => r.userId === u.id && inYear(r))
                    .map((r) => toLeaveOut(ctx, r, u, rows)),
                );
                return {
                  userId: u.id,
                  userName: u.name,
                  isActive: u.isActive,
                  annual,
                  medical,
                  unpaidExcessDays: annual.unpaidExcess + medical.unpaidExcess,
                  clinicReimbursementTotal: clinicTotal,
                  pendingCount: rows.filter(
                    (r) => r.userId === u.id && r.status === "pending",
                  ).length,
                  history,
                };
              }),
          )
        : [];
      const onBehalfStaff = canOnBehalf
        ? users
            .filter((u) => u.isPermanent && u.isActive)
            .map((u) => ({
              userId: u.id,
              userName: u.name,
              annual: leaveBalance(u, rows, "annual", args.year, asOfMonth),
              medical: leaveBalance(u, rows, "medical", args.year, asOfMonth),
            }))
        : [];
      return {
        year: args.year,
        me: {
          id: me.id,
          name: me.name,
          isPermanent: me.isPermanent,
          leaveStartDate: me.leaveStartDate,
        },
        canRequest,
        canApprove,
        canSummary,
        canManage,
        canOnBehalf,
        annual: leaveBalance(me, rows, "annual", args.year, asOfMonth),
        medical: leaveBalance(me, rows, "medical", args.year, asOfMonth),
        myRequests,
        pendingApprovals,
        onBehalfStaff,
        summary,
      };
    },
  }),

  requestLeave: defineAction({
    description:
      "Submits an Annual/Medical leave request (Pyae, 2026-12-12): full-day date range or half-day 0.5 on one date, reason required. Medical requires the clinic-paper photo attached (JPEG/PNG/WebP, stored as an owned blob) plus the clinic fee amount — without the photo the request is refused. Non-permanent staff are refused with a clear message; overlapping pending/approved leave and dates before the leave-start date are refused. The request starts pending for a Manager/Admin to approve; the response carries the projected paid/unpaid split (portion beyond the balance accrued by the leave date becomes Unpaid Leave). Own request requires hrm.leave_request; with forUserId naming another permanent staff member it is an on-behalf submit requiring hrm.leave_on_behalf (Admin/Manager) — same form/rules, the submitter is stamped as submittedBy on the request, and it still starts pending for normal approval. Requires the HRM password re-auth token.",
    request: z.object({
      // On-behalf target: omit (or own id) for a self-request.
      forUserId: z.number().int().positive().optional(),
      type: z.enum(["annual", "medical"]),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      isHalfDay: z.boolean().default(false),
      reason: z.string().trim().min(1, "အကြောင်းရင်း ရေးရပါမယ်").max(300),
      clinicFee: z.number().int().min(0).max(100000000).default(0),
      attachment: z
        .object({
          dataBase64: z.string().min(1).max(12000000),
          mimeType: z.string().max(80),
          name: z.string().max(200),
        })
        .optional(),
      hrmToken: z.string().max(200).optional(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true), request: leaveRequestOut }),
    async handler(ctx, args) {
      const login = await requireHrmLogin(ctx, args.viewerAuth, args.hrmToken);
      const targetId = args.forUserId ?? login.id;
      const onBehalf = targetId !== login.id;
      const perms = await viewerPermissions(ctx, args.viewerAuth);
      if (!onBehalf && !perms.has("hrm.leave_request"))
        throw new Error(
          "Leave တင်ခွင့် မရှိပါ — hrm.leave_request permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)",
        );
      const db = ctx.db<typeof schema>();
      const [me] = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, targetId))
        .limit(1);
      if (!me)
        throw new Error(
          onBehalf
            ? "ဝန်ထမ်း မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ"
            : "Login session ကုန်သွားပါပြီ — Logout လုပ်ပြီး ပြန် Login ဝင်ပါ",
        );
      const refusal = leaveRequestRefusal({
        loggedIn: true,
        isPermanent: me.isPermanent,
        type: args.type,
        hasAttachment: !!args.attachment,
        onBehalf,
        hasOnBehalfPermission: perms.has("hrm.leave_on_behalf"),
        targetName: me.name,
      });
      if (refusal) throw new Error(refusal);
      if (!me.leaveStartDate)
        throw new Error(
          onBehalf
            ? `${me.name} ရဲ့ Leave စရက် မသတ်မှတ်ရသေးပါ — Salary Setup မှာ သတ်မှတ်ပါ`
            : "Leave စရက် မသတ်မှတ်ရသေးပါ — Admin ကို Salary Setup မှာ သတ်မှတ်ခိုင်းပါ",
        );
      if (args.startDate < me.leaveStartDate)
        throw new Error(
          `Leave စရက် ${me.leaveStartDate} မတိုင်ခင် ရက်အတွက် Leave တင်လို့ မရပါ`,
        );
      if (args.startDate.slice(0, 4) !== args.endDate.slice(0, 4))
        throw new Error(
          "နှစ်ကူးတဲ့ Leave ကို နှစ်အလိုက် ခွဲတင်ပါ (ဒီနှစ်ပိုင်း / နောက်နှစ်ပိုင်း)",
        );
      let days: number;
      if (args.isHalfDay) {
        if (args.endDate !== args.startDate)
          throw new Error("နေ့ဝက် (0.5) Leave က တစ်ရက်တည်းပဲ ရွေးရပါမယ်");
        days = 0.5;
      } else {
        days = leaveDayCount(args.startDate, args.endDate);
        if (days === 0)
          throw new Error("Leave ရက်စွဲ မှားနေပါတယ် — ပြီးဆုံးရက်က စရက်ထက် စောလို့ မရပါ");
        if (days > 62)
          throw new Error("Leave တစ်ခါတင် အများဆုံး ၆၂ ရက်ပဲ ရပါတယ်");
      }
      const rows = await loadLeaveRows(ctx);
      const overlap = rows.find(
        (r) =>
          r.userId === me.id &&
          (r.status === "pending" || r.status === "approved") &&
          r.startDate <= args.endDate &&
          args.startDate <= r.endDate,
      );
      if (overlap)
        throw new Error(
          `အဲ့ရက်တွေမှာ Leave တင်ထားပြီးသား ရှိပါတယ် (${overlap.startDate} ~ ${overlap.endDate}) — ရက်ထပ်လို့ မရပါ`,
        );
      let attachmentBlobKey: string | null = null;
      let attachmentName = "";
      let attachmentMime = "";
      if (args.type === "medical" && args.attachment) {
        const ext = LEAVE_ATTACHMENT_MIMES[args.attachment.mimeType];
        if (!ext)
          throw new Error("ဆေးခန်းစာရွက် ပုံက JPG / PNG / WebP ပဲ ရပါတယ်");
        const binary = atob(args.attachment.dataBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        attachmentBlobKey = `leave-clinic/${me.id}-${Date.now()}.${ext}`;
        await ctx.blobs.put(attachmentBlobKey, bytes, {
          contentType: args.attachment.mimeType,
        });
        attachmentName = args.attachment.name.slice(0, 200);
        attachmentMime = args.attachment.mimeType;
      }
      const ins = await db
        .insert(schema.leaveRequests)
        .values({
          userId: me.id,
          type: args.type,
          startDate: args.startDate,
          endDate: args.endDate,
          days,
          isHalfDay: args.isHalfDay,
          reason: args.reason,
          clinicFee: args.type === "medical" ? args.clinicFee : 0,
          attachmentBlobKey,
          attachmentName,
          attachmentMime,
          status: "pending",
          ...leaveSubmittedBy(login, me.id),
        })
        .returning();
      const row = ins[0];
      if (!row) throw new Error("Leave တင်လို့ မရပါ — ပြန်စမ်းပါ");
      ctx.invalidateQueries();
      return {
        ok: true as const,
        request: await toLeaveOut(ctx, row, me, [...rows, row]),
      };
    },
  }),

  cancelLeave: defineAction({
    description:
      "Cancels the logged-in staff member's OWN pending leave request (Pyae, 2026-12-12). Approved/rejected requests and other people's requests cannot be cancelled here. Requires the HRM password re-auth token.",
    request: z.object({
      requestId: z.number().int().positive(),
      hrmToken: z.string().max(200).optional(),
      viewerAuth,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const login = await requireHrmLogin(ctx, args.viewerAuth, args.hrmToken);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.leaveRequests)
        .where(eq(schema.leaveRequests.id, args.requestId))
        .limit(1);
      if (!row || row.userId !== login.id)
        throw new Error("ကိုယ့် Leave request မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
      if (row.status !== "pending")
        throw new Error("Pending ဖြစ်နေတဲ့ Leave ပဲ cancel လုပ်လို့ ရပါတယ်");
      await db
        .update(schema.leaveRequests)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(eq(schema.leaveRequests.id, row.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  decideLeave: defineAction({
    description:
      "Approves or rejects one pending leave request (Pyae, 2026-12-12 — Manager or Admin, whoever is available; hrm.leave_approve). The approver + time are stamped; rejection needs a reason; nobody decides their own request. Approval freezes the paid/unpaid split (beyond the balance accrued by the leave date = Unpaid Leave excess) and re-merges it into that month's DRAFT payslip immediately (unpaid excess deduction, Attendance allowance loss, first medical claim's clinic reimbursement up to 10,000 once per month); when that payslip is already PAID the response flags payslipPaid so payroll knows to unmark and re-save. Requires the HRM password re-auth token. No salary amounts are returned.",
    request: z.object({
      requestId: z.number().int().positive(),
      approve: z.boolean(),
      rejectReason: z.string().trim().max(300).default(""),
      hrmToken: z.string().max(200).optional(),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      request: leaveRequestOut,
      payslipPaid: z.boolean(),
    }),
    async handler(ctx, args) {
      const login = await requireHrmLogin(ctx, args.viewerAuth, args.hrmToken);
      await requirePermission(
        ctx,
        args.viewerAuth,
        "hrm.leave_approve",
        "Leave approve လုပ်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.leaveRequests)
        .where(eq(schema.leaveRequests.id, args.requestId))
        .limit(1);
      if (!row) throw new Error("Leave request မတွေ့ပါ — စာရင်းကို ပြန်ဖွင့်ပြီး စမ်းပါ");
      if (row.status !== "pending")
        throw new Error("ဒီ Leave က ဆုံးဖြတ်ပြီးသားပါ — စာရင်းကို ပြန်ဖွင့်ပါ");
      if (row.userId === login.id)
        throw new Error(
          "ကိုယ့် Leave ကို ကိုယ်တိုင် approve လုပ်လို့ မရပါ — တခြား Manager/Admin ကို ဆုံးဖြတ်ခိုင်းပါ",
        );
      if (!args.approve && !args.rejectReason)
        throw new Error("Reject လုပ်ရင် အကြောင်းရင်း ရေးရပါမယ်");
      const [owner] = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, row.userId))
        .limit(1);
      if (!owner) throw new Error("ဝန်ထမ်း မတွေ့ပါ");
      const rows = await loadLeaveRows(ctx);
      const split = args.approve
        ? leaveSplit(owner, rows, row)
        : { paidDays: 0, unpaidDays: 0 };
      await db
        .update(schema.leaveRequests)
        .set({
          status: args.approve ? "approved" : "rejected",
          paidDays: split.paidDays,
          unpaidDays: split.unpaidDays,
          decidedBy: login.name,
          decidedById: login.id,
          decidedAt: new Date(),
          rejectReason: args.approve ? "" : args.rejectReason,
          updatedAt: new Date(),
        })
        .where(eq(schema.leaveRequests.id, row.id));
      let payslipPaid = false;
      if (args.approve) {
        // Merge into every month the leave touches (range may cross
        // a month end).
        const periods = new Set<string>([
          row.startDate.slice(0, 7),
          row.endDate.slice(0, 7),
        ]);
        for (const period of periods) {
          const r = await refreshDraftPayslipLeave(ctx, row.userId, period, login.name);
          if (r === "paid") payslipPaid = true;
        }
      }
      const [saved] = await db
        .select()
        .from(schema.leaveRequests)
        .where(eq(schema.leaveRequests.id, row.id))
        .limit(1);
      if (!saved) throw new Error("Leave ဆုံးဖြတ်ချက် သိမ်းလို့ မရပါ — ပြန်စမ်းပါ");
      ctx.invalidateQueries();
      return {
        ok: true as const,
        request: await toLeaveOut(ctx, saved, owner, await loadLeaveRows(ctx)),
        payslipPaid,
      };
    },
  }),

  applyAnnualLeavePayout: defineAction({
    description:
      "Year-end Annual leave payout (Pyae, 2026-12-12): adds the employee's unused Annual days for the year (accrued minus paid Annual used) as an earning row on the December payslip at Basic ÷ 26 × unused days, labelled Annual Leave Payout. Admin payroll action (hrm.manage), once only and idempotent — applying again returns the already-applied figures unchanged. Unused Medical leave expires with no payout and no carry. Refuses when the December payslip is already PAID (unmark first). Requires the HRM password re-auth token.",
    request: z.object({
      userId: z.number().int().positive(),
      year: z.number().int().min(2020).max(2100),
      hrmToken: z.string().max(200).optional(),
      viewerAuth,
    }),
    response: z.object({
      ok: z.literal(true),
      alreadyApplied: z.boolean(),
      unusedDays: z.number(),
      amount: z.number(),
    }),
    async handler(ctx, args) {
      const login = await requireHrmLogin(ctx, args.viewerAuth, args.hrmToken);
      await requirePermission(
        ctx,
        args.viewerAuth,
        "hrm.manage",
        "Annual Leave payout လုပ်ခွင့်",
      );
      const db = ctx.db<typeof schema>();
      const [emp] = await db
        .select()
        .from(schema.staffUsers)
        .where(eq(schema.staffUsers.id, args.userId))
        .limit(1);
      if (!emp) throw new Error("ဝန်ထမ်း မတွေ့ပါ");
      if (!emp.isPermanent)
        throw new Error("Permanent ဝန်ထမ်းပဲ Annual Leave payout ရပါတယ်");
      const period = `${args.year}-12`;
      const payslip = await ensurePayslipRow(ctx, emp.id, period, login.name);
      if (payslip.annualLeavePayoutApplied)
        return {
          ok: true as const,
          alreadyApplied: true,
          unusedDays: payslip.annualLeavePayoutDays,
          amount: payslip.annualLeavePayoutAmount,
        };
      if (payslip.status === "paid")
        throw new Error(
          "December လစာ ပေးပြီးသားပါ — Payout ထည့်ချင်ရင် Paid အရင် ပြန်ဖြုတ်ပါ",
        );
      const rows = await loadLeaveRows(ctx);
      const accrued = accruedForYear(emp.leaveStartDate, args.year);
      const usedPaid = rows
        .filter(
          (r) =>
            r.userId === emp.id &&
            r.type === "annual" &&
            r.status === "approved" &&
            Number(r.startDate.slice(0, 4)) === args.year,
        )
        .reduce((s, r) => s + r.paidDays, 0);
      const unusedDays = Math.max(0, accrued - usedPaid);
      const rules = await loadHrmRules(ctx);
      const basic = payslip.basic || emp.basicSalary || 0;
      const amount = annualLeavePayout(basic, unusedDays, rules.workDaysPerMonth);
      const inputs: PayslipInputs = {
        ...inputsOfRow(payslip),
        annualLeavePayoutAmount: amount,
      };
      const amounts = computePayslip(snapshotOfRow(payslip), inputs);
      await db
        .update(schema.payslips)
        .set({
          annualLeavePayoutDays: unusedDays,
          annualLeavePayoutAmount: amount,
          annualLeavePayoutApplied: true,
          ...amounts,
          updatedBy: login.name,
          updatedAt: new Date(),
        })
        .where(eq(schema.payslips.id, payslip.id));
      ctx.invalidateQueries();
      return {
        ok: true as const,
        alreadyApplied: false,
        unusedDays,
        amount,
      };
    },
  }),

} satisfies ActionsModule;
