// Muse read-only connection (Pyae, 2026-12-12 — "pos ကို muse နဲ့
// ချိတ်တာ ဆောက်ပေး တခုခု report လာတင်ပီဆို ငါလုပ်ခိုင်းမှ
// လုပ်တာမျိုးလုပ်ပေးနော်").
//
// Pyae asks Muse in chat for a report; Muse reads it from the
// production POS over GET /api/muse/* with `Authorization: Bearer
// <token>`. The POS side is purely a read API: GET only, no write
// endpoints at all, nothing scheduled, nothing proactive — a call
// happens only when Pyae asked Muse for a report. The production
// server (production/server.ts) routes /api/muse/* here; the demo
// artifact has no such route (its only boundary is actions), so the
// Settings → Muse Connection section manages the switch/token in
// both, and the API itself serves from production.
//
// Gates, all checked here before any data is read:
//   - the Admin on/off switch (app_settings muse_connection_enabled,
//     default OFF) — OFF refuses everything with 403, token or not;
//   - a Bearer token whose SHA-256 hash matches the stored hash
//     (app_settings muse_token_hash — the token itself is shown once
//     in Settings at generate time and never stored, logged or
//     returned again); missing/malformed/wrong = 401, no data;
//   - a per-IP rate limit (120 calls/min overall, 30 failed-auth
//     attempts/min) — over the limit = 429.
// Every call is logged (endpoint + HTTP status + time, never the
// token or query string) in muse_api_calls for the Settings
// last-used / recent-calls display; rows older than 90 days prune.
//
// All amounts are Ks (MMK integers, exactly as stored). All dates
// are Asia/Yangon calendar dates (UTC+06:30, no DST): a sale belongs
// to the Yangon day its created_at falls in, an expense to its
// entered expense_date (creation Yangon day for legacy auto rows —
// the same effective-date rule as the P&L).
import type { Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import * as schema from "./schema";

// ---------- settings keys (app_settings) ----------

export const MUSE_ENABLED_KEY = "muse_connection_enabled";
export const MUSE_TOKEN_HASH_KEY = "muse_token_hash";
export const MUSE_TOKEN_CREATED_AT_KEY = "muse_token_created_at";
export const MUSE_TOKEN_CREATED_BY_KEY = "muse_token_created_by";
export const MUSE_LAST_USED_AT_KEY = "muse_last_used_at";
export const MUSE_LAST_ENDPOINT_KEY = "muse_last_endpoint";

/** The Roles-editor permission that manages the connection (Settings
 * → Muse Connection). Admin holds every key; default off for every
 * non-Admin role. */
export const MUSE_PERMISSION_KEY = "settings.muse_connection";

// ---------- Yangon dates ----------

/** Asia/Yangon is UTC+06:30 year-round (no daylight saving). */
export const YANGON_OFFSET_MS = (6 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The Yangon calendar date (YYYY-MM-DD) an instant falls in. */
export function yangonDateStr(instant: Date): string {
  const shifted = new Date(instant.getTime() + YANGON_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Epoch ms of Yangon midnight at the start of a YYYY-MM-DD date. */
export function yangonDayStartMs(dateStr: string): number {
  const [y = 1970, m = 1, d = 1] = dateStr.split("-").map(Number);
  return Date.UTC(y, m - 1, d) - YANGON_OFFSET_MS;
}

/** YYYY-MM-DD shifted by whole days. */
export function addDaysStr(dateStr: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = dateStr.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d) + days * DAY_MS);
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/** Whole days from one YYYY-MM-DD to another (to − from). */
export function daysBetweenStr(from: string, to: string): number {
  return Math.round(
    (yangonDayStartMs(to) - yangonDayStartMs(from)) / DAY_MS,
  );
}

/** Strict YYYY-MM-DD that is also a real calendar date. */
export function isValidDateStr(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return addDaysStr(value, 0) === value;
}

/** Strict YYYY-MM with a real month. */
export function isValidMonthStr(value: string): boolean {
  const m = /^(\d{4})-(\d{2})$/.exec(value);
  if (!m) return false;
  const month = Number(m[2]);
  return month >= 1 && month <= 12;
}

// ---------- token ----------

/** A fresh token: `bmp_` + 48 hex chars (24 random bytes). Shown to
 * the Admin ONCE in Settings; only its hash is ever stored. */
export function generateMuseToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const hex = [...bytes]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `bmp_${hex}`;
}

export async function hashMuseToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Constant-time string equality (for hash comparison). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The token from an `Authorization: Bearer <token>` header, or null
 * when the header is missing/malformed. */
export function parseBearerToken(header: string | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m?.[1] ?? null;
}

export type MuseAuthFailure = { status: number; error: string; message: string };

/** The auth decision, pure for unit tests. `providedHash` is the
 * SHA-256 of the presented token, or null when no well-formed Bearer
 * token was presented. Returns null when the call may proceed.
 * Switch OFF refuses before the token is even considered, so a
 * disabled connection never leaks whether a token was right. */
export function museAuthDecision(input: {
  enabled: boolean;
  storedHash: string;
  providedHash: string | null;
}): MuseAuthFailure | null {
  if (!input.enabled)
    return {
      status: 403,
      error: "muse_connection_disabled",
      message:
        "The Muse connection is switched OFF in POS Settings → Muse Connection.",
    };
  if (!input.storedHash)
    return {
      status: 401,
      error: "no_token_configured",
      message:
        "No Muse token has been generated yet (POS Settings → Muse Connection).",
    };
  if (
    input.providedHash === null ||
    !timingSafeEqual(input.providedHash, input.storedHash)
  )
    return {
      status: 401,
      error: "unauthorized",
      message: "Missing or incorrect Bearer token.",
    };
  return null;
}

// ---------- rate limit ----------

/** Fixed-window per-key rate limiter (one POS process, in memory —
 * a restart simply resets the windows). */
export class MuseRateLimiter {
  private windows = new Map<string, { startMs: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** True when this call is within the limit (and counts it). */
  check(key: string, nowMs: number): boolean {
    const existing = this.windows.get(key);
    if (!existing || nowMs - existing.startMs >= this.windowMs) {
      if (this.windows.size > 1000) this.windows.clear();
      this.windows.set(key, { startMs: nowMs, count: 1 });
      return true;
    }
    existing.count += 1;
    return existing.count <= this.limit;
  }
}

const overallLimiter = new MuseRateLimiter(120, 60_000);
const authFailureLimiter = new MuseRateLimiter(30, 60_000);

// ---------- connection state (Settings actions + API gate) ----------

async function loadMuseSettings(
  ctx: Ctx,
): Promise<Map<string, string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ key: schema.appSettings.key, value: schema.appSettings.value })
    .from(schema.appSettings)
    .where(
      inArray(schema.appSettings.key, [
        MUSE_ENABLED_KEY,
        MUSE_TOKEN_HASH_KEY,
        MUSE_TOKEN_CREATED_AT_KEY,
        MUSE_TOKEN_CREATED_BY_KEY,
        MUSE_LAST_USED_AT_KEY,
        MUSE_LAST_ENDPOINT_KEY,
      ]),
    );
  return new Map(rows.map((r) => [r.key, r.value]));
}

