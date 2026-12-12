import { Fragment, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { useAuth } from "./auth";
import { useLang } from "./i18n";
import { useLocations, type BizLocation } from "./locations";
import { fmtDateTime, ks, num, type PaymentMethodEntry } from "./lib";
import { DataTable, Td, Th } from "./DataTable";
import { MySalarySection } from "./HrmScreen";

const FIELDS = actionFields<typeof Actions>();

const inputCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";
const cardCls =
  "rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4";
const saveBtnCls =
  "rounded-lg bg-[var(--accent)] px-5 py-2.5 text-sm font-bold text-[var(--accent-ink)] disabled:opacity-50";

/** Settings (Pyae, 2026-12-02 — Admin-only): Business Settings,
 * Business Locations, Shipping Methods, Payment Methods, Messenger
 * Pages (voucher Source), Invoice Settings, Receipt
 * Printers, Website ချိတ်ဆက်မှု (website↔POS master switch,
 * 2026-12-09 — OFF by default, switch only, no sync yet). Tax Rates /
 * Barcode Settings / Notification Templates / Payment Accounts are
 * deliberately NOT here (not used by this POS). Locations: four
 * seeded (Retail = Thuwana shop, Wholesale, Warehouse, MLM Warehouse
 * stock-only — Tamwe is closed and is not a location), addable later
 * from this screen. */
export function SettingsScreen() {
  const { settings } = useLocations();
  const { can } = useAuth();
  const { t } = useLang();
  // Muse Connection has its own Roles toggle (settings.muse_connection,
  // Admin default): holding it alone opens this tab onto that section
  // only — the rest of Settings stays behind settings.access.
  const canMuse = can("settings.muse_connection");

  if (!settings)
    return (
      <div className="mx-auto max-w-3xl px-3 py-6 sm:px-4">
        <p className="text-center text-[var(--dim)]">{t("common.loading")}</p>
      </div>
    );

  if (!settings.canEdit && !canMuse)
    return (
      <div className="mx-auto max-w-3xl px-3 py-6 sm:px-4">
        <p className="rounded-xl bg-[var(--warn-bg)] px-4 py-3 text-sm font-semibold text-[var(--warn)]">
          {t("set.locked")}
        </p>
      </div>
    );

  if (!settings.canEdit)
    return (
      <div className="mx-auto max-w-3xl space-y-4 px-3 py-4 pb-28 sm:px-4">
        <h1 className="text-xl font-extrabold text-[var(--text)]">{t("set.title")}</h1>
        <MuseConnectionSection />
      </div>
    );

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-3 py-4 pb-28 sm:px-4">
      <h1 className="text-xl font-extrabold text-[var(--text)]">{t("set.title")}</h1>
      {/* Own salary (Pyae, 2026-12-12): only the logged-in account's
          payslips, behind the same HRM password gate. */}
      <MySalarySection />
      <BusinessSection />
      <LocationsSection />
      <ShippingSection />
      <PaymentMethodsSection />
      <AiPaymentSection />
      <MessengerPagesSection />
      <InvoiceSection />
      <PrintersSection />
      <WebsiteSyncSection />
      {canMuse && <MuseConnectionSection />}
    </div>
  );
}

function SectionError({ error }: { error: string }) {
  if (!error) return null;
  return (
    <p
      role="alert"
      className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]"
    >
      {error}
    </p>
  );
}

function SavedTick({ show }: { show: boolean }) {
  const { t } = useLang();
  if (!show) return null;
  return (
    <span className="text-sm font-bold text-[var(--ok)]">{t("set.saved")}</span>
  );
}

// ---------------- Business Settings ----------------

