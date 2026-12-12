// HRM Leave screen (Pyae, 2026-12-12 — approved preview v2):
// balance cards with progress bars (blue Annual / pink Medical),
// segmented Annual|Medical and full-day|half-day controls, medical
// clinic-paper panel, pending-approval cards (avatar initial, chip,
// green Approve / outline Reject), own history, the Admin/Manager
// Leave Summary with year selector + Excel/CSV export, and the
// on-behalf form (Admin/Manager picks a permanent staff member, sees
// their balance, submits for them — same form/rules, stays Pending,
// "… တင်ပေးထား" stamp shown wherever the request appears).
// All figures come from getLeaveHome; every write re-checks its
// permission + HRM password token server-side.
import { Fragment, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();
import { api, type ApiResponse } from "./api";
import { useAuth } from "./auth";
import { useLang } from "./i18n";
import { fmtDate, ks, num, todayStr } from "./lib";
import { DataTable, ExportButtons } from "./DataTable";

type LeaveHome = ApiResponse<typeof api, "getLeaveHome">;
type LeaveReq = LeaveHome["myRequests"][number];
type Balance = LeaveHome["annual"];
type OnBehalfStaff = LeaveHome["onBehalfStaff"][number];

const inputCls =
  "w-full min-w-0 max-w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";
const cardCls =
  "rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 shadow-[0_1px_3px_rgba(0,0,0,0.05)]";

function useL() {
  const { lang } = useLang();
  return (my: string, en: string) => (lang === "en" ? en : my);
}

function daysLabel(L: (my: string, en: string) => string, d: number): string {
  return `${num(d)} ${L("ရက်", d === 1 ? "day" : "days")}`;
}

function BalanceCard({
  title,
  icon,
  color,
  softBg,
  balance,
}: {
  title: string;
  icon: string;
  color: string;
  softBg: string;
  balance: Balance;
}) {
  const L = useL();
  const pct = Math.min(
    100,
    Math.max(0, (balance.remaining / balance.entitlement) * 100),
  );
  return (
    <section className={cardCls} aria-label={title}>
      <div className="flex items-center gap-2.5">
        <span
          aria-hidden="true"
          className="flex h-10 w-10 items-center justify-center rounded-full text-lg"
          style={{ background: softBg }}
        >
          {icon}
        </span>
        <div className="min-w-0">
          <h3 className="truncate text-sm font-extrabold text-[var(--text)]">{title}</h3>
          <p className="text-xs text-[var(--dim)]">
            {L(
              `တစ်နှစ် ${num(balance.entitlement)} ရက် · တစ်လ 0.5 + December 1 ရက်`,
              `${num(balance.entitlement)} days/yr · 0.5/mo + 1 in December`,
            )}
          </p>
        </div>
        <p className="ml-auto text-right">
          <span className="text-2xl font-extrabold tabular-nums" style={{ color }}>
            {num(balance.remaining)}
          </span>
          <span className="block text-[11px] font-semibold text-[var(--dim)]">
            {L("လက်ကျန် ရက်", "days left")}
          </span>
        </p>
      </div>
      <div
        className="mt-3 h-2.5 overflow-hidden rounded-full bg-[var(--surface-alt)]"
        role="progressbar"
        aria-valuenow={balance.remaining}
        aria-valuemin={0}
        aria-valuemax={balance.entitlement}
        aria-label={title}
      >
        <div
          className="h-full rounded-full transition-[width]"
          style={{ width: `${pct}%`, background: color }}
        />
      </div>
      <p className="mt-2 flex flex-wrap gap-x-3 text-xs tabular-nums text-[var(--dim)]">
        <span>
          {L("စုပြီး", "Accrued")} <b className="text-[var(--text)]">{num(balance.accrued)}</b>
        </span>
        <span>
          {L("သုံးပြီး", "Used")} <b className="text-[var(--text)]">{num(balance.usedPaid)}</b>
        </span>
        {balance.unpaidExcess > 0 && (
          <span className="font-semibold text-[var(--danger)]">
            Unpaid {num(balance.unpaidExcess)} {L("ရက်", "days")}
          </span>
        )}
      </p>
    </section>
  );
}

/** Compact balance panel inside the on-behalf form (the selected
 * staff member's balance before submitting) — same figures/colors as
 * BalanceCard, without nesting a card inside the form card. */
function BalanceMini({
  title,
  color,
  balance,
}: {
  title: string;
  color: string;
  balance: Balance;
}) {
  const L = useL();
  const pct = Math.min(
    100,
    Math.max(0, (balance.remaining / balance.entitlement) * 100),
  );
  return (
    <div className="rounded-xl bg-[var(--surface-alt)] p-3">
      <p className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-extrabold text-[var(--text)]">{title}</span>
        <span className="text-sm tabular-nums text-[var(--dim)]">
          <b className="text-lg font-extrabold" style={{ color }}>
            {num(balance.remaining)}
          </b>{" "}
          {L("လက်ကျန် ရက်", "days left")}
        </span>
      </p>
      <div
        className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--surface)]"
        role="progressbar"
        aria-valuenow={balance.remaining}
        aria-valuemin={0}
        aria-valuemax={balance.entitlement}
        aria-label={title}
      >
        <div
          className="h-full rounded-full transition-[width]"
          style={{ width: `${pct}%`, background: color }}
        />
      </div>
      <p className="mt-1.5 flex flex-wrap gap-x-3 text-xs tabular-nums text-[var(--dim)]">
        <span>
          {L("စုပြီး", "Accrued")} <b className="text-[var(--text)]">{num(balance.accrued)}</b>
        </span>
        <span>
          {L("သုံးပြီး", "Used")} <b className="text-[var(--text)]">{num(balance.usedPaid)}</b>
        </span>
        {balance.unpaidExcess > 0 && (
          <span className="font-semibold text-[var(--danger)]">
            Unpaid {num(balance.unpaidExcess)} {L("ရက်", "days")}
          </span>
        )}
      </p>
    </div>
  );
}