async function saveMuseSettings(
  ctx: Ctx,
  entries: { key: string; value: string }[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const entry of entries) {
    await db
      .insert(schema.appSettings)
      .values(entry)
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: entry.value },
      });
  }
}

export type MuseConnectionState = {
  enabled: boolean;
  hasToken: boolean;
  tokenCreatedAt: string | null;
  tokenCreatedBy: string;
  lastUsedAt: string | null;
  lastEndpoint: string;
  recentCalls: { endpoint: string; status: number; at: string }[];
};

/** What Settings → Muse Connection shows. Never includes the token
 * or its hash. */
export async function loadMuseConnectionState(
  ctx: Ctx,
): Promise<MuseConnectionState> {
  const map = await loadMuseSettings(ctx);
  const db = ctx.db<typeof schema>();
  const calls = await db
    .select({
      endpoint: schema.museApiCalls.endpoint,
      status: schema.museApiCalls.status,
      createdAt: schema.museApiCalls.createdAt,
    })
    .from(schema.museApiCalls)
    .orderBy(desc(schema.museApiCalls.id))
    .limit(10);
  return {
    enabled: map.get(MUSE_ENABLED_KEY) === "on",
    hasToken: Boolean(map.get(MUSE_TOKEN_HASH_KEY)),
    tokenCreatedAt: map.get(MUSE_TOKEN_CREATED_AT_KEY) || null,
    tokenCreatedBy: map.get(MUSE_TOKEN_CREATED_BY_KEY) ?? "",
    lastUsedAt: map.get(MUSE_LAST_USED_AT_KEY) || null,
    lastEndpoint: map.get(MUSE_LAST_ENDPOINT_KEY) ?? "",
    recentCalls: calls.map((c) => ({
      endpoint: c.endpoint,
      status: c.status,
      at: c.createdAt.toISOString(),
    })),
  };
}

export async function setMuseConnectionEnabled(
  ctx: Ctx,
  enabled: boolean,
): Promise<void> {
  await saveMuseSettings(ctx, [
    { key: MUSE_ENABLED_KEY, value: enabled ? "on" : "off" },
  ]);
}

/** Generate (or regenerate — the old token dies the moment the new
 * hash lands) and return the plaintext token for its one showing. */
export async function generateAndStoreMuseToken(
  ctx: Ctx,
  createdBy: string,
): Promise<string> {
  const token = generateMuseToken();
  await saveMuseSettings(ctx, [
    { key: MUSE_TOKEN_HASH_KEY, value: await hashMuseToken(token) },
    { key: MUSE_TOKEN_CREATED_AT_KEY, value: new Date().toISOString() },
    { key: MUSE_TOKEN_CREATED_BY_KEY, value: createdBy },
  ]);
  return token;
}

/** Revoke: the stored hash is cleared, so every presented token
 * fails from the next call. The on/off switch is left as it is. */
export async function revokeMuseToken(ctx: Ctx): Promise<void> {
  await saveMuseSettings(ctx, [
    { key: MUSE_TOKEN_HASH_KEY, value: "" },
    { key: MUSE_TOKEN_CREATED_AT_KEY, value: "" },
    { key: MUSE_TOKEN_CREATED_BY_KEY, value: "" },
  ]);
}

// ---------- report endpoints ----------

class MuseApiError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

function badParams(message: string): MuseApiError {
  return new MuseApiError(400, "invalid_params", message);
}

/** Parse ?from&to (both optional; defaults to the last 30 Yangon
 * days including today). Range is capped at 366 days. */
export function parseDateRange(
  params: URLSearchParams,
  today: string,
): { from: string; to: string } {
  const to = params.get("to") ?? today;
  const from = params.get("from") ?? addDaysStr(to, -29);
  if (!isValidDateStr(from))
    throw badParams(`from must be a YYYY-MM-DD date, got "${from}"`);
  if (!isValidDateStr(to))
    throw badParams(`to must be a YYYY-MM-DD date, got "${to}"`);
  if (from > to) throw badParams(`from (${from}) is after to (${to})`);
  if (daysBetweenStr(from, to) > 365)
    throw badParams("date range is longer than 366 days");
  return { from, to };
}

function parseIntParam(
  params: URLSearchParams,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw badParams(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

async function locationNames(ctx: Ctx): Promise<Map<string, string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      code: schema.businessLocations.code,
      name: schema.businessLocations.name,
    })
    .from(schema.businessLocations);
  return new Map(rows.map((r) => [r.code, r.name]));
}

type SaleRowLite = {
  id: number;
  total: number;
  location: string;
  paymentMethod: string;
  amountPaid: number;
  changeGiven: number;
  createdAt: Date;
};