function BusinessSection() {
  const { settings } = useLocations();
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [form, setForm] = useState<{
    name: string;
    address: string;
    phone: string;
    hours: string;
  } | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (settings && form === null)
      setForm({
        name: settings.businessName,
        address: settings.businessAddress,
        phone: settings.businessPhone,
        hours: settings.businessHours,
      });
  }, [settings, form]);

  const save = useMutation({
    mutationFn: async () =>
      await api.updateBusinessSettings({
        businessName: form?.name ?? "",
        businessAddress: form?.address ?? "",
        businessPhone: form?.phone ?? "",
        businessHours: form?.hours ?? "",
        viewerAuth,
      }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const logo = useMutation({
    mutationFn: async (image?: { dataBase64: string; mimeType: string }) =>
      await api.setBusinessLogo({ image, viewerAuth }),
    onSuccess: () => {
      setError("");
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  async function onPickLogo(file: File | undefined) {
    if (!file) return;
    if (file.type !== "image/jpeg" && file.type !== "image/png") {
      setError(t("exp.photoErrType"));
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError(t("exp.photoErrSize"));
      return;
    }
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      logo.mutate({ dataBase64, mimeType });
    } catch {
      setError(t("exp.photoErrRead"));
    }
  }

  if (!settings || !form) return null;

  return (
    <section className={cardCls} aria-label={t("set.business")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.business")}</h2>
      <div className="mt-3 space-y-3">
        <div>
          <label htmlFor="set-biz-name" className={labelCls}>{t("set.bizName")}</label>
          <input
            {...FIELDS.updateBusinessSettings.businessName}
            id="set-biz-name"
            value={form.name}
            onChange={(e) => { setForm({ ...form, name: e.target.value }); setSaved(false); }}
            className={`mt-0.5 ${inputCls}`}
          />
        </div>
        <div>
          <label htmlFor="set-biz-address" className={labelCls}>{t("set.bizAddress")}</label>
          <input
            {...FIELDS.updateBusinessSettings.businessAddress}
            id="set-biz-address"
            value={form.address}
            onChange={(e) => { setForm({ ...form, address: e.target.value }); setSaved(false); }}
            className={`mt-0.5 ${inputCls}`}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="set-biz-phone" className={labelCls}>{t("set.bizPhone")}</label>
            <input
              {...FIELDS.updateBusinessSettings.businessPhone}
              id="set-biz-phone"
              value={form.phone}
              onChange={(e) => { setForm({ ...form, phone: e.target.value }); setSaved(false); }}
              className={`mt-0.5 ${inputCls}`}
            />
          </div>
          <div>
            <label htmlFor="set-biz-hours" className={labelCls}>{t("set.bizHours")}</label>
            <input
              {...FIELDS.updateBusinessSettings.businessHours}
              id="set-biz-hours"
              value={form.hours}
              onChange={(e) => { setForm({ ...form, hours: e.target.value }); setSaved(false); }}
              className={`mt-0.5 ${inputCls}`}
            />
          </div>
        </div>
        <div>
          <span className={labelCls}>{t("set.logo")}</span>
          <div className="mt-1 flex items-center gap-3">
            {settings.logoUrl ? (
              <img
                src={settings.logoUrl}
                alt={t("set.logoAlt")}
                className="h-14 w-14 rounded-lg border border-[var(--border)] object-contain"
              />
            ) : (
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="rounded-lg border border-dashed border-[var(--border)] px-3 py-2 text-sm font-semibold text-[var(--dim)]"
              >
                {t("set.logoAdd")}
              </button>
            )}
            {settings.logoUrl && (
              <>
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  className="text-sm font-semibold text-[var(--accent)] underline underline-offset-2"
                >
                  {t("set.logoChange")}
                </button>
                <button
                  type="button"
                  onClick={() => logo.mutate(undefined)}
                  disabled={logo.isPending}
                  className="text-sm font-semibold text-[var(--danger)] underline underline-offset-2"
                >
                  {t("set.logoRemove")}
                </button>
              </>
            )}
            <input
              ref={fileRef}
              type="file"
              accept="image/jpeg,image/png"
              aria-label={t("set.logo")}
              className="hidden"
              onChange={(e) => {
                void onPickLogo(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </div>
        </div>
      </div>
      <SectionError error={error} />
      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => save.mutate()}
          disabled={save.isPending || !form.name.trim()}
          className={saveBtnCls}
        >
          {save.isPending ? t("common.saving") : t("common.save")}
        </button>
        <SavedTick show={saved && !save.isPending} />
      </div>
    </section>
  );
}

// ---------------- Business Locations ----------------

function LocationsSection() {
  const { allLocations } = useLocations();
  const { t, lang } = useLang();
  const [editingId, setEditingId] = useState<number | null>(null);
  // Intro count + list come from the registry itself, so the note
  // always matches the table (it used to hard-code "၃ ခု — Retail,
  // Wholesale, Warehouse" and stayed wrong after MLM was added).
  const count =
    lang === "my"
      ? String(allLocations.length).replace(/[0-9]/g, (d) => "၀၁၂၃၄၅၆၇၈၉"[Number(d)] ?? d)
      : num(allLocations.length);
  const locationsNote = t("set.locationsNote")
    .replace("{count}", count)
    .replace("{names}", allLocations.map((loc) => loc.name).join(", "));

  return (
    <section className={cardCls} aria-label={t("set.locations")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.locations")}</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">{locationsNote}</p>
      <DataTable ariaLabel={t("set.locations")} minWidth={820}>
        <thead><tr><Th>{t("set.locName")}</Th><Th>{t("set.locKind")}</Th><Th>{t("set.locLayout")}</Th><Th>Status</Th><Th numeric>{t("set.locStock")}</Th><Th numeric>{t("set.locSales")}</Th><Th>Action</Th></tr></thead>
        <tbody>
        {allLocations.map((loc) => (
          <Fragment key={loc.id}>
            <tr>
              <Td className="min-w-40 font-bold">{loc.name}</Td>
              <Td className="whitespace-nowrap">{loc.kind === "sale" ? t("set.kindSale") : t("set.kindStock")}</Td>
              <Td className="whitespace-nowrap">{loc.invoiceLayout === "wholesale" ? t("set.layoutWholesale") : t("set.layoutRetail")}</Td>
              <Td>
                <span className="flex flex-wrap gap-1.5">
                  {loc.isBuiltin && <span className="rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-semibold text-[var(--dim)]">{t("set.locBuiltin")}</span>}
                  {!loc.isActive && <span className="rounded-full bg-[var(--danger-bg)] px-2 py-0.5 text-xs font-bold text-[var(--danger)]">{t("set.locInactive")}</span>}
                  {loc.isActive && !loc.isBuiltin && "—"}
                </span>
              </Td>
              <Td numeric>{num(loc.stockQty)}</Td>
              <Td numeric>{num(loc.saleCount)}</Td>
              <Td>
                <button type="button" onClick={() => setEditingId(editingId === loc.id ? null : loc.id)} aria-expanded={editingId === loc.id} aria-label={`${t("set.locEdit")} — ${loc.name}`} className="whitespace-nowrap text-sm font-semibold text-[var(--accent)] underline underline-offset-2">{t("set.locEdit")}</button>
              </Td>
            </tr>
            {editingId === loc.id && (
              <tr><Td colSpan={7}><LocationEditForm loc={loc} onDone={() => setEditingId(null)} /></Td></tr>
            )}
          </Fragment>
        ))}
        </tbody>
      </DataTable>
      <AddLocationForm />
    </section>
  );
}

function LocationEditForm({
  loc,
  onDone,
}: {
  loc: BizLocation;
  onDone: () => void;
}) {
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [name, setName] = useState(loc.name);
  const [kind, setKind] = useState<"sale" | "stock">(loc.kind === "sale" ? "sale" : "stock");
  const [layout, setLayout] = useState<"retail" | "wholesale">(
    loc.invoiceLayout === "wholesale" ? "wholesale" : "retail",
  );
  const [isActive, setIsActive] = useState(loc.isActive);
  const [error, setError] = useState("");

  const save = useMutation({
    mutationFn: async () =>
      await api.updateLocation({
        locationId: loc.id,
        name: name.trim(),
        kind,
        invoiceLayout: layout,
        isActive,
        viewerAuth,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["settings"] });
      onDone();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  return (
    <div className="rounded-xl border border-[var(--accent)] px-3 py-3">
      <div className="space-y-3">
        <div>
          <label htmlFor={`loc-name-${loc.id}`} className={labelCls}>{t("set.locName")}</label>
          <input
            {...FIELDS.updateLocation.name}
            id={`loc-name-${loc.id}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={`mt-0.5 ${inputCls}`}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor={`loc-kind-${loc.id}`} className={labelCls}>{t("set.locKind")}</label>
            <select
              id={`loc-kind-${loc.id}`}
              value={kind}
              onChange={(e) => setKind(e.target.value === "sale" ? "sale" : "stock")}
              className={`mt-0.5 ${inputCls}`}
            >
              <option value="sale">{t("set.kindSale")}</option>
              <option value="stock">{t("set.kindStock")}</option>
            </select>
          </div>
          <div>
            <label htmlFor={`loc-layout-${loc.id}`} className={labelCls}>{t("set.locLayout")}</label>
            <select
              id={`loc-layout-${loc.id}`}
              value={layout}
              onChange={(e) => setLayout(e.target.value === "wholesale" ? "wholesale" : "retail")}
              className={`mt-0.5 ${inputCls}`}
            >
              <option value="retail">{t("set.layoutRetail")}</option>
              <option value="wholesale">{t("set.layoutWholesale")}</option>
            </select>
          </div>
        </div>
        <label className="flex min-h-9 items-center gap-2 text-sm font-semibold text-[var(--text)]">
          <input
            type="checkbox"
            checked={isActive}
            disabled={loc.isBuiltin}
            onChange={(e) => setIsActive(e.target.checked)}
            className="h-5 w-5"
          />
          {t("set.locActive")}
          {loc.isBuiltin && (
            <span className="text-xs font-normal text-[var(--dim)]">({t("set.locBuiltin")})</span>
          )}
        </label>
      </div>
      <SectionError error={error} />
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => {
            if (!name.trim()) return setError(t("set.locErrName"));
            setError("");
            save.mutate();
          }}
          disabled={save.isPending}
          className={saveBtnCls}
        >
          {save.isPending ? t("common.saving") : t("common.save")}
        </button>
        <button
          type="button"
          onClick={onDone}
          className="rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-semibold text-[var(--text)]"
        >
          {t("common.cancel")}
        </button>
      </div>
    </div>
  );
}

function AddLocationForm() {
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"sale" | "stock">("stock");
  const [layout, setLayout] = useState<"retail" | "wholesale">("retail");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const add = useMutation({
    mutationFn: async () =>
      await api.addLocation({
        name: name.trim(),
        kind,
        invoiceLayout: layout,
        viewerAuth,
      }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      setName("");
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  return (
    <div className="mt-4 border-t border-[var(--border)] pt-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor="loc-add-name" className={labelCls}>{t("set.locName")}</label>
          <input
            {...FIELDS.addLocation.name}
            id="loc-add-name"
            value={name}
            onChange={(e) => { setName(e.target.value); setSaved(false); }}
            className={`mt-0.5 ${inputCls}`}
          />
        </div>
        <div>
          <label htmlFor="loc-add-kind" className={labelCls}>{t("set.locKind")}</label>
          <select
            id="loc-add-kind"
            value={kind}
            onChange={(e) => setKind(e.target.value === "sale" ? "sale" : "stock")}
            className={`mt-0.5 ${inputCls}`}
          >
            <option value="stock">{t("set.kindStock")}</option>
            <option value="sale">{t("set.kindSale")}</option>
          </select>
        </div>
        <div>
          <label htmlFor="loc-add-layout" className={labelCls}>{t("set.locLayout")}</label>
          <select
            id="loc-add-layout"
            value={layout}
            onChange={(e) => setLayout(e.target.value === "wholesale" ? "wholesale" : "retail")}
            className={`mt-0.5 ${inputCls}`}
          >
            <option value="retail">{t("set.layoutRetail")}</option>
            <option value="wholesale">{t("set.layoutWholesale")}</option>
          </select>
        </div>
      </div>
      <SectionError error={error} />
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={() => {
            if (!name.trim()) return setError(t("set.locErrName"));
            setError("");
            add.mutate();
          }}
          disabled={add.isPending}
          className={saveBtnCls}
        >
          {add.isPending ? t("common.saving") : t("set.locAdd")}
        </button>
        <SavedTick show={saved && !add.isPending} />
      </div>
    </div>
  );
}

// ---------------- Shipping Methods ----------------

/** Shipping Details dropdown list (Pyae, 2026-12-09): the delivery
 * methods staff pick from on the Sell screen (COLLECTION default /
 * ROYAL / KKL / SAFE / AWAY / DEF + Other free text there). Editing
 * the list never rewrites old vouchers — they snapshot their text. */
function ShippingSection() {
  const { shippingMethods } = useLocations();
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [methods, setMethods] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (methods === null) setMethods([...shippingMethods]);
  }, [shippingMethods, methods]);

  const save = useMutation({
    mutationFn: async (list: string[]) =>
      await api.updateShippingMethods({ methods: list, viewerAuth }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  if (methods === null) return null;

  const patch = (i: number, value: string) => {
    setMethods(methods.map((m, j) => (j === i ? value : m)));
    setSaved(false);
  };

  return (
    <section className={cardCls} aria-label={t("set.shipping")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.shipping")}</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">{t("set.shippingNote")}</p>
      <DataTable ariaLabel={t("set.shipping")} minWidth={520}>
        <thead><tr><Th>{t("set.shipping")}</Th><Th>Action</Th></tr></thead>
        <tbody>
        {methods.map((m, i) => (
          <tr key={i}>
            <Td>
              <input {...FIELDS.updateShippingMethods.methods} value={m} onChange={(e) => patch(i, e.target.value)} aria-label={`${t("set.shipping")} ${i + 1}`} className={inputCls} />
            </Td>
            <Td>
              <button type="button" onClick={() => { setMethods(methods.filter((_, j) => j !== i)); setSaved(false); }} aria-label={`${t("set.shippingRemove")} — ${m || i + 1}`} className="shrink-0 whitespace-nowrap rounded-lg bg-[var(--danger-bg)] px-3 py-2.5 text-sm font-bold text-[var(--danger)]">{t("set.shippingRemove")}</button>
            </Td>
          </tr>
        ))}
        </tbody>
      </DataTable>
      <button
        type="button"
        onClick={() => {
          setMethods([...methods, ""]);
          setSaved(false);
        }}
        className="mt-3 rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-bold text-[var(--text)]"
      >
        {t("set.shippingAdd")}
      </button>
      <SectionError error={error} />
      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => {
            const list = methods.map((m) => m.trim()).filter(Boolean);
            if (list.length === 0 || list.length !== methods.length)
              return setError(t("set.shippingErrEmpty"));
            setError("");
            save.mutate(list);
          }}
          disabled={save.isPending}
          className={saveBtnCls}
        >
          {save.isPending ? t("common.saving") : t("common.save")}
        </button>
        <SavedTick show={saved && !save.isPending} />
      </div>
    </section>
  );
}

// ---------------- Payment Methods ----------------

/** Payment Methods registry (Pyae, 2026-12-10): the methods staff pick
 * from wherever money is recorded — Sell screen, Add payment (sale +
 * purchase), supplier Pay Due, Expense. Add / rename / hide
 * (ဖျောက်ထားတယ် — out of every picker, old records keep the
 * label). The five built-ins (ငွေသား Cash / KBZPay / CB Pay / AYA Pay
 * / Bank Transfer) can be renamed or hidden but never removed — the
 * server enforces it; there is deliberately no delete, hiding is the
 * removal. A new row is sent with an empty code and the server
 * generates its stable code from the label. */
function PaymentMethodsSection() {
  const { paymentMethods } = useLocations();
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [methods, setMethods] = useState<PaymentMethodEntry[] | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (methods === null) setMethods(paymentMethods.map((m) => ({ ...m })));
  }, [paymentMethods, methods]);

  const save = useMutation({
    mutationFn: async (list: PaymentMethodEntry[]) =>
      await api.updatePaymentMethods({ methods: list, viewerAuth }),
    onSuccess: (res) => {
      setError("");
      setSaved(true);
      // Adopt the server list — new rows now carry their generated code.
      setMethods(res.paymentMethods.map((m) => ({ ...m })));
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  if (methods === null) return null;

  const patch = (i: number, next: Partial<PaymentMethodEntry>) => {
    setMethods(methods.map((m, j) => (j === i ? { ...m, ...next } : m)));
    setSaved(false);
  };

  return (
    <section className={cardCls} aria-label={t("set.paymentMethods")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.paymentMethods")}</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">{t("set.paymentMethodsNote")}</p>
      <DataTable ariaLabel={t("set.paymentMethods")} minWidth={520}>
        <thead><tr><Th>{t("set.paymentMethods")}</Th><Th>Status</Th><Th>Action</Th></tr></thead>
        <tbody>
        {methods.map((m, i) => (
          <tr key={m.code || `new-${i}`}>
            <Td>
              <input
                {...FIELDS.updatePaymentMethods.methods.label}
                value={m.label}
                onChange={(e) => patch(i, { label: e.target.value })}
                aria-label={`${t("set.paymentMethods")} ${i + 1}`}
                className={inputCls}
              />
            </Td>
            <Td>
              {m.hidden ? (
                <span className="whitespace-nowrap rounded-full bg-[var(--warn-bg)] px-2 py-0.5 text-xs font-bold text-[var(--warn)]">{t("set.paymentMethodHidden")}</span>
              ) : (
                <span className="text-[var(--dim)]">—</span>
              )}
            </Td>
            <Td>
              <button
                type="button"
                onClick={() => patch(i, { hidden: !m.hidden })}
                aria-label={`${m.hidden ? t("set.paymentMethodShow") : t("set.paymentMethodHide")} — ${m.label || i + 1}`}
                className="shrink-0 whitespace-nowrap rounded-lg bg-[var(--surface-alt)] px-3 py-2.5 text-sm font-bold text-[var(--text)]"
              >
                {m.hidden ? t("set.paymentMethodShow") : t("set.paymentMethodHide")}
              </button>
            </Td>
          </tr>
        ))}
        </tbody>
      </DataTable>
      <button
        type="button"
        onClick={() => {
          setMethods([...methods, { code: "", label: "", hidden: false }]);
          setSaved(false);
        }}
        className="mt-3 rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-bold text-[var(--text)]"
      >
        {t("set.paymentMethodAdd")}
      </button>
      <SectionError error={error} />
      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => {
            const list = methods.map((m) => ({ ...m, label: m.label.trim() }));
            if (list.some((m) => !m.label))
              return setError(t("set.paymentMethodErrEmpty"));
            if (!list.some((m) => !m.hidden))
              return setError(t("set.paymentMethodErrVisible"));
            setError("");
            save.mutate(list);
          }}
          disabled={save.isPending}
          className={saveBtnCls}
        >
          {save.isPending ? t("common.saving") : t("common.save")}
        </button>
        <SavedTick show={saved && !save.isPending} />
      </div>
    </section>
  );
}

// ---------------- AI Payment Check ----------------

/** Banking AI payment verification settings (Pyae, 2026-12-12):
 * on/off toggle + shop receiver-name list. The toggle saves
 * immediately (like the HRM AI switch); names save with the Save
 * button. OFF = no Anthropic call ever, manual checking only. */
function AiPaymentSection() {
  const { settings } = useLocations();
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const ai = settings?.aiPaymentCheck;
  const [names, setNames] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (names === null && ai) setNames([...ai.receiverNames]);
  }, [ai, names]);

  const save = useMutation({
    mutationFn: async (args: { enabled: boolean; receiverNames: string[] }) =>
      await api.updateAiPaymentSettings({ ...args, viewerAuth }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  if (!ai || names === null) return null;

  const patch = (i: number, value: string) => {
    setNames(names.map((m, j) => (j === i ? value : m)));
    setSaved(false);
  };
  const cleanNames = () => names.map((m) => m.trim()).filter(Boolean);

  return (
    <section className={cardCls} aria-label={t("set.aiPayment")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">
        {t("set.aiPayment")}
      </h2>
      <p className="mt-1 text-sm text-[var(--dim)]">{t("set.aiPaymentNote")}</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <span
          className={`rounded px-2 py-0.5 text-[11px] font-bold ${
            ai.enabled
              ? "bg-[var(--ok-bg)] text-[var(--ok)]"
              : "bg-[var(--surface-alt)] text-[var(--dim)]"
          }`}
        >
          {ai.enabled ? t("set.aiPaymentOn") : t("set.aiPaymentOff")}
          {ai.model ? ` · ${ai.model}` : ""}
        </span>
        <button
          type="button"
          aria-pressed={ai.enabled}
          aria-label={t("set.aiPayment")}
          disabled={save.isPending}
          onClick={() => {
            const list = cleanNames();
            if (list.length === 0) return setError(t("set.aiPaymentErrEmpty"));
            setError("");
            save.mutate({ enabled: !ai.enabled, receiverNames: list });
          }}
          className="rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-bold text-[var(--text)] disabled:opacity-50"
        >
          {ai.enabled ? t("set.aiPaymentTurnOff") : t("set.aiPaymentTurnOn")}
        </button>
      </div>
      <p
        className={`mt-2 text-[13px] font-semibold ${
          ai.keyConfigured ? "text-[var(--ok)]" : "text-[var(--warn)]"
        }`}
      >
        {ai.keyConfigured ? t("set.aiPaymentKeyOn") : t("set.aiPaymentKeyOff")}
      </p>
      <p className="mt-4 text-sm font-bold text-[var(--text)]">
        {t("set.aiPaymentReceivers")}
      </p>
      <DataTable ariaLabel={t("set.aiPaymentReceivers")} minWidth={520}>
        <thead>
          <tr>
            <Th>{t("set.aiPaymentReceivers")}</Th>
            <Th>Action</Th>
          </tr>
        </thead>
        <tbody>
          {names.map((m, i) => (
            <tr key={i}>
              <Td>
                <input
                  {...FIELDS.updateAiPaymentSettings.receiverNames}
                  value={m}
                  onChange={(e) => patch(i, e.target.value)}
                  aria-label={`${t("set.aiPaymentReceivers")} ${i + 1}`}
                  className={inputCls}
                />
              </Td>
              <Td>
                <button
                  type="button"
                  onClick={() => {
                    setNames(names.filter((_, j) => j !== i));
                    setSaved(false);
                  }}
                  aria-label={`${t("set.aiPaymentReceiverRemove")} — ${m || i + 1}`}
                  className="shrink-0 whitespace-nowrap rounded-lg bg-[var(--danger-bg)] px-3 py-2.5 text-sm font-bold text-[var(--danger)]"
                >
                  {t("set.aiPaymentReceiverRemove")}
                </button>
              </Td>
            </tr>
          ))}
        </tbody>
      </DataTable>
      <button
        type="button"
        onClick={() => {
          setNames([...names, ""]);
          setSaved(false);
        }}
        className="mt-3 rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-bold text-[var(--text)]"
      >
        {t("set.aiPaymentReceiverAdd")}
      </button>
      <SectionError error={error} />
      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => {
            const list = cleanNames();
            if (list.length === 0 || list.length !== names.length)
              return setError(t("set.aiPaymentErrEmpty"));
            setError("");
            save.mutate({ enabled: ai.enabled, receiverNames: list });
          }}
          disabled={save.isPending}
          className={saveBtnCls}
        >
          {save.isPending ? t("common.saving") : t("common.save")}
        </button>
        <SavedTick show={saved && !save.isPending} />
      </div>
    </section>
  );
}

// ---------------- Messenger Pages ----------------

/** Messenger Page list (Pyae, 2026-12-09): the Pages staff pick from
 * when a voucher's Source channel is Messenger (BeBreeze / P.Calm /
 * ANUA / Kundal / Beauty & Me). Editing the list never rewrites old
 * vouchers — they snapshot their text. */
function MessengerPagesSection() {
  const { messengerPages } = useLocations();
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [pages, setPages] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (pages === null) setPages([...messengerPages]);
  }, [messengerPages, pages]);

  const save = useMutation({
    mutationFn: async (list: string[]) =>
      await api.updateMessengerPages({ pages: list, viewerAuth }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  if (pages === null) return null;

  const patch = (i: number, value: string) => {
    setPages(pages.map((m, j) => (j === i ? value : m)));
    setSaved(false);
  };

  return (
    <section className={cardCls} aria-label={t("set.pages")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.pages")}</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">{t("set.pagesNote")}</p>
      <DataTable ariaLabel={t("set.pages")} minWidth={520}>
        <thead><tr><Th>{t("set.pages")}</Th><Th>Action</Th></tr></thead>
        <tbody>
        {pages.map((m, i) => (
          <tr key={i}>
            <Td>
              <input {...FIELDS.updateMessengerPages.pages} value={m} onChange={(e) => patch(i, e.target.value)} aria-label={`${t("set.pages")} ${i + 1}`} className={inputCls} />
            </Td>
            <Td>
              <button type="button" onClick={() => { setPages(pages.filter((_, j) => j !== i)); setSaved(false); }} aria-label={`${t("set.pagesRemove")} — ${m || i + 1}`} className="shrink-0 whitespace-nowrap rounded-lg bg-[var(--danger-bg)] px-3 py-2.5 text-sm font-bold text-[var(--danger)]">{t("set.pagesRemove")}</button>
            </Td>
          </tr>
        ))}
        </tbody>
      </DataTable>
      <button
        type="button"
        onClick={() => {
          setPages([...pages, ""]);
          setSaved(false);
        }}
        className="mt-3 rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-bold text-[var(--text)]"
      >
        {t("set.pagesAdd")}
      </button>
      <SectionError error={error} />
      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => {
            const list = pages.map((m) => m.trim()).filter(Boolean);
            if (list.length === 0 || list.length !== pages.length)
              return setError(t("set.pagesErrEmpty"));
            setError("");
            save.mutate(list);
          }}
          disabled={save.isPending}
          className={saveBtnCls}
        >
          {save.isPending ? t("common.saving") : t("common.save")}
        </button>
        <SavedTick show={saved && !save.isPending} />
      </div>
    </section>
  );
}

// ---------------- Invoice Settings ----------------

function InvoiceSection() {
  const { settings, allLocations } = useLocations();
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [wholesaleRemark, setWholesaleRemark] = useState<string | null>(null);
  const [retailRemark, setRetailRemark] = useState<string | null>(null);
  const [layouts, setLayouts] = useState<Record<number, "retail" | "wholesale"> | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (settings && wholesaleRemark === null)
      setWholesaleRemark(settings.wholesaleRemark);
    if (settings && retailRemark === null)
      setRetailRemark(settings.retailRemark);
  }, [settings, wholesaleRemark, retailRemark]);
  useEffect(() => {
    if (layouts === null && allLocations.length > 0) {
      const init: Record<number, "retail" | "wholesale"> = {};
      for (const l of allLocations)
        init[l.id] = l.invoiceLayout === "wholesale" ? "wholesale" : "retail";
      setLayouts(init);
    }
  }, [allLocations, layouts]);

  const save = useMutation({
    mutationFn: async () =>
      await api.updateInvoiceSettings({
        wholesaleRemark: wholesaleRemark ?? "",
        retailRemark: retailRemark ?? "",
        layouts: Object.entries(layouts ?? {}).map(([id, invoiceLayout]) => ({
          locationId: Number(id),
          invoiceLayout,
        })),
        viewerAuth,
      }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  if (!settings || wholesaleRemark === null || retailRemark === null || layouts === null) return null;

  return (
    <section className={cardCls} aria-label={t("set.invoice")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.invoice")}</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">{t("set.invoiceNote")}</p>
      <DataTable ariaLabel={t("set.invoice")} minWidth={520}>
        <thead><tr><Th>{t("set.locName")}</Th><Th>{t("set.locLayout")}</Th></tr></thead>
        <tbody>
        {allLocations.map((loc) => (
          <tr key={loc.id}>
            <Td className="min-w-32 font-bold">{loc.name}</Td>
            <Td>
              <select aria-label={`${t("set.locLayout")} — ${loc.name}`} value={layouts[loc.id] ?? "retail"} onChange={(e) => { setLayouts({ ...layouts, [loc.id]: e.target.value === "wholesale" ? "wholesale" : "retail" }); setSaved(false); }} className="min-w-44 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]">
                <option value="retail">{t("set.layoutRetail")}</option>
                <option value="wholesale">{t("set.layoutWholesale")}</option>
              </select>
            </Td>
          </tr>
        ))}
        </tbody>
      </DataTable>
      {/* Per-layout voucher remarks (Pyae, 2026-12-10): each voucher
          automatically prints its own layout's remark — Wholesale on
          the A5 voucher, Retail on the thermal voucher. */}
      <div className="mt-3">
        <label htmlFor="set-wholesale-remark" className={labelCls}>{t("set.wholesaleRemark")}</label>
        <textarea
          {...FIELDS.updateInvoiceSettings.wholesaleRemark}
          id="set-wholesale-remark"
          rows={5}
          value={wholesaleRemark}
          onChange={(e) => { setWholesaleRemark(e.target.value); setSaved(false); }}
          className={`mt-0.5 ${inputCls}`}
        />
      </div>
      <div className="mt-3">
        <label htmlFor="set-retail-remark" className={labelCls}>{t("set.retailRemark")}</label>
        <textarea
          {...FIELDS.updateInvoiceSettings.retailRemark}
          id="set-retail-remark"
          rows={2}
          value={retailRemark}
          onChange={(e) => { setRetailRemark(e.target.value); setSaved(false); }}
          className={`mt-0.5 ${inputCls}`}
        />
      </div>
      <div className="mt-3 rounded-xl bg-[var(--surface-alt)] px-3 py-2.5">
        <p className="text-sm text-[var(--text)]">
          <span className="font-bold">{t("set.voucherFormat")}:</span>{" "}
          <span className="tabular-nums font-semibold">{settings.voucherFormat}</span>
        </p>
        <p className="mt-0.5 text-[13px] text-[var(--dim)]">{t("set.voucherFormatNote")}</p>
      </div>
      <SectionError error={error} />
      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => save.mutate()}
          disabled={save.isPending}
          className={saveBtnCls}
        >
          {save.isPending ? t("common.saving") : t("common.save")}
        </button>
        <SavedTick show={saved && !save.isPending} />
      </div>
    </section>
  );
}

// ---------------- Receipt Printers ----------------

function PrintersSection() {
  const { settings } = useLocations();
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [showTest, setShowTest] = useState(false);

  const save = useMutation({
    mutationFn: async (paper: "80mm" | "58mm") =>
      await api.updateReceiptSettings({ receiptPaper: paper, viewerAuth }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  if (!settings) return null;

  return (
    <section className={cardCls} aria-label={t("set.printers")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.printers")}</h2>
      <div className="mt-3">
        <label htmlFor="set-paper" className={labelCls}>{t("set.paper")}</label>
        <select
          id="set-paper"
          value={settings.receiptPaper === "58mm" ? "58mm" : "80mm"}
          onChange={(e) => {
            setSaved(false);
            save.mutate(e.target.value === "58mm" ? "58mm" : "80mm");
          }}
          className={`mt-0.5 ${inputCls}`}
        >
          <option value="80mm">80mm</option>
          <option value="58mm">58mm</option>
        </select>
      </div>
      <p className="mt-2 text-[13px] text-[var(--dim)]">{t("set.testNote")}</p>
      <SectionError error={error} />
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={() => setShowTest(true)}
          className="rounded-lg bg-[var(--surface-alt)] px-5 py-2.5 text-sm font-bold text-[var(--text)]"
        >
          {t("set.testPrint")}
        </button>
        <SavedTick show={saved && !save.isPending} />
      </div>
      {showTest && <TestPrintModal onClose={() => setShowTest(false)} />}
    </section>
  );
}

function TestPrintModal({ onClose }: { onClose: () => void }) {
  const { settings } = useLocations();
  const { t } = useLang();
  if (!settings) return null;
  const paper58 = settings.receiptPaper === "58mm";
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-bold text-[var(--text)]">{t("set.testTitle")}</h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={t("common.close")}
              className="rounded-full bg-[var(--surface-alt)] px-4 py-1 text-sm font-semibold text-[var(--text)]"
            >
              {t("common.close")}
            </button>
          </div>
          <div className="rounded-lg bg-white p-1">
            <div
              className={`receipt-sheet mx-auto w-full bg-white p-4 text-black ${paper58 ? "paper-58 max-w-[250px]" : "max-w-[340px]"}`}
            >
              <div className="text-center">
                {settings.logoUrl && (
                  <img
                    src={settings.logoUrl}
                    alt={t("set.logoAlt")}
                    className="mx-auto mb-1 max-h-12 object-contain"
                  />
                )}
                <p className="text-lg font-extrabold tracking-wide">{settings.businessName}</p>
                <p className="text-xs">{settings.businessAddress}</p>
                <p className="text-xs">
                  ဖုန်း {settings.businessPhone} · {settings.businessHours}
                </p>
              </div>
              <div className="my-2 border-t border-dashed border-black/50" />
              <p className="text-center text-sm font-bold">*** TEST PRINT ***</p>
              <div className="my-2 border-t border-dashed border-black/50" />
              <div className="space-y-0.5 text-xs">
                <div className="flex justify-between">
                  <span>Test item × 1</span>
                  <span>{num(1000)}</span>
                </div>
                <div className="flex justify-between text-base font-extrabold">
                  <span>Total</span>
                  <span>{ks(1000)}</span>
                </div>
              </div>
              <div className="my-2 border-t border-dashed border-black/50" />
              <p className="whitespace-pre-wrap break-words text-center text-xs">{settings.retailRemark}</p>
            </div>
          </div>
        </div>
        <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={() => window.print()}
            className="w-full rounded-lg bg-[var(--accent)] py-3 text-base font-bold text-[var(--accent-ink)]"
          >
            🖨 {t("common.print")}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------- Website ချိတ်ဆက်မှု ----------------

/** Website↔POS connection (Pyae, 2026-12-09 — master switch step 1,
 * Phase 2 product sync): ONE on/off switch, OFF by default, persisted
 * server-side in app_settings (`website_sync_enabled`). When ON, POS
 * pushes each product-option's retail price / Retail in-stock /
 * paused state to the website (durable outbox + log server-side).
 * Admin-only via the Settings tab itself (settings.access server-side;
 * no separate Roles toggle). The sync secret is never entered or
 * shown here — it lives in the server env only. */
function WebsiteSyncSection() {
  const { settings, websiteSyncEnabled } = useLocations();
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [syncResult, setSyncResult] = useState("");

  const log = useQuery({
    queryKey: ["websiteSyncLog"],
    queryFn: () => api.listWebsiteSyncLog({ viewerAuth }),
  });

  const save = useMutation({
    mutationFn: async (enabled: boolean) =>
      await api.updateWebsiteSync({ enabled, viewerAuth }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const saveUrl = useMutation({
    mutationFn: async (websiteSyncUrl: string) =>
      await api.updateWebsiteSyncUrl({ websiteSyncUrl, viewerAuth }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const syncNow = useMutation({
    mutationFn: async () => await api.syncWebsiteNow({ viewerAuth }),
    onSuccess: (r) => {
      setError("");
      setSyncResult(
        `${t("set.websiteSyncCreated")} ${num(r.created)} · ${t("set.websiteSyncUpdated")} ${num(r.updated)} · ${t("set.websiteSyncSkipped")} ${num(r.skipped)} · ${t("set.websiteSyncFailed")} ${num(r.failed)} · ${t("set.websiteSyncPending")} ${num(r.pending)}`,
      );
      qc.invalidateQueries({ queryKey: ["websiteSyncLog"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  if (!settings) return null;
  const urlValue = url ?? settings.websiteSyncUrl;
  const resultLabel = (result: string) =>
    result === "created"
      ? t("set.websiteSyncCreated")
      : result === "updated"
        ? t("set.websiteSyncUpdated")
        : result === "skipped"
          ? t("set.websiteSyncSkipped")
          : t("set.websiteSyncFailed");
  const resultCls = (result: string) =>
    result === "created" || result === "updated"
      ? "bg-[var(--ok-bg)] text-[var(--ok)]"
      : result === "skipped"
        ? "bg-[var(--warn-bg)] text-[var(--warn)]"
        : "bg-[var(--danger-bg)] text-[var(--danger)]";

  return (
    <section className={cardCls} aria-label={t("set.websiteSync")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.websiteSync")}</h2>
      <div className="mt-3 flex items-center justify-between gap-3">
        <span className="text-sm font-semibold text-[var(--text)]">
          {t("set.websiteSync")}
          <span className="ml-2 text-[13px] font-bold text-[var(--dim)]">
            {websiteSyncEnabled ? t("set.websiteSyncOn") : t("set.websiteSyncOff")}
          </span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={websiteSyncEnabled}
          aria-label={t("set.websiteSync")}
          disabled={save.isPending}
          onClick={() => {
            setSaved(false);
            save.mutate(!websiteSyncEnabled);
          }}
          className={`relative h-8 w-14 shrink-0 rounded-full transition-colors disabled:opacity-50 ${
            websiteSyncEnabled ? "bg-[var(--accent)]" : "bg-[var(--surface-alt)]"
          }`}
        >
          <span
            aria-hidden="true"
            className={`absolute top-1 h-6 w-6 rounded-full bg-white shadow transition-all ${
              websiteSyncEnabled ? "left-7" : "left-1"
            }`}
          />
        </button>
      </div>
      <p className="mt-2 text-sm text-[var(--dim)]">{t("set.websiteSyncNote")}</p>

      <div className="mt-4">
        <label htmlFor="website-sync-url" className={labelCls}>
          {t("set.websiteSyncUrl")}
        </label>
        <div className="mt-1 flex flex-wrap gap-2">
          <input
            {...FIELDS.updateWebsiteSyncUrl.websiteSyncUrl}
            id="website-sync-url"
            type="url"
            inputMode="url"
            value={urlValue}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.beautyandmemm.com"
            className={`${inputCls} min-w-0 flex-1`}
          />
          <button
            type="button"
            disabled={saveUrl.isPending}
            onClick={() => {
              setSaved(false);
              saveUrl.mutate(urlValue.trim());
            }}
            className={saveBtnCls}
          >
            {t("common.save")}
          </button>
        </div>
        <p className="mt-1 text-[13px] text-[var(--dim)]">
          {settings.websiteSyncUrlFromEnv
            ? t("set.websiteSyncUrlEnv")
            : t("set.websiteSyncUrlNote")}
        </p>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={!websiteSyncEnabled || syncNow.isPending}
          onClick={() => syncNow.mutate()}
          className={saveBtnCls}
        >
          {t("set.websiteSyncNow")}
        </button>
        <span className="text-[13px] text-[var(--dim)]">
          {t("set.websiteSyncNowNote")}
        </span>
      </div>
      {syncResult && (
        <p className="mt-2 text-sm font-semibold tabular-nums text-[var(--text)]">
          {syncResult}
        </p>
      )}
      {(log.data?.pendingCount ?? 0) > 0 && (
        <p className="mt-2 text-sm font-semibold tabular-nums text-[var(--warn)]">
          {t("set.websiteSyncPending")}: {num(log.data?.pendingCount ?? 0)}
        </p>
      )}

      <h3 className="mt-5 text-sm font-extrabold text-[var(--text)]">
        {t("set.websiteSyncLog")}
      </h3>
      {log.data && log.data.entries.length === 0 && (
        <p className="mt-1 text-sm text-[var(--dim)]">
          {t("set.websiteSyncLogEmpty")}
        </p>
      )}
      <ul className="mt-2 divide-y divide-[var(--border)]">
        {(log.data?.entries ?? []).map((entry) => (
          <li key={entry.id} className="py-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-bold ${resultCls(entry.result)}`}
              >
                {resultLabel(entry.result)}
              </span>
              <span className="text-sm font-semibold text-[var(--text)]">
                {entry.sku}
              </span>
              {entry.price !== null && (
                <span className="text-[13px] tabular-nums text-[var(--dim)]">
                  {ks(entry.price)}
                </span>
              )}
              {entry.inStock !== null && (
                <span className="text-[13px] text-[var(--dim)]">
                  {entry.inStock
                    ? t("set.websiteSyncInStock")
                    : t("set.websiteSyncOutStock")}
                </span>
              )}
              {entry.paused && (
                <span className="text-[13px] font-semibold text-[var(--warn)]">
                  {t("set.websiteSyncPaused")}
                </span>
              )}
              <span className="ml-auto text-[13px] tabular-nums text-[var(--dim)]">
                {fmtDateTime(entry.createdAt)}
              </span>
            </div>
            {entry.result === "failed" && entry.response && (
              <p className="mt-0.5 break-words text-[13px] text-[var(--danger)]">
                {entry.response}
              </p>
            )}
          </li>
        ))}
      </ul>

      <SectionError error={error} />
      <div className="mt-3">
        <SavedTick show={saved && !save.isPending && !saveUrl.isPending} />
      </div>
    </section>
  );
}

// ---------------- Muse Connection ----------------

/** Muse read-only connection (Pyae, 2026-12-12 — "pos ကို muse နဲ့
 * ချိတ်တာ ဆောက်ပေး တခုခု report လာတင်ပီဆို ငါလုပ်ခိုင်းမှ
 * လုပ်တာမျိုးလုပ်ပေးနော်"): ONE on/off switch (OFF by default) +
 * a Bearer token Muse presents when Pyae asks it in chat for a
 * report (GET /api/muse/* on the production POS — read-only, no
 * write endpoints, nothing scheduled/proactive). The token is shown
 * ONCE at generate time with a Copy button; the server stores only
 * its hash, so it can never be displayed again — Regenerate kills
 * the old token immediately, Revoke clears it. Last-used time +
 * endpoint and the recent-calls log show when Muse last read.
 * Permission-gated: settings.muse_connection (Admin default). */
function MuseConnectionSection() {
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const qc = useQueryClient();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [shownToken, setShownToken] = useState("");
  const [copyState, setCopyState] = useState<"" | "copied" | "failed">("");
  const [confirming, setConfirming] = useState<"" | "regenerate" | "revoke">("");
  const tokenRef = useRef<HTMLInputElement>(null);

  const state = useQuery({
    queryKey: ["museConnection"],
    queryFn: () => api.getMuseConnection({ viewerAuth }),
  });

  const invalidate = () =>
    qc.invalidateQueries({ queryKey: ["museConnection"] });

  const toggle = useMutation({
    mutationFn: async (enabled: boolean) =>
      await api.updateMuseConnection({ enabled, viewerAuth }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const generate = useMutation({
    mutationFn: async () => await api.generateMuseToken({ viewerAuth }),
    onSuccess: (r) => {
      setError("");
      setConfirming("");
      setCopyState("");
      setShownToken(r.token);
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const revoke = useMutation({
    mutationFn: async () => await api.revokeMuseToken({ viewerAuth }),
    onSuccess: () => {
      setError("");
      setConfirming("");
      setShownToken("");
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(shownToken);
      setCopyState("copied");
    } catch {
      // Clipboard can be unavailable inside the app webview — select
      // the text so it can be copied by hand.
      tokenRef.current?.focus();
      tokenRef.current?.select();
      setCopyState("failed");
    }
  }

  const data = state.data;
  const busy = toggle.isPending || generate.isPending || revoke.isPending;

  return (
    <section className={cardCls} aria-label={t("set.muse")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">{t("set.muse")}</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">{t("set.museNote")}</p>

      {state.isPending && (
        <p className="mt-3 text-sm text-[var(--dim)]">{t("common.loading")}</p>
      )}
      {state.isError && (
        <SectionError
          error={
            state.error instanceof Error ? state.error.message : "Error"
          }
        />
      )}

      {data && (
        <>
          <div className="mt-3 flex items-center justify-between gap-3">
            <span className="text-sm font-semibold text-[var(--text)]">
              {t("set.muse")}
              <span className="ml-2 text-[13px] font-bold text-[var(--dim)]">
                {data.enabled ? t("set.museOn") : t("set.museOff")}
              </span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={data.enabled}
              aria-label={t("set.muse")}
              disabled={busy}
              onClick={() => {
                setSaved(false);
                toggle.mutate(!data.enabled);
              }}
              className={`relative h-8 w-14 shrink-0 rounded-full transition-colors disabled:opacity-50 ${
                data.enabled ? "bg-[var(--accent)]" : "bg-[var(--surface-alt)]"
              }`}
            >
              <span
                aria-hidden="true"
                className={`absolute top-1 h-6 w-6 rounded-full bg-white shadow transition-all ${
                  data.enabled ? "left-7" : "left-1"
                }`}
              />
            </button>
          </div>

          <p className="mt-3 text-sm text-[var(--text)]">
            {data.hasToken ? t("set.museTokenExists") : t("set.museTokenNone")}
            {data.hasToken && data.tokenCreatedAt && (
              <span className="block text-[13px] tabular-nums text-[var(--dim)]">
                {t("set.museTokenCreated")}: {fmtDateTime(data.tokenCreatedAt)}
                {data.tokenCreatedBy ? ` · ${data.tokenCreatedBy}` : ""}
              </span>
            )}
          </p>

          {shownToken && (
            <div className="mt-3 rounded-xl bg-[var(--warn-bg)] px-3 py-3">
              <p className="text-sm font-semibold text-[var(--warn)]">
                {t("set.museTokenOnce")}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <input
                  ref={tokenRef}
                  readOnly
                  value={shownToken}
                  aria-label="Muse token"
                  onFocus={(e) => e.target.select()}
                  className={`${inputCls} min-w-0 flex-1 font-mono text-[13px]`}
                />
                <button
                  type="button"
                  onClick={() => void copyToken()}
                  className={saveBtnCls}
                >
                  {t("set.museCopy")}
                </button>
              </div>
              {copyState === "copied" && (
                <p className="mt-1 text-sm font-bold text-[var(--ok)]">
                  {t("set.museCopied")}
                </p>
              )}
              {copyState === "failed" && (
                <p className="mt-1 text-sm font-semibold text-[var(--danger)]">
                  {t("set.museCopyFail")}
                </p>
              )}
              <button
                type="button"
                onClick={() => setShownToken("")}
                className="mt-2 text-sm font-semibold text-[var(--accent)] underline underline-offset-2"
              >
                {t("set.museTokenDone")}
              </button>
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            {!data.hasToken && (
              <button
                type="button"
                disabled={busy}
                onClick={() => generate.mutate()}
                className={saveBtnCls}
              >
                {t("set.museGenerate")}
              </button>
            )}
            {data.hasToken && confirming === "" && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirming("regenerate")}
                  className="rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-bold text-[var(--text)] disabled:opacity-50"
                >
                  {t("set.museRegenerate")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirming("revoke")}
                  className="rounded-lg bg-[var(--danger-bg)] px-4 py-2.5 text-sm font-bold text-[var(--danger)] disabled:opacity-50"
                >
                  {t("set.museRevoke")}
                </button>
              </>
            )}
            {confirming !== "" && (
              <>
                <span className="w-full text-sm font-semibold text-[var(--danger)]">
                  {confirming === "regenerate"
                    ? t("set.museRegenerateConfirm")
                    : t("set.museRevokeConfirm")}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    confirming === "regenerate"
                      ? generate.mutate()
                      : revoke.mutate()
                  }
                  className="rounded-lg bg-[var(--danger)] px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50"
                >
                  {confirming === "regenerate"
                    ? t("set.museRegenerate")
                    : t("set.museRevoke")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirming("")}
                  className="rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-semibold text-[var(--text)] disabled:opacity-50"
                >
                  {t("common.cancel")}
                </button>
              </>
            )}
          </div>

          <p className="mt-4 text-sm text-[var(--text)]">
            <span className="font-semibold">{t("set.museLastUsed")}:</span>{" "}
            {data.lastUsedAt ? (
              <span className="tabular-nums">
                {fmtDateTime(data.lastUsedAt)}
                {data.lastEndpoint ? ` · ${data.lastEndpoint}` : ""}
              </span>
            ) : (
              <span className="text-[var(--dim)]">{t("set.museNeverUsed")}</span>
            )}
          </p>

          {data.recentCalls.length > 0 && (
            <>
              <h3 className="mt-4 text-sm font-extrabold text-[var(--text)]">
                {t("set.museRecent")}
              </h3>
              <ul className="mt-1 divide-y divide-[var(--border)]">
                {data.recentCalls.map((call, i) => (
                  <li
                    key={`${call.at}-${i}`}
                    className="flex flex-wrap items-baseline gap-x-2 py-1.5 text-[13px]"
                  >
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-bold tabular-nums ${
                        call.status >= 200 && call.status < 300
                          ? "bg-[var(--ok-bg)] text-[var(--ok)]"
                          : "bg-[var(--danger-bg)] text-[var(--danger)]"
                      }`}
                    >
                      {num(call.status)}
                    </span>
                    <span className="font-mono text-[var(--text)]">
                      {call.endpoint}
                    </span>
                    <span className="ml-auto tabular-nums text-[var(--dim)]">
                      {fmtDateTime(call.at)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}

      <SectionError error={error} />
      <div className="mt-3">
        <SavedTick show={saved && !toggle.isPending} />
      </div>
    </section>
  );
}