function Segmented<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  ariaLabel: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="grid grid-flow-col auto-cols-fr gap-1 rounded-xl bg-[var(--surface-alt)] p-1"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`rounded-lg px-3 py-2 text-sm font-bold transition-colors ${
            value === o.value
              ? "bg-[var(--surface)] text-[var(--text)] shadow-[0_1px_3px_rgba(0,0,0,0.12)]"
              : "text-[var(--dim)]"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function StatusChip({ status }: { status: LeaveReq["status"] }) {
  const L = useL();
  const map = {
    pending: ["bg-[var(--warn-bg)] text-[var(--warn)]", L("စောင့်နေတယ် (Pending)", "Pending")],
    approved: ["bg-[var(--ok-bg)] text-[var(--ok)]", L("Approve ပြီး", "Approved")],
    rejected: ["bg-[var(--danger-bg)] text-[var(--danger)]", L("Reject လုပ်ထား", "Rejected")],
    cancelled: ["bg-[var(--surface-alt)] text-[var(--dim)]", L("Cancel လုပ်ထား", "Cancelled")],
  } as const;
  const [cls, label] = map[status];
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${cls}`}>{label}</span>
  );
}

function RequestMeta({ r }: { r: LeaveReq }) {
  const L = useL();
  return (
    <div className="text-sm">
      <p className="flex flex-wrap items-center gap-1.5">
        <span
          className={`rounded-full px-2 py-0.5 text-xs font-extrabold ${
            r.type === "annual"
              ? "bg-[#e3ecfd] text-[#2563eb]"
              : "bg-[var(--danger-bg)] text-[var(--accent)]"
          }`}
        >
          {r.type === "annual" ? "Annual Leave" : "Medical Leave"}
        </span>
        <span className="rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-bold text-[var(--text)]">
          {r.isHalfDay ? L("နေ့ဝက် 0.5 ရက်", "Half day 0.5") : daysLabel(L, r.days)}
        </span>
        <StatusChip status={r.status} />
      </p>
      <p className="mt-1.5 tabular-nums text-[var(--text)]">
        📅 {fmtDate(r.startDate)}
        {r.endDate !== r.startDate && <> → {fmtDate(r.endDate)}</>}
      </p>
      <p className="mt-0.5 text-[var(--dim)]">{r.reason}</p>
      {r.submittedBy && (
        <p className="mt-1">
          <span className="rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-bold text-[var(--text)]">
            👤 {L(`${r.submittedBy} တင်ပေးထား`, `Submitted by ${r.submittedBy}`)}
          </span>
        </p>
      )}
      <p className="mt-1 text-xs tabular-nums text-[var(--dim)]">
        {L("လစာနဲ့ ခွင့်", "Paid")}{" "}
        <b className="text-[var(--ok)]">{daysLabel(L, r.paidDays)}</b>
        {r.unpaidDays > 0 && (
          <>
            {" · "}
            <span className="font-bold text-[var(--danger)]">
              Unpaid Leave {daysLabel(L, r.unpaidDays)}
            </span>{" "}
            {L("(balance ကျော်လို့ လစာထဲက နှုတ်မယ်)", "(beyond balance — deducted from salary)")}
          </>
        )}
      </p>
      {r.type === "medical" && (
        <p className="mt-1 text-xs tabular-nums text-[var(--dim)]">
          {L("ဆေးခန်းဖိုး", "Clinic fee")} {ks(r.clinicFee)}
          {r.reimbursement === "eligible" && (
            <span className="font-bold text-[var(--ok)]">
              {" · "}
              {L(`ပြန်ပေးမယ် ${ks(r.reimbursementAmount)}`, `Reimbursed ${ks(r.reimbursementAmount)}`)}
            </span>
          )}
          {r.reimbursement === "month_used" && (
            <span className="font-bold text-[var(--warn)]">
              {" · "}
              {L(
                "ဒီလ ဆေးခန်းဖိုး ပြန်ပေးတာ တစ်ခါ ရပြီးသားမို့ ဒီတစ်ခါ မရပါ",
                "This month's one clinic reimbursement is already used",
              )}
            </span>
          )}
          {r.attachment && (
            <>
              {" · "}
              <a
                href={r.attachment.url}
                target="_blank"
                rel="noreferrer"
                className="font-bold text-[var(--accent)] underline underline-offset-2"
              >
                📎 {L("ဆေးခန်းစာရွက် ကြည့်", "View clinic paper")}
              </a>
            </>
          )}
        </p>
      )}
      {r.decidedBy && (
        <p className="mt-1 text-xs text-[var(--dim)]">
          {r.status === "approved" ? "✅" : "✕"} {r.decidedBy}
          {r.rejectReason && <> — {r.rejectReason}</>}
        </p>
      )}
    </div>
  );
}