/** Completed vouchers in [fromMs, toMs). Voided vouchers never count
 * anywhere in these reports — same rule as the dashboard/reports. */
async function completedSalesInRange(
  ctx: Ctx,
  fromMs: number,
  toMs: number,
): Promise<SaleRowLite[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select({
      id: schema.sales.id,
      total: schema.sales.total,
      location: schema.sales.location,
      paymentMethod: schema.sales.paymentMethod,
      amountPaid: schema.sales.amountPaid,
      changeGiven: schema.sales.changeGiven,
      createdAt: schema.sales.createdAt,
    })
    .from(schema.sales)
    .where(
      and(
        eq(schema.sales.status, "completed"),
        gte(schema.sales.createdAt, new Date(fromMs)),
        lt(schema.sales.createdAt, new Date(toMs)),
      ),
    );
}

/** Per-day / per-location / per-payment-method aggregation of
 * voucher rows, pure for unit tests. byDay covers every day in
 * [from, to] (zero days included). byPaymentMethod groups the
 * voucher total by the voucher's "Payment by" method. */
export function aggregateSales(
  rows: { total: number; location: string; paymentMethod: string; createdAtMs: number }[],
  from: string,
  to: string,
  locationName: (code: string) => string,
) {
  const dayCount = daysBetweenStr(from, to) + 1;
  const byDay = Array.from({ length: dayCount }, (_, i) => ({
    date: addDaysStr(from, i),
    salesTotal: 0,
    voucherCount: 0,
  }));
  const byLocationMap = new Map<string, { salesTotal: number; voucherCount: number }>();
  const byMethodMap = new Map<string, { salesTotal: number; voucherCount: number }>();
  let totalSales = 0;
  for (const row of rows) {
    totalSales += row.total;
    const dayIndex = Math.floor(
      (row.createdAtMs - yangonDayStartMs(from)) / DAY_MS,
    );
    const day = byDay[dayIndex];
    if (day) {
      day.salesTotal += row.total;
      day.voucherCount += 1;
    }
    const loc = byLocationMap.get(row.location) ?? { salesTotal: 0, voucherCount: 0 };
    loc.salesTotal += row.total;
    loc.voucherCount += 1;
    byLocationMap.set(row.location, loc);
    const method = byMethodMap.get(row.paymentMethod) ?? { salesTotal: 0, voucherCount: 0 };
    method.salesTotal += row.total;
    method.voucherCount += 1;
    byMethodMap.set(row.paymentMethod, method);
  }
  return {
    totalSales,
    voucherCount: rows.length,
    byDay,
    byLocation: [...byLocationMap.entries()]
      .map(([location, v]) => ({
        location,
        locationName: locationName(location),
        ...v,
      }))
      .sort((a, b) => b.salesTotal - a.salesTotal),
    byPaymentMethod: [...byMethodMap.entries()]
      .map(([method, v]) => ({ method, ...v }))
      .sort((a, b) => b.salesTotal - a.salesTotal),
  };
}

/** Customer due over completed vouchers, pure for unit tests: each
 * voucher's unpaid remainder (total − counter payment net of change
 * − recorded sale payments, floored at 0 per voucher) — the same
 * rule as Home → Customer Due. */
export function customerDueTotal(
  sales: { id: number; total: number; amountPaid: number; changeGiven: number }[],
  paidBySaleId: Map<number, number>,
): { customerDue: number; vouchersWithDue: number } {
  let customerDue = 0;
  let vouchersWithDue = 0;
  for (const s of sales) {
    const paid =
      Math.max(0, s.amountPaid - s.changeGiven) +
      (paidBySaleId.get(s.id) ?? 0);
    const due = Math.max(0, s.total - paid);
    customerDue += due;
    if (due > 0) vouchersWithDue += 1;
  }
  return { customerDue, vouchersWithDue };
}

async function salePaymentsBySale(ctx: Ctx): Promise<Map<number, number>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      saleId: schema.salePayments.saleId,
      total: sql<number>`coalesce(sum(${schema.salePayments.amount}), 0)`,
    })
    .from(schema.salePayments)
    .groupBy(schema.salePayments.saleId);
  return new Map(rows.map((r) => [r.saleId, Number(r.total)]));
}

/** Purchase due, mirroring Home → Purchase Due: every supplier's
 * computed due (opening balance + linked purchases − supplier
 * payments − per-purchase payments, floored at 0) plus the dues of
 * purchases not linked to a supplier. */
async function purchaseDueTotal(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const [suppliers, purchases, purchasePayments, supplierPayments] =
    await Promise.all([
      db
        .select({
          id: schema.suppliers.id,
          openingBalance: schema.suppliers.openingBalance,
        })
        .from(schema.suppliers),
      db
        .select({
          id: schema.purchases.id,
          supplierId: schema.purchases.supplierId,
          totalCost: schema.purchases.totalCost,
        })
        .from(schema.purchases),
      db
        .select({
          purchaseId: schema.purchasePayments.purchaseId,
          amount: schema.purchasePayments.amount,
        })
        .from(schema.purchasePayments),
      db
        .select({
          supplierId: schema.supplierPayments.supplierId,
          amount: schema.supplierPayments.amount,
        })
        .from(schema.supplierPayments),
    ]);
  const paidByPurchase = new Map<number, number>();
  for (const p of purchasePayments)
    paidByPurchase.set(
      p.purchaseId,
      (paidByPurchase.get(p.purchaseId) ?? 0) + p.amount,
    );
  const paidBySupplier = new Map<number, number>();
  for (const p of supplierPayments)
    paidBySupplier.set(
      p.supplierId,
      (paidBySupplier.get(p.supplierId) ?? 0) + p.amount,
    );
  let due = 0;
  for (const sup of suppliers) {
    let purchased = 0;
    let purchasePaid = 0;
    for (const pur of purchases) {
      if (pur.supplierId !== sup.id) continue;
      purchased += pur.totalCost;
      purchasePaid += paidByPurchase.get(pur.id) ?? 0;
    }
    const balance =
      sup.openingBalance +
      purchased -
      (paidBySupplier.get(sup.id) ?? 0) -
      purchasePaid;
    due += Math.max(0, balance);
  }
  for (const pur of purchases) {
    if (pur.supplierId !== null) continue;
    due += Math.max(0, pur.totalCost - (paidByPurchase.get(pur.id) ?? 0));
  }
  return due;
}

