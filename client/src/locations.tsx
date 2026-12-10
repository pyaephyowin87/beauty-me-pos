// Business locations + shop settings context (Pyae, 2026-12-02).
//
// Locations live in the server registry (Settings → Business
// Locations): retail / wholesale / warehouse (Retail is the Thuwana
// shop; Tamwe is closed and is NOT a location) plus MLM Warehouse in
// Mawlamyine (added 2026-12-03 — its own supply-chain leg, Korea →
// MLM → Yangon, with a dedicated MLM tab since 2026-12-04) — and
// Admin can add more later. Every screen that offers a location
// picker or prints a location name reads the registry through
// `useLocations()` so a renamed or newly added location shows up
// everywhere without another code change. Until the registry loads,
// the built-in set stands in with its default names.

import { createContext, useContext, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { useAuth } from "./auth";
import {
DEFAULT_PAYMENT_METHODS,
LOCATION_LABELS,
LOCATION_LABELS_MM,
PAYMENT_LABELS,
type PaymentMethodEntry,
} from "./lib";

export type SettingsData = ApiResponse<typeof api, "getSettings">;

/** Shipping Details defaults (Pyae, 2026-12-09) — stand in until the
 * Settings list loads; the server holds the same defaults. */
export const DEFAULT_SHIPPING_METHODS = [
  "COLLECTION",
  "ROYAL",
  "KKL",
  "SAFE",
  "AWAY",
  "DEF",
];
/** Messenger Page defaults (Pyae, 2026-12-09) — stand in until the
 * Settings list loads; the server holds the same defaults. */
/** Per-layout voucher remark defaults (Pyae, 2026-12-10) — stand in
 * until Settings load; the server holds the same defaults and the
 * Admin edits both in Settings → Invoice Settings. */
export const DEFAULT_WHOLESALE_REMARK =
  "Thanks for shopping with Beauty & Me. No refund or exchange with all sold items\n** ငွေချေး အတက်အကျများသောကြောင့် Voucher ထွက်ပြီး 24 hours အတွင်း ငွေလွှဲပေးပါရန် **\n** သတ်မှတ်ထားသောအချိန်အတွင်းမလွှဲပါက Auto Cancel မည် ဖြစ်ကြောင်း အသိပေးအပ်ပါသည် **";
export const DEFAULT_RETAIL_REMARK = "ကျေးဇူးတင်ပါတယ် — Thank you!";
export const DEFAULT_MESSENGER_PAGES = [
  "BeBreeze",
  "P.Calm",
  "ANUA",
  "Kundal",
  "Beauty & Me",
];
export type BizLocation = SettingsData["locations"][number];

/** Website↔POS master switch gate (client side of the server's
 * isWebsiteSyncEnabled — Pyae, 2026-12-09). OFF by default; while it
 * returns false the website works standalone and no sync UI or data
 * flow may assume a connection. Future sync code checks this (or
 * the `websiteSyncEnabled` context field) — never a raw setting. */
export function isWebsiteSyncEnabled(
  settings: SettingsData | undefined,
): boolean {
  return settings?.websiteSyncEnabled === true;
}

const FALLBACK_LOCATIONS: BizLocation[] = [
  { id: 0, code: "retail", name: "Retail", kind: "sale", invoiceLayout: "retail", isActive: true, isBuiltin: true, stockQty: 0, saleCount: 0 },
  { id: 0, code: "wholesale", name: "Wholesale", kind: "sale", invoiceLayout: "wholesale", isActive: true, isBuiltin: true, stockQty: 0, saleCount: 0 },
  { id: 0, code: "warehouse", name: "Warehouse", kind: "stock", invoiceLayout: "retail", isActive: true, isBuiltin: true, stockQty: 0, saleCount: 0 },
  { id: 0, code: "mlm_warehouse", name: "MLM Warehouse", kind: "stock", invoiceLayout: "retail", isActive: true, isBuiltin: false, stockQty: 0, saleCount: 0 },
];

/** The MLM Warehouse location (Mawlamyine) — its own supply-chain leg
 * (Korea → MLM → Yangon) with a dedicated tab. Resolved from the
 * registry by its fixed code, falling back to any location whose code
 * or name mentions MLM, so a rename in Settings never loses it. */
export function findMlmLocation(all: BizLocation[]): BizLocation | undefined {
  return (
    all.find((l) => l.code === "mlm_warehouse") ??
    all.find((l) => /mlm/i.test(l.code) || /mlm/i.test(l.name))
  );
}

type LocationsCtx = {
  settings: SettingsData | undefined;
  /** Shipping Details dropdown list (Settings-editable). */
  shippingMethods: string[];
  /** Messenger Page list for the voucher Source picker (Settings-editable). */
  messengerPages: string[];
  /** Payment Methods registry (Settings-editable) — every entry,
   * hidden ones included (Settings list + old-record labels). */
  paymentMethods: PaymentMethodEntry[];
  /** Visible payment methods — every payment picker's source. */
  visiblePaymentMethods: PaymentMethodEntry[];
  /** Display label for a payment method code: the registry label
   * (renames apply everywhere, hidden methods included), else the
   * built-in label ("credit" included), else the raw code. */
  paymentLabel: (code: string) => string;
  /** Website↔POS master switch (Settings → Website ချိတ်ဆက်မှု).
   * False until settings load and whenever the switch is OFF. */
  websiteSyncEnabled: boolean;
  /** Every registered location, inactive ones included (Settings list). */
  allLocations: BizLocation[];
  /** Active locations only — the pickers' source. */
  locations: BizLocation[];
  /** Active locations that can hold stock (all of them). */
  stockLocs: BizLocation[];
  /** Active locations that can sell (kind "sale"). */
  saleLocs: BizLocation[];
  /** The MLM Warehouse location, when registered (undefined only
   * while a registry without it loads — the fallback carries it). */
  mlmLocation: BizLocation | undefined;
  /** True when this code is the MLM Warehouse location. */
  isMlm: (code: string) => boolean;
  /** Display name for a code: the registry name, else the built-in
   * label, else the raw code. Works for inactive codes too (history). */
  label: (code: string) => string;
  /** Burmese-flavoured label for selects: built-ins keep their
   * "(ဆိုင်ရောင်း)" style suffix unless renamed in Settings. */
  labelMM: (code: string) => string;
  /** The invoice layout a sale from this location prints with. */
  layoutFor: (code: string) => "retail" | "wholesale";
};

const Ctx = createContext<LocationsCtx>({
  settings: undefined,
  shippingMethods: DEFAULT_SHIPPING_METHODS,
  messengerPages: DEFAULT_MESSENGER_PAGES,
  paymentMethods: DEFAULT_PAYMENT_METHODS,
  visiblePaymentMethods: DEFAULT_PAYMENT_METHODS,
  paymentLabel: (code) =>
    DEFAULT_PAYMENT_METHODS.find((m) => m.code === code)?.label ??
    PAYMENT_LABELS[code] ??
    code,
  websiteSyncEnabled: false,
  allLocations: FALLBACK_LOCATIONS,
  locations: FALLBACK_LOCATIONS,
  stockLocs: FALLBACK_LOCATIONS,
  saleLocs: FALLBACK_LOCATIONS.filter((l) => l.kind === "sale"),
  mlmLocation: findMlmLocation(FALLBACK_LOCATIONS),
  isMlm: (code) => code === "mlm_warehouse",
  label: (code) => LOCATION_LABELS[code] ?? code,
  labelMM: (code) => LOCATION_LABELS_MM[code] ?? LOCATION_LABELS[code] ?? code,
  layoutFor: (code) => (code === "wholesale" ? "wholesale" : "retail"),
});

export function useLocations(): LocationsCtx {
  return useContext(Ctx);
}

export function LocationsProvider({ children }: { children: ReactNode }) {
  const { viewerAuth } = useAuth();
  const q = useQuery({
    queryKey: ["settings", viewerAuth?.phone ?? "setup"],
    queryFn: () => api.getSettings({ viewerAuth }),
  });
  const settings = q.data;
  const allLocations = settings?.locations ?? FALLBACK_LOCATIONS;
  const locations = allLocations.filter((l) => l.isActive);
  const mlmLocation = findMlmLocation(allLocations);
  const byCode = new Map(allLocations.map((l) => [l.code, l]));
  const value: LocationsCtx = {
    settings,
    shippingMethods:
      settings?.shippingMethods && settings.shippingMethods.length > 0
        ? settings.shippingMethods
        : DEFAULT_SHIPPING_METHODS,
    messengerPages:
      settings?.messengerPages && settings.messengerPages.length > 0
        ? settings.messengerPages
        : DEFAULT_MESSENGER_PAGES,
    paymentMethods:
      settings?.paymentMethods && settings.paymentMethods.length > 0
        ? settings.paymentMethods
        : DEFAULT_PAYMENT_METHODS,
    visiblePaymentMethods: (
      settings?.paymentMethods && settings.paymentMethods.length > 0
        ? settings.paymentMethods
        : DEFAULT_PAYMENT_METHODS
    ).filter((m) => !m.hidden),
    paymentLabel: (code) =>
      (settings?.paymentMethods ?? DEFAULT_PAYMENT_METHODS).find(
        (m) => m.code === code,
      )?.label ??
      PAYMENT_LABELS[code] ??
      code,
    websiteSyncEnabled: isWebsiteSyncEnabled(settings),
    allLocations,
    locations,
    stockLocs: locations,
    saleLocs: locations.filter((l) => l.kind === "sale"),
    mlmLocation,
    isMlm: (code) => mlmLocation !== undefined && code === mlmLocation.code,
    label: (code) => byCode.get(code)?.name ?? LOCATION_LABELS[code] ?? code,
    labelMM: (code) => {
      const reg = byCode.get(code);
      if (!reg) return LOCATION_LABELS_MM[code] ?? LOCATION_LABELS[code] ?? code;
      // A built-in that still carries its default name keeps the
      // Burmese suffix form; a renamed location shows its own name.
      if (LOCATION_LABELS[code] === reg.name)
        return LOCATION_LABELS_MM[code] ?? reg.name;
      return reg.name;
    },
    layoutFor: (code) =>
      byCode.get(code)?.invoiceLayout === "wholesale" ? "wholesale" : "retail",
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