/** The leave request form (preview v2) — own request, or on-behalf
 * when `staffOptions` is given (Admin/Manager picks a permanent staff
 * member, sees their balance, submits with the same rules; the
 * request stays Pending and stamps the submitter server-side). */
function LeaveRequestForm({
  hrmToken,
  idPrefix,
  year,
  staffOptions,
  onNotice,
  onError,
  onSubmitted,
}: {
  hrmToken: string;
  idPrefix: string;
  year: number;
  staffOptions?: OnBehalfStaff[];
  onNotice: (msg: string) => void;
  onError: (e: unknown) => void;
  onSubmitted: () => void;
}) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const [staffId, setStaffId] = useState<number | null>(null);
  const selectedStaff = staffOptions?.find((s) => s.userId === staffId);
  // On-behalf form (Pyae, 2026-12-12): until a staff member is
  // picked — including when no permanent staff exist yet — the rest
  // of the form is dimmed + disabled so it clearly cannot be used.
  // The own-request form (no staffOptions) is never locked.
  const locked = staffOptions !== undefined && !selectedStaff;
  const [type, setType] = useState<"annual" | "medical">("annual");
  const [half, setHalf] = useState<"full" | "half">("full");
  const [startDate, setStartDate] = useState(todayStr());
  const [endDate, setEndDate] = useState(todayStr());
  const [reason, setReason] = useState("");
  const [clinicFee, setClinicFee] = useState("");
  const [attachment, setAttachment] = useState<{
    dataBase64: string;
    mimeType: string;
    name: string;
  } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const submit = useMutation({
    mutationFn: async () =>
      await api.requestLeave({
        forUserId: staffId ?? undefined,
        type,
        startDate,
        endDate: half === "half" ? startDate : endDate,
        isHalfDay: half === "half",
        reason: reason.trim(),
        clinicFee: type === "medical" ? Number(clinicFee) || 0 : 0,
        attachment: type === "medical" ? (attachment ?? undefined) : undefined,
        hrmToken,
        viewerAuth,
      }),
    onSuccess: (r) => {
      setReason("");
      setClinicFee("");
      setAttachment(null);
      const split = L(
        `လစာနဲ့ ${num(r.request.paidDays)} ရက်${r.request.unpaidDays > 0 ? ` · Unpaid ${num(r.request.unpaidDays)} ရက်` : ""}`,
        `Paid ${num(r.request.paidDays)} days${r.request.unpaidDays > 0 ? ` · Unpaid ${num(r.request.unpaidDays)} days` : ""}`,
      );
      onNotice(
        staffOptions
          ? L(
              `${selectedStaff?.userName ?? ""} ကိုယ်စား Leave တင်ပြီးပါပြီ — Pending ဖြစ်နေပါတယ်, Manager/Admin approve စောင့်ပါ။ ${split}`,
              `Leave submitted for ${selectedStaff?.userName ?? ""} — Pending, waiting for Manager/Admin approval. ${split}`,
            )
          : L(
              `Leave တင်ပြီးပါပြီ — Manager/Admin approve စောင့်ပါ။ ${split}`,
              `Leave requested — waiting for Manager/Admin approval. ${split}`,
            ),
      );
      onSubmitted();
    },
    onError,
  });

  return (
    <section
      className={cardCls}
      aria-label={
        staffOptions
          ? L("ဝန်ထမ်းကိုယ်စား Leave တင်ရန်", "Submit leave on behalf of staff")
          : L("Leave တင်ရန်", "Request leave")
      }
    >
      <h3 className="text-sm font-extrabold text-[var(--text)]">
        {staffOptions
          ? L("👥 ဝန်ထမ်းကိုယ်စား Leave တင်မယ်", "👥 Submit leave on behalf of staff")
          : L("Leave တင်မယ်", "Request leave")}
      </h3>
      {staffOptions && (
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {L(
            "ဝန်ထမ်းက ဖုန်းဆက်ပြီး ခွင့်တောင်းရင် ဒီကနေ ကိုယ်စား တင်ပေးနိုင်ပါတယ် — Pending ဖြစ်နေပြီး Manager/Admin approve လုပ်မှ အတည်ဖြစ်ပါမယ်။",
            "When a staff member phones in a leave request, submit it for them here — it stays Pending until a Manager/Admin approves.",
          )}
        </p>
      )}
      <div className="mt-3 space-y-3">
        {staffOptions &&
          (staffOptions.length === 0 ? (
            <p className="rounded-xl bg-[var(--surface-alt)] px-3 py-2.5 text-sm font-semibold text-[var(--dim)]">
              {L(
                "Permanent ဝန်ထမ်း မရှိသေးပါ — Salary Setup မှာ Permanent သတ်မှတ်ပါ",
                "No permanent staff yet — set them in Salary Setup",
              )}
            </p>
          ) : (
            <>
              <div>
                <label className={labelCls} htmlFor={`${idPrefix}-staff`}>
                  {L("ဝန်ထမ်း (Permanent)", "Staff member (Permanent)")}
                </label>
                <select
                  id={`${idPrefix}-staff`}
                  value={staffId ?? ""}
                  onChange={(e) =>
                    setStaffId(e.target.value ? Number(e.target.value) : null)
                  }
                  aria-label={L("Leave တင်ပေးမယ့် ဝန်ထမ်း ရွေးရန်", "Choose staff member")}
                  className={`${inputCls} mt-1 font-semibold`}
                >
                  <option value="">
                    {L("— ဝန်ထမ်း ရွေးပါ —", "— Choose a staff member —")}
                  </option>
                  {staffOptions.map((s) => (
                    <option key={s.userId} value={s.userId}>
                      {s.userName}
                    </option>
                  ))}
                </select>
              </div>
              {selectedStaff && (
                <div>
                  <p className="text-xs font-bold text-[var(--dim)]">
                    {L(
                      `${selectedStaff.userName} ရဲ့ Leave လက်ကျန် (${year})`,
                      `${selectedStaff.userName}'s leave balance (${year})`,
                    )}
                  </p>
                  <div className="mt-1.5 grid gap-2.5 sm:grid-cols-2">
                    <BalanceMini
                      title="🌴 Annual Leave"
                      color="#2563eb"
                      balance={selectedStaff.annual}
                    />
                    <BalanceMini
                      title="🏥 Medical Leave"
                      color="var(--accent)"
                      balance={selectedStaff.medical}
                    />
                  </div>
                </div>
              )}
            </>
          ))}
        {locked && staffOptions && staffOptions.length > 0 && (
          <p className="text-xs font-semibold text-[var(--warn)]">
            {L(
              "ဝန်ထမ်း အရင်ရွေးပြီးမှ အောက်က form ကို ဖြည့်နိုင်ပါမယ်။",
              "Choose a staff member first — then the form below unlocks.",
            )}
          </p>
        )}
        {/* Dimmed + disabled until a staff member is selected
            (on-behalf form only; fieldset disabled covers the
            segmented buttons, inputs and submit in one go). */}
        <fieldset
          disabled={locked}
          className={`m-0 min-w-0 space-y-3 border-0 p-0 ${
            locked ? "pointer-events-none opacity-50" : ""
          }`}
        >
        <Segmented
          ariaLabel={L("Leave အမျိုးအစား", "Leave type")}
          value={type}
          onChange={setType}
          options={[
            { value: "annual", label: "🌴 Annual" },
            { value: "medical", label: "🏥 Medical" },
          ]}
        />
        <Segmented
          ariaLabel={L("တစ်ရက်လုံး / နေ့ဝက်", "Full day / half day")}
          value={half}
          onChange={setHalf}
          options={[
            { value: "full", label: L("တစ်ရက်လုံး", "Full day") },
            { value: "half", label: L("နေ့ဝက် 0.5", "Half day 0.5") },
          ]}
        />
        {/* minmax(0,1fr) + min-w-0: iOS date inputs have a wide
            intrinsic width — without this the To field overflows
            the card's right edge on phone (Pyae's screenshot). */}
        <div
          className={`grid gap-2.5 ${
            half === "full"
              ? "grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
              : "grid-cols-[minmax(0,1fr)]"
          }`}
        >
          <div className="min-w-0">
            <label className={labelCls} htmlFor={`${idPrefix}-start`}>
              {half === "half" ? L("ရက်စွဲ", "Date") : L("စရက်", "From")}
            </label>
            <input
              id={`${idPrefix}-start`}
              type="date"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value);
                if (endDate < e.target.value) setEndDate(e.target.value);
              }}
              aria-label={L("Leave စရက်", "Leave start date")}
              className={`${inputCls} mt-1`}
            />
          </div>
          {half === "full" && (
            <div className="min-w-0">
              <label className={labelCls} htmlFor={`${idPrefix}-end`}>
                {L("ပြီးဆုံးရက်", "To")}
              </label>
              <input
                id={`${idPrefix}-end`}
                type="date"
                value={endDate}
                min={startDate}
                onChange={(e) => setEndDate(e.target.value)}
                aria-label={L("Leave ပြီးဆုံးရက်", "Leave end date")}
                className={`${inputCls} mt-1`}
              />
            </div>
          )}
        </div>
        <div>
          <label className={labelCls} htmlFor={`${idPrefix}-reason`}>
            {L("အကြောင်းရင်း", "Reason")}
          </label>
          <input
            {...FIELDS.requestLeave.reason}
            id={`${idPrefix}-reason`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={L("ဥပမာ — အိမ်ကိစ္စ / ဖျားနာ", "e.g. family matter / sick")}
            aria-label={L("Leave အကြောင်းရင်း", "Leave reason")}
            className={`${inputCls} mt-1`}
          />
        </div>
        {type === "medical" && (
          <div className="rounded-xl bg-[var(--danger-bg)] p-3">
            <p className="text-sm font-bold text-[var(--text)]">
              🏥 {L("ဆေးခန်းစာရွက် ပုံ attach လုပ်ရပါမယ်", "Clinic paper photo required")}
            </p>
            <p className="mt-0.5 text-xs text-[var(--dim)]">
              {L(
                "ဆေးခန်းဖိုး အများဆုံး 10,000 Ks ပြန်ပေးပါတယ် — တစ်လ တစ်ခါပဲ။",
                "Clinic fee reimbursed up to 10,000 Ks — once per month.",
              )}
            </p>
            <div className="mt-2.5 grid grid-cols-[minmax(0,1fr)] gap-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <div className="min-w-0">
                <label className={labelCls} htmlFor={`${idPrefix}-clinic-fee`}>
                  {L("ဆေးခန်းဖိုး (Ks)", "Clinic fee (Ks)")}
                </label>
                <input
                  {...FIELDS.requestLeave.clinicFee}
                  id={`${idPrefix}-clinic-fee`}
                  inputMode="numeric"
                  value={clinicFee}
                  onChange={(e) => setClinicFee(e.target.value.replace(/[^0-9]/g, ""))}
                  placeholder="0"
                  aria-label={L("ဆေးခန်းဖိုး Ks", "Clinic fee Ks")}
                  className={`${inputCls} mt-1 tabular-nums`}
                />
              </div>
              <div className="min-w-0">
                <span className={labelCls}>{L("ဆေးခန်းစာရွက် ပုံ", "Clinic paper photo")}</span>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  className="hidden"
                  aria-label={L("ဆေးခန်းစာရွက် ပုံ ရွေးရန်", "Choose clinic paper photo")}
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (!f) return;
                    try {
                      const { dataBase64, mimeType } = await fileToBase64(f);
                      setAttachment({ dataBase64, mimeType, name: f.name });
                    } catch {
                      onError(L("ပုံ ဖတ်လို့ မရပါ — ပြန်ရွေးပါ", "Could not read the photo — pick again"));
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  className="mt-1 w-full rounded-xl border border-dashed border-[var(--accent)] bg-[var(--surface)] px-3 py-2.5 text-sm font-bold text-[var(--accent)]"
                >
                  {attachment
                    ? `📎 ${attachment.name}`
                    : `📷 ${L("ပုံ attach လုပ်မယ်", "Attach photo")}`}
                </button>
              </div>
            </div>
          </div>
        )}
        <button
          type="button"
          disabled={submit.isPending}
          onClick={() => {
            if (staffOptions && !selectedStaff) {
              onError(
                L(
                  "Leave တင်ပေးမယ့် ဝန်ထမ်း အရင် ရွေးပါ",
                  "Choose the staff member first",
                ),
              );
              return;
            }
            if (!reason.trim()) {
              onError(L("အကြောင်းရင်း ရေးရပါမယ်", "Write a reason"));
              return;
            }
            if (type === "medical" && !attachment) {
              onError(
                L(
                  "Medical Leave ဆို ဆေးခန်းစာရွက် ပုံ attach လုပ်ရပါမယ်",
                  "Medical leave needs the clinic paper photo attached",
                ),
              );
              return;
            }
            submit.mutate();
          }}
          className="w-full rounded-xl bg-[var(--accent)] px-4 py-3 text-sm font-extrabold text-[var(--accent-ink)] disabled:opacity-50"
        >
          {submit.isPending
            ? L("တင်နေပါတယ်…", "Submitting…")
            : staffOptions
              ? L(
                  selectedStaff
                    ? `${selectedStaff.userName} ကိုယ်စား Leave တင်မယ်`
                    : "ဝန်ထမ်းကိုယ်စား Leave တင်မယ်",
                  selectedStaff
                    ? `Submit leave for ${selectedStaff.userName}`
                    : "Submit leave on behalf",
                )
              : L("Leave တင်မယ်", "Submit leave request")}
        </button>
        <p className="text-center text-xs text-[var(--dim)]">
          {L(
            "Balance ထက် ပိုယူရင် ပိုတဲ့ရက်က Unpaid Leave ဖြစ်ပြီး လစာထဲက နှုတ်ပါမယ်။ Leave ယူတဲ့လ Attendance allowance ပျောက်ပါတယ်။",
            "Days beyond your accrued balance become Unpaid Leave (deducted from salary). Attendance allowance is lost in a leave month.",
          )}
        </p>
        </fieldset>
      </div>
    </section>
  );
}