type LowStockRow = {
  type: "product" | "stationery";
  productName: string;
  optionName: string;
  brand: string;
  sku: string;
  barcode: string;
  location: string | null;
  locationName: string | null;
  qty: number;
  threshold: number;
};

/** Low-stock rows. Products: per option per location, qty at or
 * below the threshold (the product's own low-stock threshold, or
 * the caller's override), counting a location only where the option
 * has batch presence — the dashboard's low-stock rule, so a product
 * never stocked at a location is not "low" there. Stationery: total
 * qty at or below the reorder level (or the override), flagged
 * type:"stationery" with no location. */
async function lowStockRows(
  ctx: Ctx,
  thresholdOverride: number | null,
): Promise<LowStockRow[]> {
  const db = ctx.db<typeof schema>();
  const names = await locationNames(ctx);
  const [products, options, batches, stnItems, stnBatches] =
    await Promise.all([
      db
        .select({
          id: schema.products.id,
          name: schema.products.name,
          brand: schema.products.brand,
          lowStockThreshold: schema.products.lowStockThreshold,
          active: schema.products.active,
        })
        .from(schema.products),
      db
        .select({
          id: schema.productOptions.id,
          productId: schema.productOptions.productId,
          name: schema.productOptions.name,
          sku: schema.productOptions.sku,
          barcode: schema.productOptions.barcode,
        })
        .from(schema.productOptions),
      db
        .select({
          optionId: schema.batches.optionId,
          location: schema.batches.location,
          qtyRemaining: schema.batches.qtyRemaining,
        })
        .from(schema.batches),
      db
        .select({
          id: schema.stationeryItems.id,
          name: schema.stationeryItems.name,
          sku: schema.stationeryItems.sku,
          reorderLevel: schema.stationeryItems.reorderLevel,
          active: schema.stationeryItems.active,
        })
        .from(schema.stationeryItems),
      db
        .select({
          itemId: schema.stationeryBatches.itemId,
          qtyRemaining: schema.stationeryBatches.qtyRemaining,
        })
        .from(schema.stationeryBatches),
    ]);
  const productById = new Map(products.map((p) => [p.id, p]));
  const stockByOptionLocation = new Map<string, number>();
  for (const b of batches) {
    const key = `${b.optionId}:${b.location}`;
    stockByOptionLocation.set(
      key,
      (stockByOptionLocation.get(key) ?? 0) + b.qtyRemaining,
    );
  }
  const rows: LowStockRow[] = [];
  for (const option of options) {
    const product = productById.get(option.productId);
    if (!product || !product.active) continue;
    const threshold = thresholdOverride ?? product.lowStockThreshold;
    for (const [key, qty] of stockByOptionLocation) {
      const sep = key.indexOf(":");
      if (Number(key.slice(0, sep)) !== option.id) continue;
      if (qty > threshold) continue;
      const location = key.slice(sep + 1);
      rows.push({
        type: "product",
        productName: product.name,
        optionName: option.name,
        brand: product.brand,
        sku: option.sku,
        barcode: option.barcode,
        location,
        locationName: names.get(location) ?? location,
        qty,
        threshold,
      });
    }
  }
  const stnQty = new Map<number, number>();
  for (const b of stnBatches)
    stnQty.set(b.itemId, (stnQty.get(b.itemId) ?? 0) + b.qtyRemaining);
  for (const item of stnItems) {
    if (!item.active) continue;
    const threshold = thresholdOverride ?? item.reorderLevel;
    const qty = stnQty.get(item.id) ?? 0;
    if (qty > threshold) continue;
    rows.push({
      type: "stationery",
      productName: item.name,
      optionName: "",
      brand: "",
      sku: item.sku,
      barcode: "",
      location: null,
      locationName: null,
      qty,
      threshold,
    });
  }
  rows.sort(
    (a, b) =>
      a.qty - b.qty || a.productName.localeCompare(b.productName),
  );
  return rows;
}

