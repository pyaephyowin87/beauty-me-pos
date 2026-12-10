import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { fileToBase64 } from "@hatch/space-sdk/client";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { useAuth } from "./auth";
import { useLang } from "./i18n";
import { fmtDate, ks, num, todayStr } from "./lib";
import { useLocations } from "./locations";
import { DateRangeFilter, presetRangeMs, type DateRange } from "./DateRangeFilter";
import {
ActionsMenu,
DataTable,
ExportButtons,
Td,
Th,
} from "./DataTable";

const FIELDS = actionFields<typeof Actions>();

type ExpenseRow = ApiResponse<typeof api, "listExpenses">["expenses"][number];
// Payment method choices come from the Settings → Payment Methods
// registry (visible methods; a hidden current method stays selectable
// on its own edit form).

type PickedImage = { dataBase64: string; mimeType: string; previewUrl: string };

/** Stored category → display name (the legacy auto Delivery rows keep
 * the lowercase value "delivery"). */
function catLabel(c: string): string {
  return c.toLowerCase() === "delivery" ? "Delivery" : c;
}

const inputCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

// အသုံးစရိတ် (Expenses) — its own bottom-nav section (Pyae, 2026-12-02):
// List + Add. An expense is a date, an editable-list category, an
// amount, a payment method and a note; "repeat monthly" turns a row
// into a template whose instance is materialized on the same day each
// month (rent-style). Rows flow into Net Profit (P&L), the Expense
// Report and the Home Expense card automatically — same table. Add /
// Edit / Delete need the expense.manage role permission (Admin +
// Manager by default), enforced server-side; the LEGACY auto Delivery
// rows (from company-paid transfers created before shipping moved
// into item cost by kg, 2026-12-03) are listed but managed by their
// transfer — new transfers write no expense rows.
//
// Photo + scroll fix (Pyae, 2026-12-02): an expense can carry ONE
// voucher / receipt photo (camera or gallery — setExpenseImage, blob
// storage; thumbnail in the list, full-size in the detail). The Add /
// Edit sheet and the detail sheet use the pinned-footer pattern
// (flex-column sheet, scrollable body, non-scrolling Cancel/Save
// footer lifted off the bottom edge with safe-area padding) — the
// old single scrolling box hid the Repeat checkbox + Save button
// behind the bottom nav and could not be scrolled to them. Saved
// expenses are editable from the list row's Edit button AND from the
// detail sheet, both opening this same form (photo included).
export function ExpensesScreen() {
  const { paymentLabel } = useLocations();
  const queryClient = useQueryClient();
  const { viewerAuth, can } = useAuth();
  const { t, lang } = useLang();
  const [range, setRange] = useState<DateRange>(() => presetRangeMs("thisMonth"));
  const [query, setQuery] = useState("");
  const [catFilter, setCatFilter] = useState("all");
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ExpenseRow | null>(null);
  const [detail, setDetail] = useState<ExpenseRow | null>(null);

  const list = useQuery({
    queryKey: ["expenses", range.fromMs, range.toMs],
    queryFn: () =>
      api.listExpenses({
        fromMs: range.fromMs,
        toMs: range.toMs,
        today: todayStr(),
        viewerAuth,
      }),
  });
  const canManage = list.data?.canManage ?? can("expense.manage");
  const categories = list.data?.categories ?? [];

  const rows = (list.data?.expenses ?? []).filter((e) => {
    if (catFilter !== "all" && catLabel(e.category) !== catFilter) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      catLabel(e.category).toLowerCase().includes(q) ||
      e.note.toLowerCase().includes(q)
    );
  });
  const filteredTotal = rows.reduce((s, e) => s + e.amount, 0);

  const openAdd = () => {
    setEditing(null);
    setShowForm(true);
  };
  const openEdit = (row: ExpenseRow) => {
    setDetail(null);
    setEditing(row);
    setShowForm(true);
  };

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-lg font-extrabold text-[var(--text)]">{t("exp.title")}</h1>
        {canManage && (
          <button
            type="button"
            onClick={openAdd}
            className="ml-auto rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--accent-ink)]"
          >
            {t("exp.add")}
          </button>
        )}
      </div>

      <div className="mt-3">
        <DateRangeFilter defaultPreset="thisMonth" onChange={setRange} />
      </div>

      <div className="mt-2 flex flex-wrap gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("exp.searchPlaceholder")}
          aria-label={t("exp.searchPlaceholder")}
          className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]"
        />
        <select
          value={catFilter}
          onChange={(e) => setCatFilter(e.target.value)}
          aria-label={t("exp.category")}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm font-semibold text-[var(--text)]"
        >
          <option value="all">{t("exp.allCategories")}</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </div>

      {!canManage && (
        <p className="mt-3 rounded-lg bg-[var(--surface-alt)] px-3.5 py-2.5 text-sm font-semibold text-[var(--dim)]">
          {t("exp.noPermission")}
        </p>
      )}

      {list.isPending && (
        <p className="py-10 text-center text-[var(--dim)]">{t("exp.loading")}</p>
      )}
      {list.data && rows.length === 0 && (
        <p className="mt-3 text-sm text-[var(--dim)]">{t("exp.empty")}</p>
      )}
      {rows.length > 0 && (
        <p className="mt-3 text-sm text-[var(--dim)]">
          {t("exp.total")}{" "}
          <span className="font-extrabold tabular-nums text-[var(--text)]">
            {ks(filteredTotal)}
          </span>{" "}
          · {num(rows.length)} {lang === "en" ? "items" : "ခု"}
        </p>
      )}

      {rows.length > 0 && (
        <>
          <ExportButtons
            data={{
              label: "Expenses",
              filename: "expenses",
              headers: ["Date", "Category", "Payment Method", "Amount", "Note"],
              rows: rows.map((e) => [
                fmtDate(e.date),
                catLabel(e.category),
                paymentLabel(e.method),
                e.amount,
                e.note,
              ]),
            }}
          />
          <DataTable ariaLabel={t("exp.title")} minWidth={760}>
            <thead>
              <tr>
                <Th>Action</Th>
                <Th>{t("exp.date")}</Th>
                <Th>{t("exp.category")}</Th>
                <Th>{t("exp.method")}</Th>
                <Th numeric>{t("exp.amount")}</Th>
                <Th>{t("exp.note")}</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const editable = canManage && !e.isAuto;
                return (
                  <tr key={e.id}>
                    <Td>
                      <ActionsMenu
                        ariaLabel={`${catLabel(e.category)} Actions`}
                        items={[
                          {
                            label: t("exp.view"),
                            ariaLabel: `${catLabel(e.category)} — ${t("exp.view")}`,
                            onClick: () => setDetail(e),
                          },
                          editable && {
                            label: `✎ ${t("exp.editRow")}`,
                            ariaLabel: `${catLabel(e.category)} — ${t("common.edit")}`,
                            accent: true,
                            onClick: () => openEdit(e),
                          },
                        ]}
                      />
                    </Td>
                    <Td className="whitespace-nowrap tabular-nums">{fmtDate(e.date)}</Td>
                    <Td className="min-w-40">
                      <span className="flex items-center gap-2">
                        {e.imageUrl && (
                          <img
                            src={e.imageUrl}
                            alt={t("exp.photoAlt")}
                            className="h-9 w-9 shrink-0 rounded-md border border-[var(--border)] object-cover"
                          />
                        )}
                        <span className="font-bold">
                          {catLabel(e.category)}
                          {(e.recurring || e.isRepeatInstance) && (
                            <span className="ml-1.5 rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--accent)]">
                              {t("exp.repeatBadge")}
                            </span>
                          )}
                          {e.isAuto && (
                            <span className="ml-1.5 rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--dim)]">
                              {t("exp.autoBadge")}
                            </span>
                          )}
                        </span>
                      </span>
                    </Td>
                    <Td className="whitespace-nowrap">
                      {paymentLabel(e.method)}
                    </Td>
                    <Td numeric className="font-bold">{ks(e.amount)}</Td>
                    <Td className="min-w-40 text-[13px] text-[var(--dim)]">{e.note || "—"}</Td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        </>
      )}

      {showForm && (
        <ExpenseForm
          row={editing}
          categories={categories}
          onClose={() => setShowForm(false)}
          onSaved={() => {
            setShowForm(false);
            queryClient.invalidateQueries();
          }}
        />
      )}
      {detail && (
        <ExpenseDetail
          row={detail}
          canManage={canManage}
          onClose={() => setDetail(null)}
          onEdit={() => openEdit(detail)}
          onDeleted={() => {
            setDetail(null);
            queryClient.invalidateQueries();
          }}
        />
      )}
    </div>
  );
}