export function LeaveView({ hrmToken }: { hrmToken: string }) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const qc = useQueryClient();
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const home = useQuery({
    queryKey: ["leaveHome", year, viewerAuth?.phone ?? "setup"],
    queryFn: () => api.getLeaveHome({ year, hrmToken, viewerAuth }),
  });
  const data = home.data;
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["leaveHome"] });
    qc.invalidateQueries({ queryKey: ["hrmHome"] });
  };
  const onErr = (e: unknown) => {
    setNotice("");
    setError(
      typeof e === "string" ? e : e instanceof Error ? e.message : "Error",
    );
  };
  const showNotice = (msg: string) => {
    setError("");
    setNotice(msg);
  };


  const cancel = useMutation({
    mutationFn: async (requestId: number) =>
      await api.cancelLeave({ requestId, hrmToken, viewerAuth }),
    onSuccess: () => {
      setError("");
      setNotice(L("Leave cancel လုပ်ပြီးပါပြီ", "Leave cancelled"));
      invalidate();
    },
    onError: onErr,
  });

  // ---- approval ----
  const [rejectingId, setRejectingId] = useState<number | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const decide = useMutation({
    mutationFn: async (v: { requestId: number; approve: boolean }) =>
      await api.decideLeave({
        requestId: v.requestId,
        approve: v.approve,
        rejectReason: v.approve ? "" : rejectReason.trim(),
        hrmToken,
        viewerAuth,
      }),
    onSuccess: (r) => {
      setError("");
      setRejectingId(null);
      setRejectReason("");
      setNotice(
        r.request.status === "approved"
          ? L(
              `Approve ပြီးပါပြီ — ${r.request.userName}${r.payslipPaid ? " · ⚠ အဲ့လ လစာ Paid ဖြစ်နေလို့ Paid ပြန်ဖြုတ်ပြီး payslip ပြန်သိမ်းမှ Leave ပါမယ်" : " · payslip ထဲ auto ဝင်ပါမယ်"}`,
              `Approved — ${r.request.userName}${r.payslipPaid ? " · ⚠ that month's salary is already Paid; unmark and re-save the payslip to include this leave" : " · flows into the payslip automatically"}`,
            )
          : L("Reject လုပ်ပြီးပါပြီ", "Rejected"),
      );
      invalidate();
    },
    onError: onErr,
  });

  // ---- year-end payout (Admin) ----
  const payout = useMutation({
    mutationFn: async (userId: number) =>
      await api.applyAnnualLeavePayout({ userId, year, hrmToken, viewerAuth }),
    onSuccess: (r) => {
      setError("");
      setNotice(
        r.alreadyApplied
          ? L(
              `Annual payout ထည့်ပြီးသားပါ — ကျန် ${num(r.unusedDays)} ရက် · ${ks(r.amount)} (December payslip)`,
              `Annual payout already applied — ${num(r.unusedDays)} unused days · ${ks(r.amount)} (December payslip)`,
            )
          : L(
              `Annual payout ထည့်ပြီးပါပြီ — ကျန် ${num(r.unusedDays)} ရက် · ${ks(r.amount)} December payslip ထဲ ဝင်ပြီ`,
              `Annual payout applied — ${num(r.unusedDays)} unused days · ${ks(r.amount)} on the December payslip`,
            ),
      );
      invalidate();
    },
    onError: onErr,
  });

  const [expandedUser, setExpandedUser] = useState<number | null>(null);

  if (home.isPending)
    return <p className="py-10 text-center text-[var(--dim)]">{L("ဖွင့်နေပါတယ်…", "Loading…")}</p>;
  if (home.isError)
    return (
      <p role="alert" className="mt-4 rounded-xl bg-[var(--danger-bg)] px-4 py-3 text-sm font-semibold text-[var(--danger)]">
        {home.error instanceof Error ? home.error.message : "Error"}
      </p>
    );
  if (!data) return null;

  const yearOptions = [year - 1, year, year + 1].filter(
    (y, i, a) => a.indexOf(y) === i,
  );

  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-extrabold text-[var(--text)]">
          🌴 {L("Leave (ခွင့်)", "Leave")}
        </h2>
        <label className="ml-auto flex items-center gap-1.5 text-sm font-semibold text-[var(--dim)]">
          {L("နှစ်", "Year")}
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            aria-label={L("Leave နှစ် ရွေးရန်", "Leave year")}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 font-bold text-[var(--text)]"
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
      </div>

      {notice && (
        <p className="rounded-xl bg-[var(--ok-bg)] px-4 py-3 text-sm font-semibold text-[var(--ok)]">{notice}</p>
      )}
      {error && (
        <p role="alert" className="rounded-xl bg-[var(--danger-bg)] px-4 py-3 text-sm font-semibold text-[var(--danger)]">
          {error}
        </p>
      )}

      {!data.me.isPermanent ? (
        <section className={cardCls} aria-label={L("Leave", "Leave")}>
          <p className="text-sm font-semibold text-[var(--text)]">
            {L(
              "Permanent ဝန်ထမ်းပဲ Annual Leave 7 ရက် + Medical Leave 7 ရက် ရပါတယ်။",
              "Only permanent staff get Annual Leave 7 days + Medical Leave 7 days.",
            )}
          </p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            {data.canOnBehalf
              ? L(
                  "သင့် account က Permanent မဟုတ်လို့ ကိုယ့် Leave balance မရှိပါ — ဝန်ထမ်းကိုယ်စား တင်ပေးချင်ရင် အောက်က form ကို သုံးပါ။",
                  "Your account is not Permanent, so you have no own leave balance — use the form below to submit leave on behalf of staff.",
                )
              : L(
                  "သင့် account က Permanent မသတ်မှတ်ရသေးပါ — Admin ကို HRM → ဝန်ထမ်း လစာ သတ်မှတ် မှာ Permanent + Leave စရက် သတ်မှတ်ခိုင်းပါ။",
                  "Your account is not marked Permanent yet — ask Admin to set Permanent + leave-start date in HRM → Salary Setup.",
                )}
          </p>
        </section>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <BalanceCard
              title="Annual Leave"
              icon="🌴"
              color="#2563eb"
              softBg="#e3ecfd"
              balance={data.annual}
            />
            <BalanceCard
              title="Medical Leave"
              icon="🏥"
              color="var(--accent)"
              softBg="var(--danger-bg)"
              balance={data.medical}
            />
          </div>

          {data.canRequest && (
            <LeaveRequestForm
              hrmToken={hrmToken}
              idPrefix="leave"
              year={year}
              onNotice={showNotice}
              onError={onErr}
              onSubmitted={invalidate}
            />
          )}

          <section aria-label={L("ကိုယ့် Leave မှတ်တမ်း", "My leave history")}>
            <h3 className="text-sm font-extrabold text-[var(--text)]">
              {L(`ကိုယ့် Leave မှတ်တမ်း (${year})`, `My leave history (${year})`)}
            </h3>
            {data.myRequests.length === 0 ? (
              <p className="mt-2 rounded-xl bg-[var(--surface)] px-4 py-6 text-center text-sm text-[var(--dim)]">
                {L("ဒီနှစ် Leave မတင်ရသေးပါ", "No leave requested this year yet")}
              </p>
            ) : (
              <ul className="mt-2 space-y-2">
                {data.myRequests.map((r) => (
                  <li key={r.id} className={`${cardCls} !p-3.5`}>
                    <RequestMeta r={r} />
                    {r.status === "pending" && (
                      <button
                        type="button"
                        disabled={cancel.isPending}
                        onClick={() => cancel.mutate(r.id)}
                        className="mt-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm font-bold text-[var(--danger)] disabled:opacity-50"
                      >
                        {L("Cancel လုပ်မယ်", "Cancel request")}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      {data.canOnBehalf && (
        <LeaveRequestForm
          hrmToken={hrmToken}
          idPrefix="leave-ob"
          year={year}
          staffOptions={data.onBehalfStaff}
          onNotice={showNotice}
          onError={onErr}
          onSubmitted={invalidate}
        />
      )}

      {data.canApprove && (
        <section aria-label={L("Leave approve စောင့်နေတာတွေ", "Pending leave approvals")}>
          <h3 className="text-sm font-extrabold text-[var(--text)]">
            {L("Approve စောင့်နေတဲ့ Leave", "Pending approvals")}
            {data.pendingApprovals.length > 0 && (
              <span className="ml-2 rounded-full bg-[var(--danger)] px-2 py-0.5 text-xs font-extrabold text-white">
                {num(data.pendingApprovals.length)}
              </span>
            )}
          </h3>
          {data.pendingApprovals.length === 0 ? (
            <p className="mt-2 rounded-xl bg-[var(--surface)] px-4 py-6 text-center text-sm text-[var(--dim)]">
              {L("Approve စောင့်နေတာ မရှိပါ", "Nothing waiting for approval")}
            </p>
          ) : (
            <ul className="mt-2 space-y-2.5">
              {data.pendingApprovals.map((r) => (
                <li key={r.id} className={cardCls}>
                  <div className="flex items-start gap-3">
                    <span
                      aria-hidden="true"
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-lg font-extrabold text-[var(--accent-ink)]"
                    >
                      {r.userName.trim().charAt(0).toUpperCase() || "?"}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="font-extrabold text-[var(--text)]">{r.userName}</p>
                      <RequestMeta r={r} />
                    </div>
                  </div>
                  {rejectingId === r.id ? (
                    <div className="mt-3">
                      <label className={labelCls} htmlFor={`leave-reject-${r.id}`}>
                        {L("Reject အကြောင်းရင်း", "Reject reason")}
                      </label>
                      <input
                        {...FIELDS.decideLeave.rejectReason}
                        id={`leave-reject-${r.id}`}
                        value={rejectReason}
                        onChange={(e) => setRejectReason(e.target.value)}
                        aria-label={L("Reject အကြောင်းရင်း", "Reject reason")}
                        className={`${inputCls} mt-1`}
                      />
                      <div className="mt-2 flex gap-2">
                        <button
                          type="button"
                          disabled={decide.isPending}
                          onClick={() => {
                            if (!rejectReason.trim()) {
                              setError(L("Reject အကြောင်းရင်း ရေးရပါမယ်", "Write a reject reason"));
                              return;
                            }
                            decide.mutate({ requestId: r.id, approve: false });
                          }}
                          className="flex-1 rounded-xl bg-[var(--danger)] px-4 py-2.5 text-sm font-extrabold text-white disabled:opacity-50"
                        >
                          {L("Reject အတည်ပြု", "Confirm reject")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRejectingId(null)}
                          className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm font-bold text-[var(--text)]"
                        >
                          {L("မလုပ်တော့", "Back")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3 flex gap-2">
                      <button
                        type="button"
                        disabled={decide.isPending}
                        onClick={() => decide.mutate({ requestId: r.id, approve: true })}
                        aria-label={`${r.userName} Leave Approve`}
                        className="flex-1 rounded-xl bg-[#1e7d4f] px-4 py-2.5 text-sm font-extrabold text-white disabled:opacity-50"
                      >
                        ✓ Approve
                      </button>
                      <button
                        type="button"
                        disabled={decide.isPending}
                        onClick={() => {
                          setRejectingId(r.id);
                          setRejectReason("");
                        }}
                        aria-label={`${r.userName} Leave Reject`}
                        className="flex-1 rounded-xl border border-[var(--danger)] bg-[var(--surface)] px-4 py-2.5 text-sm font-extrabold text-[var(--danger)] disabled:opacity-50"
                      >
                        ✕ Reject
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-center text-xs text-[var(--dim)]">
            {L(
              "Approve လုပ်ရင် payslip ထဲ auto ဝင်ပါတယ် — Unpaid ပိုရက် နှုတ်ပြီး၊ ဆေးခန်းဖိုး တစ်လ တစ်ခါ အများဆုံး 10,000 ပြန်ပေးပါတယ်။",
              "Approving flows into the payslip automatically — unpaid excess deducted, clinic fee reimbursed up to 10,000 once a month.",
            )}
          </p>
        </section>
      )}

      {data.canSummary && (
        <section aria-label="Leave Summary">
          <h3 className="text-sm font-extrabold text-[var(--text)]">
            📋 Leave Summary ({year})
          </h3>
          <p className="mt-0.5 text-xs text-[var(--dim)]">
            {L(
              "ဝန်ထမ်းတစ်ယောက်ကို နှိပ်ရင် အဲ့နှစ် Leave မှတ်တမ်း ပေါ်ပါမယ်။",
              "Tap a staff row to see their leave history for the year.",
            )}
          </p>
          <ExportButtons
            data={{
              label: "Leave Summary",
              filename: `leave-summary-${year}`,
              headers: [
                "Staff",
                "Annual Accrued",
                "Annual Used",
                "Annual Remaining",
                "Medical Accrued",
                "Medical Used",
                "Medical Remaining",
                "Unpaid Excess Days",
                "Clinic Reimbursement (Ks)",
                "Pending",
              ],
              rows: data.summary.map((r) => [
                r.userName,
                r.annual.accrued,
                r.annual.usedPaid,
                r.annual.remaining,
                r.medical.accrued,
                r.medical.usedPaid,
                r.medical.remaining,
                r.unpaidExcessDays,
                r.clinicReimbursementTotal,
                r.pendingCount,
              ]),
            }}
          />
          {data.summary.length === 0 ? (
            <p className="mt-2 rounded-xl bg-[var(--surface)] px-4 py-6 text-center text-sm text-[var(--dim)]">
              {L(
                "Permanent ဝန်ထမ်း မရှိသေးပါ — Salary Setup မှာ သတ်မှတ်ပါ",
                "No permanent staff yet — set them in Salary Setup",
              )}
            </p>
          ) : (
            <DataTable ariaLabel="Leave Summary" minWidth={860}>
              <thead>
                <tr className="text-left text-xs text-[var(--dim)]">
                  <th className="px-3 py-2">{L("ဝန်ထမ်း", "Staff")}</th>
                  <th className="px-3 py-2">Annual {L("စု/သုံး/ကျန်", "accr/used/left")}</th>
                  <th className="px-3 py-2">Medical {L("စု/သုံး/ကျန်", "accr/used/left")}</th>
                  <th className="px-3 py-2">Unpaid {L("ရက်", "days")}</th>
                  <th className="px-3 py-2">{L("ဆေးခန်းဖိုး ပြန်ပေး", "Clinic reimbursed")}</th>
                  <th className="px-3 py-2">Pending</th>
                  {data.canManage && <th className="px-3 py-2">{L("နှစ်ကုန် Payout", "Year-end payout")}</th>}
                </tr>
              </thead>
              <tbody>
                {data.summary.map((r) => (
                  <Fragment key={r.userId}>
                    <tr key={r.userId} className="tabular-nums">
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedUser(expandedUser === r.userId ? null : r.userId)
                          }
                          aria-expanded={expandedUser === r.userId}
                          aria-label={`${r.userName} ${L("Leave မှတ်တမ်း", "leave history")}`}
                          className="font-bold text-[var(--accent)] underline-offset-2 hover:underline"
                        >
                          {expandedUser === r.userId ? "▾ " : "▸ "}
                          {r.userName}
                          {!r.isActive && (
                            <span className="ml-1 text-xs font-semibold text-[var(--dim)]">
                              {L("(အလုပ်ထွက်ပြီး)", "(inactive)")}
                            </span>
                          )}
                        </button>
                      </td>
                      <td className="px-3 py-2">
                        {num(r.annual.accrued)} / {num(r.annual.usedPaid)} /{" "}
                        <b>{num(r.annual.remaining)}</b>
                      </td>
                      <td className="px-3 py-2">
                        {num(r.medical.accrued)} / {num(r.medical.usedPaid)} /{" "}
                        <b>{num(r.medical.remaining)}</b>
                      </td>
                      <td className="px-3 py-2">
                        {r.unpaidExcessDays > 0 ? (
                          <b className="text-[var(--danger)]">{num(r.unpaidExcessDays)}</b>
                        ) : (
                          "0"
                        )}
                      </td>
                      <td className="px-3 py-2">{ks(r.clinicReimbursementTotal)}</td>
                      <td className="px-3 py-2">
                        {r.pendingCount > 0 ? (
                          <span className="rounded-full bg-[var(--warn-bg)] px-2 py-0.5 text-xs font-extrabold text-[var(--warn)]">
                            {num(r.pendingCount)}
                          </span>
                        ) : (
                          "0"
                        )}
                      </td>
                      {data.canManage && (
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            disabled={payout.isPending}
                            onClick={() => payout.mutate(r.userId)}
                            aria-label={`${r.userName} Annual Leave Payout ${year}`}
                            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs font-bold text-[var(--text)] disabled:opacity-50"
                          >
                            {L("ကျန် Annual ပိုက်ဆံပြန်ပေး", "Pay out unused Annual")}
                          </button>
                        </td>
                      )}
                    </tr>
                    {expandedUser === r.userId && (
                      <tr key={`${r.userId}-history`}>
                        <td colSpan={data.canManage ? 7 : 6} className="bg-[var(--surface-alt)] px-3 py-3">
                          {r.history.length === 0 ? (
                            <p className="text-sm text-[var(--dim)]">
                              {L("ဒီနှစ် Leave မှတ်တမ်း မရှိပါ", "No leave history this year")}
                            </p>
                          ) : (
                            <ul className="space-y-2">
                              {r.history.map((h) => (
                                <li
                                  key={h.id}
                                  className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
                                >
                                  <RequestMeta r={h} />
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </DataTable>
          )}
          <p className="mt-2 text-xs text-[var(--dim)]">
            {L(
              "နှစ်ကုန် ကျန် Annual ကို Basic ÷ 26 × ကျန်ရက် နဲ့ December payslip မှာ ပြန်ပေးပါတယ် (တစ်ခါပဲ)။ ကျန် Medical က ပျောက်ပါတယ် — carry မရှိပါ။",
              "Unused Annual pays out at Basic ÷ 26 × unused days on the December payslip (once). Unused Medical expires — no carry.",
            )}
          </p>
        </section>
      )}
    </div>
  );
}