async function summaryEndpoint(ctx: Ctx, now: Date) {
  const db = ctx.db<typeof schema>();
  const today = yangonDateStr(now);
  const yesterday = addDaysStr(today, -1);
  const month = today.slice(0, 7);
  const monthStart = `${month}-01`;
  const rangeFrom = monthStart < yesterday ? monthStart : yesterday;
  const sales = await completedSalesInRange(
    ctx,
    yangonDayStartMs(rangeFrom),
    yangonDayStartMs(addDaysStr(today, 1)),
  );
  const bucket = (from: string, to: string) => {
    const fromMs = yangonDayStartMs(from);
    const toMs = yangonDayStartMs(addDaysStr(to, 1));
    let salesTotal = 0;
    let voucherCount = 0;
    const byLocationMap = new Map<string, number>();
    for (const s of sales) {
      const t = s.createdAt.getTime();
      if (t < fromMs || t >= toMs) continue;
      salesTotal += s.total;
      voucherCount += 1;
      byLocationMap.set(
        s.location,
        (byLocationMap.get(s.location) ?? 0) + s.total,
      );
    }
    return { salesTotal, voucherCount, byLocationMap };
  };
  const names = await locationNames(ctx);
  const todayBucket = bucket(today, today);
  const yesterdayBucket = bucket(yesterday, yesterday);
  const monthBucket = bucket(monthStart, today);

  const allSales = await db
    .select({
      id: schema.sales.id,
      total: schema.sales.total,
      amountPaid: schema.sales.amountPaid,
      changeGiven: schema.sales.changeGiven,
    })
    .from(schema.sales)
    .where(eq(schema.sales.status, "completed"));
  const due = customerDueTotal(allSales, await salePaymentsBySale(ctx));
  const purchaseDue = await purchaseDueTotal(ctx);

  const batchRows = await db
    .select({
      location: schema.batches.location,
      qtyRemaining: schema.batches.qtyRemaining,
      costPrice: schema.batches.costPrice,
      expiryDate: schema.batches.expiryDate,
    })
    .from(schema.batches)
    .where(sql`${schema.batches.qtyRemaining} > 0`);
  const stockByLocation = new Map<
    string,
    { qty: number; costValue: number }
  >();
  let stockQty = 0;
  let stockCostValue = 0;
  const expiryCutoff = addDaysStr(today, 90);
  let expiringBatchCount = 0;
  let expiringQty = 0;
  let expiredBatchCount = 0;
  for (const b of batchRows) {
    const entry = stockByLocation.get(b.location) ?? { qty: 0, costValue: 0 };
    entry.qty += b.qtyRemaining;
    entry.costValue += b.qtyRemaining * b.costPrice;
    stockByLocation.set(b.location, entry);
    stockQty += b.qtyRemaining;
    stockCostValue += b.qtyRemaining * b.costPrice;
    if (b.expiryDate) {
      if (b.expiryDate < today) expiredBatchCount += 1;
      else if (b.expiryDate <= expiryCutoff) {
        expiringBatchCount += 1;
        expiringQty += b.qtyRemaining;
      }
    }
  }
  const stnRows = await db
    .select({
      qtyRemaining: schema.stationeryBatches.qtyRemaining,
      costPrice: schema.stationeryBatches.costPrice,
    })
    .from(schema.stationeryBatches)
    .where(sql`${schema.stationeryBatches.qtyRemaining} > 0`);
  let stationeryQty = 0;
  let stationeryCostValue = 0;
  for (const b of stnRows) {
    stationeryQty += b.qtyRemaining;
    stationeryCostValue += b.qtyRemaining * b.costPrice;
  }
  const low = await lowStockRows(ctx, null);

  return {
    today: {
      date: today,
      salesTotal: todayBucket.salesTotal,
      voucherCount: todayBucket.voucherCount,
      byLocation: [...todayBucket.byLocationMap.entries()].map(
        ([location, salesTotal]) => ({
          location,
          locationName: names.get(location) ?? location,
          salesTotal,
        }),
      ),
    },
    yesterday: {
      date: yesterday,
      salesTotal: yesterdayBucket.salesTotal,
      voucherCount: yesterdayBucket.voucherCount,
    },
    thisMonth: {
      month,
      from: monthStart,
      to: today,
      salesTotal: monthBucket.salesTotal,
      voucherCount: monthBucket.voucherCount,
    },
    due: {
      customerDue: due.customerDue,
      vouchersWithDue: due.vouchersWithDue,
      purchaseDue,
      totalDue: due.customerDue + purchaseDue,
    },
    stockValue: {
      totalQty: stockQty,
      totalCostValue: stockCostValue,
      byLocation: [...stockByLocation.entries()].map(([location, v]) => ({
        location,
        locationName: names.get(location) ?? location,
        qty: v.qty,
        costValue: v.costValue,
      })),
      stationeryQty,
      stationeryCostValue,
    },
    alerts: {
      lowStockCount: low.filter((r) => r.type === "product").length,
      lowStationeryCount: low.filter((r) => r.type === "stationery").length,
      expiringWithin90Days: {
        batchCount: expiringBatchCount,
        qty: expiringQty,
      },
      expiredBatchCount,
    },
  };
}

async function salesEndpoint(ctx: Ctx, params: URLSearchParams, now: Date) {
  const { from, to } = parseDateRange(params, yangonDateStr(now));
  const fromMs = yangonDayStartMs(from);
  const toMs = yangonDayStartMs(addDaysStr(to, 1));
  const rows = await completedSalesInRange(ctx, fromMs, toMs);
  const names = await locationNames(ctx);
  const aggregated = aggregateSales(
    rows.map((r) => ({ ...r, createdAtMs: r.createdAt.getTime() })),
    from,
    to,
    (code) => names.get(code) ?? code,
  );
  // Money actually received in the range, by method: counter payments
  // on vouchers cut in the range (amount_paid net of change, under
  // the voucher's Payment-by method) plus recorded sale payments
  // whose paid_at falls in the range.
  const received = new Map<string, { amount: number; count: number }>();
  const addReceived = (method: string, amount: number) => {
    if (amount <= 0) return;
    const entry = received.get(method) ?? { amount: 0, count: 0 };
    entry.amount += amount;
    entry.count += 1;
    received.set(method, entry);
  };
  for (const r of rows)
    addReceived(r.paymentMethod, Math.max(0, r.amountPaid - r.changeGiven));
  const db = ctx.db<typeof schema>();
  const payments = await db
    .select({
      method: schema.salePayments.method,
      amount: schema.salePayments.amount,
    })
    .from(schema.salePayments)
    .innerJoin(schema.sales, eq(schema.salePayments.saleId, schema.sales.id))
    .where(
      and(
        eq(schema.sales.status, "completed"),
        gte(schema.salePayments.paidAt, new Date(fromMs)),
        lt(schema.salePayments.paidAt, new Date(toMs)),
      ),
    );
  for (const p of payments) addReceived(p.method, p.amount);
  return {
    from,
    to,
    ...aggregated,
    paymentsReceivedByMethod: [...received.entries()]
      .map(([method, v]) => ({ method, ...v }))
      .sort((a, b) => b.amount - a.amount),
    note: "byPaymentMethod groups voucher totals by each voucher's Payment-by method; paymentsReceivedByMethod is money actually received in the range.",
  };
}

