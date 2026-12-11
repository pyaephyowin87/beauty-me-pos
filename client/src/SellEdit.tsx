import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import {
ShippingFields,
SHIPPING_OTHER,
isCollection,
resolveShippingDetails,
seedShippingChoice,
} from "./ShippingFields";
import { SourceFields, type SourceChannel } from "./SourceFields";
import { discountPctLabel, type DiscountType } from "./Receipt";
import { DataTable, Td, Th } from "./DataTable";
import {
flattenOptions,
ks,
normalizePhone,
num,
optionLabel,
sellingPrice,
stockAtLoc,
type FlatOption,
type SaleLocation,
} from "./lib";

const FIELDS = actionFields<typeof Actions>();

type EditLine = {
  optionId: number;
  label: string;
  qty: number;
  unitPrice: number;
  lineDiscount: number;
  // How this line's discount was entered (Pyae, 2026-12-09):
  // "percent" (lineDiscountValue = entered %, kept as text so a
  // decimal % can be typed) or "fixed" (Ks). "" = legacy voucher
  // whose type was never stored — untouched, it saves back as ""
  // and keeps its legacy display; editing the discount sets a type.
  lineDiscountType: DiscountType;
  lineDiscountValue: string;
};

/** Convert a discount entry (Fixed Ks or Percentage of `gross`) into
 * the Ks amount — the same conversion the Sell screen applies. The
 * Ks amount stays the money truth; type/value are display metadata. */
function discToMmk(gross: number, type: "fixed" | "percent", value: number): number {
  if (gross <= 0 || value <= 0) return 0;
  const mmk = type === "percent" ? Math.round((gross * value) / 100) : value;
  return Math.min(mmk, gross);
}

/**
 * Voucher Edit (Pyae, 2026-12-01): edit a COMPLETED voucher's lines
 * (add/remove products, qty, per-voucher unit price, item discount),
 * customer, the voucher's ACN snapshot, voucher discount,
 * sell note, staff note, Source (Channel + Messenger Page), Shipping Details
 * and delivery fee (ပို့ခ, never part of the total). Saving calls updateSale, which
 * restores the original stock deductions to their exact batches and
 * re-deducts FIFO at the voucher's own location (the location itself is
 * not editable), recomputes totals/profit from real batch costs, and
 * logs the edit in the voucher's Activities. Payments are never part of
 * this form — Paid / Due / payment status stay exactly as recorded and
 * simply follow the new total. The whole modal only opens for logins
 * whose role carries the sell.edit permission, and the server enforces
 * the same gate again on save.
 */