function ExpenseForm({
  row,
  categories,
  onClose,
  onSaved,
}: {
  row: ExpenseRow | null;
  categories: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const { visiblePaymentMethods, paymentLabel } = useLocations();
  const [date, setDate] = useState(row ? row.date : todayStr());
  const [category, setCategory] = useState(
    row ? catLabel(row.category) : (categories[0] ?? "Other"),
  );
  const [newCategory, setNewCategory] = useState("");
  const [amount, setAmount] = useState(row ? String(row.amount) : "");
  const [method, setMethod] = useState<string>(row?.method ?? visiblePaymentMethods[0]?.code ?? "cash");
  const [note, setNote] = useState(row?.note ?? "");
  const [repeat, setRepeat] = useState(row?.recurring ?? false);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<PickedImage | null>(null);
  const [imageCleared, setImageCleared] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (picked) URL.revokeObjectURL(picked.previewUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isNewCategory = category === "__new__";
  const finalCategory = isNewCategory ? newCategory.trim() : category;
  // A generated monthly instance can be edited, but the repeat toggle
  // belongs to its template — hide it there.
  const showRepeat = !row?.isRepeatInstance;
  const shownImageUrl = picked
    ? picked.previewUrl
    : imageCleared
      ? null
      : (row?.imageUrl ?? null);

  async function onPickFile(file: File | undefined) {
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
      if (picked) URL.revokeObjectURL(picked.previewUrl);
      setPicked({ dataBase64, mimeType, previewUrl: URL.createObjectURL(file) });
      setImageCleared(false);
      setError("");
    } catch {
      setError(t("exp.photoErrRead"));
    }
  }

  function removeImage() {
    if (picked) URL.revokeObjectURL(picked.previewUrl);
    setPicked(null);
    setImageCleared(true);
  }

  const save = useMutation({
    mutationFn: async () => {
      const payload = {
        date,
        category: finalCategory,
        amount: Number(amount),
        method,
        note: note.trim(),
        repeatMonthly: showRepeat ? repeat : false,
        viewerAuth,
      };
      let expenseId: number;
      if (row) {
        await api.updateExpense({ expenseId: row.id, ...payload });
        expenseId = row.id;
      } else {
        const created = await api.createExpense(payload);
        expenseId = created.expenseId;
      }
      // Photo goes up right after the expense exists (new expenses
      // need their id first). A cleared photo on an existing expense
      // is removed the same way.
      if (picked && expenseId) {
        await api.setExpenseImage({
          expenseId,
          image: { dataBase64: picked.dataBase64, mimeType: picked.mimeType },
          viewerAuth,
        });
      } else if (imageCleared && row) {
        await api.setExpenseImage({ expenseId: row.id, viewerAuth });
      }
      return { ok: true as const };
    },
    onSuccess: onSaved,
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  function submit() {
    if (!finalCategory) return setError(t("exp.errCategory"));
    if (!amount || Number(amount) < 1) return setError(t("exp.errAmount"));
    setError("");
    save.mutate();
  }

  function openDatePicker() {
    const el = dateRef.current;
    if (!el) return;
    try {
      el.showPicker?.();
    } catch {
      el.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col sm:max-w-xl overflow-hidden rounded-2xl bg-[var(--surface)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <h2 className="text-base font-extrabold text-[var(--text)]">
            {row ? t("exp.editTitle") : t("exp.addTitle")}
          </h2>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="exp-date-display" className={labelCls}>
                {t("exp.date")}
              </label>
              {/* The visible value follows the POS date rule
                  (DD-MM-YYYY, e.g. 02-12-2026); the native date input
                  underneath — which would render "Dec 2, 2026" in the
                  browser's own format — only supplies the picker. */}
              <div className="relative mt-0.5">
                <input
                  id="exp-date-display"
                  type="text"
                  readOnly
                  value={fmtDate(date)}
                  aria-label={t("exp.date")}
                  className={`${inputCls} pointer-events-none tabular-nums`}
                />
                <input
                  {...FIELDS.createExpense.date}
                  ref={dateRef}
                  type="date"
                  value={date}
                  onChange={(e) => {
                    if (e.target.value) setDate(e.target.value);
                  }}
                  onClick={openDatePicker}
                  aria-label={t("exp.date")}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                />
              </div>
            </div>
            <div>
              <label htmlFor="exp-category" className={labelCls}>
                {t("exp.category")}
              </label>
              <select
                id="exp-category"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                aria-label={t("exp.category")}
                className={`mt-0.5 ${inputCls}`}
              >
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
                {row && !categories.includes(catLabel(row.category)) && (
                  <option value={catLabel(row.category)}>{catLabel(row.category)}</option>
                )}
                <option value="__new__">{t("exp.newCategory")}</option>
              </select>
              {isNewCategory && (
                <input
                  {...FIELDS.createExpense.category}
                  type="text"
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value)}
                  placeholder={t("exp.newCategoryName")}
                  aria-label={t("exp.newCategoryName")}
                  className={`mt-1.5 ${inputCls}`}
                />
              )}
            </div>
            <div>
              <label htmlFor="exp-amount" className={labelCls}>
                {t("exp.amount")}
              </label>
              <input
                {...FIELDS.createExpense.amount}
                id="exp-amount"
                type="number"
                inputMode="numeric"
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, ""))}
                placeholder="0"
                className={`mt-0.5 ${inputCls}`}
              />
            </div>
            <div>
              <label htmlFor="exp-method" className={labelCls}>
                {t("exp.method")}
              </label>
              <select
                id="exp-method"
                value={method}
                onChange={(e) => setMethod(e.target.value)}
                aria-label={t("exp.method")}
                className={`mt-0.5 ${inputCls}`}
              >
                {(visiblePaymentMethods.some((m) => m.code === method)
                  ? visiblePaymentMethods
                  : [
                      ...visiblePaymentMethods,
                      { code: method, label: paymentLabel(method), hidden: true },
                    ]
                ).map((m) => (
                  <option key={m.code} value={m.code}>
                    {m.label}
                    {m.hidden ? " (ဖျောက်ထားတယ်)" : ""}
                  </option>
                ))}
              </select>
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="exp-note" className={labelCls}>
                {t("exp.note")}
              </label>
              <input
                {...FIELDS.createExpense.note}
                id="exp-note"
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className={`mt-0.5 ${inputCls}`}
              />
            </div>

            {/* Voucher / receipt photo — camera or gallery. */}
            <div className="sm:col-span-2">
              <span className={labelCls}>{t("exp.photo")}</span>
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png"
                className="hidden"
                aria-label={t("exp.photo")}
                onChange={(e) => {
                  void onPickFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              {shownImageUrl ? (
                <div className="mt-1.5">
                  <img
                    src={shownImageUrl}
                    alt={t("exp.photoAlt")}
                    className="max-h-56 w-full rounded-xl border border-[var(--border)] object-contain"
                  />
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      onClick={() => fileRef.current?.click()}
                      className="rounded-md bg-[var(--surface-alt)] px-3.5 py-2 text-sm font-bold text-[var(--text)]"
                    >
                      {t("exp.photoChange")}
                    </button>
                    <button
                      type="button"
                      onClick={removeImage}
                      className="rounded-md px-3.5 py-2 text-sm font-bold text-[var(--danger)]"
                    >
                      {t("exp.photoRemove")}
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
                  <span className="text-sm font-semibold">{t("exp.photoAdd")}</span>
                  <span className="text-xs">{t("exp.photoHint")}</span>
                </button>
              )}
            </div>

            {showRepeat && (
              <label className="flex items-center gap-2.5 sm:col-span-2 rounded-lg bg-[var(--surface-alt)] px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={repeat}
                  onChange={(e) => setRepeat(e.target.checked)}
                  className="h-5 w-5 shrink-0"
                />
                <span className="text-sm font-semibold text-[var(--text)]">
                  {t("exp.repeat")}
                </span>
              </label>
            )}
          </div>

          {error && (
            <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
              {error}
            </p>
          )}
        </div>

        <div className="flex shrink-0 gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-xl bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)]"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={save.isPending}
            className="flex-1 rounded-xl bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {save.isPending ? t("common.saving") : t("common.save")}
          </button>
        </div>
      </div>
    </div>
  );
}

function ExpenseDetail({
  row,
  canManage,
  onClose,
  onEdit,
  onDeleted,
}: {
  row: ExpenseRow;
  canManage: boolean;
  onClose: () => void;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const { viewerAuth } = useAuth();
  const { t } = useLang();
  const { paymentLabel } = useLocations();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState("");
  const del = useMutation({
    mutationFn: async () =>
      await api.deleteExpense({ expenseId: row.id, viewerAuth }),
    onSuccess: onDeleted,
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });
  const editable = canManage && !row.isAuto;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
      <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--surface)] sm:max-h-[92vh]">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <h2 className="text-base font-extrabold text-[var(--text)]">{t("exp.view")}</h2>
          <dl className="mt-3 space-y-1.5 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--dim)]">{t("exp.date")}</dt>
              <dd className="font-semibold tabular-nums text-[var(--text)]">{fmtDate(row.date)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--dim)]">{t("exp.category")}</dt>
              <dd className="font-semibold text-[var(--text)]">
                {catLabel(row.category)}
                {row.recurring && ` · ${t("exp.repeatBadge")}`}
                {row.isAuto && ` · ${t("exp.autoBadge")}`}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--dim)]">{t("exp.amount")}</dt>
              <dd className="font-extrabold tabular-nums text-[var(--text)]">{ks(row.amount)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--dim)]">{t("exp.method")}</dt>
              <dd className="font-semibold text-[var(--text)]">
                {paymentLabel(row.method)}
              </dd>
            </div>
            {row.note && (
              <div className="flex justify-between gap-3">
                <dt className="text-[var(--dim)]">{t("exp.note")}</dt>
                <dd className="text-right font-semibold text-[var(--text)]">{row.note}</dd>
              </div>
            )}
          </dl>

          {row.imageUrl && (
            <div className="mt-3">
              <p className={labelCls}>{t("exp.photo")}</p>
              <img
                src={row.imageUrl}
                alt={t("exp.photoAlt")}
                className="mt-1.5 max-h-[50vh] w-full rounded-xl border border-[var(--border)] bg-[var(--surface-alt)] object-contain"
              />
            </div>
          )}

          {error && (
            <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
              {error}
            </p>
          )}

          {editable && confirmDelete && (
            <p className="mt-3 text-sm font-semibold text-[var(--danger)]">
              {t("exp.deleteConfirm")}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-xl bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)]"
          >
            {t("common.close")}
          </button>
          {editable && !confirmDelete && (
            <>
              <button
                type="button"
                onClick={onEdit}
                className="flex-1 rounded-xl bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)]"
              >
                {t("common.edit")}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="flex-1 rounded-xl bg-[var(--danger-bg)] py-2.5 font-bold text-[var(--danger)]"
              >
                {t("common.delete")}
              </button>
            </>
          )}
          {editable && confirmDelete && (
            <>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="flex-1 rounded-xl bg-[var(--surface-alt)] py-2.5 font-bold text-[var(--text)]"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                onClick={() => del.mutate()}
                disabled={del.isPending}
                className="flex-1 rounded-xl bg-[var(--danger)] py-2.5 font-bold text-white disabled:opacity-50"
              >
                {t("common.delete")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