async function topProductsEndpoint(
  ctx: Ctx,
  params: URLSearchParams,
  now: Date,
) {
  const { from, to } = parseDateRange(params, yangonDateStr(now));
  const limit = parseIntParam(params, "limit", 20, 1, 100);
  const db = ctx.db<typeof schema>();
  const items = await db
    .select({
      optionId: schema.saleItems.optionId,
      productName: schema.saleItems.productName,
      optionName: schema.saleItems.optionName,
      qty: schema.saleItems.qty,
      lineTotal: schema.saleItems.lineTotal,
      sku: schema.productOptions.sku,
      brand: schema.products.brand,
      category: schema.products.category,
    })
    .from(schema.saleItems)
    .innerJoin(schema.sales, eq(schema.saleItems.saleId, schema.sales.id))
    .innerJoin(
      schema.productOptions,
      eq(schema.saleItems.optionId, schema.productOptions.id),
    )
    .innerJoin(
      schema.products,
      eq(schema.productOptions.productId, schema.products.id),
    )
    .where(
      and(
        eq(schema.sales.status, "completed"),
        gte(schema.sales.createdAt, new Date(yangonDayStartMs(from))),
        lt(
          schema.sales.createdAt,
          new Date(yangonDayStartMs(addDaysStr(to, 1))),
        ),
      ),
    );
  const byOption = new Map<
    number,
    {
      productName: string;
      optionName: string;
      brand: string;
      category: string;
      sku: string;
      qtySold: number;
      revenue: number;
    }
  >();
  for (const item of items) {
    const entry = byOption.get(item.optionId) ?? {
      productName: item.productName,
      optionName: item.optionName,
      brand: item.brand,
      category: item.category,
      sku: item.sku,
      qtySold: 0,
      revenue: 0,
    };
    entry.qtySold += item.qty;
    entry.revenue += item.lineTotal;
    byOption.set(item.optionId, entry);
  }
  const ranked = [...byOption.values()].sort(
    (a, b) => b.revenue - a.revenue || b.qtySold - a.qtySold,
  );
  return {
    from,
    to,
    limit,
    products: ranked.slice(0, limit),
    note: "revenue is the sum of line totals (after per-line discount; voucher-level discount is not allocated to lines).",
  };
}

async function lowStockEndpoint(ctx: Ctx, params: URLSearchParams) {
  const raw = params.get("threshold");
  const threshold =
    raw === null ? null : parseIntParam(params, "threshold", 5, 0, 100000);
  const rows = await lowStockRows(ctx, threshold);
  return {
    threshold,
    thresholdNote:
      threshold === null
        ? "each product's own low-stock threshold / stationery reorder level"
        : "caller-supplied threshold for every item",
    count: rows.length,
    truncated: rows.length > 500,
    items: rows.slice(0, 500),
  };
}

async function expiryEndpoint(ctx: Ctx, params: URLSearchParams, now: Date) {
  const days = parseIntParam(params, "days", 90, 0, 3650);
  const today = yangonDateStr(now);
  const cutoff = addDaysStr(today, days);
  const db = ctx.db<typeof schema>();
  const names = await locationNames(ctx);
  const batches = await db
    .select({
      batchId: schema.batches.id,
      location: schema.batches.location,
      qtyRemaining: schema.batches.qtyRemaining,
      costPrice: schema.batches.costPrice,
      expiryDate: schema.batches.expiryDate,
      productName: schema.products.name,
      brand: schema.products.brand,
      optionName: schema.productOptions.name,
      sku: schema.productOptions.sku,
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
    .orderBy(asc(schema.batches.expiryDate));
  const matching = batches
    .filter(
      (b): b is typeof b & { expiryDate: string } =>
        b.expiryDate !== null && b.expiryDate <= cutoff,
    )
    .map((b) => ({
      productName: b.productName,
      brand: b.brand,
      optionName: b.optionName,
      sku: b.sku,
      location: b.location,
      locationName: names.get(b.location) ?? b.location,
      qty: b.qtyRemaining,
      expiryDate: b.expiryDate,
      daysLeft: daysBetweenStr(today, b.expiryDate),
      costValue: b.qtyRemaining * b.costPrice,
    }));
  return {
    today,
    days,
    cutoff,
    count: matching.length,
    totalQty: matching.reduce((sum, b) => sum + b.qty, 0),
    totalCostValue: matching.reduce((sum, b) => sum + b.costValue, 0),
    truncated: matching.length > 500,
    batches: matching.slice(0, 500),
    note: "already-expired batches are included first (negative daysLeft).",
  };
}

async function expensesEndpoint(
  ctx: Ctx,
  params: URLSearchParams,
  now: Date,
) {
  const { from, to } = parseDateRange(params, yangonDateStr(now));
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      category: schema.expenses.category,
      amount: schema.expenses.amount,
      method: schema.expenses.method,
      expenseDate: schema.expenses.expenseDate,
      createdAt: schema.expenses.createdAt,
    })
    .from(schema.expenses);
  const byCategory = new Map<string, { total: number; count: number }>();
  const byMethod = new Map<string, { total: number; count: number }>();
  let total = 0;
  let count = 0;
  for (const row of rows) {
    const day = row.expenseDate ?? yangonDateStr(row.createdAt);
    if (day < from || day > to) continue;
    total += row.amount;
    count += 1;
    const cat = byCategory.get(row.category) ?? { total: 0, count: 0 };
    cat.total += row.amount;
    cat.count += 1;
    byCategory.set(row.category, cat);
    const method = byMethod.get(row.method) ?? { total: 0, count: 0 };
    method.total += row.amount;
    method.count += 1;
    byMethod.set(row.method, method);
  }
  return {
    from,
    to,
    total,
    count,
    byCategory: [...byCategory.entries()]
      .map(([category, v]) => ({ category, ...v }))
      .sort((a, b) => b.total - a.total),
    byMethod: [...byMethod.entries()]
      .map(([method, v]) => ({ method, ...v }))
      .sort((a, b) => b.total - a.total),
  };
}