export function EditSaleModal({
  saleId,
  onClose,
}: {
  saleId: number;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { label: locLabel, shippingMethods, messengerPages } = useLocations();
  const { viewerAuth } = useAuth();

  const detail = useQuery({
    queryKey: ["saleDetail", saleId],
    queryFn: () => api.getSaleDetail({ saleId }),
  });
  const catalog = useQuery({
    queryKey: ["catalog"],
    queryFn: () => api.getCatalog({}),
  });
  const customersQuery = useQuery({
    queryKey: ["customers", 2000],
    queryFn: () => api.listCustomers({ limit: 2000, viewerAuth }),
  });
  // Requested-by (လုပ်ခိုင်းသူ) picker source: active staff, picked
  // from the list — never typed (Pyae, 2026-12-11 audit trail).
  const editStaffQuery = useQuery({
    queryKey: ["voucherEditStaff"],
    queryFn: () => api.listVoucherEditStaff({ viewerAuth }),
  });
  const editStaff = editStaffQuery.data?.staff ?? [];

  const sale = detail.data?.sale;
  const location = (sale?.location ?? "retail") as SaleLocation;
  const flat = useMemo(
    () => flattenOptions(catalog.data?.products ?? []),
    [catalog.data],
  );
  const flatById = useMemo(() => {
    const m = new Map<number, FlatOption>();
    for (const f of flat) m.set(f.option.id, f);
    return m;
  }, [flat]);

  // Units this voucher itself deducted per option — saving restores
  // them first, so they count as available again while editing.
  const restoredByOption = useMemo(() => {
    const m = new Map<number, number>();
    for (const it of sale?.items ?? [])
      m.set(it.optionId, (m.get(it.optionId) ?? 0) + it.qty);
    return m;
  }, [sale]);

  const [seeded, setSeeded] = useState(false);
  const [lines, setLines] = useState<EditLine[]>([]);
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  // The voucher's ACN snapshot (editable here — correcting
  // it changes this voucher, and fills the customer record only when
  // that record has none).
  const [customerFacebookName, setCustomerFacebookName] = useState("");
  const [custQuery, setCustQuery] = useState("");
  const [custOpen, setCustOpen] = useState(false);
  // Only send customer fields the staff actually changed — untouched
  // fields are omitted so the server keeps the voucher's current
  // customer exactly (and never creates a duplicate from a re-save).
  const [custTouched, setCustTouched] = useState(false);
  const [discount, setDiscount] = useState(0);
  // Voucher discount entry type/value, twin of the per-line fields:
  // "" = legacy (untouched saves keep the legacy display).
  const [discountType, setDiscountType] = useState<DiscountType>("");
  const [discountValue, setDiscountValue] = useState("");
  const [sellNote, setSellNote] = useState("");
  const [staffNote, setStaffNote] = useState("");
  const [shippingChoice, setShippingChoice] = useState("COLLECTION");
  const [shippingOther, setShippingOther] = useState("");
  const [shippingFee, setShippingFee] = useState<number | "">("");
  const [sourceChannel, setSourceChannel] = useState<SourceChannel>("");
  const [sourcePage, setSourcePage] = useState("");
  const [prodQuery, setProdQuery] = useState("");
  const [prodOpen, setProdOpen] = useState(false);
  // Audit trail (Pyae, 2026-12-11): who asked for this edit + why —
  // both REQUIRED before save (the server refuses without them too),
  // so the record is written at edit time, never forgotten.
  const [requestedByUserId, setRequestedByUserId] = useState<number | "">("");
  const [editReason, setEditReason] = useState("");
  const [saveError, setSaveError] = useState("");
  const prodInputRef = useRef<HTMLInputElement>(null);

  // Seed the form once from the loaded voucher — after that the form is
  // the staff member's in-flight input and is never overwritten.
  useEffect(() => {
    if (!sale || seeded) return;
    setLines(
      sale.items.map((it) => ({
        optionId: it.optionId,
        label: it.optionName
          ? `${it.productName} — ${it.optionName}`
          : it.productName,
        qty: it.qty,
        unitPrice: it.unitPrice,
        lineDiscount: it.lineDiscount,
        lineDiscountType:
          it.lineDiscountType === "percent" || it.lineDiscountType === "fixed"
            ? it.lineDiscountType
            : "",
        lineDiscountValue: String(it.lineDiscountValue || it.lineDiscount),
      })),
    );
    setCustomerId(sale.customerId);
    setCustomerName(sale.customerName);
    setCustomerPhone(sale.customerPhone);
    setCustomerFacebookName(sale.customerFacebookName);
    setCustQuery(sale.customerName);
    setDiscount(sale.discount);
    setDiscountType(
      sale.discountType === "percent" || sale.discountType === "fixed"
        ? sale.discountType
        : "",
    );
    setDiscountValue(String(sale.discountValue || sale.discount));
    setSellNote(sale.sellNote);
    setStaffNote(sale.staffNote);
    const seededShipping = seedShippingChoice(
      shippingMethods,
      sale.shippingDetails,
    );
    setShippingChoice(seededShipping.choice);
    setShippingOther(seededShipping.other);
    setShippingFee(sale.shippingFee > 0 ? sale.shippingFee : "");
    setSourceChannel(
      sale.sourceChannel === "counter" ||
        sale.sourceChannel === "website" ||
        sale.sourceChannel === "messenger"
        ? sale.sourceChannel
        : "",
    );
    setSourcePage(sale.sourcePage);
    setSeeded(true);
  }, [sale, seeded, shippingMethods]);

  const customers = customersQuery.data?.customers ?? [];
  const custResults = useMemo(() => {
    const q = custQuery.trim().toLowerCase();
    if (!q) return [];
    const qPhone = normalizePhone(custQuery);
    return customers
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.facebookName.toLowerCase().includes(q) ||
          c.businessName.toLowerCase().includes(q) ||
          (qPhone !== "" &&
            (normalizePhone(c.phone).includes(qPhone) ||
              normalizePhone(c.secondPhone).includes(qPhone))),
      )
      .slice(0, 8);
  }, [customers, custQuery]);

  const prodResults = useMemo(() => {
    const q = prodQuery.trim().toLowerCase();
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
  }, [flat, prodQuery]);

  const availableFor = (optionId: number) => {
    const f = flatById.get(optionId);
    if (!f) return 0;
    return stockAtLoc(f.option, location) + (restoredByOption.get(optionId) ?? 0);
  };

  const addLine = (f: FlatOption) => {
    setLines((prev) => {
      const existing = prev.find((l) => l.optionId === f.option.id);
      if (existing)
        return prev.map((l) =>
          l.optionId === f.option.id ? { ...l, qty: l.qty + 1 } : l,
        );
      return [
        ...prev,
        {
          optionId: f.option.id,
          label: optionLabel(f),
          qty: 1,
          unitPrice: sellingPrice(f.option),
          lineDiscount: 0,
          lineDiscountType: "fixed" as const,
          lineDiscountValue: "0",
        },
      ];
    });
    setProdQuery("");
    setProdOpen(false);
    prodInputRef.current?.focus();
  };

  const patchLine = (optionId: number, patch: Partial<EditLine>) =>
    setLines((prev) =>
      prev.map((l) => (l.optionId === optionId ? { ...l, ...patch } : l)),
    );

  const subtotal = lines.reduce(
    (s, l) => s + Math.max(0, l.qty * l.unitPrice - l.lineDiscount),
    0,
  );
  const payable = Math.max(0, subtotal - discount);

  const saveMut = useMutation({
    mutationFn: async () =>
      await api.updateSale({
        saleId,
        customerId: custTouched ? (customerId ?? undefined) : undefined,
        customerName: custTouched && !customerId ? customerName.trim() : "",
        customerPhone:
          custTouched && !customerId && customerName.trim() !== ""
            ? customerPhone.trim()
            : "",
        // Customer field emptied → voucher goes to the shared Walk-In.
        clearCustomer:
          custTouched && !customerId && customerName.trim() === "",
        customerFacebookName: customerFacebookName.trim(),
        items: lines.map((l) => ({
          optionId: l.optionId,
          qty: l.qty,
          unitPrice: l.unitPrice,
          lineDiscount: l.lineDiscount,
          lineDiscountType: l.lineDiscount > 0 ? l.lineDiscountType : "",
          lineDiscountValue: Number(l.lineDiscountValue) || 0,
        })),
        discount,
        discountType: discount > 0 ? discountType : "",
        discountValue: Number(discountValue) || 0,
        sellNote: sellNote.trim(),
        staffNote: staffNote.trim(),
        shippingDetails: resolveShippingDetails(shippingChoice, shippingOther),
        shippingFee:
          isCollection(resolveShippingDetails(shippingChoice, shippingOther)) ||
          shippingFee === ""
            ? 0
            : shippingFee,
        sourceChannel,
        sourcePage: sourceChannel === "messenger" ? sourcePage : "",
        // trySave blocks until both are filled; the server refuses
        // a missing/inactive pick or an empty reason as well.
        requestedByUserId: requestedByUserId === "" ? 0 : requestedByUserId,
        editReason: editReason.trim(),
        viewerAuth,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries();
      onClose();
    },
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  const trySave = () => {
    setSaveError("");
    if (requestedByUserId === "") {
      setSaveError("လုပ်ခိုင်းသူ ကို ဝန်ထမ်း စာရင်းထဲက ရွေးပေးပါ — မရွေးရင် သိမ်းလို့ မရပါ");
      return;
    }
    if (!editReason.trim()) {
      setSaveError("အကြောင်းရင်း ရေးပေးပါ — မရေးရင် သိမ်းလို့ မရပါ");
      return;
    }
    if (lines.length === 0) {
      setSaveError("ပစ္စည်း အနည်းဆုံး တစ်ခု ပါရပါမယ်");
      return;
    }
    if (shippingChoice === SHIPPING_OTHER && !shippingOther.trim()) {
      setSaveError("Shipping — Other ရွေးထားရင် ပို့တဲ့နည်း ရိုက်ထည့်ပါ");
      return;
    }
    if (shippingFee !== "" && shippingFee < 0) {
      setSaveError("ပို့ခ က 0 ထက် နည်းလို့ မရပါ");
      return;
    }
    if (sourceChannel === "messenger" && !sourcePage) {
      setSaveError("Source — Messenger ရွေးထားရင် Page ရွေးပေးပါ");
      return;
    }
    if (
      discountType === "percent" &&
      discount > 0 &&
      (Number(discountValue) <= 0 || Number(discountValue) > 100)
    ) {
      setSaveError("Discount % က 0 ထက် ကြီးပြီး 100 ထက် မများရပါ");
      return;
    }
    for (const l of lines) {
      if (
        l.lineDiscountType === "percent" &&
        l.lineDiscount > 0 &&
        (Number(l.lineDiscountValue) <= 0 ||
          Number(l.lineDiscountValue) > 100)
      ) {
        setSaveError(
          `${l.label} — Discount % က 0 ထက် ကြီးပြီး 100 ထက် မများရပါ`,
        );
        return;
      }
      if (l.qty < 1) {
        setSaveError(`${l.label} — အရေအတွက် အနည်းဆုံး ၁ ဖြစ်ရပါမယ်`);
        return;
      }
      const avail = availableFor(l.optionId);
      if (l.qty > avail) {
        setSaveError(
          `${l.label} — Stock မလုံလောက်ပါ (${locLabel(location)} မှာ ${num(avail)} ပဲ ရပါတယ်)`,
        );
        return;
      }
    }
    saveMut.mutate();
  };

  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]";
  const labelCls = "text-xs font-semibold text-[var(--dim)]";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="ဘောင်ချာ ပြင်ရန်"
    >
      <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-t-2xl bg-[var(--surface)] p-4 pb-safe sm:rounded-2xl">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-lg font-bold text-[var(--text)]">
              ဘောင်ချာ ပြင်ရန် (Edit)
            </h2>
            {sale && (
              <p className="text-[13px] text-[var(--dim)]">
                {sale.voucherNo} · {locLabel(location)} · Location
                ပြောင်းလို့ မရပါ
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="ပိတ်မယ်"
            className="rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-semibold text-[var(--text)]"
          >
            ✕
          </button>
        </div>

        {detail.isPending && (
          <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
        )}
        {detail.isError && (
          <p role="alert" className="mt-3 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
            ဘောင်ချာ ဖွင့်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ
          </p>
        )}

        {sale && seeded && (
          <>
            {/* Customer — one search field (name OR phone), like the
                Sell screen; picking a row links that customer, typing a
                new name keeps it as typed text the server resolves. */}
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <div className="relative">
                <label className={labelCls} htmlFor="edit-cust-search">
                  Customer (နာမည် / ACN / ဖုန်း နဲ့ ရှာပါ — ရှင်းလိုက်ရင် Walk-In)
                </label>
                <input
                  id="edit-cust-search"
                  {...FIELDS.updateSale.customerName}
                  value={custQuery}
                  onChange={(e) => {
                    setCustQuery(e.target.value);
                    setCustOpen(true);
                    setCustTouched(true);
                    setCustomerId(null);
                    setCustomerName(e.target.value);
                    // A different customer is being typed — the old
                    // voucher ACN no longer applies; staff
                    // can type the new one in its field below.
                    setCustomerFacebookName("");
                  }}
                  onFocus={() => setCustOpen(true)}
                  onBlur={() => setCustOpen(false)}
                  placeholder="Customer နာမည် / ACN / ဖုန်း…"
                  aria-label="Customer ရှာရန်"
                  className={inputCls}
                />
                {custOpen && custResults.length > 0 && (
                  <ul
                    onMouseDown={(e) => e.preventDefault()}
                    className="absolute left-0 top-full z-30 mt-1 max-h-56 w-full overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg"
                  >
                    {custResults.map((c) => (
                      <li key={c.id}>
                        <button
                          type="button"
                          onClick={() => {
                            setCustomerId(c.id);
                            setCustomerName(c.name);
                            setCustomerPhone(c.phone);
                            setCustomerFacebookName(c.facebookName);
                            setCustQuery(c.name);
                            setCustTouched(true);
                            setCustOpen(false);
                          }}
                          className="block w-full px-3 py-2 text-left"
                        >
                          <span className="block text-sm font-semibold text-[var(--text)]">
                            {c.name}
                          </span>
                          <span className="block text-xs text-[var(--dim)]">
                            {c.phone || "ဖုန်း မရှိ"}{c.secondPhone ? ` · ${c.secondPhone}` : ""}
                            {c.facebookName ? ` · ACN: ${c.facebookName}` : ""}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <label className={labelCls} htmlFor="edit-cust-phone">
                  ဖုန်းနံပါတ်
                </label>
                <input
                  id="edit-cust-phone"
                  {...FIELDS.updateSale.customerPhone}
                  value={customerPhone}
                  onChange={(e) => {
                    setCustomerPhone(e.target.value);
                    setCustTouched(true);
                  }}
                  inputMode="tel"
                  aria-label="Customer ဖုန်းနံပါတ်"
                  className={inputCls}
                />
              </div>
              <div>
                <label className={labelCls} htmlFor="edit-cust-facebook">
                  ACN (ဒီ voucher အတွက် — Messenger မှာ ရှာရန်)
                </label>
                <input
                  id="edit-cust-facebook"
                  {...FIELDS.updateSale.customerFacebookName}
                  value={customerFacebookName}
                  onChange={(e) => setCustomerFacebookName(e.target.value)}
                  placeholder="Messenger မှာ ပေါ်တဲ့ နာမည် (မဖြည့်လည်းရ)"
                  aria-label="Voucher ACN"
                  className={inputCls}
                />
              </div>
            </div>

            {/* Add product — same unified search as the Sell screen;
                rows show the UltimatePOS format (full name + barcode,
                then "Price: X - N Pc(s)") with this voucher's restored
                units counted back into the available stock. */}
            <div className="relative mt-3">
              <label className={labelCls} htmlFor="edit-prod-search">
                ပစ္စည်း ထပ်ထည့်ရန် (နာမည် / SKU / Barcode ရှာပါ)
              </label>
              <input
                id="edit-prod-search"
                ref={prodInputRef}
                value={prodQuery}
                onChange={(e) => {
                  setProdQuery(e.target.value);
                  setProdOpen(true);
                }}
                onFocus={() => setProdOpen(true)}
                onBlur={() => setProdOpen(false)}
                placeholder="Enter Product name / SKU / Scan bar code"
                aria-label="ပစ္စည်း ရှာရန်"
                className={inputCls}
              />
              {prodOpen && prodQuery.trim() !== "" && (
                <ul
                  role="listbox"
                  aria-label="ရှာတွေ့တဲ့ ပစ္စည်းများ"
                  onMouseDown={(e) => e.preventDefault()}
                  className="absolute left-0 top-full z-30 mt-1 max-h-[50vh] w-full overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg"
                >
                  {prodResults.length === 0 && (
                    <li className="px-3 py-2.5 text-[13px] text-[var(--dim)]">
                      «{prodQuery.trim()}» နဲ့ ကိုက်တဲ့ ပစ္စည်း မတွေ့ပါ
                    </li>
                  )}
                  {prodResults.map((f) => {
                    const avail = availableFor(f.option.id);
                    const out = avail <= 0;
                    const code = f.option.barcode || f.option.sku;
                    return (
                      <li
                        key={f.option.id}
                        className="border-b border-[var(--border)] last:border-b-0"
                      >
                        <button
                          type="button"
                          disabled={out}
                          onClick={() => addLine(f)}
                          aria-label={`${optionLabel(f)} ထည့်မယ်`}
                          className={`block w-full px-3 py-2.5 text-left ${out ? "opacity-50" : ""}`}
                        >
                          <span className="block break-words text-sm font-semibold leading-snug text-[var(--text)]">
                            {f.product.name}
                            {f.option.name ? ` — ${f.option.name}` : ""}
                            {code ? ` (${code})` : ""}
                          </span>
                          <span
                            className={`mt-0.5 block text-[13px] tabular-nums ${
                              out
                                ? "font-semibold text-[var(--danger)]"
                                : "text-[var(--dim)]"
                            }`}
                          >
                            Price: {num(sellingPrice(f.option))} -{" "}
                            {num(avail)}Pc(s){out ? " · ကုန်ပြီ" : ""}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Lines — table (Pyae, 2026-12-09: အကုန် table) */}
            {lines.length > 0 && (
            <DataTable ariaLabel="ဘောင်ချာ ပစ္စည်းလိုင်းများ" minWidth={920}>
              <thead>
                <tr>
                  <Th>Product</Th>
                  <Th numeric>အရေအတွက်</Th>
                  <Th numeric>ရောင်းဈေး (ဒီ ဘောင်ချာအတွက်ပဲ)</Th>
                  <Th numeric>Item Discount</Th>
                  <Th numeric>Line Total</Th>
                  <Th><span className="sr-only">ဖယ်မယ်</span></Th>
                </tr>
              </thead>
              <tbody>
              {lines.map((l) => {
                const lineTotal = Math.max(0, l.qty * l.unitPrice - l.lineDiscount);
                return (
                  <tr key={l.optionId}>
                    <Td className="min-w-52">
                      <span className="block text-sm font-semibold text-[var(--text)]">{l.label}</span>
                      <span className="block text-xs tabular-nums text-[var(--dim)]">
                        ရနိုင်တဲ့ stock {num(availableFor(l.optionId))}
                      </span>
                    </Td>
                    <Td numeric>
                      <div className="flex items-center justify-end gap-1">
                        <button type="button" onClick={() => patchLine(l.optionId, { qty: Math.max(1, l.qty - 1) })} aria-label={`${l.label} အရေအတွက် လျှော့မယ်`} className="rounded-md bg-[var(--surface-alt)] px-2.5 py-1.5 font-bold text-[var(--text)]">−</button>
                        <input {...FIELDS.updateSale.items.qty} value={l.qty} onChange={(e) => patchLine(l.optionId, { qty: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} inputMode="numeric" aria-label={`${l.label} အရေအတွက်`} className="w-20 min-w-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-center tabular-nums text-[var(--text)] outline-none focus:border-[var(--accent)]" />
                        <button type="button" onClick={() => patchLine(l.optionId, { qty: l.qty + 1 })} aria-label={`${l.label} အရေအတွက် တိုးမယ်`} className="rounded-md bg-[var(--surface-alt)] px-2.5 py-1.5 font-bold text-[var(--text)]">+</button>
                      </div>
                    </Td>
                    <Td numeric>
                      <input {...FIELDS.updateSale.items.unitPrice} value={l.unitPrice} onChange={(e) => patchLine(l.optionId, { unitPrice: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} inputMode="numeric" aria-label={`${l.label} ရောင်းဈေး`} className="w-32 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-right tabular-nums text-[var(--text)] outline-none focus:border-[var(--accent)]" />
                    </Td>
                    <Td numeric>
                      <div className="flex justify-end gap-1">
                        <select value={l.lineDiscountType === "percent" ? "percent" : "fixed"} onChange={(e) => { const next = e.target.value as "fixed" | "percent"; const gross = l.qty * l.unitPrice; patchLine(l.optionId, { lineDiscountType: next, lineDiscountValue: next === "percent" ? String(gross > 0 && l.lineDiscount > 0 ? Math.round((l.lineDiscount / gross) * 1000) / 10 : 0) : String(l.lineDiscount) }); }} aria-label={`${l.label} item discount အမျိုးအစား`} className="w-[4.25rem] shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-1 py-1.5 text-[var(--text)] outline-none focus:border-[var(--accent)]">
                          <option value="fixed">Fixed</option>
                          <option value="percent">%</option>
                        </select>
                        <input {...FIELDS.updateSale.items.lineDiscount} value={l.lineDiscountType === "percent" ? l.lineDiscountValue : l.lineDiscount} onChange={(e) => { if (l.lineDiscountType === "percent") { patchLine(l.optionId, { lineDiscountValue: e.target.value, lineDiscount: discToMmk(l.qty * l.unitPrice, "percent", Number(e.target.value) || 0) }); } else { const mmk = Math.max(0, Math.floor(Number(e.target.value) || 0)); patchLine(l.optionId, { lineDiscountType: "fixed", lineDiscountValue: String(mmk), lineDiscount: mmk }); } }} inputMode="numeric" aria-label={`${l.label} item discount`} className="w-28 min-w-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-right tabular-nums text-[var(--text)] outline-none focus:border-[var(--accent)]" />
                      </div>
                      <span className="mt-0.5 block text-xs text-[var(--dim)]">{l.lineDiscountType === "percent" ? "(%)" : "(Ks)"}</span>
                    </Td>
                    <Td numeric className="font-bold">{ks(lineTotal)}</Td>
                    <Td>
                      <button type="button" onClick={() => setLines((prev) => prev.filter((x) => x.optionId !== l.optionId))} aria-label={`${l.label} ဖယ်မယ်`} className="shrink-0 rounded-md bg-[var(--danger-bg)] px-2 py-1 text-xs font-bold text-[var(--danger)]">✕ ဖယ်မယ်</button>
                    </Td>
                  </tr>
                );
              })}
              </tbody>
            </DataTable>
            )}
            {lines.length === 0 && (
              <p className="mt-2 text-sm text-[var(--dim)]">
                ပစ္စည်း မရှိသေးပါ — အပေါ်က search နဲ့ ထည့်ပါ
              </p>
            )}

            {/* Voucher discount + sell/staff notes + totals */}
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <div>
                <label className={labelCls} htmlFor="edit-discount">
                  Voucher Discount {discountType === "percent" ? "(%)" : "(Ks)"}
                </label>
                <div className="flex gap-1">
                  <select
                    value={discountType === "percent" ? "percent" : "fixed"}
                    onChange={(e) => {
                      const next = e.target.value as "fixed" | "percent";
                      setDiscountType(next);
                      setDiscountValue(
                        next === "percent"
                          ? String(
                              subtotal > 0 && discount > 0
                                ? Math.round((discount / subtotal) * 1000) / 10
                                : 0,
                            )
                          : String(discount),
                      );
                    }}
                    aria-label="Voucher discount အမျိုးအစား"
                    className="w-[4.25rem] shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-1 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
                  >
                    <option value="fixed">Fixed</option>
                    <option value="percent">%</option>
                  </select>
                  <input
                    id="edit-discount"
                    {...FIELDS.updateSale.discount}
                    value={discountType === "percent" ? discountValue : discount}
                    onChange={(e) => {
                      if (discountType === "percent") {
                        setDiscountValue(e.target.value);
                        setDiscount(
                          discToMmk(
                            subtotal,
                            "percent",
                            Number(e.target.value) || 0,
                          ),
                        );
                      } else {
                        const mmk = Math.max(
                          0,
                          Math.floor(Number(e.target.value) || 0),
                        );
                        setDiscountType("fixed");
                        setDiscountValue(String(mmk));
                        setDiscount(mmk);
                      }
                    }}
                    inputMode="numeric"
                    aria-label="Voucher discount"
                    className={`${inputCls} min-w-0`}
                  />
                </div>
              </div>
              {/* Customer note — the customer's own website note,
                  read-only here: voucher edit can never change it
                  (updateSale does not carry the field). */}
              {sale?.customerNote.trim() ? (
                <div className="sm:col-span-2">
                  <p className={labelCls}>Customer note (ပြင်လို့မရ)</p>
                  <p className="whitespace-pre-wrap break-words rounded-md bg-[var(--warn-bg)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]">
                    {sale.customerNote}
                  </p>
                </div>
              ) : null}
              <div>
                <label className={labelCls} htmlFor="edit-sell-note">
                  Sell note (မဖြည့်လည်းရ)
                </label>
                <input
                  id="edit-sell-note"
                  {...FIELDS.updateSale.sellNote}
                  value={sellNote}
                  onChange={(e) => setSellNote(e.target.value)}
                  placeholder="ဥပမာ RT(KNO)"
                  aria-label="Sell note"
                  className={inputCls}
                />
              </div>
              <div>
                <label className={labelCls} htmlFor="edit-staff-note">
                  Staff note (မဖြည့်လည်းရ)
                </label>
                <input
                  id="edit-staff-note"
                  {...FIELDS.updateSale.staffNote}
                  value={staffNote}
                  onChange={(e) => setStaffNote(e.target.value)}
                  placeholder="ဥပမာ VIBER"
                  aria-label="Staff note"
                  className={inputCls}
                />
              </div>
            </div>
            <div className="mt-3">
              <SourceFields
                pages={messengerPages}
                channel={sourceChannel}
                page={sourcePage}
                onChannelChange={setSourceChannel}
                onPageChange={setSourcePage}
                idPrefix="edit"
                allowUnset
              />
            </div>
            <div className="mt-3">
              <ShippingFields
                methods={shippingMethods}
                choice={shippingChoice}
                other={shippingOther}
                fee={shippingFee}
                onChoiceChange={setShippingChoice}
                onOtherChange={setShippingOther}
                onFeeChange={setShippingFee}
                idPrefix="edit"
              />
            </div>
            <div className="mt-3 space-y-0.5 border-t border-[var(--border)] pt-2.5 text-sm tabular-nums">
              <p className="flex justify-between">
                <span className="text-[var(--dim)]">Subtotal</span>
                <span className="font-semibold text-[var(--text)]">{ks(subtotal)}</span>
              </p>
              <p className="flex justify-between">
                <span className="text-[var(--dim)]">
                  {(() => {
                    const pct = discountPctLabel(
                      discountType,
                      Number(discountValue) || 0,
                      discount,
                      subtotal,
                      false,
                    );
                    return `Discount${pct ? ` ${pct}` : ""}`;
                  })()}
                </span>
                <span className="font-semibold text-[var(--text)]">−{ks(discount)}</span>
              </p>
              <p className="flex justify-between text-base">
                <span className="font-bold text-[var(--text)]">Total Payable</span>
                <span className="font-extrabold text-[var(--text)]">{ks(payable)}</span>
              </p>
              {shippingFee !== "" &&
                shippingFee > 0 &&
                !isCollection(
                  resolveShippingDetails(shippingChoice, shippingOther),
                ) && (
                  <p className="flex justify-between">
                    <span className="text-[var(--dim)]">
                      ပို့ခ (သီးသန့် — Total ထဲ မပါ)
                    </span>
                    <span className="font-semibold text-[var(--text)]">
                      {ks(shippingFee)}
                    </span>
                  </p>
                )}
              <p className="text-xs text-[var(--dim)]">
                မှတ်ချက် — Payment (Paid / Due) ကို ဒီမှာ မပြောင်းပါ။
                မှတ်တမ်းတင်ထားတဲ့ payment တွေအတိုင်းပဲ ကျန်ပါမယ် — Total
                ပြောင်းသွားရင် Paid / Due က payment မှတ်တမ်းတွေနဲ့
                အလိုအလျောက် ပြန်ညှိသွားပါမယ်။
              </p>
            </div>

            {/* Audit trail — required before save (Pyae, 2026-12-11):
                who asked for this edit (picked from active staff) +
                the short reason. The system auto-records what changed,
                when, and who edited (login name); these two are the
                only parts staff fill, and save is blocked without
                them (client here, server in updateSale). */}
            <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface-alt)] p-3">
              <p className="text-sm font-bold text-[var(--text)]">
                မှတ်တမ်း — မဖြစ်မနေ ဖြည့်ပါ
              </p>
              <p className="mt-0.5 text-xs text-[var(--dim)]">
                ဘာ ပြင်တယ် · ဘယ်အချိန် · ဘယ်သူ ပြင်တယ် (login နာမည်) ကို
                system က အလိုအလျောက် မှတ်ပေးပါမယ်။ အောက် ၂ ခုပဲ
                ဖြည့်ပေးပါ — မဖြည့်ရင် သိမ်းလို့ မရပါ။
              </p>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <div>
                  <label className={labelCls} htmlFor="edit-requested-by">
                    လုပ်ခိုင်းသူ *
                  </label>
                  <select
                    id="edit-requested-by"
                    value={requestedByUserId}
                    onChange={(e) =>
                      setRequestedByUserId(
                        e.target.value === "" ? "" : Number(e.target.value),
                      )
                    }
                    aria-label="လုပ်ခိုင်းသူ ရွေးရန်"
                    aria-required="true"
                    className={inputCls}
                  >
                    <option value="">— ဝန်ထမ်း ရွေးပါ —</option>
                    {editStaff.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </select>
                  {editStaffQuery.isPending && (
                    <p className="mt-1 text-xs text-[var(--dim)]">ဝန်ထမ်း စာရင်း ဖွင့်နေပါတယ်…</p>
                  )}
                  {editStaffQuery.isError && (
                    <p className="mt-1 text-xs font-semibold text-[var(--danger)]">
                      ဝန်ထမ်း စာရင်း ဖွင့်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ
                    </p>
                  )}
                  {!editStaffQuery.isPending && !editStaffQuery.isError && editStaff.length === 0 && (
                    <p className="mt-1 text-xs font-semibold text-[var(--danger)]">
                      Active ဝန်ထမ်း မရှိသေးပါ — Users မှာ ဝန်ထမ်း အရင် ထည့်ပါ
                    </p>
                  )}
                </div>
                <div>
                  <label className={labelCls} htmlFor="edit-reason">
                    အကြောင်းရင်း *
                  </label>
                  <input
                    id="edit-reason"
                    {...FIELDS.updateSale.editReason}
                    value={editReason}
                    onChange={(e) => setEditReason(e.target.value)}
                    placeholder="ဥပမာ customer ဈေး မှားတယ် / item မှားထည့်မိတယ်"
                    aria-label="အကြောင်းရင်း"
                    aria-required="true"
                    className={inputCls}
                  />
                </div>
              </div>
            </div>

            {saveError && (
              <p role="alert" className="mt-3 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                {saveError}
              </p>
            )}
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={trySave}
                disabled={saveMut.isPending}
                className="flex-1 rounded-lg bg-[var(--accent)] px-4 py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-50"
              >
                {saveMut.isPending ? "သိမ်းနေပါတယ်…" : "ပြင်ပြီး သိမ်းမယ်"}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 font-semibold text-[var(--text)]"
              >
                မလုပ်တော့ပါ
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
