import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import {
flattenOptions,
fmtDate,
fmtDateTime,
ks,
loadDraft,
loadSaleLocation,
normalizePhone,
num,
priceAtLoc,
saveDraft,
saveSaleLocation,
stockAtLoc,
todayStr, type CartLine,
type FlatOption,
type SaleLocation
} from "./lib";
import { discountPctLabel, ReceiptModal } from "./Receipt";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import {
ShippingFields,
SHIPPING_OTHER,
defaultShippingChoice,
isCollection,
resolveShippingDetails,
} from "./ShippingFields";
import { SourceFields, type SourceChannel } from "./SourceFields";

const FIELDS = actionFields<typeof Actions>();
// Payment choices come from the Settings → Payment Methods registry
// (visible methods) plus "credit" (အကြွေး), which is never a registry
// entry.

type DiscType = "fixed" | "percent";

/** Convert a discount entry (Fixed MMK or Percentage of `gross`) into the
 * MMK amount that is actually stored / submitted. The MMK amount is the
 * money truth; the entered type + value ride along as display metadata
 * (Pyae, 2026-12-09) so the voucher prints % only for a % discount. */
function discToMmk(gross: number, type: DiscType, value: number): number {
  if (gross <= 0 || value <= 0) return 0;
  const mmk = type === "percent" ? Math.round((gross * value) / 100) : value;
  return Math.min(mmk, gross);
}

const inputCls =
  "w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

/** Exp picker for ONE cart line (Pyae, 2026-12-09 — the old POS's
 * "Lot & Expiry" dropdown): staff can see which expiry sells first
 * and pick another batch when the customer takes a different one.
 * The earliest-expiry batch is selected by default, so a normal sale
 * needs no extra step; batches list earliest-expiry first (no-expiry
 * last), each showing its expiry date + remaining qty. Cost/profit
 * are NEVER shown here — getOptionBatches already withholds cost
 * from staff logins, and this picker renders none of it for anyone.
 * If the picked batch holds fewer than the line qty, completeSale
 * takes the remainder from the next batches automatically. */