async function payrollEndpoint(ctx: Ctx, params: URLSearchParams, now: Date) {
  const month = params.get("month") ?? yangonDateStr(now).slice(0, 7);
  if (!isValidMonthStr(month))
    throw badParams(`month must be YYYY-MM, got "${month}"`);
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      netPay: schema.payslips.netPay,
      status: schema.payslips.status,
    })
    .from(schema.payslips)
    .where(eq(schema.payslips.period, month));
  let totalNetPay = 0;
  let paidCount = 0;
  let paidNetPay = 0;
  for (const row of rows) {
    totalNetPay += row.netPay;
    if (row.status === "paid") {
      paidCount += 1;
      paidNetPay += row.netPay;
    }
  }
  return {
    month,
    payslipCount: rows.length,
    totalNetPay,
    paidCount,
    unpaidCount: rows.length - paidCount,
    paidNetPay,
    unpaidNetPay: totalNetPay - paidNetPay,
    note: "totals only — no per-person salary figures.",
  };
}

async function stockEndpoint(ctx: Ctx, params: URLSearchParams) {
  const query = (params.get("query") ?? params.get("q") ?? "").trim();
  if (!query)
    throw badParams("query is required, e.g. /api/muse/stock?query=cosrx");
  if (query.length > 100) throw badParams("query is too long (max 100 chars)");
  const needle = query.toLowerCase();
  const matches = (...fields: string[]) =>
    fields.some((f) => f.toLowerCase().includes(needle));
  const db = ctx.db<typeof schema>();
  const names = await locationNames(ctx);
  const [products, options, batches, stnItems, stnBatches] =
    await Promise.all([
      db
        .select({
          id: schema.products.id,
          name: schema.products.name,
          brand: schema.products.brand,
          category: schema.products.category,
          active: schema.products.active,
        })
        .from(schema.products),
      db
        .select({
          id: schema.productOptions.id,
          productId: schema.productOptions.productId,
          name: schema.productOptions.name,
          sku: schema.productOptions.sku,
          barcode: schema.productOptions.barcode,
          price: schema.productOptions.price,
        })
        .from(schema.productOptions),
      db
        .select({
          optionId: schema.batches.optionId,
          location: schema.batches.location,
          qtyRemaining: schema.batches.qtyRemaining,
          expiryDate: schema.batches.expiryDate,
        })
        .from(schema.batches),
      db
        .select({
          id: schema.stationeryItems.id,
          name: schema.stationeryItems.name,
          sku: schema.stationeryItems.sku,
          category: schema.stationeryItems.category,
          unit: schema.stationeryItems.unit,
          active: schema.stationeryItems.active,
        })
        .from(schema.stationeryItems),
      db
        .select({
          itemId: schema.stationeryBatches.itemId,
          qtyRemaining: schema.stationeryBatches.qtyRemaining,
        })
        .from(schema.stationeryBatches),
    ]);
  const productById = new Map(products.map((p) => [p.id, p]));
  const stockByOption = new Map<
    number,
    { byLocation: Map<string, number>; nextExpiry: string | null }
  >();
  for (const b of batches) {
    const entry = stockByOption.get(b.optionId) ?? {
      byLocation: new Map<string, number>(),
      nextExpiry: null,
    };
    entry.byLocation.set(
      b.location,
      (entry.byLocation.get(b.location) ?? 0) + b.qtyRemaining,
    );
    if (
      b.qtyRemaining > 0 &&
      b.expiryDate &&
      (entry.nextExpiry === null || b.expiryDate < entry.nextExpiry)
    )
      entry.nextExpiry = b.expiryDate;
    stockByOption.set(b.optionId, entry);
  }
  const productMatches = options
    .flatMap((option) => {
      const product = productById.get(option.productId);
      if (!product) return [];
      if (
        !matches(
          product.name,
          product.brand,
          product.category,
          option.name,
          option.sku,
          option.barcode,
        )
      )
        return [];
      const stock = stockByOption.get(option.id);
      const byLocation = [...(stock?.byLocation.entries() ?? [])].map(
        ([location, qty]) => ({
          location,
          locationName: names.get(location) ?? location,
          qty,
        }),
      );
      return [
        {
          type: "product" as const,
          productName: product.name,
          brand: product.brand,
          category: product.category,
          optionName: option.name,
          sku: option.sku,
          barcode: option.barcode,
          price: option.price,
          active: product.active,
          totalQty: byLocation.reduce((sum, l) => sum + l.qty, 0),
          byLocation,
          nextExpiry: stock?.nextExpiry ?? null,
        },
      ];
    })
    .sort((a, b) => a.productName.localeCompare(b.productName));
  const stnQty = new Map<number, number>();
  for (const b of stnBatches)
    stnQty.set(b.itemId, (stnQty.get(b.itemId) ?? 0) + b.qtyRemaining);
  const stationeryMatches = stnItems
    .filter((item) => matches(item.name, item.sku, item.category))
    .map((item) => ({
      type: "stationery" as const,
      productName: item.name,
      sku: item.sku,
      category: item.category,
      unit: item.unit,
      active: item.active,
      totalQty: stnQty.get(item.id) ?? 0,
    }))
    .sort((a, b) => a.productName.localeCompare(b.productName));
  return {
    query,
    count: productMatches.length + stationeryMatches.length,
    truncated: productMatches.length > 50 || stationeryMatches.length > 50,
    products: productMatches.slice(0, 50),
    stationery: stationeryMatches.slice(0, 50),
  };
}

