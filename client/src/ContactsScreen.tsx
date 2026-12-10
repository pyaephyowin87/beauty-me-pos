import { useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import {
fmtDateIso,
fmtDateTime,
ks,
normalizePhone,
num,
PAY_TERM_OPTIONS,
todayStr,
} from "./lib";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import { DateRangeFilter, presetRangeMs, type DateRange } from "./DateRangeFilter";
import { ActionsMenu, DataTable, ExportButtons, Td, Th } from "./DataTable";
import { PaymentPhotoField, type PickedPaymentImage } from "./Payments";

const FIELDS = actionFields<typeof Actions>();

type Supplier = ApiResponse<typeof api, "listSuppliers">["suppliers"][number];
type Customer = ApiResponse<typeof api, "listCustomers">["customers"][number];

// ---------- supplier form draft ----------

type SupplierDraft = {
  id?: number;
  businessName: string;
  contactName: string;
  mobile: string;
  email: string;
  address: string;
  city: string;
  country: string;
  payTerm: string;
  openingBalance: string;
  brands: string;
  bankName: string;
  bankAccountName: string;
  bankAccountNumber: string;
  kbzpayPhone: string;
  cbpayPhone: string;
  ayapayPhone: string;
  note: string;
};

const emptySupplierDraft = (): SupplierDraft => ({
  businessName: "",
  contactName: "",
  mobile: "",
  email: "",
  address: "",
  city: "",
  country: "",
  payTerm: "Cash",
  openingBalance: "",
  brands: "",
  bankName: "",
  bankAccountName: "",
  bankAccountNumber: "",
  kbzpayPhone: "",
  cbpayPhone: "",
  ayapayPhone: "",
  note: "",
});

function toSupplierDraft(s: Supplier): SupplierDraft {
  return {
    id: s.id,
    businessName: s.businessName,
    contactName: s.contactName,
    mobile: s.mobile,
    email: s.email ?? "",
    address: s.address,
    city: s.city,
    country: s.country,
    payTerm: s.payTerm,
    openingBalance: s.openingBalance === 0 ? "" : String(s.openingBalance),
    brands: s.brands,
    bankName: s.bankName,
    bankAccountName: s.bankAccountName,
    bankAccountNumber: s.bankAccountNumber,
    kbzpayPhone: s.kbzpayPhone,
    cbpayPhone: s.cbpayPhone,
    ayapayPhone: s.ayapayPhone,
    note: s.note,
  };
}

const inputCls =
  "mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)] outline-none focus:border-[var(--accent)]";
const labelCls = "text-sm font-semibold text-[var(--text)]";
const sectionCls = "mt-5 text-sm font-extrabold uppercase tracking-wide text-[var(--accent)]";

function addressLine(s: Supplier): string {
  return [s.address, s.city, s.country].filter((x) => x.trim() !== "").join(", ");
}

function paymentAccounts(s: Supplier): string[] {
  const out: string[] = [];
  if (s.bankAccountNumber)
    out.push(
      `${s.bankName || "Bank"} · ${s.bankAccountNumber}${s.bankAccountName ? ` (${s.bankAccountName})` : ""}`,
    );
  if (s.kbzpayPhone) out.push(`KBZPay ${s.kbzpayPhone}`);
  if (s.cbpayPhone) out.push(`CB Pay ${s.cbpayPhone}`);
  if (s.ayapayPhone) out.push(`AYA Pay ${s.ayapayPhone}`);
  return out;
}

// ---------- main screen ----------

export function ContactsScreen({
  onNewPurchase,
}: {
  onNewPurchase: (supplierId: number) => void;
}) {
  const { can } = useAuth();
  const [view, setView] = useState<"suppliers" | "customers">("suppliers");
  // Same hide-without-view-permission rule as the section tabs
  // (Pyae, 2026-12-09): Suppliers exists only with suppliers.view,
  // Customers only with customers.view (Manager sees Customers
  // only; Stock Keeper sees Suppliers only).
  const tabs = [
    ...(can("suppliers.view")
      ? [{ id: "suppliers" as const, label: "Suppliers" }]
      : []),
    ...(can("customers.view")
      ? [{ id: "customers" as const, label: "Customers" }]
      : []),
  ];
  const activeView = tabs.some((t) => t.id === view) ? view : tabs[0]?.id;
  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      {tabs.length > 1 && (
        <div
          role="tablist"
          aria-label="Suppliers နဲ့ Customers ရွေးရန်"
          className="flex rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1"
        >
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activeView === t.id}
              onClick={() => setView(t.id)}
              className={`flex-1 rounded-lg py-2 text-sm font-bold ${
                activeView === t.id
                  ? "bg-[var(--accent)] text-[var(--on-accent)]"
                  : "text-[var(--dim)]"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}
      {activeView === "suppliers" ? (
        <SuppliersView onNewPurchase={onNewPurchase} />
      ) : activeView === "customers" ? (
        <CustomersView />
      ) : null}
    </div>
  );
}

// ---------- suppliers ----------

function SuppliersView({
  onNewPurchase,
}: {
  onNewPurchase: (supplierId: number) => void;
}) {
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ["suppliers"], queryFn: () => api.listSuppliers({}) });
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draft, setDraft] = useState<SupplierDraft | null>(null);
  const [formError, setFormError] = useState("");

  const save = useMutation({
    mutationFn: async (d: SupplierDraft) =>
      await api.saveSupplier({
        id: d.id,
        businessName: d.businessName.trim(),
        contactName: d.contactName.trim(),
        mobile: d.mobile.trim(),
        email: d.email.trim() || undefined,
        address: d.address.trim(),
        city: d.city.trim(),
        country: d.country.trim(),
        payTerm: d.payTerm,
        openingBalance: d.openingBalance === "" ? 0 : Number(d.openingBalance),
        brands: d.brands.trim(),
        bankName: d.bankName.trim(),
        bankAccountName: d.bankAccountName.trim(),
        bankAccountNumber: d.bankAccountNumber.trim(),
        kbzpayPhone: d.kbzpayPhone.trim(),
        cbpayPhone: d.cbpayPhone.trim(),
        ayapayPhone: d.ayapayPhone.trim(),
        note: d.note.trim(),
      }),
    onSuccess: () => {
      setDraft(null);
      setFormError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  function submitDraft() {
    if (!draft) return;
    if (!draft.businessName.trim()) {
      setFormError("Business name ထည့်ပါ");
      return;
    }
    if (draft.mobile.trim().length < 3) {
      setFormError("ဖုန်းနံပါတ် ထည့်ပါ");
      return;
    }
    setFormError("");
    save.mutate(draft);
  }

  const query = search.trim().toLowerCase();
  const suppliers = (q.data?.suppliers ?? []).filter((s) => {
    if (!query) return true;
    return (
      s.businessName.toLowerCase().includes(query) ||
      s.contactName.toLowerCase().includes(query) ||
      s.mobile.includes(query)
    );
  });

  if (selectedId !== null) {
    return (
      <SupplierDetail
        id={selectedId}
        onBack={() => setSelectedId(null)}
        onEdit={(s) => {
          setFormError("");
          setDraft(toSupplierDraft(s));
        }}
        onNewPurchase={onNewPurchase}
        renderForm={
          draft
            ? () => (
                <SupplierForm
                  draft={draft}
                  setDraft={setDraft}
                  error={formError}
                  pending={save.isPending}
                  onClose={() => setDraft(null)}
                  onSubmit={submitDraft}
                />
              )
            : undefined
        }
      />
    );
  }

  return (
    <div className="mt-3">
      <div className="flex items-center gap-2">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Supplier ရှာပါ — နာမည် / လူ / ဖုန်း"
          aria-label="Supplier ရှာရန်"
          className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
        <button
          type="button"
          onClick={() => {
            setFormError("");
            setDraft(emptySupplierDraft());
          }}
          className="shrink-0 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--on-accent)]"
        >
          + Supplier အသစ်
        </button>
      </div>

      {q.isPending && <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
      {q.data && suppliers.length === 0 && (
        <p className="py-10 text-center text-[var(--dim)]">
          {query
            ? "ရှာထားတာနဲ့ ကိုက်တဲ့ supplier မရှိပါ"
            : "Supplier မရှိသေးပါ — «+ Supplier အသစ်» နှိပ်ပြီး ပထမဆုံး supplier ထည့်ပါ"}
        </p>
      )}

      {suppliers.length > 0 && (
        <>
          <ExportButtons
            data={{
              label: "Suppliers",
              filename: "suppliers",
              headers: [
                "Business Name",
                "Contact",
                "Mobile",
                "Brands",
                "Pay Term",
                "Purchases",
                "Total Purchased",
                "Total Paid",
                "Due",
                "Advance",
                "Email",
                "Address",
                "Opening Balance",
                "Note",
              ],
              rows: suppliers.map((s) => [
                s.businessName,
                s.contactName,
                s.mobile,
                s.brands,
                s.payTerm,
                s.purchaseCount,
                s.totalPurchased,
                s.totalPaid,
                s.due,
                s.advance,
                s.email ?? "",
                addressLine(s),
                s.openingBalance,
                s.note,
              ]),
            }}
          />
          <DataTable ariaLabel="Suppliers" minWidth={1080}>
            <thead>
              <tr>
                <Th>Action</Th>
                <Th>Business Name</Th>
                <Th>Contact</Th>
                <Th>Mobile</Th>
                <Th>Brands</Th>
                <Th>Pay Term</Th>
                <Th numeric>Purchases</Th>
                <Th numeric>Total Purchased</Th>
                <Th numeric>Total Paid</Th>
                <Th numeric>Due</Th>
                <Th numeric>Advance</Th>
              </tr>
            </thead>
            <tbody>
              {suppliers.map((s) => (
                <tr key={s.id}>
                  <Td>
                    <ActionsMenu
                      ariaLabel={`${s.businessName} Actions`}
                      items={[
                        {
                          label: "View",
                          ariaLabel: `${s.businessName} အသေးစိတ် ကြည့်မယ်`,
                          onClick: () => setSelectedId(s.id),
                        },
                      ]}
                    />
                  </Td>
                  <Td className="min-w-44">
                    <button
                      type="button"
                      onClick={() => setSelectedId(s.id)}
                      aria-label={`${s.businessName} အသေးစိတ် ကြည့်မယ်`}
                      className="text-left font-bold text-[var(--accent)] underline underline-offset-2"
                    >
                      {s.businessName}
                    </button>
                  </Td>
                  <Td className="whitespace-nowrap">{s.contactName || "—"}</Td>
                  <Td className="whitespace-nowrap tabular-nums">{s.mobile}</Td>
                  <Td className="min-w-32 text-[13px]">{s.brands || "—"}</Td>
                  <Td className="whitespace-nowrap">{s.payTerm}</Td>
                  <Td numeric>{num(s.purchaseCount)}</Td>
                  <Td numeric>{ks(s.totalPurchased)}</Td>
                  <Td numeric>{ks(s.totalPaid)}</Td>
                  <Td numeric>
                    {s.due > 0 ? (
                      <span className="font-extrabold text-[var(--danger)]">{ks(s.due)}</span>
                    ) : (
                      ks(0)
                    )}
                  </Td>
                  <Td numeric>
                    {s.advance > 0 ? (
                      <span className="font-extrabold text-[var(--ok)]">{ks(s.advance)}</span>
                    ) : (
                      ks(0)
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </>
      )}

      {draft && (
        <SupplierForm
          draft={draft}
          setDraft={setDraft}
          error={formError}
          pending={save.isPending}
          onClose={() => setDraft(null)}
          onSubmit={submitDraft}
        />
      )}
    </div>
  );
}

// ---------- supplier detail ----------

function SupplierDetail({
  id,
  onBack,
  onEdit,
  onNewPurchase,
  renderForm,
}: {
  id: number;
  onBack: () => void;
  onEdit: (s: Supplier) => void;
  onNewPurchase: (supplierId: number) => void;
  renderForm?: () => ReactNode;
}) {
  const queryClient = useQueryClient();
  const { label: locLabel, visiblePaymentMethods, paymentLabel } = useLocations();
  const { can, viewerAuth } = useAuth();
  /** Pay Due records payments, so it needs the suppliers.pay role
   * permission — the server enforces the same gate. */
  const canPaySupplier = can("suppliers.pay");
  const q = useQuery({
    queryKey: ["supplier", id],
    queryFn: () => api.getSupplierDetail({ id }),
  });
  const [payOpen, setPayOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("cash");
  const [pickedPhoto, setPickedPhoto] = useState<PickedPaymentImage | null>(null);
  const [payNote, setPayNote] = useState("");
  const [payDate, setPayDate] = useState(todayStr());
  // History lists (purchases + payments) share the ONE standard Date
  // Range filter (default: This Year), applied client-side.
  const [sRange, setSRange] = useState<DateRange>(() => presetRangeMs("thisYear"));
  const inSRange = (iso: string) => {
    const t = new Date(iso).getTime();
    return t >= sRange.fromMs && t <= sRange.toMs;
  };
  const supPurchases = (q.data?.purchases ?? []).filter((p) => inSRange(p.createdAt));
  const supPayments = (q.data?.payments ?? []).filter((p) => inSRange(p.paidAt));
  const [payError, setPayError] = useState("");
  const [payNotice, setPayNotice] = useState("");

  const pay = useMutation({
    mutationFn: async () =>
      await api.recordSupplierPayment({
        supplierId: id,
        amount: Number(amount),
        method,
        note: payNote.trim(),
        paidAt: payDate || undefined,
        image: pickedPhoto
          ? { dataBase64: pickedPhoto.dataBase64, mimeType: pickedPhoto.mimeType }
          : undefined,
        viewerAuth,
      }),
    onSuccess: (res) => {
      setPayOpen(false);
      setAmount("");
      setPayNote("");
      if (pickedPhoto) URL.revokeObjectURL(pickedPhoto.previewUrl);
      setPickedPhoto(null);
      setPayError("");
      setPayNotice(
        res.due > 0
          ? `✓ ငွေပေးပြီးပြီ — ပေးရန်ကျန် ${ks(res.due)}`
          : res.advance > 0
            ? `✓ ငွေပေးပြီးပြီ — Advance ${ks(res.advance)} ဖြစ်သွားပါပြီ`
            : "✓ ငွေပေးပြီးပြီ — Due ရှင်းသွားပါပြီ",
      );
      queryClient.invalidateQueries();
    },
    onError: (e) => setPayError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  function submitPayment() {
    if (Number(amount) <= 0) {
      setPayError("ပေးမယ့် ပမာဏ ထည့်ပါ");
      return;
    }
    setPayError("");
    pay.mutate();
  }

  const s = q.data?.supplier;
  const accounts = s ? paymentAccounts(s) : [];

  return (
    <div className="mt-3">
      <button
        type="button"
        onClick={onBack}
        className="text-sm font-bold text-[var(--accent)]"
        aria-label="Suppliers စာရင်းသို့ ပြန်သွားမယ်"
      >
        ← Suppliers
      </button>

      {q.isPending && <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
      {q.isError && (
        <p className="py-10 text-center font-semibold text-[var(--danger)]">
          Supplier ဖွင့်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ
        </p>
      )}

      {s && (
        <>
          <div className="mt-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5">
            <h2 className="text-lg font-extrabold text-[var(--text)]">{s.businessName}</h2>
            <p className="mt-0.5 text-sm text-[var(--dim)]">
              {[s.contactName, s.mobile].filter(Boolean).join(" · ")}
              {s.email ? ` · ${s.email}` : ""}
            </p>
            {addressLine(s) && (
              <p className="text-sm text-[var(--dim)]">{addressLine(s)}</p>
            )}
            <p className="mt-1 text-[13px] text-[var(--dim)]">
              Pay term: <span className="font-semibold text-[var(--text)]">{s.payTerm}</span>
              {s.brands ? (
                <>
                  {" "}· Brand: <span className="font-semibold text-[var(--text)]">{s.brands}</span>
                </>
              ) : null}
            </p>
            {s.note && <p className="mt-1 text-[13px] text-[var(--dim)]">{s.note}</p>}

            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
              <div className="rounded-lg bg-[var(--surface-alt)] p-2.5">
                <p className="text-[11px] font-semibold text-[var(--dim)]">ပေးရန်ကျန် (Due)</p>
                <p
                  className={`text-base font-extrabold tabular-nums ${
                    s.due > 0 ? "text-[var(--danger)]" : "text-[var(--text)]"
                  }`}
                >
                  {ks(s.due)}
                </p>
              </div>
              <div className="rounded-lg bg-[var(--surface-alt)] p-2.5">
                <p className="text-[11px] font-semibold text-[var(--dim)]">Advance (ကြိုပေးထားငွေ)</p>
                <p className="text-base font-extrabold tabular-nums text-[var(--ok)]">
                  {ks(s.advance)}
                </p>
              </div>
              <div className="rounded-lg bg-[var(--surface-alt)] p-2.5">
                <p className="text-[11px] font-semibold text-[var(--dim)]">Opening Balance</p>
                <p className="text-base font-extrabold tabular-nums text-[var(--text)]">
                  {ks(s.openingBalance)}
                </p>
              </div>
              <div className="rounded-lg bg-[var(--surface-alt)] p-2.5">
                <p className="text-[11px] font-semibold text-[var(--dim)]">စုစုပေါင်း ဝယ်ဖူးငွေ</p>
                <p className="text-base font-extrabold tabular-nums text-[var(--text)]">
                  {ks(s.totalPurchased)}
                </p>
              </div>
              <div className="rounded-lg bg-[var(--surface-alt)] p-2.5">
                <p className="text-[11px] font-semibold text-[var(--dim)]">ပေးပြီးငွေ စုစုပေါင်း</p>
                <p className="text-base font-extrabold tabular-nums text-[var(--text)]">
                  {ks(s.totalPaid)}
                </p>
              </div>
              <div className="rounded-lg bg-[var(--surface-alt)] p-2.5">
                <p className="text-[11px] font-semibold text-[var(--dim)]">ဝယ်ယူမှု အကြိမ်ရေ</p>
                <p className="text-base font-extrabold tabular-nums text-[var(--text)]">
                  {num(s.purchaseCount)} ကြိမ်
                </p>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              {/* New Purchase jumps to the Purchase tab — only with
                  purchase.view + purchase.add (hidden otherwise). */}
              {can("purchase.view") && can("purchase.add") && (
                <button
                  type="button"
                  onClick={() => onNewPurchase(s.id)}
                  className="rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--on-accent)]"
                >
                  ဝယ်ယူမှု အသစ် (New Purchase)
                </button>
              )}
              {canPaySupplier && (
                <button
                  type="button"
                  onClick={() => {
                    setPayNotice("");
                    setPayError("");
                    if (!visiblePaymentMethods.some((m) => m.code === method))
                      setMethod(visiblePaymentMethods[0]?.code ?? "cash");
                    setPayOpen(true);
                  }}
                  className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
                >
                  ငွေပေးမယ် (Pay Due)
                </button>
              )}
              <button
                type="button"
                onClick={() => onEdit(s)}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
              >
                ပြင်မယ်
              </button>
              {s.mobile && (
                <a
                  href={`tel:${s.mobile}`}
                  className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-bold text-[var(--accent)]"
                  aria-label={`${s.businessName} သို့ ဖုန်းခေါ်မယ်`}
                >
                  ဖုန်းခေါ်မယ်
                </a>
              )}
            </div>
            {payNotice && (
              <p className="mt-2 rounded-md bg-[var(--ok-bg)] px-2.5 py-1.5 text-[13px] font-semibold text-[var(--ok)]">
                {payNotice}
              </p>
            )}
          </div>

          {accounts.length > 0 && (
            <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5">
              <h3 className="text-sm font-extrabold text-[var(--text)]">
                ဒီ supplier ကို ငွေပေးရမယ့် အကောင့်များ
              </h3>
              <DataTable ariaLabel="ငွေပေးရမယ့် အကောင့်များ" minWidth={420}>
                <thead><tr><Th>အကောင့်</Th></tr></thead>
                <tbody>
                {accounts.map((a) => (
                  <tr key={a}><Td className="tabular-nums">{a}</Td></tr>
                ))}
                </tbody>
              </DataTable>
            </div>
          )}

          <div className="mt-3">
            <DateRangeFilter defaultPreset="thisYear" onChange={setSRange} />
          </div>

          <div className="mt-5">
            <h3 className="text-sm font-extrabold text-[var(--text)]">ဝယ်ယူမှု မှတ်တမ်း</h3>
            {q.data && q.data.purchases.length === 0 && (
              <p className="mt-1.5 text-sm text-[var(--dim)]">
                ဒီ supplier နဲ့ ချိတ်ထားတဲ့ ဝယ်ယူမှု မရှိသေးပါ — Purchase မှာ ဒီ supplier ကို
                ရွေးရင် ဒီမှာ ပေါ်လာပါမယ်
              </p>
            )}
            {q.data && q.data.purchases.length > 0 && supPurchases.length === 0 && (
              <p className="mt-1.5 text-sm text-[var(--dim)]">ဒီ Date Range ထဲမှာ ဝယ်ယူမှု မရှိပါ</p>
            )}
            {supPurchases.length > 0 && (
              <>
                <ExportButtons
                  data={{
                    label: "Supplier Purchases",
                    filename: "supplier-purchases",
                    headers: ["Date", "Location", "Items", "Total amount", "Note"],
                    rows: supPurchases.map((p) => [
                      fmtDateTime(p.createdAt),
                      locLabel(p.location),
                      p.itemCount,
                      p.totalCost,
                      p.note,
                    ]),
                  }}
                />
                <DataTable ariaLabel="ဝယ်ယူမှု မှတ်တမ်း" minWidth={640}>
                  <thead>
                    <tr>
                      <Th>Date</Th>
                      <Th>Location</Th>
                      <Th numeric>Items</Th>
                      <Th numeric>Total amount</Th>
                      <Th>Note</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {supPurchases.map((p) => (
                      <tr key={p.id}>
                        <Td className="whitespace-nowrap text-[13px]">{fmtDateTime(p.createdAt)}</Td>
                        <Td className="whitespace-nowrap">{locLabel(p.location)}</Td>
                        <Td numeric>{num(p.itemCount)} ခု</Td>
                        <Td numeric className="font-bold">{ks(p.totalCost)}</Td>
                        <Td className="min-w-36 text-[13px] text-[var(--dim)]">{p.note || "—"}</Td>
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              </>
            )}
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              ငွေပေးချေမှုကို supplier တစ်ခုလုံးအတွက် မှတ်ပါတယ် — ဝယ်ယူမှု တစ်ခုချင်းစီ ခွဲမမှတ်ပါ
            </p>
          </div>

          <div className="mt-5">
            <h3 className="text-sm font-extrabold text-[var(--text)]">ဒီ supplier ဆီက ပစ္စည်းများ</h3>
            {q.data && q.data.productsSupplied.length === 0 && (
              <p className="mt-1.5 text-sm text-[var(--dim)]">ပစ္စည်း မရှိသေးပါ</p>
            )}
            {q.data && q.data.productsSupplied.length > 0 && (
              <>
                <ExportButtons
                  data={{
                    label: "Supplier Products",
                    filename: "supplier-products",
                    headers: ["Product", "Qty", "Total Cost"],
                    rows: q.data.productsSupplied.map((p) => [
                      `${p.productName}${p.optionName ? ` — ${p.optionName}` : ""}`,
                      p.totalQty,
                      p.totalCost,
                    ]),
                  }}
                />
                <DataTable ariaLabel="ဒီ supplier ဆီက ပစ္စည်းများ" minWidth={520}>
                  <thead>
                    <tr>
                      <Th>Product</Th>
                      <Th numeric>Qty</Th>
                      <Th numeric>Total Cost</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.productsSupplied.map((p) => (
                      <tr key={`${p.productName}-${p.optionName}`}>
                        <Td className="min-w-52 font-semibold">
                          {p.productName}
                          {p.optionName ? ` — ${p.optionName}` : ""}
                        </Td>
                        <Td numeric>{num(p.totalQty)} ခု</Td>
                        <Td numeric className="font-bold">{ks(p.totalCost)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              </>
            )}
          </div>

          <div className="mt-5">
            <h3 className="text-sm font-extrabold text-[var(--text)]">ပေးပြီးသား ငွေ မှတ်တမ်း</h3>
            {q.data && q.data.payments.length === 0 && (
              <p className="mt-1.5 text-sm text-[var(--dim)]">ငွေပေးထားတာ မရှိသေးပါ</p>
            )}
            {q.data && q.data.payments.length > 0 && supPayments.length === 0 && (
              <p className="mt-1.5 text-sm text-[var(--dim)]">ဒီ Date Range ထဲမှာ ပေးချေမှု မရှိပါ</p>
            )}
            {supPayments.length > 0 && (
              <>
                <ExportButtons
                  data={{
                    label: "Supplier Payments",
                    filename: "supplier-payments",
                    headers: ["Date", "Payment Method", "Purchase Reference", "Amount", "Note"],
                    rows: supPayments.map((p) => [
                      fmtDateIso(p.paidAt),
                      paymentLabel(p.method),
                      p.purchaseReference ?? "",
                      p.amount,
                      p.note,
                    ]),
                  }}
                />
                <DataTable ariaLabel="ပေးပြီးသား ငွေ မှတ်တမ်း" minWidth={640}>
                  <thead>
                    <tr>
                      <Th>Date</Th>
                      <Th>Payment Method</Th>
                      <Th>Screenshot</Th>
                      <Th>Purchase Reference</Th>
                      <Th numeric>Amount</Th>
                      <Th>Note</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {supPayments.map((p) => (
                      <tr key={`${p.purchaseReference ?? "supplier"}-${p.id}`}>
                        <Td className="whitespace-nowrap tabular-nums">{fmtDateIso(p.paidAt)}</Td>
                        <Td className="whitespace-nowrap">
                          {paymentLabel(p.method)}
                        </Td>
                        <Td>
                          {p.imageUrl ? (
                            <img
                              src={p.imageUrl}
                              alt="Payment screenshot"
                              className="h-11 w-11 rounded-md border border-[var(--border)] object-cover"
                            />
                          ) : (
                            <span className="text-[var(--dim)]">—</span>
                          )}
                        </Td>
                        <Td className="whitespace-nowrap">{p.purchaseReference || "—"}</Td>
                        <Td numeric className="font-bold text-[var(--ok)]">{ks(p.amount)}</Td>
                        <Td className="min-w-36 text-[13px] text-[var(--dim)]">{p.note || "—"}</Td>
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              </>
            )}
          </div>
        </>
      )}

      {payOpen && s && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <h2 className="text-lg font-extrabold text-[var(--text)]">
                {s.businessName} ကို ငွေပေးမယ်
              </h2>
              <p className="mt-0.5 text-sm text-[var(--dim)]">
                ပေးရန်ကျန် {ks(s.due)}
                {s.advance > 0 ? ` · Advance ${ks(s.advance)}` : ""}
              </p>
              <div className="mt-3 space-y-3">
                <div>
                  <label htmlFor="pay-amount" className={labelCls}>ပေးမယ့် ပမာဏ (Ks) *</label>
                  <input
                    {...FIELDS.recordSupplierPayment.amount}
                    id="pay-amount"
                    type="number"
                    inputMode="numeric"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className={`${inputCls} text-right tabular-nums`}
                  />
                  {s.due > 0 && (
                    <button
                      type="button"
                      onClick={() => setAmount(String(s.due))}
                      className="mt-1 text-[13px] font-semibold text-[var(--accent)] underline underline-offset-2"
                    >
                      Due အပြည့် {ks(s.due)} ပေးမယ်
                    </button>
                  )}
                </div>
                <div>
                  <label htmlFor="pay-method" className={labelCls}>ပေးတဲ့ နည်းလမ်း</label>
                  <select
                    id="pay-method"
                    value={method}
                    onChange={(e) => setMethod(e.target.value)}
                    aria-label="ငွေပေးတဲ့ နည်းလမ်း"
                    className={inputCls}
                  >
                    {visiblePaymentMethods.map((m) => (
                      <option key={m.code} value={m.code}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="pay-date" className={labelCls}>ပေးတဲ့ ရက်</label>
                  <input
                    id="pay-date"
                    type="date"
                    value={payDate}
                    onChange={(e) => setPayDate(e.target.value)}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="pay-note" className={labelCls}>မှတ်ချက် (မလိုလည်းရ)</label>
                  <input
                    {...FIELDS.recordSupplierPayment.note}
                    id="pay-note"
                    value={payNote}
                    onChange={(e) => setPayNote(e.target.value)}
                    className={inputCls}
                  />
                </div>
                <PaymentPhotoField
                  existingUrl={null}
                  picked={pickedPhoto}
                  removed={false}
                  onPick={(img) => {
                    if (pickedPhoto) URL.revokeObjectURL(pickedPhoto.previewUrl);
                    setPickedPhoto(img);
                  }}
                  onRemove={() => {
                    if (pickedPhoto) URL.revokeObjectURL(pickedPhoto.previewUrl);
                    setPickedPhoto(null);
                  }}
                  onError={setPayError}
                />
              </div>
            </div>
            <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {payError && (
                <p role="alert" className="mb-2 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                  {payError}
                </p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setPayOpen(false)}
                  className="flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] py-2.5 font-bold text-[var(--text)]"
                >
                  မလုပ်တော့ဘူး
                </button>
                <button
                  type="button"
                  onClick={submitPayment}
                  disabled={pay.isPending}
                  className="flex-1 rounded-xl bg-[var(--accent)] py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-50"
                >
                  {pay.isPending ? "သိမ်းနေပါတယ်…" : "ငွေပေးမယ်"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {renderForm?.()}
    </div>
  );
}

// ---------- supplier create / edit form ----------

function SupplierForm({
  draft,
  setDraft,
  error,
  pending,
  onClose,
  onSubmit,
}: {
  draft: SupplierDraft;
  setDraft: (d: SupplierDraft) => void;
  error: string;
  pending: boolean;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const queryClient = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const del = useMutation({
    mutationFn: async () => await api.deleteSupplier({ id: draft.id ?? 0 }),
    onSuccess: () => {
      onClose();
      queryClient.invalidateQueries();
    },
    onError: (e) => setDeleteError(e instanceof Error ? e.message : "ဖျက်လို့ မရပါ"),
  });

  const set = (patch: Partial<SupplierDraft>) => setDraft({ ...draft, ...patch });

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col sm:max-w-2xl overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <h2 className="text-lg font-extrabold text-[var(--text)]">
            {draft.id ? "Supplier ပြင်မယ်" : "Supplier အသစ် ထည့်မယ်"}
          </h2>

          <h3 className={sectionCls}>အခြေခံ အချက်အလက်</h3>
          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="s-business" className={labelCls}>Business Name *</label>
              <input
                {...FIELDS.saveSupplier.businessName}
                id="s-business"
                value={draft.businessName}
                onChange={(e) => set({ businessName: e.target.value })}
                placeholder="Yin Hnin Htike Korea Cosmetic Distribution"
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="s-contact" className={labelCls}>ဆက်သွယ်ရမယ့် လူ (Contact person)</label>
              <input
                {...FIELDS.saveSupplier.contactName}
                id="s-contact"
                value={draft.contactName}
                onChange={(e) => set({ contactName: e.target.value })}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="s-mobile" className={labelCls}>ဖုန်းနံပါတ် (Mobile) *</label>
              <input
                {...FIELDS.saveSupplier.mobile}
                id="s-mobile"
                type="tel"
                inputMode="tel"
                value={draft.mobile}
                onChange={(e) => set({ mobile: e.target.value })}
                placeholder="09xxxxxxxxx"
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="s-email" className={labelCls}>Email (မထည့်လည်း ရပါတယ်)</label>
              <input
                {...FIELDS.saveSupplier.email}
                id="s-email"
                type="email"
                value={draft.email}
                onChange={(e) => set({ email: e.target.value })}
                placeholder="name@example.com"
                className={inputCls}
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="s-address" className={labelCls}>လိပ်စာ</label>
              <input
                {...FIELDS.saveSupplier.address}
                id="s-address"
                value={draft.address}
                onChange={(e) => set({ address: e.target.value })}
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-2 gap-3 sm:col-span-2">
              <div>
                <label htmlFor="s-city" className={labelCls}>မြို့</label>
                <input
                  {...FIELDS.saveSupplier.city}
                  id="s-city"
                  value={draft.city}
                  onChange={(e) => set({ city: e.target.value })}
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor="s-country" className={labelCls}>နိုင်ငံ</label>
                <input
                  {...FIELDS.saveSupplier.country}
                  id="s-country"
                  value={draft.country}
                  onChange={(e) => set({ country: e.target.value })}
                  placeholder="Myanmar / Korea"
                  className={inputCls}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:col-span-2">
              <div>
                <label htmlFor="s-payterm" className={labelCls}>Pay term (ငွေပေးချေမှု ပုံစံ)</label>
                <select
                  id="s-payterm"
                  value={draft.payTerm}
                  onChange={(e) => set({ payTerm: e.target.value })}
                  aria-label="Pay term"
                  className={inputCls}
                >
                  {PAY_TERM_OPTIONS.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="s-opening" className={labelCls}>Opening Balance (Ks)</label>
                <input
                  {...FIELDS.saveSupplier.openingBalance}
                  id="s-opening"
                  type="number"
                  inputMode="numeric"
                  value={draft.openingBalance}
                  onChange={(e) => set({ openingBalance: e.target.value })}
                  placeholder="0"
                  className={`${inputCls} text-right tabular-nums`}
                />
              </div>
            </div>
            <p className="text-xs sm:col-span-2 text-[var(--dim)]">
              Opening Balance = စထည့်တုန်းက ဒီ supplier ကို ပေးရန်ကျန်နေတဲ့ ပမာဏ — Due ထဲ ပေါင်းတွက်ပါတယ်
            </p>
            <div className="sm:col-span-2">
              <label htmlFor="s-brands" className={labelCls}>ဒီ supplier ဆီက လာတဲ့ Brand များ</label>
              <input
                {...FIELDS.saveSupplier.brands}
                id="s-brands"
                value={draft.brands}
                onChange={(e) => set({ brands: e.target.value })}
                placeholder="COSRX, ANUA, BeBreeze"
                className={inputCls}
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="s-note" className={labelCls}>မှတ်ချက် (Note)</label>
              <input
                {...FIELDS.saveSupplier.note}
                id="s-note"
                value={draft.note}
                onChange={(e) => set({ note: e.target.value })}
                className={inputCls}
              />
            </div>
          </div>

          <h3 className={sectionCls}>ငွေပေးရမယ့် အကောင့်များ (Supplier ကို ပေးရန်)</h3>
          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="s-bankname" className={labelCls}>ဘဏ်နာမည်</label>
              <input
                {...FIELDS.saveSupplier.bankName}
                id="s-bankname"
                value={draft.bankName}
                onChange={(e) => set({ bankName: e.target.value })}
                placeholder="KBZ Bank"
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="s-bankholder" className={labelCls}>အကောင့်ပိုင်ရှင် နာမည်</label>
              <input
                {...FIELDS.saveSupplier.bankAccountName}
                id="s-bankholder"
                value={draft.bankAccountName}
                onChange={(e) => set({ bankAccountName: e.target.value })}
                className={inputCls}
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="s-banknumber" className={labelCls}>ဘဏ်အကောင့် နံပါတ်</label>
              <input
                {...FIELDS.saveSupplier.bankAccountNumber}
                id="s-banknumber"
                value={draft.bankAccountNumber}
                onChange={(e) => set({ bankAccountNumber: e.target.value })}
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-3 gap-3 sm:col-span-2">
              <div>
                <label htmlFor="s-kbzpay" className={labelCls}>KBZPay</label>
                <input
                  {...FIELDS.saveSupplier.kbzpayPhone}
                  id="s-kbzpay"
                  type="tel"
                  inputMode="tel"
                  value={draft.kbzpayPhone}
                  onChange={(e) => set({ kbzpayPhone: e.target.value })}
                  placeholder="09…"
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor="s-cbpay" className={labelCls}>CB Pay</label>
                <input
                  {...FIELDS.saveSupplier.cbpayPhone}
                  id="s-cbpay"
                  type="tel"
                  inputMode="tel"
                  value={draft.cbpayPhone}
                  onChange={(e) => set({ cbpayPhone: e.target.value })}
                  placeholder="09…"
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor="s-ayapay" className={labelCls}>AYA Pay</label>
                <input
                  {...FIELDS.saveSupplier.ayapayPhone}
                  id="s-ayapay"
                  type="tel"
                  inputMode="tel"
                  value={draft.ayapayPhone}
                  onChange={(e) => set({ ayapayPhone: e.target.value })}
                  placeholder="09…"
                  className={inputCls}
                />
              </div>
            </div>
          </div>

          {draft.id && (
            <div className="mt-6 border-t border-[var(--border)] pt-3">
              {deleteError && (
                <p role="alert" className="mb-2 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                  {deleteError}
                </p>
              )}
              {confirmDelete ? (
                <div className="flex items-center gap-2">
                  <p className="flex-1 text-sm font-semibold text-[var(--text)]">
                    ဒီ supplier ကို ဖျက်မှာ သေချာလား?
                  </p>
                  <button
                    type="button"
                    onClick={() => del.mutate()}
                    disabled={del.isPending}
                    className="rounded-lg bg-[var(--danger)] px-3 py-1.5 text-sm font-bold text-white disabled:opacity-50"
                  >
                    ဖျက်မယ်
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-semibold text-[var(--text)]"
                  >
                    မဖျက်တော့ဘူး
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setDeleteError("");
                    setConfirmDelete(true);
                  }}
                  className="text-sm font-semibold text-[var(--danger)] underline underline-offset-2"
                >
                  ဒီ supplier ကို ဖျက်မယ်
                </button>
              )}
            </div>
          )}
        </div>
        <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {error && (
            <p role="alert" className="mb-2 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] py-2.5 font-bold text-[var(--text)]"
            >
              မလုပ်တော့ဘူး
            </button>
            <button
              type="button"
              onClick={onSubmit}
              disabled={pending}
              className="flex-1 rounded-xl bg-[var(--accent)] py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-50"
            >
              {pending ? "သိမ်းနေပါတယ်…" : "သိမ်းမယ်"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- customers (Contacts sub-view) ----------
//
// Customer Import (2026-12-08): upload the old POS Customers export
// (Excel/CSV) → server preview (dry run) → confirm. Phones normalize
// to the website's 09... format and rows merge by phone on the
// server; odd phones and the Total footer are reported, never
// blocking. Total Sale Due is NOT imported — dues arrive with the
// voucher import. Gated by the customers.import role permission.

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

type CustomerImportResult = ApiResponse<typeof api, "importCustomers">;

/** Minimal RFC-4180 CSV parser: quotes, escaped quotes, CRLF, BOM
 * (same as the product import's). */
function parseCustomerCsv(text: string): string[][] {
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

const CUSTOMER_COLUMN_ALIASES: Record<keyof CustomerImportRow, string[]> = {
  name: ["name", "customer", "customer name"],
  phone: ["mobile", "phone", "phone number", "mobile number"],
  secondPhone: ["second phone", "phone 2", "mobile 2"],
  facebookName: ["acn", "facebook name", "facebook", "fb name"],
  businessName: ["business name", "business", "shop name"],
  email: ["email"],
  address: ["address"],
  addressDetail: ["custom field 1", "address detail", "detailed address"],
  note: ["custom field 2", "note", "delivery note"],
};

function buildCustomerImportRows(
  grid: unknown[][],
): { rows: CustomerImportRow[] } | { error: string } {
  const headerRow = grid[0] ?? [];
  const colIndex = new Map<keyof CustomerImportRow, number>();
  headerRow.forEach((h, i) => {
    const norm = String(h ?? "")
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, " ");
    for (const [field, aliases] of Object.entries(CUSTOMER_COLUMN_ALIASES)) {
      if (
        aliases.includes(norm) &&
        !colIndex.has(field as keyof CustomerImportRow)
      ) {
        colIndex.set(field as keyof CustomerImportRow, i);
      }
    }
  });
  if (!colIndex.has("name") || !colIndex.has("phone")) {
    return {
      error:
        "ဖိုင်မှာ Name နဲ့ Mobile column မတွေ့ပါ — ဟောင်း POS ရဲ့ Customers export ဖိုင် ဟုတ်ရဲ့လား စစ်ပေးပါ",
    };
  }
  const get = (cells: unknown[], field: keyof CustomerImportRow): string => {
    const i = colIndex.get(field);
    if (i === undefined) return "";
    const v = cells[i];
    return v === null || v === undefined ? "" : String(v).trim();
  };
  const rows: CustomerImportRow[] = [];
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    // Blank lines are not data (the Total footer row is kept — the
    // server reports it as skipped).
    if (cells.every((c) => String(c ?? "").trim() === "")) continue;
    rows.push({
      name: get(cells, "name"),
      phone: get(cells, "phone"),
      secondPhone: get(cells, "secondPhone"),
      facebookName: get(cells, "facebookName"),
      businessName: get(cells, "businessName"),
      email: get(cells, "email"),
      address: get(cells, "address"),
      addressDetail: get(cells, "addressDetail"),
      note: get(cells, "note"),
    });
  }
  return { rows };
}

type CustomerDraft = {
  id?: number;
  name: string;
  phone: string;
  secondPhone: string;
  facebookName: string;
  businessName: string;
  email: string;
  address: string;
  note: string;
};

const emptyCustomerDraft = (): CustomerDraft => ({
  name: "",
  phone: "",
  secondPhone: "",
  facebookName: "",
  businessName: "",
  email: "",
  address: "",
  note: "",
});

function toCustomerDraft(c: Customer): CustomerDraft {
  return {
    id: c.id,
    name: c.name,
    phone: c.phone,
    secondPhone: c.secondPhone,
    facebookName: c.facebookName,
    businessName: c.businessName,
    email: c.email,
    address: c.address,
    note: c.note,
  };
}

/** The shared Walk-In record is never edited (every counter sale with
 * no customer picked attaches to it). */
function isWalkInCustomer(c: Customer): boolean {
  return (
    c.phone === "09000001111" ||
    ["walk-in", "walk in", "walk-in customer", "walk-in,"].includes(
      c.name.trim().toLowerCase(),
    )
  );
}

function CustomersView() {
  const queryClient = useQueryClient();
  const { viewerAuth, isAdmin, can } = useAuth();
  const canImport = can("customers.import");
  const canAddCustomer = can("customers.add");
  const canEditCustomer = can("customers.edit");
  const [draft, setDraft] = useState<CustomerDraft | null>(null);
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");

  const saveCustomer = useMutation({
    mutationFn: async (d: CustomerDraft) => {
      const fields = {
        name: d.name.trim(),
        phone: d.phone.trim(),
        secondPhone: d.secondPhone.trim(),
        facebookName: d.facebookName.trim(),
        businessName: d.businessName.trim(),
        email: d.email.trim(),
        note: d.note.trim(),
        address: d.address.trim(),
        viewerAuth,
      };
      if (d.id) {
        await api.updateCustomer({ id: d.id, ...fields });
        return { existing: false, name: fields.name };
      }
      const res = await api.addCustomer(fields);
      return { existing: res.existing, name: res.customer.name };
    },
    onSuccess: (res) => {
      setDraft(null);
      setFormError("");
      setNotice(
        res.existing
          ? `ဖုန်းတူတဲ့ customer ရှိပြီးသားမို့ အသစ် မဖန်တီးပါ — ${res.name} ရဲ့ မှတ်တမ်းကိုပဲ သုံးပါမယ် (ACN မရှိသေးရင် ဖြည့်ပေးထားပါတယ်)`
          : "",
      );
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setFormError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ — ပြန်စမ်းပါ"),
  });

  function submitDraft() {
    if (!draft) return;
    if (!draft.name.trim()) {
      setFormError("နာမည် ထည့်ပါ");
      return;
    }
    setFormError("");
    saveCustomer.mutate(draft);
  }
  const q = useQuery({
    queryKey: ["customers", isAdmin ? "admin" : "staff"],
    queryFn: () => api.listCustomers({ limit: 2000, viewerAuth }),
  });
  // Lifetime profit per customer is Admin-view only — the server
  // returns totalProfit as null for staff logins.
  const showProfit = q.data?.canViewProfit ?? false;
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const queryPhone = normalizePhone(search);
  const customers = (q.data?.customers ?? []).filter((c) => {
    if (!query) return true;
    return (
      c.name.toLowerCase().includes(query) ||
      c.facebookName.toLowerCase().includes(query) ||
      c.businessName.toLowerCase().includes(query) ||
      c.email.toLowerCase().includes(query) ||
      (queryPhone !== "" &&
        (normalizePhone(c.phone).includes(queryPhone) ||
          normalizePhone(c.secondPhone).includes(queryPhone)))
    );
  });

  // Import sheet state: pick file → server preview → confirm apply.
  const [importOpen, setImportOpen] = useState(false);
  const [importRows, setImportRows] = useState<CustomerImportRow[] | null>(null);
  const [importFileName, setImportFileName] = useState("");
  const [importError, setImportError] = useState("");
  const [preview, setPreview] = useState<CustomerImportResult | null>(null);
  const [importResult, setImportResult] = useState<CustomerImportResult | null>(null);
  const importFileRef = useRef<HTMLInputElement>(null);

  const runImport = useMutation({
    mutationFn: async (args: { mode: "preview" | "apply"; rows: CustomerImportRow[] }) =>
      await api.importCustomers({ mode: args.mode, rows: args.rows, viewerAuth }),
    onSuccess: (res) => {
      setImportError("");
      if (res.mode === "preview") {
        setPreview(res);
      } else {
        setImportResult(res);
        queryClient.invalidateQueries();
      }
    },
    onError: (e) =>
      setImportError(e instanceof Error ? e.message : "ထည့်လို့ မရပါ — ပြန်စမ်းပေးပါ"),
  });

  function openImport() {
    setImportOpen(true);
    setImportRows(null);
    setImportFileName("");
    setImportError("");
    setPreview(null);
    setImportResult(null);
  }

  function closeImport() {
    setImportOpen(false);
    setImportRows(null);
    setPreview(null);
    setImportResult(null);
    setImportError("");
  }

  async function onPickImportFile(file: File | undefined) {
    if (!file) return;
    setImportError("");
    setPreview(null);
    setImportResult(null);
    try {
      const lower = file.name.toLowerCase();
      let grid: unknown[][];
      if (lower.endsWith(".csv")) {
        grid = parseCustomerCsv(await file.text());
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
          raw: true,
          defval: "",
        });
      } else {
        setImportError(".xlsx သို့မဟုတ် .csv ဖိုင်ပဲ ရပါတယ်");
        return;
      }
      const built = buildCustomerImportRows(grid);
      if ("error" in built) {
        setImportRows(null);
        setImportError(built.error);
        return;
      }
      if (built.rows.length === 0) {
        setImportRows(null);
        setImportError("ဖိုင်ထဲမှာ customer အတန်း မတွေ့ပါ");
        return;
      }
      if (built.rows.length > 5000) {
        setImportRows(null);
        setImportError("အတန်း ၅,၀၀၀ ထက် များနေပါတယ် — ခွဲပြီး တင်ပေးပါ");
        return;
      }
      setImportFileName(file.name);
      setImportRows(built.rows);
      runImport.mutate({ mode: "preview", rows: built.rows });
    } catch {
      setImportError("ဖိုင် ဖတ်လို့ မရပါ — .xlsx / .csv ဖိုင် မှန်ရဲ့လား စစ်ပေးပါ");
    }
  }

  const report = importResult ?? preview;

  return (
    <div className="mt-3">
      <p className="text-sm text-[var(--dim)]">
        ရောင်းတဲ့အခါ customer နာမည်/ဖုန်း ထည့်ရင် ဒီမှာ အလိုအလျောက် မှတ်တမ်းတင်ပါတယ်။
        Messenger က လာတဲ့ customer ဆို ACN ကိုပါ မှတ်ထားပါ —
        voucher ကြည့်ပြီး Messenger မှာ ပြန်ရှာရင် လွယ်ပါတယ် —
        {showProfit
          ? "ဘယ်သူက အမြတ်အများဆုံး ပေးလဲ ကြည့်လို့ရပါတယ်။"
          : "ဘယ်သူက ဘယ်လောက် ဝယ်ထားလဲ ကြည့်လို့ရပါတယ်။ (အမြတ်ကို Admin view မှာပဲ ပြပါတယ်)"}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Customer ရှာပါ — နာမည် / ACN / ဆိုင်နာမည် / ဖုန်း"
          aria-label="Customer ရှာရန်"
          className="min-w-[200px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
        {canAddCustomer && (
          <button
            type="button"
            onClick={() => {
              setDraft(emptyCustomerDraft());
              setFormError("");
              setNotice("");
            }}
            className="shrink-0 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--on-accent)]"
          >
            + Customer အသစ်
          </button>
        )}
        {canImport && (
          <button
            type="button"
            onClick={openImport}
            className="shrink-0 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--on-accent)]"
          >
            Customer Import
          </button>
        )}
      </div>
      {notice && (
        <p
          role="status"
          className="mt-2 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]"
        >
          {notice}
        </p>
      )}
      {q.data && (
        <p className="mt-2 text-[13px] tabular-nums text-[var(--dim)]">
          Customer {num(customers.length)} ယောက်
          {query ? ` (စုစုပေါင်း ${num(q.data.customers.length)} ယောက်ထဲက)` : ""}
        </p>
      )}
      {q.isPending && <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
      {q.data && customers.length === 0 && (
        <p className="py-10 text-center text-[var(--dim)]">
          {query ? "ရှာထားတာနဲ့ ကိုက်တဲ့ customer မရှိပါ" : "Customer မှတ်တမ်း မရှိသေးပါ"}
        </p>
      )}
      {customers.length > 0 && (
        <>
          <ExportButtons
            data={{
              label: "Customers",
              filename: "customers",
              headers: [
                "Customer name",
                "ACN",
                "Business Name",
                "Phone",
                "Second Phone",
                "Vouchers",
                "Total Spent",
                ...(showProfit ? ["Profit"] : []),
                "Address",
                "Note",
                "Email",
              ],
              rows: customers.map((c) => [
                c.name,
                c.facebookName,
                c.businessName,
                c.phone,
                c.secondPhone,
                c.vouchers,
                c.totalSpent,
                ...(showProfit ? [c.totalProfit ?? ""] : []),
                c.address,
                c.note,
                c.email,
              ]),
            }}
          />
          <DataTable ariaLabel="Customers" minWidth={1250}>
            <thead>
              <tr>
                <Th>Action</Th>
                <Th>Customer name</Th>
                <Th>ACN</Th>
                <Th>Business Name</Th>
                <Th>Phone</Th>
                <Th>Second Phone</Th>
                <Th numeric>Vouchers</Th>
                <Th numeric>Total Spent</Th>
                {showProfit && <Th numeric>အမြတ် (Profit)</Th>}
                <Th>Address</Th>
                <Th>Note</Th>
                <Th>Email</Th>
              </tr>
            </thead>
            <tbody>
              {customers.map((c) => (
                <tr key={c.id}>
                  <Td>
                    {canEditCustomer && !isWalkInCustomer(c) ? (
                      <ActionsMenu
                        ariaLabel={`${c.name} Actions`}
                        items={[
                          {
                            label: "✎ Edit",
                            ariaLabel: `${c.name} ပြင်မယ်`,
                            accent: true,
                            onClick: () => {
                              setDraft(toCustomerDraft(c));
                              setFormError("");
                              setNotice("");
                            },
                          },
                        ]}
                      />
                    ) : (
                      "—"
                    )}
                  </Td>
                  <Td className="min-w-40 font-bold">{c.name}</Td>
                  <Td className="min-w-36">{c.facebookName || "—"}</Td>
                  <Td className="min-w-36">{c.businessName || "—"}</Td>
                  <Td className="whitespace-nowrap tabular-nums">
                    {c.phone || "ဖုန်း မထည့်ထား"}
                  </Td>
                  <Td className="whitespace-nowrap tabular-nums">{c.secondPhone || "—"}</Td>
                  <Td numeric>{num(c.vouchers)} စောင်</Td>
                  <Td numeric className="font-extrabold">{ks(c.totalSpent)}</Td>
                  {showProfit && (
                    <Td numeric className="font-bold text-[var(--ok)]">
                      {c.totalProfit !== null ? ks(c.totalProfit) : "—"}
                    </Td>
                  )}
                  <Td className="min-w-48 text-[13px] text-[var(--dim)]">{c.address || "—"}</Td>
                  <Td className="min-w-36 text-[13px] font-semibold text-[var(--warn)]">
                    {c.note || "—"}
                  </Td>
                  <Td className="whitespace-nowrap text-[13px]">{c.email || "—"}</Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </>
      )}

      {draft && (
        <CustomerForm
          draft={draft}
          setDraft={setDraft}
          error={formError}
          pending={saveCustomer.isPending}
          onClose={() => setDraft(null)}
          onSubmit={submitDraft}
        />
      )}

      {importOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <h2 className="text-lg font-extrabold text-[var(--text)]">
                Customer Import (Excel / CSV)
              </h2>
              <p className="mt-0.5 text-[13px] text-[var(--dim)]">
                ဟောင်း POS ရဲ့ Customers export ဖိုင်ကို တင်ပါ။ ဖုန်းနံပါတ်တွေကို
                website နဲ့ တူတဲ့ 09 ပုံစံ ပြောင်းပြီး၊ ဖုန်းတူတဲ့ အတန်းတွေကို
                တစ်ယောက်တည်း ပေါင်းပါမယ်။ အကြွေး (Total Sale Due) ကို
                အခုမသွင်းပါ — voucher တွေနဲ့အတူ နောက်မှ လာပါမယ်။
              </p>

              <input
                ref={importFileRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                className="hidden"
                aria-label="Customer Excel / CSV ဖိုင် ရွေးရန်"
                onChange={(e) => {
                  void onPickImportFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => importFileRef.current?.click()}
                  className="rounded-md bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--on-accent)]"
                >
                  ဖိုင် ရွေးမယ် (.xlsx / .csv)
                </button>
              </div>
              {importFileName && (
                <p className="mt-2 text-[13px] text-[var(--dim)]">
                  ဖိုင် —{" "}
                  <span className="font-semibold text-[var(--text)]">{importFileName}</span>
                </p>
              )}
              {runImport.isPending && (
                <p className="mt-3 text-sm font-semibold text-[var(--dim)]">
                  စစ်နေပါတယ်…
                </p>
              )}
              {importError && (
                <p
                  role="alert"
                  className="mt-3 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]"
                >
                  {importError}
                </p>
              )}

              {report && (
                <div className="mt-3">
                  {importResult ? (
                    <p className="rounded-xl bg-[var(--ok-bg)] px-3 py-2.5 text-sm font-bold text-[var(--ok)]">
                      ထည့်ပြီးပါပြီ — customer အသစ် {num(importResult.importedCustomers)}{" "}
                      ယောက်
                      {importResult.updatedCustomers > 0
                        ? ` · ရှိပြီးသားနဲ့ ပေါင်း ${num(importResult.updatedCustomers)} ယောက်`
                        : ""}
                    </p>
                  ) : (
                    <p className="text-sm font-bold text-[var(--text)]">
                      Preview — ဒီအတိုင်း ထည့်ပါမယ်
                    </p>
                  )}
                  <ul className="mt-2 space-y-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm tabular-nums text-[var(--text)]">
                    <li>ဖိုင်ထဲက အတန်း — {num(report.totalRows)} တန်း</li>
                    <li>
                      Customer အသစ် — {num(report.newCustomers)} ယောက်
                      {report.existingCustomers > 0
                        ? ` · POS မှာ ရှိပြီးသား ${num(report.existingCustomers)} ယောက် (ပေါင်းထည့်မယ်)`
                        : ""}
                    </li>
                    <li>
                      ဖုန်းတူလို့ ပေါင်းတဲ့ အပိုအတန်း — {num(report.mergedDuplicateRows)} တန်း
                    </li>
                    <li>ကျော်လိုက်တဲ့ အတန်း — {num(report.skippedRows)} တန်း</li>
                    <li>
                      ဖုန်း စစ်ရန် — {num(report.flaggedCount)} ခု
                      {report.flaggedSecondCount > 0
                        ? ` (ဒုတိယဖုန်း စစ်ရန် ${num(report.flaggedSecondCount)} ခု ပါ)`
                        : ""}
                    </li>
                    <li className="text-[13px] text-[var(--dim)]">
                      ဒုတိယဖုန်း ပါသူ {num(report.withSecondPhone)} · ဆိုင်နာမည်{" "}
                      {num(report.withBusinessName)} · ပို့ဆောင်ချက် မှတ်စု{" "}
                      {num(report.withNote)} · Email {num(report.withEmail)}
                    </li>
                  </ul>

                  {report.flagged.length > 0 && (
                    <div className="mt-2 rounded-xl bg-[var(--warn-bg)] px-3 py-2.5">
                      <p className="text-sm font-bold text-[var(--warn)]">
                        စစ်ရန် ဖုန်းများ — ဒီအတိုင်းပဲ ထည့်ပါမယ်၊ မပိတ်ပါ
                      </p>
                      <DataTable ariaLabel="စစ်ရန် ဖုန်းများ" minWidth={560}>
                        <thead><tr><Th>နာမည်</Th><Th>ဖုန်း</Th><Th>အမျိုးအစား</Th><Th>အကြောင်းရင်း</Th></tr></thead>
                        <tbody>
                        {report.flagged.map((f) => (
                          <tr key={`${f.field}-${f.phone}`}>
                            <Td className="min-w-40 font-semibold">{f.name}</Td>
                            <Td className="whitespace-nowrap tabular-nums">{f.phone}</Td>
                            <Td className="whitespace-nowrap">{f.field === "secondPhone" ? "ဒုတိယဖုန်း" : "ဖုန်း"}</Td>
                            <Td className="min-w-44">{f.reason}</Td>
                          </tr>
                        ))}
                        </tbody>
                      </DataTable>
                    </div>
                  )}

                  {report.skipped.length > 0 && (
                    <div className="mt-2">
                      <p className="text-sm font-bold text-[var(--text)]">
                        ကျော်လိုက်တဲ့ အတန်းများ
                      </p>
                      <DataTable ariaLabel="ကျော်လိုက်တဲ့ အတန်းများ" minWidth={560}>
                        <thead><tr><Th numeric>အတန်း</Th><Th>နာမည်</Th><Th>ဖုန်း</Th><Th>အကြောင်းရင်း</Th></tr></thead>
                        <tbody>
                        {report.skipped.map((s) => (
                          <tr key={s.rowNo}>
                            <Td numeric>{num(s.rowNo)}</Td>
                            <Td className="min-w-40">{s.name || "—"}</Td>
                            <Td className="whitespace-nowrap tabular-nums">{s.phone || "—"}</Td>
                            <Td className="min-w-44">{s.reason}</Td>
                          </tr>
                        ))}
                        </tbody>
                      </DataTable>
                    </div>
                  )}

                  {report.duplicateGroups.length > 0 && (
                    <div className="mt-2">
                      <p className="text-sm font-bold text-[var(--text)]">
                        ဖုန်းတူလို့ ပေါင်းလိုက်သူများ ({num(report.duplicateGroups.length)}{" "}
                        ဖုန်း)
                      </p>
                      <DataTable ariaLabel="ဖုန်းတူလို့ ပေါင်းလိုက်သူများ" minWidth={520}>
                        <thead><tr><Th>နာမည်</Th><Th>ဖုန်း</Th><Th numeric>အတန်း</Th><Th numeric>ပေါင်းပြီး</Th></tr></thead>
                        <tbody>
                        {report.duplicateGroups.slice(0, 10).map((d) => (
                          <tr key={d.phone}>
                            <Td className="min-w-40">{d.name}</Td>
                            <Td className="whitespace-nowrap tabular-nums">{d.phone}</Td>
                            <Td numeric>{num(d.rows)} တန်း</Td>
                            <Td numeric>၁ ယောက်</Td>
                          </tr>
                        ))}
                        {report.duplicateGroups.length > 10 && (
                          <tr><Td colSpan={4} className="text-[var(--dim)]">… နောက်ထပ် {num(report.duplicateGroups.length - 10)} ဖုန်း</Td></tr>
                        )}
                        </tbody>
                      </DataTable>
                    </div>
                  )}
                </div>
              )}
            </div>
            <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {importResult ? (
                <button
                  type="button"
                  onClick={closeImport}
                  className="w-full rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--on-accent)]"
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
                    onClick={() => {
                      if (importRows)
                        runImport.mutate({ mode: "apply", rows: importRows });
                    }}
                    disabled={runImport.isPending || !preview || !importRows}
                    className="flex-1 rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--on-accent)] disabled:opacity-50"
                  >
                    {runImport.isPending
                      ? "ထည့်နေပါတယ်…"
                      : preview
                        ? `ထည့်မယ် (${num(preview.uniqueCustomers)} ယောက်)`
                        : "ဖိုင် အရင် ရွေးပါ"}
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

// ---------- customer create / edit form ----------
//
// Add (customers.add) and Edit (customers.edit) share one form — the
// ACN field lives here so Messenger customers can be found
// in the inbox again. Phone stays the identity key; the server
// refuses a phone that belongs to another record on edit, and adding
// with an existing phone returns that record instead of duplicating.

function CustomerForm({
  draft,
  setDraft,
  error,
  pending,
  onClose,
  onSubmit,
}: {
  draft: CustomerDraft;
  setDraft: (d: CustomerDraft) => void;
  error: string;
  pending: boolean;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const set = (patch: Partial<CustomerDraft>) => setDraft({ ...draft, ...patch });
  // Same limits on addCustomer / updateCustomer — the add fields carry
  // them for both.
  const F = FIELDS.addCustomer;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col sm:max-w-2xl overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <h2 className="text-lg font-extrabold text-[var(--text)]">
            {draft.id ? "Customer ပြင်မယ်" : "Customer အသစ် ထည့်မယ်"}
          </h2>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="c-name" className={labelCls}>နာမည် *</label>
              <input
                {...F.name}
                id="c-name"
                value={draft.name}
                onChange={(e) => set({ name: e.target.value })}
                placeholder="Customer နာမည်"
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="c-facebook" className={labelCls}>
                ACN (Messenger က လာသူအတွက် — မဖြည့်လည်းရ)
              </label>
              <input
                {...F.facebookName}
                id="c-facebook"
                value={draft.facebookName}
                onChange={(e) => set({ facebookName: e.target.value })}
                placeholder="Messenger မှာ ပေါ်တဲ့ နာမည်"
                className={inputCls}
              />
              <p className="mt-1 text-[13px] text-[var(--dim)]">
                Voucher မှာ ဒီနာမည်ကို မှတ်ထားမှာမို့ နောက်ပိုင်း Messenger
                မှာ customer ပြန်ရှာရင် လွယ်ပါတယ်။
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:col-span-2">
              <div>
                <label htmlFor="c-phone" className={labelCls}>ဖုန်းနံပါတ်</label>
                <input
                  {...F.phone}
                  id="c-phone"
                  type="tel"
                  inputMode="tel"
                  value={draft.phone}
                  onChange={(e) => set({ phone: e.target.value })}
                  placeholder="09…"
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor="c-phone2" className={labelCls}>ဒုတိယဖုန်း</label>
                <input
                  {...F.secondPhone}
                  id="c-phone2"
                  type="tel"
                  inputMode="tel"
                  value={draft.secondPhone}
                  onChange={(e) => set({ secondPhone: e.target.value })}
                  placeholder="09…"
                  className={inputCls}
                />
              </div>
            </div>
            <div>
              <label htmlFor="c-business" className={labelCls}>
                ဆိုင်နာမည် (Business Name — လက်ကားဆိုင်ဆိုမှ)
              </label>
              <input
                {...F.businessName}
                id="c-business"
                value={draft.businessName}
                onChange={(e) => set({ businessName: e.target.value })}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="c-email" className={labelCls}>Email</label>
              <input
                {...F.email}
                id="c-email"
                type="email"
                value={draft.email}
                onChange={(e) => set({ email: e.target.value })}
                placeholder="name@example.com"
                className={inputCls}
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="c-address" className={labelCls}>
                လိပ်စာ (ပစ္စည်း ပို့ရန်)
              </label>
              <textarea
                {...F.address}
                id="c-address"
                value={draft.address}
                onChange={(e) => set({ address: e.target.value })}
                placeholder="အိမ်/တိုက် အမှတ်၊ လမ်း၊ ရပ်ကွက်၊ မြို့နယ်"
                rows={3}
                className={inputCls}
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="c-note" className={labelCls}>မှတ်စု (Note)</label>
              <textarea
                {...F.note}
                id="c-note"
                value={draft.note}
                onChange={(e) => set({ note: e.target.value })}
                rows={2}
                className={inputCls}
              />
            </div>
          </div>
          {error && (
            <p
              role="alert"
              className="mt-3 rounded-xl bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]"
            >
              {error}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-lg bg-[var(--surface-alt)] py-3 font-bold text-[var(--text)]"
          >
            မလုပ်တော့ပါ
          </button>
          <button
            type="button"
            onClick={onSubmit}
            disabled={pending}
            className="flex-1 rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--on-accent)] disabled:opacity-50"
          >
            {pending ? "သိမ်းနေပါတယ်…" : "သိမ်းမယ်"}
          </button>
        </div>
      </div>
    </div>
  );
}