function CartExpPicker({
  line,
  location,
  onPick,
}: {
  line: CartLine;
  location: SaleLocation;
  onPick: (batchId: number) => void;
}) {
  const { viewerAuth, isAdmin } = useAuth();
  const today = todayStr();
  const batchesQ = useQuery({
    queryKey: ["optionBatches", line.optionId, location, today, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.getOptionBatches({
        optionId: line.optionId,
        location,
        today,
        viewerAuth,
      }),
  });
  const batches = batchesQ.data?.batches ?? [];
  // No pick yet (or the pick sold out since) → the earliest-expiry
  // batch, matching what completeSale deducts by default.
  const chosen = batches.find((b) => b.id === line.batchId) ?? batches[0];

  // A lot is identified by its expiry date; when two lots share one
  // expiry, the received date is appended so staff can tell them
  // apart (same labelling as the Stock Transfer picker).
  function lotLabel(b: (typeof batches)[number]): string {
    const sameExpiry = batches.filter((x) => x.expiryDate === b.expiryDate).length > 1;
    const received = sameExpiry
      ? ` · ဝယ်ယူ ${fmtDateTime(b.receivedAt)}`
      : "";
    return `${b.expiryDate ? `Exp ${fmtDate(b.expiryDate)}` : "Exp မရှိ"} · ကျန် ${num(b.qtyRemaining)} ခု${received}`;
  }

  if (batchesQ.isPending)
    return <p className="mt-1.5 text-xs text-[var(--dim)]">Exp ဖွင့်နေပါတယ်…</p>;
  if (batchesQ.isError)
    return <p className="mt-1.5 text-xs text-[var(--dim)]">Exp စာရင်း ဖွင့်လို့ မရပါ</p>;
  if (!chosen)
    return (
      <p className="mt-1.5 text-xs font-semibold text-[var(--warn)]">
        ဒီ Location မှာ stock မရှိတော့ပါ
      </p>
    );
  return (
    <>
      <select
        value={chosen.id}
        onChange={(e) => onPick(Number(e.target.value))}
        aria-label={`${line.productName} Exp ရွေးမယ်`}
        className="mt-1.5 w-full min-w-0 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-[13px] tabular-nums text-[var(--text)]"
      >
        {batches.map((b) => (
          <option key={b.id} value={b.id}>
            {lotLabel(b)}
          </option>
        ))}
      </select>
      {line.qty > chosen.qtyRemaining && (
        <p className="mt-1 text-xs font-semibold text-[var(--warn)]">
          ဒီ Exp မှာ {num(chosen.qtyRemaining)} ခုပဲ ရှိလို့ ကျန်တဲ့{" "}
          {num(line.qty - chosen.qtyRemaining)} ခုကို အခြား Exp က ယူမယ်
        </p>
      )}
    </>
  );
}

export function SellScreen() {
  const queryClient = useQueryClient();
  const { viewerAuth, can, session } = useAuth();
  // Selling needs the sell.add role permission (Pyae, 2026-12-09 —
  // Account / Stock Keeper logins cannot sell): the checkout button
  // disables with a note, and completeSale enforces the same gate.
  const canSell = can("sell.add");
  const { saleLocs, label: locLabel, shippingMethods, messengerPages, visiblePaymentMethods, paymentLabel } = useLocations();
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: () => api.getCatalog({}) });
  const [location, setLocation] = useState<SaleLocation>(() => loadSaleLocation());
  const [brand, setBrand] = useState<string>("all");
  const [cart, setCart] = useState<CartLine[]>(() => loadDraft(loadSaleLocation()));
  // ONE customer field (Pyae, 2026-12-01): name OR phone in a single box —
  // two fields are not needed. Typing shows matching saved customers
  // (matched on name or phone); picking one links the voucher to that
  // customer record. Free text is a new customer's name — or, when it is
  // digits only, their phone number.
  const [customerText, setCustomerText] = useState("");
  const [pickedCustomer, setPickedCustomer] = useState<{
    id: number;
    name: string;
    phone: string;
    facebookName: string;
  } | null>(null);
  const [customerOpen, setCustomerOpen] = useState(false);
  const customersQuery = useQuery({
    queryKey: ["customers"],
    queryFn: () => api.listCustomers({ limit: 2000 }),
  });
  const customers = useMemo(
    () => customersQuery.data?.customers ?? [],
    [customersQuery.data],
  );
  const customerMatches = useMemo(() => {
    const q = customerText.trim().toLowerCase();
    if (!q || pickedCustomer) return [];
    // Match name / ACN / shop name, and BOTH phones —
    // compared normalized, so typing 959... or 09... finds the same
    // customer. ACN matching is how Messenger customers are
    // found again (Pyae, 2026-12-09).
    const qPhone = normalizePhone(customerText);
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
  }, [customers, customerText, pickedCustomer]);
  // Voucher discount: the staff entry (type + raw value). The MMK amount
  // sent to completeSale is derived — see voucherDiscount below.
  const [voucherDiscType, setVoucherDiscType] = useState<DiscType>("fixed");
  const [voucherDiscValue, setVoucherDiscValue] = useState(0);
  // Sell note + Staff note (Pyae, 2026-12-09) — both optional, stored
  // on the voucher (Sales columns / Sell Details / voucher edit).
  const [sellNote, setSellNote] = useState("");
  const [staffNote, setStaffNote] = useState("");
  // Shipping (Pyae, 2026-12-09): delivery method (default COLLECTION
  // ဆိုင်လာယူ; list editable in Settings, + Other free text) and the
  // delivery fee ပို့ခ — never part of the total, paid on delivery.
  const [shippingChoice, setShippingChoice] = useState("COLLECTION");
  const [shippingOther, setShippingOther] = useState("");
  const [shippingFee, setShippingFee] = useState<number | "">("");
  // If Settings renamed/removed the chosen method, fall back to the
  // default instead of leaving the dropdown on a vanished value.
  useEffect(() => {
    if (
      shippingChoice !== SHIPPING_OTHER &&
      !shippingMethods.includes(shippingChoice)
    )
      setShippingChoice(defaultShippingChoice(shippingMethods));
  }, [shippingMethods, shippingChoice]);
  // Source (Pyae, 2026-12-09): where the order came from — Channel
  // Counter (default) / Website / Messenger + Page. Replaces writing
  // the Page in a note; the bot fills the same fields when connected.
  const [sourceChannel, setSourceChannel] = useState<SourceChannel>("counter");
  const [sourcePage, setSourcePage] = useState("");
  const shippingDetails = resolveShippingDetails(shippingChoice, shippingOther);
  const shippingFeeMmk =
    isCollection(shippingDetails) || shippingFee === "" ? 0 : shippingFee;
  const [payment, setPayment] = useState<string>("cash");
  // If Settings hid the chosen method, fall back to the first visible
  // one instead of selling with a vanished value ("credit" stays).
  useEffect(() => {
    if (
      payment !== "credit" &&
      visiblePaymentMethods.length > 0 &&
      !visiblePaymentMethods.some((m) => m.code === payment)
    )
      setPayment(visiblePaymentMethods[0]?.code ?? "cash");
  }, [visiblePaymentMethods, payment]);
  const [amountPaid, setAmountPaid] = useState<number | "">("");
  const [error, setError] = useState("");
  const [receiptSaleId, setReceiptSaleId] = useState<number | null>(null);
  // Desktop counter flow (Pyae, 2026-12-09): the product search box is
  // home base — it takes focus when the Sell screen opens on a
  // computer, keeps it after every add, and gets it back after a
  // sale, so barcode scanning never needs the mouse.
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusSearch = () => {
    requestAnimationFrame(() => searchInputRef.current?.focus());
  };
  useEffect(() => {
    // Only with a real keyboard/mouse — on the phone, auto-focus
    // would pop the on-screen keyboard over the till.
    if (window.matchMedia("(min-width: 1024px) and (pointer: fine)").matches)
      searchInputRef.current?.focus();
  }, []);

  // Line edit popup (the sample's per-product popup): unit price +
  // discount for ONE cart line, this voucher only.
  const [editLineId, setEditLineId] = useState<number | null>(null);
  const [editPrice, setEditPrice] = useState("");
  const [editDiscType, setEditDiscType] = useState<DiscType>("fixed");
  const [editDiscValue, setEditDiscValue] = useState("");
  const [editError, setEditError] = useState("");

  // Voucher discount popup (the sample's Discount popup).
  const [voucherPopupOpen, setVoucherPopupOpen] = useState(false);
  const [tempDiscType, setTempDiscType] = useState<DiscType>("fixed");
  const [tempDiscValue, setTempDiscValue] = useState("");
  const [tempDiscError, setTempDiscError] = useState("");

  // Quick-add customer popup (the + button beside the customer field, and
  // the "add new" row at the bottom of the matches dropdown): name +
  // phone + ACN (Messenger customers) + address (needed for
  // delivery) — and the saved customer is picked into this sale
  // straight away.
  const [newCustOpen, setNewCustOpen] = useState(false);
  const [newCustName, setNewCustName] = useState("");
  const [newCustPhone, setNewCustPhone] = useState("");
  const [newCustFacebookName, setNewCustFacebookName] = useState("");
  const [newCustAddress, setNewCustAddress] = useState("");
  const [newCustError, setNewCustError] = useState("");

  function openNewCustomer() {
    // Prefill from whatever is already typed in the search field: a
    // digits-only text is the phone, anything else is the name.
    const text = customerText.trim();
    if (/^[+\d][\d\s-]*$/.test(text) && text.replace(/\D/g, "").length >= 7) {
      setNewCustName("");
      setNewCustPhone(text);
    } else {
      setNewCustName(text);
      setNewCustPhone("");
    }
    setNewCustFacebookName("");
    setNewCustAddress("");
    setNewCustError("");
    setCustomerOpen(false);
    setNewCustOpen(true);
  }

  const addCustomerMut = useMutation({
    mutationFn: async () =>
      await api.addCustomer({
        name: newCustName.trim(),
        phone: newCustPhone.trim(),
        facebookName: newCustFacebookName.trim(),
        address: newCustAddress.trim(),
        viewerAuth,
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["customers"] });
      pickCustomer(res.customer);
      setNewCustOpen(false);
    },
    onError: (e) =>
      setNewCustError(e instanceof Error ? e.message : "ထည့်လို့ မရပါ — ပြန်စမ်းပါ"),
  });

  function saveNewCustomer() {
    if (!newCustName.trim()) {
      setNewCustError("နာမည် ထည့်ပါ");
      return;
    }
    setNewCustError("");
    addCustomerMut.mutate();
  }

  useEffect(() => {
    saveDraft(location, cart);
  }, [cart, location]);

  function switchLocation(loc: SaleLocation) {
    if (loc === location) return;
    saveDraft(location, cart);
    setLocation(loc);
    saveSaleLocation(loc);
    setCart(loadDraft(loc));
    setVoucherDiscType("fixed");
    setVoucherDiscValue(0);
    setSellNote("");
    setStaffNote("");
    setShippingChoice(defaultShippingChoice(shippingMethods));
    setShippingOther("");
    setShippingFee("");
    setSourceChannel("counter");
    setSourcePage("");
    setAmountPaid("");
    setError("");
    setEditLineId(null);
    setVoucherPopupOpen(false);
    setNewCustOpen(false);
  }

  const products = useMemo(
    () => (catalog.data?.products ?? []).filter((p) => p.active),
    [catalog.data],
  );
  const flat = useMemo(() => flattenOptions(products), [products]);
  const brands = useMemo(
    () => [...new Set(products.map((p) => p.brand).filter(Boolean))].sort(),
    [products],
  );
  // The picker searches within the brand filter; a camera scan always
  // searches the whole catalog (a scan must work whatever the filter says).
  const sellFlat = useMemo(
    () => (brand === "all" ? flat : flat.filter((f) => f.product.brand === brand)),
    [flat, brand],
  );

  const gross = cart.reduce((s, l) => s + l.qty * l.unitPrice, 0);
  const lineDiscountTotal = cart.reduce((s, l) => s + l.lineDiscount, 0);
  const subtotal = gross - lineDiscountTotal;
  const voucherDiscount = discToMmk(subtotal, voucherDiscType, voucherDiscValue);
  const total = Math.max(0, subtotal - voucherDiscount);
  const paid = payment === "credit" ? total : amountPaid === "" ? 0 : amountPaid;
  const change = payment === "credit" ? 0 : Math.max(0, paid - total);
  const cartQty = cart.reduce((s, l) => s + l.qty, 0);

  const editLine = editLineId !== null ? cart.find((l) => l.optionId === editLineId) : undefined;
  const editPriceNum = Math.max(0, Number(editPrice) || 0);
  const editDiscNum = Math.max(0, Number(editDiscValue) || 0);
  const editDiscMmk = editLine
    ? discToMmk(editLine.qty * editPriceNum, editDiscType, editDiscNum)
    : 0;
  const tempDiscNum = Math.max(0, Number(tempDiscValue) || 0);
  const tempDiscMmk = discToMmk(subtotal, tempDiscType, tempDiscNum);

  function addToCart(f: FlatOption) {
    const stock = stockAtLoc(f.option, location);
    if (stock <= 0) return;
    const price = priceAtLoc(f.option, location);
    setCart((prev) => {
      const existing = prev.find((l) => l.optionId === f.option.id);
      if (existing) {
        return prev.map((l) =>
          l.optionId === f.option.id ? { ...l, qty: Math.min(l.qty + 1, stock), stock } : l,
        );
      }
      return [
        ...prev,
        {
          optionId: f.option.id,
          productName: f.product.name,
          optionName: f.option.name,
          unitPrice: price,
          stock,
          qty: 1,
          lineDiscount: 0,
        },
      ];
    });
  }

  function pickCustomer(c: {
    id: number;
    name: string;
    phone: string;
    facebookName: string;
  }) {
    setPickedCustomer({
      id: c.id,
      name: c.name,
      phone: c.phone,
      facebookName: c.facebookName,
    });
    setCustomerText(c.name);
    setCustomerOpen(false);
  }

  function clearCustomer() {
    setPickedCustomer(null);
    setCustomerText("");
  }

  /** Resolve the ONE customer field at checkout: a picked customer links
   * by id; an exact phone match links that saved customer; digits-only
   * text is a new customer's phone; anything else is a new customer's
   * name (completeSale creates the record, as before). An empty field
   * sends nothing — completeSale then attaches the ONE shared Walk-In
   * customer (Pyae, 2026-12-09), so every voucher has a customer. */
  function resolveCustomer(): {
    customerId?: number;
    customerName: string;
    customerPhone: string;
  } {
    if (pickedCustomer)
      return {
        customerId: pickedCustomer.id,
        customerName: pickedCustomer.name,
        customerPhone: pickedCustomer.phone,
      };
    const text = customerText.trim();
    if (!text) return { customerName: "", customerPhone: "" };
    const textPhone = normalizePhone(text);
    const byPhone = customers.find(
      (c) =>
        textPhone !== "" &&
        (normalizePhone(c.phone) === textPhone ||
          normalizePhone(c.secondPhone) === textPhone),
    );
    if (byPhone)
      return {
        customerId: byPhone.id,
        customerName: byPhone.name,
        customerPhone: byPhone.phone,
      };
    // An exact ACN typed in full links that customer too
    // (only when it is unambiguous) instead of creating a duplicate
    // record named after their ACN.
    const byFacebook = customers.filter(
      (c) =>
        c.facebookName.trim() !== "" &&
        c.facebookName.trim().toLowerCase() === text.toLowerCase(),
    );
    const onlyFacebook = byFacebook.length === 1 ? byFacebook[0] : undefined;
    if (onlyFacebook)
      return {
        customerId: onlyFacebook.id,
        customerName: onlyFacebook.name,
        customerPhone: onlyFacebook.phone,
      };
    if (/^[+\d][\d\s-]*$/.test(text) && text.replace(/\D/g, "").length >= 7)
      return { customerName: "", customerPhone: text };
    return { customerName: text, customerPhone: "" };
  }

  function openLineEdit(l: CartLine) {
    setEditPrice(String(l.unitPrice));
    // Reopen with the type/value staff entered (old drafts without
    // them reopen as Fixed at the Ks amount).
    setEditDiscType(l.lineDiscountType ?? "fixed");
    setEditDiscValue(
      l.lineDiscount > 0
        ? String(l.lineDiscountValue ?? l.lineDiscount)
        : "",
    );
    setEditError("");
    setEditLineId(l.optionId);
  }

  function applyLineEdit() {
    if (!editLine) return;
    if (editPrice.trim() === "" || Number(editPrice) < 0) {
      setEditError("ရောင်းဈေး ထည့်ပါ");
      return;
    }
    if (editDiscType === "percent" && editDiscNum > 100) {
      setEditError("Discount % က 100 ထက် များလို့ မရပါ");
      return;
    }
    // Voucher-only: only this cart line changes — the product's catalog
    // price is never touched.
    setCart((prev) =>
      prev.map((x) =>
        x.optionId === editLine.optionId
          ? {
              ...x,
              unitPrice: editPriceNum,
              lineDiscount: editDiscMmk,
              lineDiscountType: editDiscType,
              lineDiscountValue: editDiscNum,
            }
          : x,
      ),
    );
    setEditLineId(null);
  }

  function openVoucherPopup() {
    setTempDiscType(voucherDiscType);
    setTempDiscValue(voucherDiscValue > 0 ? String(voucherDiscValue) : "");
    setTempDiscError("");
    setVoucherPopupOpen(true);
  }

  function applyVoucherDiscount() {
    if (tempDiscType === "percent" && tempDiscNum > 100) {
      setTempDiscError("Discount % က 100 ထက် များလို့ မရပါ");
      return;
    }
    if (tempDiscType === "fixed" && tempDiscNum > subtotal) {
      setTempDiscError(`Discount က စုစုပေါင်း ${ks(subtotal)} ထက် များလို့ မရပါ`);
      return;
    }
    setVoucherDiscType(tempDiscType);
    setVoucherDiscValue(tempDiscNum);
    setVoucherPopupOpen(false);
  }

  const sale = useMutation({
    mutationFn: async () => {
      const cust = resolveCustomer();
      return await api.completeSale({
        location,
        customerId: cust.customerId,
        customerName: cust.customerName,
        customerPhone: cust.customerPhone,
        items: cart.map((l) => ({
          optionId: l.optionId,
          qty: l.qty,
          unitPrice: l.unitPrice,
          lineDiscount: l.lineDiscount,
          lineDiscountType:
            l.lineDiscount > 0 ? (l.lineDiscountType ?? "fixed") : "",
          lineDiscountValue: l.lineDiscountValue ?? l.lineDiscount,
          // Absent until staff change the Exp dropdown — the server
          // then deducts earliest-expiry first, as before.
          batchId: l.batchId,
        })),
        discount: voucherDiscount,
        discountType: voucherDiscount > 0 ? voucherDiscType : "",
        discountValue: voucherDiscValue,
        sellNote: sellNote.trim(),
        staffNote: staffNote.trim(),
        shippingDetails,
        shippingFee: shippingFeeMmk,
        sourceChannel: sourceChannel === "" ? "counter" : sourceChannel,
        sourcePage: sourceChannel === "messenger" ? sourcePage : "",
        paymentMethod: payment,
        amountPaid: payment === "credit" ? 0 : paid,
        // Sales Person: the logged-in staff name (the server also
        // re-verifies it from viewerAuth and stamps that name).
        createdBy: session?.user.name ?? "",
        viewerAuth,
      });
    },
    onSuccess: (res) => {
      setCart([]);
      setVoucherDiscType("fixed");
      setVoucherDiscValue(0);
      setSellNote("");
      setStaffNote("");
      setShippingChoice(defaultShippingChoice(shippingMethods));
      setShippingOther("");
      setShippingFee("");
      setSourceChannel("counter");
      setSourcePage("");
      setAmountPaid("");
      setCustomerText("");
      setPickedCustomer(null);
      setError("");
      setReceiptSaleId(res.saleId);
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "ရောင်းလို့ မရပါ — ပြန်စမ်းပါ"),
  });

  function checkout() {
    if (!canSell) {
      setError("ရောင်းခွင့် မရှိပါ — sell.add permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ်");
      return;
    }
    if (cart.length === 0) {
      setError("Cart ထဲမှာ ပစ္စည်း မရှိသေးပါ");
      return;
    }
    if (shippingChoice === SHIPPING_OTHER && !shippingOther.trim()) {
      setError("Shipping — Other ရွေးထားရင် ပို့တဲ့နည်း ရိုက်ထည့်ပါ");
      return;
    }
    if (shippingFee !== "" && shippingFee < 0) {
      setError("ပို့ခ က 0 ထက် နည်းလို့ မရပါ");
      return;
    }
    if (sourceChannel === "messenger" && !sourcePage) {
      setError("Source — Messenger ရွေးထားရင် Page ရွေးပေးပါ");
      return;
    }
    if (payment !== "credit" && paid < total) {
      setError(`ပေးငွေ မလုံလောက်ပါ — ${ks(total)} လိုပါတယ်`);
      return;
    }
    setError("");
    sale.mutate();
  }

  const cartPanel = (
    <section
      aria-label="Cart"
      className="flex flex-col rounded-lg border border-[var(--border)] bg-[var(--surface)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2.5">
        <h2 className="text-[15px] font-bold text-[var(--text)]">
          ဘောင်ချာ{" "}
          <span className="font-semibold text-[var(--dim)]">
            · {locLabel(location)}
            {cartQty > 0 ? ` · ${num(cartQty)} ခု` : ""}
          </span>
        </h2>
        {cart.length > 0 && (
          <button
            type="button"
            onClick={() => setCart([])}
            className="text-[13px] font-semibold text-[var(--danger)]"
          >
            အကုန် ရှင်းမယ်
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3.5">
        {cart.length === 0 && (
          <p className="py-8 text-center text-sm text-[var(--dim)]">
            Barcode ဖတ် / ရှာပြီး ထည့်ပါ
          </p>
        )}
        {/* Cart as a 3-column table (old-POS style, Pyae 2026-12-09):
            Product | အရေအတွက် | Subtotal, with every Subtotal
            right-aligned in one column. The unit price sits small
            under the product name — no big pill — and only when it
            differs from the Subtotal (qty > 1 or a line discount);
            at qty 1 it would just repeat the Subtotal, so the price
            shows once per line. Tapping the name (or the small unit
            price) still opens the price/discount editor. Under each
            product sits its Exp dropdown (CartExpPicker above). */}
        {cart.length > 0 && (
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-[var(--border)] text-xs font-bold text-[var(--dim)]">
                <th scope="col" className="py-2 pr-2 text-left font-bold">
                  Product
                </th>
                <th scope="col" className="w-[6.25rem] px-1 py-2 text-center font-bold sm:w-36">
                  အရေအတွက်
                </th>
                <th scope="col" className="w-[6.25rem] py-2 pl-2 text-right font-bold sm:w-36">
                  Subtotal
                </th>
              </tr>
            </thead>
            <tbody>
              {cart.map((l) => (
                <tr
                  key={l.optionId}
                  className="border-b border-[var(--border)] align-top last:border-b-0"
                >
                  <td className="py-2.5 pr-2">
                    <button
                      type="button"
                      onClick={() => openLineEdit(l)}
                      aria-label={`${l.productName} ရောင်းဈေးနဲ့ discount ပြင်မယ်`}
                      className="min-h-0 text-left text-sm font-semibold leading-snug text-[var(--text)] underline decoration-[var(--border)] underline-offset-4"
                    >
                      {l.productName}
                      {l.optionName ? (
                        <span className="font-medium text-[var(--dim)]"> ({l.optionName})</span>
                      ) : null}
                    </button>
                    <p className="mt-0.5 text-xs tabular-nums text-[var(--dim)]">
                      {(l.qty > 1 || l.lineDiscount > 0) && (
                        <>
                          <button
                            type="button"
                            onClick={() => openLineEdit(l)}
                            aria-label={`${l.productName} ရောင်းဈေး ပြင်မယ်`}
                            className="min-h-0 tabular-nums underline decoration-[var(--border)] underline-offset-2"
                          >
                            {ks(l.unitPrice)} / ခု
                          </button>
                          {" · "}
                        </>
                      )}
                      Stock {num(l.stock)} ရှိ
                      {l.lineDiscount > 0 && (
                        <span className="font-semibold text-[var(--warn)]">
                          {" "}
                          ·{" "}
                          {(() => {
                            const pct = discountPctLabel(
                              l.lineDiscountType ?? "fixed",
                              l.lineDiscountValue ?? l.lineDiscount,
                              l.lineDiscount,
                              l.qty * l.unitPrice,
                              false,
                            );
                            return `Discount ${pct ? `${pct} ` : ""}−${ks(l.lineDiscount)}`;
                          })()}
                        </span>
                      )}
                    </p>
                    <CartExpPicker
                      line={l}
                      location={location}
                      onPick={(batchId) =>
                        setCart((prev) =>
                          prev.map((x) =>
                            x.optionId === l.optionId ? { ...x, batchId } : x,
                          ),
                        )
                      }
                    />
                  </td>
                  <td className="px-1 py-2.5">
                    <div className="mx-auto flex w-fit items-center rounded-md border border-[var(--border)]">
                      <button
                        type="button"
                        aria-label={`${l.productName} အရေအတွက် လျှော့မယ်`}
                        onClick={() =>
                          setCart((prev) =>
                            prev
                              .map((x) => (x.optionId === l.optionId ? { ...x, qty: x.qty - 1 } : x))
                              .filter((x) => x.qty > 0),
                          )
                        }
                        className="px-2.5 text-base font-bold text-[var(--text)]"
                      >
                        −
                      </button>
                      <span className="min-w-7 text-center text-sm font-bold tabular-nums text-[var(--text)]">
                        {num(l.qty)}
                      </span>
                      <button
                        type="button"
                        aria-label={`${l.productName} အရေအတွက် တိုးမယ်`}
                        onClick={() =>
                          setCart((prev) =>
                            prev.map((x) =>
                              x.optionId === l.optionId
                                ? { ...x, qty: Math.min(x.qty + 1, x.stock) }
                                : x,
                            ),
                          )
                        }
                        className="px-2.5 text-base font-bold text-[var(--text)]"
                      >
                        +
                      </button>
                    </div>
                  </td>
                  <td className="py-2.5 pl-2">
                    <div className="flex items-start justify-end gap-1.5">
                      <p className="whitespace-nowrap pt-1 text-right text-sm font-bold tabular-nums text-[var(--text)]">
                        {ks(l.qty * l.unitPrice - l.lineDiscount)}
                      </p>
                      <button
                        type="button"
                        aria-label={`${l.productName} cart မှ ဖယ်မယ်`}
                        onClick={() =>
                          setCart((prev) => prev.filter((x) => x.optionId !== l.optionId))
                        }
                        className="min-h-0 shrink-0 px-0.5 pt-1 text-base leading-none text-[var(--danger)]"
                      >
                        ✕
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {cart.length > 0 && (
        <div className="space-y-2.5 border-t border-[var(--border)] px-3.5 py-3">
          <div className="space-y-1 text-sm">
            <div className="flex items-center justify-between text-[var(--dim)]">
              <span>Items: {num(cartQty)}</span>
              <span>
                စုစုပေါင်း{" "}
                <span className="font-semibold tabular-nums text-[var(--text)]">{ks(gross)}</span>
              </span>
            </div>
            {lineDiscountTotal > 0 && (
              <div className="flex items-center justify-between text-[var(--dim)]">
                <span>Item Discount (−)</span>
                <span className="tabular-nums">−{ks(lineDiscountTotal)}</span>
              </div>
            )}
            <div className="flex items-center justify-between text-[var(--dim)]">
              <span>Discount (−)</span>
              <button
                type="button"
                onClick={openVoucherPopup}
                aria-label="Voucher discount ပြင်မယ်"
                className="rounded-md bg-[var(--surface-alt)] px-2 py-1 text-[13px] font-semibold tabular-nums text-[var(--text)]"
              >
                {voucherDiscount > 0
                  ? `${voucherDiscType === "percent" ? `${discountPctLabel(voucherDiscType, voucherDiscValue, voucherDiscount, subtotal, false)} ` : ""}−${ks(voucherDiscount)}`
                  : "0"}{" "}
                · ပြင်မယ်
              </button>
            </div>
            <div className="flex items-baseline justify-between border-t border-[var(--border)] pt-1.5">
              <span className="font-bold text-[var(--text)]">ကျသင့်ငွေ</span>
              <span className="text-2xl font-extrabold tabular-nums text-[var(--text)]">
                {ks(total)}
              </span>
            </div>
            {shippingFeeMmk > 0 && (
              <div className="flex items-center justify-between text-[var(--dim)]">
                <span>ပို့ခ (သီးသန့် — ပို့တဲ့အခါ ပေးရန်)</span>
                <span className="font-semibold tabular-nums text-[var(--text)]">
                  {ks(shippingFeeMmk)}
                </span>
              </div>
            )}
          </div>

          {/* Shipping — delivery method + ပို့ခ (fee stays OUT of the
              total above; paid on delivery) */}
          {/* Source — Channel + Messenger Page (where the order
              came from; replaces writing the Page in a note) */}
          <SourceFields
            pages={messengerPages}
            channel={sourceChannel}
            page={sourcePage}
            onChannelChange={setSourceChannel}
            onPageChange={setSourcePage}
            idPrefix="sell"
          />

          <ShippingFields
            methods={shippingMethods}
            choice={shippingChoice}
            other={shippingOther}
            fee={shippingFee}
            onChoiceChange={setShippingChoice}
            onOtherChange={setShippingOther}
            onFeeChange={setShippingFee}
            idPrefix="sell"
          />

          {/* Sell note + Staff note — optional, old-POS style
              (e.g. Sell note "RT(KNO)", Staff note "VIBER") */}
          <div className="grid gap-2 sm:grid-cols-2">
            <label className={labelCls}>
              Sell note (မဖြည့်လည်းရ)
              <input
                {...FIELDS.completeSale.sellNote}
                value={sellNote}
                onChange={(e) => setSellNote(e.target.value)}
                placeholder="ဥပမာ RT(KNO)"
                aria-label="Sell note"
                className={`mt-0.5 ${inputCls}`}
              />
            </label>
            <label className={labelCls}>
              Staff note (မဖြည့်လည်းရ)
              <input
                {...FIELDS.completeSale.staffNote}
                value={staffNote}
                onChange={(e) => setStaffNote(e.target.value)}
                placeholder="ဥပမာ VIBER"
                aria-label="Staff note"
                className={`mt-0.5 ${inputCls}`}
              />
            </label>
          </div>

          <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="ငွေပေးချေနည်း">
            {[...visiblePaymentMethods.map((m) => m.code), "credit"].map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPayment(p)}
                aria-pressed={payment === p}
                className={`rounded-md border px-1 py-1.5 text-[13px] font-semibold ${
                  payment === p
                    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                }`}
              >
                {paymentLabel(p)}
              </button>
            ))}
          </div>

          {payment !== "credit" && (
            <div>
              <div className="flex items-center gap-2">
                <label htmlFor="amount-paid" className="text-sm font-semibold text-[var(--text)]">
                  ပေးငွေ
                </label>
                <input
                  {...FIELDS.completeSale.amountPaid}
                  id="amount-paid"
                  type="number"
                  inputMode="numeric"
                  value={amountPaid}
                  placeholder={String(total)}
                  onChange={(e) =>
                    setAmountPaid(e.target.value === "" ? "" : Number(e.target.value))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      checkout();
                    }
                  }}
                  className="flex-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-right text-base font-bold tabular-nums text-[var(--text)]"
                />
                <span className="text-sm text-[var(--dim)]">
                  ပြန်အမ်း{" "}
                  <span className="font-bold tabular-nums text-[var(--ok)]">{ks(change)}</span>
                </span>
              </div>
              <div className="mt-1.5 flex gap-1.5">
                {[total, 50000, 100000, 200000].map((amt, i) => (
                  <button
                    key={amt + "-" + i}
                    type="button"
                    onClick={() => setAmountPaid(amt)}
                    className="flex-1 rounded-md bg-[var(--surface-alt)] py-1 text-xs font-semibold tabular-nums text-[var(--text)]"
                  >
                    {i === 0 ? "အတိအကျ" : num(amt)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {payment === "credit" && (
            <p className="rounded-md bg-[var(--warn-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--warn)]">
              အကြွေးရောင်းပါ — Customer ထည့်ထားမှ မှတ်တမ်းကျန်ပါမယ်
            </p>
          )}

          {error && (
            <p
              role="alert"
              className="rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
            >
              {error}
            </p>
          )}
          <button
            type="button"
            onClick={checkout}
            disabled={sale.isPending || !canSell}
            className="w-full rounded-lg bg-[var(--accent)] py-3 text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
          >
            {sale.isPending ? "ရောင်းနေပါတယ်…" : `ရောင်းမယ် · ${ks(total)}`}
          </button>
        </div>
      )}
    </section>
  );

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      {!canSell && (
        <p className="mb-3 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
          ဒီ login က ရောင်းခွင့် မရှိပါ — အရောင်း ကြည့်ရန်နဲ့ Payment
          ထည့်ရန်ပဲ ရပါတယ် (sell.add permission လိုပါတယ်)
        </p>
      )}
      {/* Stacked full-width layout (Pyae, 2026-12-09): product search
          on top, cart below — same on phone and computer. */}
      {/* Till toolbar — one clean card: location dropdown, customer, search */}
      <section
        aria-label="ရောင်းရန် အချက်အလက်"
        className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5"
      >
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm font-bold text-[var(--text)]">
            Location:
            <select
              value={location}
              onChange={(e) => switchLocation(e.target.value as SaleLocation)}
              aria-label="Location ရွေးရန်"
              className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm font-semibold text-[var(--text)]"
            >
              {saleLocs.map((loc) => (
                <option key={loc.code} value={loc.code}>
                  {locLabel(loc.code)}
                </option>
              ))}
              {!saleLocs.some((l) => l.code === location) && (
                <option value={location}>{locLabel(location)}</option>
              )}
            </select>
          </label>
          <span className="rounded-md bg-[var(--accent)] px-2.5 py-1.5 text-[13px] font-bold text-[var(--on-accent)]">
            {fmtDateTime(new Date().toISOString())}
          </span>
          {brands.length > 1 && (
            <select
              value={brand}
              onChange={(e) => setBrand(e.target.value)}
              aria-label="Brand ရွေးရန်"
              className="ml-auto rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm font-medium text-[var(--text)]"
            >
              <option value="all">Brand အားလုံး</option>
              {brands.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          )}
        </div>
        {/* ONE customer field — name OR phone; matches drop down, and a
            + button beside it quick-adds a new customer */}
        <div className="relative mt-2 flex items-start gap-2">
          <div className="relative min-w-0 flex-1">
            <input
              {...FIELDS.addCustomer.name}
              value={customerText}
              onChange={(e) => {
                setCustomerText(e.target.value);
                setPickedCustomer(null);
                setCustomerOpen(true);
              }}
              onFocus={() => setCustomerOpen(true)}
              onBlur={() => setCustomerOpen(false)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const first = customerMatches[0];
                  if (first) pickCustomer(first);
                  focusSearch();
                }
              }}
              placeholder="Customer နာမည် / ACN / ဖုန်းနံပါတ် (မရွေးရင် Walk-In)"
              aria-label="Customer ရှာရန် — နာမည်၊ ACN သို့မဟုတ် ဖုန်းနံပါတ်"
              aria-expanded={customerOpen && customerMatches.length > 0}
              className="w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)]"
            />
            {customerOpen && !pickedCustomer && customerText.trim() !== "" && (
              <ul
                role="listbox"
                aria-label="ကိုက်တဲ့ Customer များ"
                onMouseDown={(e) => e.preventDefault()}
                className="absolute left-0 top-full z-30 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg"
              >
                {customerMatches.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => pickCustomer(c)}
                      aria-label={`${c.name} ရွေးမယ်`}
                      className="flex w-full items-baseline justify-between gap-2 px-3 py-2 text-left"
                    >
                      <span className="min-w-0 text-sm font-semibold text-[var(--text)]">
                        <span className="block truncate">{c.name}</span>
                        {c.facebookName && (
                          <span className="block truncate text-[13px] font-normal text-[var(--dim)]">
                            ACN: {c.facebookName}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 text-[13px] tabular-nums text-[var(--dim)]">
                        {c.phone || "ဖုန်း မရှိ"}{c.secondPhone ? ` · ${c.secondPhone}` : ""}
                      </span>
                    </button>
                  </li>
                ))}
                <li className="border-t border-[var(--border)]">
                  <button
                    type="button"
                    onClick={openNewCustomer}
                    aria-label="Customer အသစ် ထည့်မယ်"
                    className="w-full px-3 py-2 text-left text-sm font-bold text-[var(--accent)]"
                  >
                    ＋ Customer အသစ် ထည့်မယ်
                  </button>
                </li>
              </ul>
            )}
          </div>
          <button
            type="button"
            onClick={openNewCustomer}
            aria-label="Customer အသစ် ထည့်မယ်"
            title="Customer အသစ် ထည့်မယ်"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[var(--accent)] text-xl font-bold leading-none text-[var(--on-accent)]"
          >
            +
          </button>
        </div>
        {!pickedCustomer && customerText.trim() === "" && (
          <p className="mt-1.5 text-[13px] text-[var(--dim)]">
            Customer မရွေးရင် <span className="font-semibold text-[var(--text)]">Walk-In</span>{" "}
            အဖြစ် အလိုအလျောက် သတ်မှတ်ပါမယ်
          </p>
        )}
        {pickedCustomer && (
          <p className="mt-1.5 flex items-center gap-2 text-[13px] font-semibold text-[var(--ok)]">
            ✓ {pickedCustomer.name}
            {pickedCustomer.facebookName
              ? ` · ACN: ${pickedCustomer.facebookName}`
              : ""}
            {pickedCustomer.phone ? ` · ${pickedCustomer.phone}` : ""}
            <button
              type="button"
              onClick={clearCustomer}
              aria-label="Customer ရွေးထားတာ ဖယ်မယ်"
              className="px-1 text-sm leading-none text-[var(--danger)]"
            >
              ✕
            </button>
          </p>
        )}
        <div className="mt-2">
          <SellPicker
            flat={sellFlat}
            scanFlat={flat}
            location={location}
            onPick={addToCart}
            inputRef={searchInputRef}
          />
        </div>
      </section>

      {catalog.isPending && (
        <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
      )}
      {catalog.error && (
        <p className="py-10 text-center text-[var(--danger)]">ပစ္စည်းစာရင်း ဖွင့်လို့ မရပါ</p>
      )}
      {catalog.data && products.length === 0 && (
        <div className="mt-3 rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface)] p-6 text-center">
          <p className="font-bold text-[var(--text)]">ပစ္စည်း မရှိသေးပါ</p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            အောက်က «ပစ္စည်းများ» tab မှာ ပစ္စည်း အရင် ထည့်ပါ၊ ပြီးရင် «Stock» မှာ stock
            သွင်းပါ။
          </p>
        </div>
      )}

      {/* The till itself — products are added from the search / camera
          picker above; the cart sits below it, full width. */}
      <div className="mt-3">{cartPanel}</div>

      {/* Per-line edit popup — unit price + discount, this voucher only */}
      {editLine && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <div className="mb-1 flex items-start justify-between gap-2">
                <h3 className="text-base font-bold leading-snug text-[var(--text)]">
                  {editLine.productName}
                  {editLine.optionName ? ` (${editLine.optionName})` : ""}
                </h3>
                <button
                  type="button"
                  onClick={() => setEditLineId(null)}
                  aria-label="ပိတ်မယ်"
                  className="rounded-full bg-[var(--surface-alt)] px-3.5 py-1 text-sm font-semibold text-[var(--text)]"
                >
                  ✕
                </button>
              </div>
              <p className="text-[13px] text-[var(--dim)]">
                ဒီ voucher အတွက်ပဲ ပြောင်းတာပါ — ပစ္စည်းရဲ့ မူရင်းဈေး မပြောင်းပါ
              </p>
              <div className="mt-3 space-y-2.5">
                <label className={labelCls}>
                  Unit Price (ရောင်းဈေး)
                  <input
                    {...FIELDS.completeSale.items.unitPrice}
                    type="number"
                    inputMode="numeric"
                    value={editPrice}
                    onChange={(e) => setEditPrice(e.target.value)}
                    aria-label="ရောင်းဈေး"
                    className={`mt-0.5 text-right text-base font-bold tabular-nums ${inputCls}`}
                  />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className={labelCls}>
                    Discount Type
                    <select
                      value={editDiscType}
                      onChange={(e) => setEditDiscType(e.target.value as DiscType)}
                      aria-label="Item discount အမျိုးအစား"
                      className={`mt-0.5 ${inputCls}`}
                    >
                      <option value="fixed">Fixed</option>
                      <option value="percent">Percentage</option>
                    </select>
                  </label>
                  <label className={labelCls}>
                    Discount Amount
                    <input
                      {...FIELDS.completeSale.items.lineDiscount}
                      type="number"
                      inputMode="numeric"
                      value={editDiscValue}
                      onChange={(e) => setEditDiscValue(e.target.value)}
                      aria-label="Item discount ပမာဏ"
                      className={`mt-0.5 text-right tabular-nums ${inputCls}`}
                    />
                  </label>
                </div>
                <p className="rounded-md bg-[var(--surface-alt)] px-2.5 py-2 text-sm tabular-nums text-[var(--text)]">
                  {num(editLine.qty)} × {ks(editPriceNum)}
                  {editDiscMmk > 0 && (
                    <>
                      {" "}
                      − Discount{" "}
                      {editDiscType === "percent"
                        ? `${discountPctLabel(editDiscType, editDiscNum, editDiscMmk, editLine.qty * editPriceNum, false)} `
                        : ""}
                      {ks(editDiscMmk)}
                    </>
                  )}{" "}
                  ={" "}
                  <span className="font-bold">
                    {ks(editLine.qty * editPriceNum - editDiscMmk)}
                  </span>
                </p>
              </div>
              {editError && (
                <p
                  role="alert"
                  className="mt-2.5 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                >
                  {editError}
                </p>
              )}
            </div>
            <div className="flex shrink-0 gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <button
                type="button"
                onClick={applyLineEdit}
                className="flex-1 rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--on-accent)]"
              >
                Update
              </button>
              <button
                type="button"
                onClick={() => setEditLineId(null)}
                className="rounded-lg bg-[var(--surface-alt)] px-5 py-2.5 font-bold text-[var(--text)]"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Voucher discount popup — Fixed / Percentage over the whole voucher */}
      {voucherPopupOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <div className="mb-1 flex items-start justify-between gap-2">
                <h3 className="text-base font-bold text-[var(--text)]">Discount</h3>
                <button
                  type="button"
                  onClick={() => setVoucherPopupOpen(false)}
                  aria-label="ပိတ်မယ်"
                  className="rounded-full bg-[var(--surface-alt)] px-3.5 py-1 text-sm font-semibold text-[var(--text)]"
                >
                  ✕
                </button>
              </div>
              <p className="text-[13px] text-[var(--dim)]">
                Edit Discount — ဘောင်ချာ တစ်ခုလုံးအတွက် လျှော့ဈေး
              </p>
              <div className="mt-3 space-y-2.5">
                <label className={labelCls}>
                  Discount Type:*
                  <select
                    value={tempDiscType}
                    onChange={(e) => setTempDiscType(e.target.value as DiscType)}
                    aria-label="Voucher discount အမျိုးအစား"
                    className={`mt-0.5 ${inputCls}`}
                  >
                    <option value="fixed">Fixed</option>
                    <option value="percent">Percentage</option>
                  </select>
                </label>
                <label className={labelCls}>
                  Discount Amount:*
                  <input
                    {...FIELDS.completeSale.discount}
                    type="number"
                    inputMode="numeric"
                    value={tempDiscValue}
                    onChange={(e) => setTempDiscValue(e.target.value)}
                    aria-label="Voucher discount ပမာဏ"
                    className={`mt-0.5 text-right tabular-nums ${inputCls}`}
                  />
                </label>
                <p className="rounded-md bg-[var(--surface-alt)] px-2.5 py-2 text-sm tabular-nums text-[var(--text)]">
                  စုစုပေါင်း {ks(subtotal)}
                  {tempDiscMmk > 0 && (
                    <>
                      {" "}
                      − Discount{" "}
                      {tempDiscType === "percent"
                        ? `${discountPctLabel(tempDiscType, tempDiscNum, tempDiscMmk, subtotal, false)} `
                        : ""}
                      {ks(tempDiscMmk)}
                    </>
                  )}{" "}
                  ={" "}
                  <span className="font-bold">{ks(subtotal - tempDiscMmk)}</span>
                </p>
              </div>
              {tempDiscError && (
                <p
                  role="alert"
                  className="mt-2.5 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                >
                  {tempDiscError}
                </p>
              )}
            </div>
            <div className="flex shrink-0 gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <button
                type="button"
                onClick={applyVoucherDiscount}
                className="flex-1 rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--on-accent)]"
              >
                Update
              </button>
              <button
                type="button"
                onClick={() => setVoucherPopupOpen(false)}
                className="rounded-lg bg-[var(--surface-alt)] px-5 py-2.5 font-bold text-[var(--text)]"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quick-add customer popup — name + phone + ACN + address */}
      {newCustOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <div className="mb-1 flex items-start justify-between gap-2">
                <h3 className="text-base font-bold leading-snug text-[var(--text)]">
                  Customer အသစ် ထည့်မယ်
                </h3>
                <button
                  type="button"
                  onClick={() => setNewCustOpen(false)}
                  aria-label="ပိတ်မယ်"
                  className="rounded-full bg-[var(--surface-alt)] px-3.5 py-1 text-sm font-semibold text-[var(--text)]"
                >
                  ✕
                </button>
              </div>
              <p className="text-[13px] text-[var(--dim)]">
                သိမ်းပြီးတာနဲ့ ဒီ sale မှာ တန်း ရွေးပြီးသား ဖြစ်ပါမယ်
              </p>
              <div className="mt-3 space-y-2.5">
                <label className={labelCls}>
                  နာမည်
                  <input
                    {...FIELDS.addCustomer.name}
                    value={newCustName}
                    onChange={(e) => setNewCustName(e.target.value)}
                    placeholder="Customer နာမည်"
                    aria-label="Customer နာမည်"
                    className={inputCls}
                  />
                </label>
                <label className={labelCls}>
                  ဖုန်းနံပါတ်
                  <input
                    {...FIELDS.addCustomer.phone}
                    value={newCustPhone}
                    onChange={(e) => setNewCustPhone(e.target.value)}
                    placeholder="09…"
                    inputMode="tel"
                    aria-label="Customer ဖုန်းနံပါတ်"
                    className={inputCls}
                  />
                </label>
                <label className={labelCls}>
                  ACN (Messenger က လာသူအတွက် — မဖြည့်လည်းရ)
                  <input
                    {...FIELDS.addCustomer.facebookName}
                    value={newCustFacebookName}
                    onChange={(e) => setNewCustFacebookName(e.target.value)}
                    placeholder="Messenger မှာ ပေါ်တဲ့ နာမည်"
                    aria-label="Customer ACN"
                    className={inputCls}
                  />
                </label>
                <label className={labelCls}>
                  လိပ်စာ (ပစ္စည်း ပို့ရန်)
                  <textarea
                    {...FIELDS.addCustomer.address}
                    value={newCustAddress}
                    onChange={(e) => setNewCustAddress(e.target.value)}
                    placeholder="အိမ်/တိုက် အမှတ်၊ လမ်း၊ ရပ်ကွက်၊ မြို့နယ်"
                    aria-label="Customer လိပ်စာ"
                    rows={3}
                    className={inputCls}
                  />
                </label>
              </div>
              {newCustError && (
                <p
                  role="alert"
                  className="mt-2.5 rounded-md bg-[var(--danger-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--danger)]"
                >
                  {newCustError}
                </p>
              )}
            </div>
            <div className="flex shrink-0 gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <button
                type="button"
                onClick={saveNewCustomer}
                disabled={addCustomerMut.isPending}
                className="flex-1 rounded-lg bg-[var(--accent)] py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-50"
              >
                {addCustomerMut.isPending ? "ထည့်နေပါတယ်…" : "ထည့်မယ်"}
              </button>
              <button
                type="button"
                onClick={() => setNewCustOpen(false)}
                className="rounded-lg bg-[var(--surface-alt)] px-5 py-2.5 font-bold text-[var(--text)]"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {receiptSaleId !== null && (
        <ReceiptModal
          saleId={receiptSaleId}
          onClose={() => {
            setReceiptSaleId(null);
            focusSearch();
          }}
        />
      )}
    </div>
  );
}

/** Search the catalog for the sell picker: an exact barcode / SKU hit
 * ranks first, then anything whose product name, option name, brand,
 * description, SKU or barcode contains the typed text. (Same matching as
 * the Purchase / Stock Transfer pickers.) */
function matchSellOptions(flat: FlatOption[], rawQuery: string): FlatOption[] {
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
 * Purchase / Stock Transfer forms. Where the browser has no
 * BarcodeDetector or camera, it says so plainly — typing the barcode /
 * SKU still works. */
function CameraScanner({
  onCode,
  onClose,
}: {
  /** Returns true when the code matched and was handled — the scan stops.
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
            return; // handled — stop scanning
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

/** The ONE product field of the Sell screen (Pyae, 2026-12-01 — the same
 * unified search + camera picker as Purchase / Stock Transfer, replacing
 * the product grid that used to sit below the till): staff type a
 * barcode, SKU, product name or description and the matches drop down as
 * a popup list. Each match row follows the UltimatePOS sample exactly:
 * line 1 = the full product name + (barcode), never truncated; line 2 =
 * "Price: X - N Pc(s)" — the selling price and the stock AT the sale
 * location. The dropdown is tall enough to show several full rows at
 * once and scrolls for more. An exact barcode/SKU + Enter — or a single
 * match + Enter — adds straight to the cart; picking a row adds too.
 * Out-of-stock rows show ကုန်ပြီ and cannot be added. The camera button
 * opens the phone-camera scan over the WHOLE catalog (scanFlat),
 * ignoring the brand filter. */
function SellPicker({
  flat,
  scanFlat,
  location,
  onPick,
  inputRef,
}: {
  flat: FlatOption[];
  scanFlat: FlatOption[];
  location: SaleLocation;
  onPick: (f: FlatOption) => void;
  /** Owned by SellScreen so focus can return to this box after a
   * sale, ready for the next barcode scan. */
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [note, setNote] = useState<{ text: string; warn: boolean } | null>(null);
  const results = useMemo(() => matchSellOptions(flat, query), [flat, query]);
  const showPopup = open && query.trim() !== "";

  function pick(f: FlatOption) {
    if (stockAtLoc(f.option, location) <= 0) {
      setNote({ text: `${f.product.name} — ဒီ location မှာ stock ကုန်နေပါတယ်`, warn: true });
      return;
    }
    onPick(f);
    setQuery("");
    setOpen(false);
    setNote({
      text: `✓ ${f.product.name}${f.option.name ? ` (${f.option.name})` : ""} ထည့်ပြီးပြီ`,
      warn: false,
    });
    inputRef.current?.focus();
  }

  function addByCode(code: string): boolean {
    const q = code.trim().toLowerCase();
    if (!q) return false;
    const f = scanFlat.find(
      (x) =>
        (x.option.barcode !== "" && x.option.barcode.toLowerCase() === q) ||
        (x.option.sku !== "" && x.option.sku.toLowerCase() === q),
    );
    if (!f) {
      setNote({ text: `Barcode / SKU "${code.trim()}" မတွေ့ပါ`, warn: true });
      return false; // scanner keeps running — staff can try another code
    }
    if (stockAtLoc(f.option, location) <= 0) {
      setNote({ text: `${f.product.name} — ဒီ location မှာ stock ကုန်နေပါတယ်`, warn: true });
      return true; // known product — stop scanning
    }
    onPick(f);
    setNote({
      text: `✓ ${f.product.name}${f.option.name ? ` (${f.option.name})` : ""} ထည့်ပြီးပြီ`,
      warn: false,
    });
    setScanOpen(false);
    requestAnimationFrame(() => inputRef.current?.focus());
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
    const first = results[0];
    if (first) pick(first);
  }

  return (
    <div>
      <div className="flex items-end gap-2">
        <div className="relative min-w-0 flex-1">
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
              // Barcode scan / Enter adds to the cart (as before);
              // Escape just closes the matches list.
              if (e.key === "Enter") {
                e.preventDefault();
                handleEnter();
              } else if (e.key === "Escape") {
                setOpen(false);
              }
            }}
            placeholder="Enter Product name / SKU / Scan bar code"
            aria-label="ပစ္စည်းရှာရန် သို့မဟုတ် barcode ဖတ်ရန်"
            aria-expanded={showPopup}
            className="w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[15px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
          />
          {showPopup && (
            <ul
              role="listbox"
              aria-label="ရှာတွေ့တဲ့ ပစ္စည်းများ"
              onMouseDown={(e) => e.preventDefault()}
              className="absolute left-0 top-full z-30 mt-1 max-h-[60vh] w-full overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg"
            >
              {results.length === 0 && (
                <li className="px-3 py-2.5 text-[13px] text-[var(--dim)]">
                  «{query.trim()}» နဲ့ ကိုက်တဲ့ ပစ္စည်း မတွေ့ပါ
                </li>
              )}
              {results.map((f) => {
                const stock = stockAtLoc(f.option, location);
                const out = stock <= 0;
                const code = f.option.barcode || f.option.sku;
                return (
                  <li
                    key={f.option.id}
                    className="border-b border-[var(--border)] last:border-b-0"
                  >
                    <button
                      type="button"
                      disabled={out}
                      onClick={() => pick(f)}
                      aria-label={
                        out
                          ? `${f.product.name}${f.option.name ? ` ${f.option.name}` : ""} — ကုန်ပြီ၊ ရွေးလို့ မရပါ`
                          : `${f.product.name}${f.option.name ? ` ${f.option.name}` : ""} cart ထဲ ထည့်မယ်`
                      }
                      className={`block w-full px-3 py-2.5 text-left hover:bg-[var(--surface-alt)] ${out ? "opacity-50" : ""}`}
                    >
                      {/* UltimatePOS sample row (Pyae, 2026-12-01): line 1
                          is the FULL product name + (barcode) — never
                          truncated; line 2 is "Price: X - N Pc(s)" with
                          the price at this location and its stock. */}
                      <span className="block break-words text-sm font-semibold leading-snug text-[var(--text)]">
                        {f.product.name}
                        {f.option.name ? ` — ${f.option.name}` : ""}
                        {code ? ` (${code})` : ""}
                      </span>
                      <span
                        className={`mt-0.5 block text-[13px] tabular-nums ${
                          out ? "font-semibold text-[var(--danger)]" : "text-[var(--dim)]"
                        }`}
                      >
                        Price: {num(priceAtLoc(f.option, location))} - {num(stock)}
                        Pc(s){out ? " · ကုန်ပြီ" : ""}
                      </span>
                    </button>
                  </li>
                );
              })}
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
      {note && (
        <p
          role={note.warn ? "alert" : undefined}
          className={`mt-1.5 text-[13px] font-semibold ${
            note.warn ? "text-[var(--warn)]" : "text-[var(--ok)]"
          }`}
        >
          {note.text}
        </p>
      )}
      {scanOpen && (
        <CameraScanner onCode={addByCode} onClose={() => setScanOpen(false)} />
      )}
    </div>
  );
}