const MUSE_ENDPOINTS = [
  "GET /api/muse/summary — today / yesterday / this-month sales, due totals, stock value, low-stock + expiry alert counts",
  "GET /api/muse/sales?from=YYYY-MM-DD&to=YYYY-MM-DD — per-day totals + voucher counts, by location, by payment method, payments received by method (default: last 30 days)",
  "GET /api/muse/top-products?from&to&limit=20 — best sellers by revenue (default: last 30 days)",
  "GET /api/muse/low-stock?threshold=5 — options at/below threshold per location + stationery (no threshold = each item's own level)",
  "GET /api/muse/expiry?days=90 — batches expiring within N days, soonest first (expired included)",
  "GET /api/muse/expenses?from&to — expense totals by category and method (default: last 30 days)",
  "GET /api/muse/payroll?month=YYYY-MM — payslip count + net-pay totals, paid/unpaid (totals only)",
  "GET /api/muse/stock?query=... — search product/stationery stock by name, brand, SKU or barcode across locations",
] as const;

// ---------- HTTP handler (production/server.ts routes here) ----------

function jsonResponse(body: unknown, status: number, extra?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

function errorResponse(failure: MuseAuthFailure, extra?: Record<string, string>) {
  return jsonResponse(
    { ok: false, error: failure.error, message: failure.message },
    failure.status,
    extra,
  );
}

async function logMuseCall(
  ctx: Ctx,
  endpoint: string,
  status: number,
  authenticated: boolean,
  now: Date,
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    await db.insert(schema.museApiCalls).values({
      endpoint,
      status,
      createdAt: now,
    });
    // Prune the log to the last 90 days on write.
    await db
      .delete(schema.museApiCalls)
      .where(
        lt(
          schema.museApiCalls.createdAt,
          new Date(now.getTime() - 90 * DAY_MS),
        ),
      );
    if (authenticated) {
      await saveMuseSettings(ctx, [
        { key: MUSE_LAST_USED_AT_KEY, value: now.toISOString() },
        { key: MUSE_LAST_ENDPOINT_KEY, value: endpoint },
      ]);
    }
  } catch (error) {
    // A log failure never breaks the report itself.
    console.error("[muse-api] call log failed", error);
  }
}

/** Serve one /api/muse/* request. GET only — every other method is
 * refused 405 before auth, so no write route exists under
 * /api/muse at all. `now`/limiters are injectable for tests. */
export async function handleMuseApiRequest(
  ctx: Ctx,
  request: Request,
  options?: {
    now?: Date;
    overallLimiter?: MuseRateLimiter;
    authFailureLimiter?: MuseRateLimiter;
  },
): Promise<Response> {
  const now = options?.now ?? new Date();
  const url = new URL(request.url);
  const endpoint = url.pathname.replace(/\/+$/, "") || "/api/muse";
  const name = endpoint.replace(/^\/api\/muse\/?/, "");

  if (request.method !== "GET") {
    const failure = {
      status: 405,
      error: "method_not_allowed",
      message: "The Muse connection is read-only: GET only.",
    };
    await logMuseCall(ctx, endpoint, failure.status, false, now);
    return errorResponse(failure, { allow: "GET" });
  }

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown";
  const overall = options?.overallLimiter ?? overallLimiter;
  if (!overall.check(ip, now.getTime())) {
    return errorResponse(
      {
        status: 429,
        error: "rate_limited",
        message: "Too many Muse API calls — wait a minute and retry.",
      },
      { "retry-after": "60" },
    );
  }

  const settings = await loadMuseSettings(ctx);
  const token = parseBearerToken(request.headers.get("authorization"));
  const failure = museAuthDecision({
    enabled: settings.get(MUSE_ENABLED_KEY) === "on",
    storedHash: settings.get(MUSE_TOKEN_HASH_KEY) ?? "",
    providedHash: token === null ? null : await hashMuseToken(token),
  });
  if (failure) {
    const failures = options?.authFailureLimiter ?? authFailureLimiter;
    if (failure.status === 401 && !failures.check(ip, now.getTime())) {
      await logMuseCall(ctx, endpoint, 429, false, now);
      return errorResponse(
        {
          status: 429,
          error: "rate_limited",
          message: "Too many failed Muse API auth attempts — wait a minute.",
        },
        { "retry-after": "60" },
      );
    }
    await logMuseCall(ctx, endpoint, failure.status, false, now);
    return errorResponse(
      failure,
      failure.status === 401
        ? { "www-authenticate": "Bearer" }
        : undefined,
    );
  }

  let status = 200;
  let body: unknown;
  try {
    const params = url.searchParams;
    let data: Record<string, unknown>;
    switch (name) {
      case "":
      case "help":
        data = { endpoints: [...MUSE_ENDPOINTS] };
        break;
      case "summary":
        data = await summaryEndpoint(ctx, now);
        break;
      case "sales":
        data = await salesEndpoint(ctx, params, now);
        break;
      case "top-products":
        data = await topProductsEndpoint(ctx, params, now);
        break;
      case "low-stock":
        data = await lowStockEndpoint(ctx, params);
        break;
      case "expiry":
        data = await expiryEndpoint(ctx, params, now);
        break;
      case "expenses":
        data = await expensesEndpoint(ctx, params, now);
        break;
      case "payroll":
        data = await payrollEndpoint(ctx, params, now);
        break;
      case "stock":
        data = await stockEndpoint(ctx, params);
        break;
      default:
        throw new MuseApiError(
          404,
          "unknown_endpoint",
          `Unknown Muse endpoint "${endpoint}". GET /api/muse/help lists the endpoints.`,
        );
    }
    body = {
      ok: true,
      generatedAt: now.toISOString(),
      timezone: "Asia/Yangon",
      currency: "MMK",
      ...data,
    };
  } catch (error) {
    if (error instanceof MuseApiError) {
      status = error.status;
      body = { ok: false, error: error.error, message: error.message };
    } else {
      console.error(`[muse-api] ${endpoint} failed`, error);
      status = 500;
      body = {
        ok: false,
        error: "internal_error",
        message: "Something went wrong reading the report. Please retry.",
      };
    }
  }
  await logMuseCall(ctx, endpoint, status, true, now);
  return jsonResponse(body, status);
}
