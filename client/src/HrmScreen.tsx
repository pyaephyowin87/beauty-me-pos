import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { fileToBase64 } from "@hatch/space-sdk/client";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { ExportButtons } from "./DataTable";
import {
  gridToAttendanceExtract,
  parseCsv,
  summarizeAttendance,
  type AttendanceExtract,
  type AttendanceSummary,
} from "./attendanceSheet";

const FIELDS = actionFields<typeof Actions>();
import { useAuth } from "./auth";
import { useLang } from "./i18n";
import { fmtDate, fmtDateTime, ks, num, todayStr } from "./lib";
import { useLocations } from "./locations";
import { LeaveView } from "./LeaveView";

type HrmHome = ApiResponse<typeof api, "getHrmHome">;
type Payslip = HrmHome["payslips"][number];
type Employee = HrmHome["employees"][number];
type Rules = HrmHome["rules"];
/** AI attendance photo-read state (toggle / key / model / this
 * login's hrm.ai_attendance permission) from getHrmHome. */
type AiAttendanceState = HrmHome["aiAttendance"];
type AiReadResult = NonNullable<
  ApiResponse<typeof api, "readAttendanceSheetAi">["ai"]
>;

const inputCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";
const btnPrimary =
  "rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent-ink)] disabled:opacity-50";
const btnGhost =
  "rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-semibold text-[var(--text)] disabled:opacity-50";
const cardCls =
  "rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4";

/** Bilingual label helper — Burmese first (the shop's language),
 * English when the header toggle is on EN. */
function useL() {
  const { lang } = useLang();
  return (my: string, en: string) => (lang === "en" ? en : my);
}

function currentPeriod(): string {
  return todayStr().slice(0, 7);
}

/** Downscale a sheet photo for the AI read only (2026-12-12,
 * round-2 400 hunt): Anthropic caps one image at 5 MB and a raw
 * phone photo / PNG screenshot can exceed it. Long edge ≤2400px,
 * JPEG q0.88 — dense printed rows stay readable, payload lands
 * well under the cap. The attached evidence keeps the original
 * bytes; only the AI copy is shrunk. Any failure returns null
 * and the caller sends the original (server guard backstops). */
async function downscalePhotoForAi(
  blob: Blob,
  name: string,
): Promise<{ dataBase64: string; mimeType: string; name: string } | null> {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const cx = canvas.getContext("2d");
    if (!cx) return null;
    cx.fillStyle = "#ffffff";
    cx.fillRect(0, 0, w, h);
    cx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const out = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.88),
    );
    if (!out) return null;
    const { dataBase64 } = await fileToBase64(
      new File([out], name, { type: "image/jpeg" }),
    );
    return { dataBase64, mimeType: "image/jpeg", name };
  } catch {
    return null;
  }
}

/** base64 → Blob (for re-downscaling the last picked photo on an
 * AI retry without re-fetching the attached sheet). */
function base64ToBlob(dataBase64: string, mimeType: string): Blob {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

function periodLabel(period: string): string {
  const [y = "", m = ""] = period.split("-");
  return `${m}/${y}`;
}

/** OT paid minutes — mirrors the server rule (30-minute blocks, floor
 * with a >50-minute round-up) for the editor preview only; the server
 * recomputes every amount on save. */
function otPaidMinutes(minutes: number): number {
  const h = Math.floor(minutes / 60);
  const r = minutes % 60;
  if (r < 30) return h * 60;
  if (r <= 50) return h * 60 + 30;
  return (h + 1) * 60;
}

function fmtHours(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

/** HRM password gate (Pyae, 2026-12-12): entering HRM asks the
 * logged-in account's OWN password again, every time — staff viewing
 * only their own salary and managers/admin alike. The unlock lives
 * only in this component's state, so leaving HRM (unmount) and coming
 * back asks again, and no salary query runs before the gate passes. */
/** HRM re-auth token issued by verifyHrmPassword when the gate
 * passes; the AI attendance read sends it so the server enforces
 * the password gate too. Lives only while HRM is mounted. */
const HrmTokenContext = createContext("");

function PasswordGate({ children }: { children: ReactNode }) {
  const L = useL();
  const { viewerAuth, session } = useAuth();
  const [unlocked, setUnlocked] = useState(false);
  const [hrmToken, setHrmToken] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const verify = useMutation({
    mutationFn: async () => await api.verifyHrmPassword({ secret, viewerAuth }),
    onSuccess: (r) => {
      setError("");
      setSecret("");
      setHrmToken(r.hrmToken);
      setUnlocked(true);
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });
  if (unlocked)
    return (
      <HrmTokenContext.Provider value={hrmToken}>
        {children}
      </HrmTokenContext.Provider>
    );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!session) {
      // Setup mode (no staff users yet) — nothing to re-authenticate.
      setUnlocked(true);
      return;
    }
    if (!secret) {
      setError(L("Password ရိုက်ထည့်ပါ", "Enter your password"));
      return;
    }
    verify.mutate();
  };
  return (
    <div className="mx-auto max-w-sm px-3 py-10">
      <form
        onSubmit={submit}
        className={`${cardCls} text-center`}
        aria-label={L("HRM Password", "HRM password")}
      >
        <p className="text-3xl" aria-hidden="true">🔒</p>
        <h2 className="mt-2 text-base font-extrabold text-[var(--text)]">
          {L("HRM ဝင်ရန် Password ပြန်ရိုက်ပါ", "Re-enter your password for HRM")}
        </h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          {session
            ? L(
                `${session.user.name} ရဲ့ account Password ကို ရိုက်ပါ — လစာ အချက်အလက်မို့ ဝင်တိုင်း ပြန်မေးပါတယ်။`,
                `Enter the password for ${session.user.name}'s account — salary data asks every time you enter.`,
              )
            : L("Setup mode — Password မလိုပါ", "Setup mode — no password needed")}
        </p>
        <label className={`${labelCls} mt-4 block text-left`} htmlFor="hrm-gate-password">
          Password
        </label>
        <input
          {...FIELDS.verifyHrmPassword.secret}
          id="hrm-gate-password"
          type="password"
          autoComplete="current-password"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          className={`${inputCls} mt-1 text-center`}
          aria-label="Password"
        />
        {error && (
          <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
            {error}
          </p>
        )}
        <button type="submit" disabled={verify.isPending} className={`${btnPrimary} mt-4 w-full`}>
          {verify.isPending ? L("စစ်နေပါတယ်…", "Checking…") : L("HRM ဝင်မယ်", "Enter HRM")}
        </button>
      </form>
    </div>
  );
}

export function HrmScreen() {
  return (
    <PasswordGate>
      <HrmContent />
    </PasswordGate>
  );
}

/** Settings → ကိုယ့်လစာ (My Salary): the logged-in account's own
 * payslips only, behind the same password gate as HRM (Pyae,
 * 2026-12-12 — "setting မှာရော ဝင်တဲ့ သူ account ရဲ့ သူနဲ့ သက်ဆိုင်တဲ့
 * လစာပဲ"). */
export function MySalarySection() {
  const L = useL();
  return (
    <section className={cardCls} aria-label={L("ကိုယ့်လစာ", "My Salary")}>
      <h2 className="text-base font-extrabold text-[var(--text)]">
        {L("ကိုယ့်လစာ (My Salary)", "My Salary")}
      </h2>
      <PasswordGate>
        <MySalaryList compact />
      </PasswordGate>
    </section>
  );
}

function useHrmHome(period: string) {
  const { viewerAuth } = useAuth();
  return useQuery({
    queryKey: ["hrmHome", period, viewerAuth?.phone ?? "setup"],
    queryFn: () => api.getHrmHome({ period, viewerAuth }),
  });
}

type HrmView = "payroll" | "list" | "leave" | "my" | "setup" | "rules";

function HrmContent() {
  const L = useL();
  const hrmToken = useContext(HrmTokenContext);
  const [period, setPeriod] = useState(currentPeriod());
  const [view, setView] = useState<HrmView>("payroll");
  const home = useHrmHome(period);
  const data = home.data;
  const showPayroll =
    !!data && (data.canViewAll || data.canFine || data.canAttendance);
  const showLeave =
    !!data &&
    (data.canLeaveRequest ||
      data.canLeaveApprove ||
      data.canLeaveSummary ||
      data.canLeaveOnBehalf);
  const effectiveView: HrmView =
    view === "payroll" && data && !showPayroll
      ? showLeave
        ? "leave"
        : "my"
      : view === "list" && data && !data.canPayrollList
        ? "my"
        : view === "leave" && data && !showLeave
          ? "my"
          : view;

  const tabs: { id: HrmView; label: string; show: boolean }[] = [
    { id: "payroll", label: L("လစာတွက်", "Payroll"), show: showPayroll },
    // Payroll List (Pyae, 2026-12-12): the month's whole payroll in
    // one table + Excel export, Admin (hrm.payroll_list / manage).
    { id: "list", label: L("Payroll List", "Payroll List"), show: !!data?.canPayrollList },
    { id: "leave", label: L("🌴 Leave (ခွင့်)", "🌴 Leave"), show: showLeave },
    { id: "my", label: L("ကိုယ့်လစာ", "My Salary"), show: !!data?.canMySalary },
    { id: "setup", label: L("ဝန်ထမ်း လစာ သတ်မှတ်", "Salary Setup"), show: !!data?.canManage },
    { id: "rules", label: L("HRM Rules", "HRM Rules"), show: !!data },
  ];

  return (
    <div className="mx-auto max-w-[1100px] px-3 pb-28 pt-3 sm:px-4 lg:pb-8">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-lg font-extrabold text-[var(--text)]">HRM — {L("လစာ · Leave", "Payroll · Leave")}</h1>
        {data?.me && (
          <span className="text-sm text-[var(--dim)]">👤 {data.me.name}</span>
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5" role="tablist" aria-label="HRM">
        {tabs
          .filter((tb) => tb.show)
          .map((tb) => (
            <button
              key={tb.id}
              type="button"
              role="tab"
              aria-selected={effectiveView === tb.id}
              onClick={() => setView(tb.id)}
              className={`rounded-full px-3.5 py-1.5 text-sm font-bold ${
                effectiveView === tb.id
                  ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                  : "bg-[var(--surface-alt)] text-[var(--dim)]"
              }`}
            >
              {tb.label}
            </button>
          ))}
      </div>

      {home.isPending && (
        <p className="py-10 text-center text-[var(--dim)]">{L("ဖွင့်နေပါတယ်…", "Loading…")}</p>
      )}
      {home.isError && (
        <p role="alert" className="mt-4 rounded-xl bg-[var(--danger-bg)] px-4 py-3 text-sm font-semibold text-[var(--danger)]">
          {home.error instanceof Error ? home.error.message : "Error"}
        </p>
      )}
      {data && effectiveView === "payroll" && (
        <PayrollView data={data} period={period} setPeriod={setPeriod} />
      )}
      {data && effectiveView === "list" && (
        <PayrollListView data={data} period={period} setPeriod={setPeriod} />
      )}
      {data && effectiveView === "leave" && <LeaveView hrmToken={hrmToken} />}
      {data && effectiveView === "my" && <MySalaryList data={data} />}
      {data && effectiveView === "setup" && <SalarySetupView data={data} period={period} />}
      {data && effectiveView === "rules" && <RulesView data={data} period={period} />}
    </div>
  );
}

function StatusBadge({ status }: { status: "draft" | "paid" }) {
  const L = useL();
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-xs font-bold ${
        status === "paid"
          ? "bg-[var(--ok-bg)] text-[var(--ok)]"
          : "bg-[var(--warn-bg)] text-[var(--warn)]"
      }`}
    >
      {status === "paid" ? L("ပေးပြီး (Paid)", "Paid") : L("မပေးရသေး (Draft)", "Draft")}
    </span>
  );
}

function PayrollView({
  data,
  period,
  setPeriod,
}: {
  data: HrmHome;
  period: string;
  setPeriod: (p: string) => void;
}) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const qc = useQueryClient();
  const [detail, setDetail] = useState<Payslip | null>(null);
  const [editing, setEditing] = useState<{ employee: Employee; payslip: Payslip | null } | null>(null);
  const [fineEditing, setFineEditing] = useState<{ employee: Employee; payslip: Payslip | null } | null>(null);
  const [sheetFor, setSheetFor] = useState<{ employee: Employee; payslip: Payslip | null } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const invalidate = () => qc.invalidateQueries({ queryKey: ["hrmHome"] });
  const createMonth = useMutation({
    mutationFn: async () => await api.createPayslipsForMonth({ period, viewerAuth }),
    onSuccess: (r) => {
      setError("");
      setNotice(
        r.created > 0
          ? L(`လစာစာရင်း ${num(r.created)} ခု ဆောက်ပြီးပါပြီ — တစ်ယောက်ချင်း Attendance ထည့်ပါ`, `Created ${r.created} payslips — enter attendance per person`)
          : L("ဒီလအတွက် လစာစာရင်း အကုန် ရှိပြီးသားပါ", "All payslips for this month already exist"),
      );
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const payslipByUser = new Map(data.payslips.map((p) => [p.userId, p]));
  const activeEmployees = data.employees.filter((e) => e.isActive);
  const inactiveWithPayslip = data.employees.filter(
    (e) => !e.isActive && payslipByUser.has(e.id),
  );
  const rows = [...activeEmployees, ...inactiveWithPayslip];
  const totalNet = data.canViewAll
    ? data.payslips.reduce((s, p) => s + (p.netPay ?? 0), 0)
    : null;
  const paidCount = data.payslips.filter((p) => p.status === "paid").length;

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label className={labelCls} htmlFor="hrm-period">{L("လစာလ", "Salary month")}</label>
          <input
            id="hrm-period"
            type="month"
            value={period}
            onChange={(e) => e.target.value && setPeriod(e.target.value)}
            className={`${inputCls} mt-1 w-auto`}
            aria-label={L("လစာလ", "Salary month")}
          />
        </div>
        {data.canManage && (
          <button
            type="button"
            disabled={createMonth.isPending}
            onClick={() => createMonth.mutate()}
            className={btnPrimary}
          >
            {L(`+ ${periodLabel(period)} လစာစာရင်း အကုန်ဆောက်`, `+ Create all payslips for ${periodLabel(period)}`)}
          </button>
        )}
        {totalNet !== null && data.payslips.length > 0 && (
          <p className="ml-auto text-sm tabular-nums text-[var(--dim)]">
            {L("စုစုပေါင်း Net Pay", "Total Net Pay")}{" "}
            <span className="text-base font-extrabold text-[var(--text)]">{ks(totalNet)}</span>
            {" · "}
            {L(`ပေးပြီး ${num(paidCount)}/${num(data.payslips.length)}`, `Paid ${paidCount}/${data.payslips.length}`)}
          </p>
        )}
      </div>
      <p className="mt-2 text-[13px] text-[var(--dim)]">
        {L(
          "လကုန်ရင် ဝန်ထမ်းတစ်ယောက်ချင်းရဲ့ attendance စာရွက်ကို 📎 Attendance မှာ attach လုပ်ပါ — ပုံ attach လုပ်ရင် AI က summary auto ဖြည့်ပေးမယ် (ပိတ်/ဖွင့် HRM Rules မှာ)၊ Excel/CSV import ကလည်း auto တွက်ပေးမယ် — နှစ်မျိုးလုံး preview စစ်ပြင်ပြီး အတည်ပြုပြီးမှ သိမ်းရပါမယ်။ PDF ဆို သက်သေအဖြစ် သိမ်းပြီး summary လက်နဲ့ ဖြည့်ရပါမယ်။ Late / Time out က စာရွက်မှာ ပေါ်တဲ့ မိနစ်ပဲ နှုတ်ပါတယ်။ Day OT က စာရွက်မှာ OT မှတ်ထားပြီး တစ်ပတ် ၇ ရက် ဆက်တိုက်ဆင်းတဲ့ ရက်တွေပဲပါ။",
          "At month end attach each person's attendance sheet via 📎 Attendance — a photo is AI-read into the summary (on/off in HRM Rules) and Excel/CSV import auto-calculates Late / Time out / OT — both into a review preview you correct and confirm before saving; a PDF is kept as evidence with the summary entered by hand. Late / Time out deduct only the minutes the sheet shows. Day OT: only sheet-marked OT days in a 7-consecutive-day week.",
        )}
      </p>
      {notice && (
        <p className="mt-2 rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">{notice}</p>
      )}
      {error && (
        <p role="alert" className="mt-2 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
      )}

      {rows.length === 0 ? (
        <p className="mt-6 rounded-xl bg-[var(--surface)] px-4 py-8 text-center text-[var(--dim)]">
          {L("ဝန်ထမ်း မရှိသေးပါ — အသုံးပြုသူ (Users) tab မှာ အရင် ဆောက်ပါ", "No employees yet — create them in the Users tab first")}
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {rows.map((emp) => {
            const p = payslipByUser.get(emp.id) ?? null;
            return (
              <li key={emp.id} className={`${cardCls} !p-3`}>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <div className="min-w-0">
                    <p className="font-bold text-[var(--text)]">
                      {emp.name}
                      {!emp.isActive && (
                        <span className="ml-2 text-xs font-semibold text-[var(--dim)]">
                          {L("(အလုပ်ထွက်ပြီး)", "(inactive)")}
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-[var(--dim)]">
                      {emp.roleName || L("Role မရှိ", "No role")} · {emp.otLevel === "senior" ? "Senior" : "Junior"} OT
                      {p
                        ? ` · ${L("လာရက်", "Present")} ${num(p.presentDays)}/${num(p.workDaysPerMonth)}`
                        : ` · ${L("လစာစာရင်း မဆောက်ရသေး", "No payslip yet")}`}
                      {p && p.presentDays === 0 && p.status === "draft"
                        ? ` · ⚠ ${L("Attendance မထည့်ရသေး", "Attendance not entered")}`
                        : ""}
                      {p?.attendanceSheet
                        ? ` · 📎 ${L("စာရွက် attach ပြီး", "Sheet attached")}`
                        : ""}
                    </p>
                  </div>
                  <div className="ml-auto flex items-center gap-2">
                    {p && <StatusBadge status={p.status} />}
                    {p && data.canViewAll && (
                      <span className="text-base font-extrabold tabular-nums text-[var(--text)]">
                        {ks(p.netPay ?? 0)}
                      </span>
                    )}
                    {p && !data.canViewAll && p.fineTotal > 0 && (
                      <span className="text-sm font-bold tabular-nums text-[var(--danger)]">
                        Fine {ks(p.fineTotal)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {p && (
                    <button type="button" onClick={() => setDetail(p)} className={btnGhost}>
                      {L("Payslip ကြည့်", "View payslip")}
                    </button>
                  )}
                  {data.canManage && (
                    <button
                      type="button"
                      onClick={() => setEditing({ employee: emp, payslip: p })}
                      className={btnGhost}
                    >
                      {p ? L("လစာ ပြင်/တွက်", "Edit / calculate") : L("+ လစာစာရင်း ဆောက်", "+ Create payslip")}
                    </button>
                  )}
                  {data.canFine && !data.canManage && (
                    <button
                      type="button"
                      onClick={() => setFineEditing({ employee: emp, payslip: p })}
                      className={btnGhost}
                    >
                      {L("Fine ထည့်/ပြင်", "Add / edit Fine")}
                    </button>
                  )}
                  {data.canAttendance && (
                    <button
                      type="button"
                      onClick={() => setSheetFor({ employee: emp, payslip: p })}
                      className={btnGhost}
                      aria-label={`${emp.name} ${L("Attendance စာရွက်", "Attendance sheet")}`}
                    >
                      📎 {L("Attendance စာရွက်", "Attendance sheet")}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {detail && (
        <PayslipDetail
          payslip={detail}
          canManage={data.canManage}
          onClose={() => setDetail(null)}
          onChanged={() => {
            setDetail(null);
            invalidate();
          }}
        />
      )}
      {editing && (
        <PayslipEditor
          employee={editing.employee}
          payslip={editing.payslip}
          period={period}
          rules={data.rules}
          canAttendance={data.canAttendance}
          ai={data.aiAttendance}
          leavePayroll={data.leavePayroll.find((x) => x.userId === editing.employee.id) ?? null}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            invalidate();
          }}
        />
      )}
      {sheetFor && (
        <AttendanceSheetPanel
          employee={sheetFor.employee}
          payslip={sheetFor.payslip}
          period={period}
          canManage={data.canManage}
          ai={data.aiAttendance}
          onClose={() => setSheetFor(null)}
          onChanged={invalidate}
        />
      )}
      {fineEditing && (
        <FineEditor
          employee={fineEditing.employee}
          payslip={fineEditing.payslip}
          period={period}
          onClose={() => setFineEditing(null)}
          onSaved={() => {
            setFineEditing(null);
            invalidate();
          }}
        />
      )}
    </div>
  );
}

/** Bottom sheet shell shared by the HRM editors/detail: scrollable
 * body, pinned footer (same pattern as Expenses). */
function Sheet({
  title,
  onClose,
  footer,
  children,
}: {
  title: string;
  onClose: () => void;
  footer: ReactNode;
  children: ReactNode;
}) {
  const L = useL();
  return (
    <div className="fixed inset-0 z-50 flex items-end bg-black/40 sm:items-center sm:justify-center" role="dialog" aria-modal="true" aria-label={title}>
      <div className="flex max-h-[92vh] w-full flex-col rounded-t-2xl bg-[var(--bg)] sm:m-4 sm:max-w-2xl sm:rounded-2xl">
        <div className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-3">
          <h2 className="min-w-0 flex-1 truncate text-base font-extrabold text-[var(--text)]">{title}</h2>
          <button type="button" onClick={onClose} aria-label={L("ပိတ်မယ်", "Close")} className="rounded-lg px-2.5 py-1 text-lg font-bold text-[var(--dim)]">
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">{children}</div>
        <div className="border-t border-[var(--border)] px-4 py-3 pb-safe">{footer}</div>
      </div>
    </div>
  );
}

function NumField({
  label,
  value,
  onChange,
  hint,
  allowDecimal,
  allowNegative,
  warn,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
  allowDecimal?: boolean;
  allowNegative?: boolean;
  /** AI low-confidence value — amber highlight until edited. */
  warn?: boolean;
}) {
  const id = useMemo(
    () => `hrm-f-${label.replace(/[^a-z0-9]+/gi, "-")}-${Math.random().toString(36).slice(2, 7)}`,
    [label],
  );
  return (
    <div>
      <label className={labelCls} htmlFor={id}>{label}</label>
      <input
        id={id}
        inputMode={allowDecimal ? "decimal" : "numeric"}
        value={value}
        onChange={(e) => {
          let v = e.target.value;
          v = allowNegative
            ? v.replace(/[^0-9-]/g, "").replace(/(?!^)-/g, "")
            : allowDecimal
              ? v.replace(/[^0-9.]/g, "")
              : v.replace(/[^0-9]/g, "");
          onChange(v);
        }}
        className={`${inputCls} mt-1 tabular-nums ${
          warn
            ? "border-[var(--warn)] bg-[var(--warn-bg)] font-bold"
            : ""
        }`}
        aria-label={label}
      />
      {hint && <p className="mt-0.5 text-xs text-[var(--dim)]">{hint}</p>}
    </div>
  );
}

type LineDraft = { label: string; amount: string };
type FineDraft = { amount: string; reason: string; by?: string; at?: string };

function PayslipEditor({
  employee,
  payslip,
  period,
  rules,
  canAttendance,
  ai,
  leavePayroll,
  onClose,
  onSaved,
}: {
  employee: Employee;
  payslip: Payslip | null;
  period: string;
  rules: Rules;
  canAttendance: boolean;
  ai: AiAttendanceState;
  leavePayroll: HrmHome["leavePayroll"][number] | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const qc = useQueryClient();
  const [error, setError] = useState("");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetNotice, setSheetNotice] = useState("");
  const [presentDays, setPresentDays] = useState(String(payslip?.presentDays ?? 0));
  const [unpaidDays, setUnpaidDays] = useState(String(payslip?.unpaidLeaveDays ?? 0));
  const [paidDays, setPaidDays] = useState(String(payslip?.paidLeaveDays ?? 0));
  const [lateMin, setLateMin] = useState(String(payslip?.lateMinutes ?? 0));
  const [earlyMin, setEarlyMin] = useState(String(payslip?.earlyOutMinutes ?? 0));
  const [timeOtMin, setTimeOtMin] = useState(String(payslip?.timeOtMinutes ?? 0));
  const [dayOtMin, setDayOtMin] = useState(String(payslip?.dayOtMinutes ?? 0));
  const [targetBonus, setTargetBonus] = useState(String(payslip?.targetBonus ?? 0));
  const [adjustment, setAdjustment] = useState(String(payslip?.adjustment ?? 0));
  const [note, setNote] = useState(payslip?.note ?? "");
  const [extraEarn, setExtraEarn] = useState<LineDraft[]>(
    (payslip?.extraEarnings ?? []).map((l) => ({ label: l.label, amount: String(l.amount) })),
  );
  const [extraDed, setExtraDed] = useState<LineDraft[]>(
    (payslip?.extraDeductions ?? []).map((l) => ({ label: l.label, amount: String(l.amount) })),
  );
  const [fines, setFines] = useState<FineDraft[]>(
    (payslip?.fines ?? []).map((f) => ({ amount: String(f.amount), reason: f.reason, by: f.by, at: f.at })),
  );

  const n = (v: string) => {
    const x = Number(v);
    return Number.isFinite(x) ? x : 0;
  };
  // Preview mirrors the server calculation from the employee's current
  // setup + rules (the snapshot a save will take).
  const basic = employee.basic ?? payslip?.basic ?? 0;
  const transportAllow = employee.transportationAllowance ?? rules.defaultTransportation;
  const attendanceAllow = employee.attendanceAllowance ?? rules.defaultAttendance;
  const senior = employee.otLevel === "senior";
  const timeOtRate = senior ? rules.seniorTimeOtRate : rules.juniorTimeOtRate;
  const dayOtRate = senior ? rules.seniorDayOtRate : rules.juniorDayOtRate;
  const workDays = rules.workDaysPerMonth || 26;
  const transportPaid =
    n(presentDays) * 100 >= workDays * rules.transportationMinPercent ? transportAllow : 0;
  // Approved-leave merge preview (server recomputes on save): max
  // with the manual summary, never double-counted.
  const leavePaid = leavePayroll?.paidDays ?? payslip?.leavePaidDays ?? 0;
  const leaveUnpaid = leavePayroll?.unpaidDays ?? payslip?.leaveUnpaidDays ?? 0;
  const clinicReimb = leavePayroll?.clinicReimbursement ?? payslip?.clinicReimbursement ?? 0;
  const annualPayout = payslip?.annualLeavePayoutAmount ?? 0;
  const effUnpaid = Math.max(n(unpaidDays), leaveUnpaid);
  const effPaid = Math.max(n(paidDays), leavePaid);
  const attendancePaid =
    effUnpaid <= 0 && effPaid <= 0 && n(presentDays) >= workDays ? attendanceAllow : 0;
  const timeOtPaidMin = otPaidMinutes(n(timeOtMin));
  const dayOtPaidMin = otPaidMinutes(n(dayOtMin));
  const timeOtAmt = Math.round((timeOtPaidMin / 60) * timeOtRate);
  const dayOtAmt = Math.round((dayOtPaidMin / 60) * dayOtRate);
  const lateDed = n(lateMin) * rules.lateRatePerMin;
  const earlyDed = n(earlyMin) * rules.earlyOutRatePerMin;
  const unpaidDed = Math.round((basic / workDays) * effUnpaid);
  const fineTotal = fines.reduce((s, f) => s + n(f.amount), 0);
  const extraEarnTotal = extraEarn.reduce((s, l) => s + n(l.amount), 0);
  const extraDedTotal = extraDed.reduce((s, l) => s + n(l.amount), 0);
  const totalEarn =
    basic + transportPaid + attendancePaid + timeOtAmt + dayOtAmt + n(targetBonus) + clinicReimb + annualPayout + extraEarnTotal;
  const totalDed = lateDed + earlyDed + unpaidDed + fineTotal + extraDedTotal;
  const netBeforeAdj = totalEarn - totalDed;
  const net = netBeforeAdj + n(adjustment);
  const roundAdj = Math.round(netBeforeAdj / 1000) * 1000 - netBeforeAdj;

  const save = useMutation({
    mutationFn: async () =>
      await api.savePayslip({
        payslipId: payslip?.id,
        userId: employee.id,
        period,
        presentDays: n(presentDays),
        unpaidLeaveDays: n(unpaidDays),
        paidLeaveDays: n(paidDays),
        lateMinutes: Math.round(n(lateMin)),
        earlyOutMinutes: Math.round(n(earlyMin)),
        timeOtMinutes: Math.round(n(timeOtMin)),
        dayOtMinutes: Math.round(n(dayOtMin)),
        targetBonus: Math.round(n(targetBonus)),
        extraEarnings: extraEarn
          .filter((l) => l.label.trim() && n(l.amount) > 0)
          .map((l) => ({ label: l.label.trim(), amount: Math.round(n(l.amount)) })),
        extraDeductions: extraDed
          .filter((l) => l.label.trim() && n(l.amount) > 0)
          .map((l) => ({ label: l.label.trim(), amount: Math.round(n(l.amount)) })),
        fines: fines
          .filter((f) => n(f.amount) > 0 || f.reason.trim())
          .map((f) => ({ amount: Math.round(n(f.amount)), reason: f.reason.trim() })),
        adjustment: Math.round(n(adjustment)),
        note: note.trim(),
        viewerAuth,
      }),
    onSuccess: onSaved,
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const locked = payslip?.status === "paid";
  const lineEditor = (
    title: string,
    lines: LineDraft[],
    setLines: (l: LineDraft[]) => void,
  ) => (
    <div>
      <p className="text-sm font-bold text-[var(--text)]">{title}</p>
      {lines.map((l, i) => (
        <div key={i} className="mt-1.5 flex gap-1.5">
          <input
            value={l.label}
            onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
            placeholder={L("နာမည်", "Label")}
            aria-label={`${title} ${i + 1} ${L("နာမည်", "label")}`}
            className={`${inputCls} flex-1`}
          />
          <input
            inputMode="numeric"
            value={l.amount}
            onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, amount: e.target.value.replace(/[^0-9]/g, "") } : x)))}
            placeholder="Ks"
            aria-label={`${title} ${i + 1} Ks`}
            className={`${inputCls} w-28 tabular-nums`}
          />
          <button
            type="button"
            onClick={() => setLines(lines.filter((_, j) => j !== i))}
            aria-label={L("ဖျက်မယ်", "Remove")}
            className="rounded-lg px-2 font-bold text-[var(--danger)]"
          >
            ✕
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => setLines([...lines, { label: "", amount: "" }])}
        className="mt-1.5 text-sm font-bold text-[var(--accent)]"
      >
        + {L("တန်း ထပ်ထည့်", "Add line")}
      </button>
    </div>
  );

  return (
    <Sheet
      title={`${employee.name} — ${periodLabel(period)} ${L("လစာ", "salary")}`}
      onClose={onClose}
      footer={
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-[var(--dim)]">Net Pay</p>
            <p className="truncate text-lg font-extrabold tabular-nums text-[var(--text)]">{ks(net)}</p>
          </div>
          <button type="button" onClick={onClose} className={btnGhost}>
            {L("မလုပ်တော့", "Cancel")}
          </button>
          <button
            type="button"
            disabled={save.isPending || locked}
            onClick={() => {
              const badFine = fines.find((f) => n(f.amount) > 0 && !f.reason.trim());
              if (badFine) {
                setError(L("Fine တိုင်းမှာ အကြောင်းရင်း ရေးရပါမယ်", "Every Fine needs a reason"));
                return;
              }
              setError("");
              save.mutate();
            }}
            className={btnPrimary}
          >
            {save.isPending ? L("သိမ်းနေပါတယ်…", "Saving…") : L("သိမ်းမယ်", "Save")}
          </button>
        </div>
      }
    >
      {basic === 0 && (
        <p className="mb-3 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
          {L("Basic လစာ မထည့်ရသေးပါ — HRM → ဝန်ထမ်း လစာ သတ်မှတ် မှာ အရင် ထည့်ပါ။", "Basic salary is not set yet — set it in HRM → Salary Setup first.")}
        </p>
      )}
      {locked && (
        <p className="mb-3 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
          {L("ဒီလစာ ပေးပြီးသားပါ — ပြင်ချင်ရင် Payslip ထဲမှာ Paid အရင် ပြန်ဖြုတ်ပါ။", "This salary is already paid — unmark Paid in the payslip before editing.")}
        </p>
      )}
      <div className="rounded-xl bg-[var(--surface)] p-3 text-sm tabular-nums">
        <p className="flex justify-between"><span>Basic</span><b>{ks(basic)}</b></p>
        <p className="flex justify-between">
          <span>Transportation ({L(`လာရက် ${num(rules.transportationMinPercent)}% ပြည့်မှ`, `≥${rules.transportationMinPercent}% present`)})</span>
          <b className={transportPaid ? "" : "text-[var(--danger)]"}>{ks(transportPaid)}</b>
        </p>
        <p className="flex justify-between">
          <span>Attendance ({L("တစ်ရက်မှ မပျက်မှ", "no absence / leave")})</span>
          <b className={attendancePaid ? "" : "text-[var(--danger)]"}>{ks(attendancePaid)}</b>
        </p>
        <p className="text-xs text-[var(--dim)]">
          {senior ? "Senior" : "Junior"} OT — Time {ks(timeOtRate)}/hr · Day {ks(dayOtRate)}/hr ·{" "}
          {L(`Late/Time out ၁ မိနစ် ${num(rules.lateRatePerMin)} Ks`, `Late/Time out ${rules.lateRatePerMin} Ks/min`)}
        </p>
      </div>

      {(leavePaid > 0 || leaveUnpaid > 0 || clinicReimb > 0 || annualPayout > 0) && (
        <div
          className={`mt-4 rounded-xl p-3 text-sm ${
            n(unpaidDays) < leaveUnpaid || n(paidDays) < leavePaid
              ? "bg-[var(--warn-bg)] text-[var(--warn)]"
              : "bg-[var(--ok-bg)] text-[var(--ok)]"
          }`}
          role="note"
        >
          <p className="font-extrabold">🌴 {L("Approve ပြီး Leave (auto)", "Approved leave (auto)")}</p>
          <p className="mt-0.5 tabular-nums">
            {L("လစာနဲ့ ခွင့်", "Paid leave")} {num(leavePaid)} {L("ရက်", "days")}
            {leaveUnpaid > 0 && (
              <> · Unpaid Leave {num(leaveUnpaid)} {L("ရက်", "days")}</>
            )}
            {clinicReimb > 0 && (
              <> · {L("ဆေးခန်းဖိုး ပြန်ပေး", "Clinic reimbursement")} {ks(clinicReimb)}</>
            )}
            {annualPayout > 0 && (
              <> · Annual Leave Payout {ks(annualPayout)}</>
            )}
          </p>
          <p className="mt-0.5 text-xs">
            {n(unpaidDays) < leaveUnpaid || n(paidDays) < leavePaid
              ? L(
                  `⚠ Attendance summary မှာ Unpaid ${num(n(unpaidDays))} / Paid ${num(n(paidDays))} ပဲ ရှိပြီး Approve ပြီး Leave က Unpaid ${num(leaveUnpaid)} / Paid ${num(leavePaid)} ဖြစ်နေပါတယ် — ပိုများတဲ့ဂဏန်းနဲ့ တွက်ပါမယ် (နှစ်ခါ မနှုတ်ပါ)။ စာရွက် ပြန်စစ်ပါ။`,
                  `⚠ Attendance summary shows Unpaid ${num(n(unpaidDays))} / Paid ${num(n(paidDays))} but approved leave is Unpaid ${num(leaveUnpaid)} / Paid ${num(leavePaid)} — the larger figure is used (never deducted twice). Please re-check the sheet.`,
                )
              : L(
                  "Attendance summary နဲ့ ကိုက်ပါတယ် — နှစ်ခါ မနှုတ်ပါ (ပိုများတဲ့ဂဏန်းပဲ သုံးပါတယ်)။",
                  "Matches the attendance summary — never deducted twice (the larger figure is used).",
                )}
          </p>
        </div>
      )}

      {canAttendance && (
        <div className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-bold text-[var(--text)]">
              📎 {L("Attendance စာရွက်", "Attendance sheet")}
            </p>
            <button
              type="button"
              onClick={() => setSheetOpen(true)}
              className={`${btnGhost} ml-auto`}
              aria-label={L("Attendance စာရွက် attach/import", "Attach / import attendance sheet")}
            >
              {payslip?.attendanceSheet
                ? L("စာရွက် ကြည့်/လဲ/import", "View / replace / import")
                : L("စာရွက် attach/import လုပ်မယ်", "Attach / import sheet")}
            </button>
          </div>
          <p className="mt-1 text-xs text-[var(--dim)]">
            {payslip?.attendanceSheet
              ? `${L("attach ထားပြီး", "Attached")}: ${payslip.attendanceSheet.name}${payslip.attendanceSheet.by ? ` · ${payslip.attendanceSheet.by}` : ""}`
              : L(
                  "ဒီလအတွက် စာရွက် မ attach ရသေးပါ — ပုံ/PDF/Excel/CSV တင်လို့ရပါတယ်။ Excel/CSV ဆို အောက်က summary auto ဖြည့်ပေးပါမယ်။",
                  "No sheet attached for this month yet — photo/PDF/Excel/CSV. Excel/CSV auto-fills the summary below.",
                )}
          </p>
          {sheetNotice && (
            <p className="mt-1.5 rounded-lg bg-[var(--ok-bg)] px-2.5 py-1.5 text-xs font-semibold text-[var(--ok)]">
              {sheetNotice}
            </p>
          )}
        </div>
      )}

      <h3 className="mt-4 text-sm font-extrabold text-[var(--text)]">
        {L("Attendance စာရွက်က ထည့်ရန်", "From the attendance sheet")}
      </h3>
      <div className="mt-2 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        <NumField label={L(`လာရက် (/${workDays})`, `Present days (/${workDays})`)} value={presentDays} onChange={setPresentDays} allowDecimal />
        <NumField label={L("Unpaid Leave (ရက်)", "Unpaid leave (days)")} value={unpaidDays} onChange={setUnpaidDays} allowDecimal hint={`− ${ks(unpaidDed)}`} />
        <NumField label={L("လစာနဲ့ ခွင့် (ရက်)", "Paid leave (days)")} value={paidDays} onChange={setPaidDays} allowDecimal hint={L("Attendance ပျောက်မယ်", "Loses Attendance")} />
        <NumField label={L("Late (မိနစ်)", "Late (minutes)")} value={lateMin} onChange={setLateMin} hint={`− ${ks(lateDed)}`} />
        <NumField label={L("Time out အစောပြန် (မိနစ်)", "Time out / early (minutes)")} value={earlyMin} onChange={setEarlyMin} hint={`− ${ks(earlyDed)}`} />
        <NumField label={L("Target Bonus (Ks)", "Target Bonus (Ks)")} value={targetBonus} onChange={setTargetBonus} hint={L("၁၀ ရက်နေ့လောက် ဖြည့်ရန်", "Fill ~the 10th")} />
        <NumField label={L("Time OT (မိနစ်)", "Time OT (minutes)")} value={timeOtMin} onChange={setTimeOtMin} hint={`${fmtHours(timeOtPaidMin)} = ${ks(timeOtAmt)}`} />
        <NumField label={L("Day OT (မိနစ်)", "Day OT (minutes)")} value={dayOtMin} onChange={setDayOtMin} hint={`${fmtHours(dayOtPaidMin)} = ${ks(dayOtAmt)}`} />
      </div>
      <p className="mt-1.5 text-xs text-[var(--dim)]">
        {L(
          "OT က ၃၀ မိနစ် အပိုင်းလိုက် — ၃၀ အောက် ၀၊ ၃၀–၅၀ က ၃၀ မိနစ်၊ ၅၀ ကျော်ရင် ၁ နာရီ။ အလုပ်ချိန် ၈ နာရီ + ထမင်းစား ၁ နာရီ နှုတ်ပြီးသား OT မိနစ်ပဲ ထည့်ပါ။",
          "OT in 30-min blocks — under 30 = 0, 30–50 = 30 min, over 50 = 1 hr. Enter OT minutes already beyond 8 worked hours (lunch deducted).",
        )}
      </p>

      <div className="mt-4 space-y-4">
        {lineEditor(L("အပို ရငွေ (Extra Earnings)", "Extra earnings"), extraEarn, setExtraEarn)}
        {lineEditor(L("အပို နှုတ်ငွေ (Extra Deductions)", "Extra deductions"), extraDed, setExtraDed)}
        <div>
          <p className="text-sm font-bold text-[var(--text)]">Fine</p>
          {fines.map((f, i) => (
            <div key={i} className="mt-1.5">
              <div className="flex gap-1.5">
                <input
                  inputMode="numeric"
                  value={f.amount}
                  onChange={(e) => setFines(fines.map((x, j) => (j === i ? { ...x, amount: e.target.value.replace(/[^0-9]/g, "") } : x)))}
                  placeholder="Ks"
                  aria-label={`Fine ${i + 1} Ks`}
                  className={`${inputCls} w-28 tabular-nums`}
                />
                <input
                  value={f.reason}
                  onChange={(e) => setFines(fines.map((x, j) => (j === i ? { ...x, reason: e.target.value } : x)))}
                  placeholder={L("အကြောင်းရင်း (မဖြစ်မနေ)", "Reason (required)")}
                  aria-label={`Fine ${i + 1} ${L("အကြောင်းရင်း", "reason")}`}
                  className={`${inputCls} flex-1`}
                />
                <button
                  type="button"
                  onClick={() => setFines(fines.filter((_, j) => j !== i))}
                  aria-label={L("Fine ဖျက်မယ်", "Remove fine")}
                  className="rounded-lg px-2 font-bold text-[var(--danger)]"
                >
                  ✕
                </button>
              </div>
              {f.by && (
                <p className="mt-0.5 text-xs text-[var(--dim)]">
                  {L("ထည့်သူ", "By")} {f.by}
                  {f.at ? ` · ${fmtDateTime(f.at)}` : ""}
                </p>
              )}
            </div>
          ))}
          <button
            type="button"
            onClick={() => setFines([...fines, { amount: "", reason: "" }])}
            className="mt-1.5 text-sm font-bold text-[var(--accent)]"
          >
            + Fine {L("ထပ်ထည့်", "add")}
          </button>
        </div>
      </div>

      <div className="mt-4 rounded-xl bg-[var(--surface)] p-3 text-sm tabular-nums">
        <p className="flex justify-between"><span>{L("ရငွေ စုစုပေါင်း", "Total earnings")}</span><b>{ks(totalEarn)}</b></p>
        <p className="flex justify-between"><span>{L("နှုတ်ငွေ စုစုပေါင်း", "Total deductions")}</span><b>− {ks(totalDed)}</b></p>
        <p className="flex justify-between border-t border-[var(--border)] pt-1.5">
          <span>Net ({L("Adjustment မတိုင်ခင်", "before adjustment")})</span><b>{ks(netBeforeAdj)}</b>
        </p>
        <div className="mt-2 flex items-end gap-2">
          <div className="flex-1">
            <NumField
              label={L("Adjustment (+/− Ks)", "Adjustment (+/− Ks)")}
              value={adjustment}
              onChange={setAdjustment}
              allowNegative
              hint={L("ထောင်ဂဏန်း ဖြစ်အောင် ညှိရန်", "Round to a thousand figure")}
            />
          </div>
          <button
            type="button"
            onClick={() => setAdjustment(String(roundAdj))}
            className={`${btnGhost} whitespace-nowrap`}
          >
            {L(`ထောင်ဂဏန်း ညှိ (${roundAdj >= 0 ? "+" : ""}${num(roundAdj)})`, `Round to 1,000 (${roundAdj >= 0 ? "+" : ""}${num(roundAdj)})`)}
          </button>
        </div>
        <p className="mt-2 flex justify-between text-base">
          <span className="font-bold">Net Pay</span>
          <b className="text-[var(--accent)]">{ks(net)}</b>
        </p>
      </div>

      <div className="mt-3">
        <label className={labelCls} htmlFor="hrm-payslip-note">{L("မှတ်ချက်", "Note")}</label>
        <input
          {...FIELDS.savePayslip.note}
          id="hrm-payslip-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          className={`${inputCls} mt-1`}
          aria-label={L("မှတ်ချက်", "Note")}
        />
      </div>
      {error && (
        <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
      )}
      {sheetOpen && (
        <AttendanceSheetPanel
          employee={employee}
          payslip={payslip}
          period={period}
          canManage={false}
          ai={ai}
          onClose={() => setSheetOpen(false)}
          onChanged={() => qc.invalidateQueries({ queryKey: ["hrmHome"] })}
          onApplySummary={(s) => {
            setPresentDays(String(s.presentDays));
            setUnpaidDays(String(s.unpaidLeaveDays));
            setPaidDays(String(s.paidLeaveDays));
            setLateMin(String(s.lateMinutes));
            setEarlyMin(String(s.earlyOutMinutes));
            setTimeOtMin(String(s.timeOtMinutes));
            setDayOtMin(String(s.dayOtMinutes));
            setSheetOpen(false);
            setSheetNotice(
              L(
                "Attendance summary ဖြည့်ပြီးပါပြီ — အောက်က တွက်ချက်မှုကို စစ်ပြီး သိမ်းပါ။",
                "Attendance summary filled — check the calculation below, then Save.",
              ),
            );
          }}
        />
      )}
    </Sheet>
  );
}

function FineEditor({
  employee,
  payslip,
  period,
  onClose,
  onSaved,
}: {
  employee: Employee;
  payslip: Payslip | null;
  period: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const [error, setError] = useState("");
  const [fines, setFines] = useState<FineDraft[]>(
    (payslip?.fines ?? []).map((f) => ({ amount: String(f.amount), reason: f.reason, by: f.by, at: f.at })),
  );
  const n = (v: string) => Number(v) || 0;
  const save = useMutation({
    mutationFn: async () =>
      await api.savePayslipFines({
        payslipId: payslip?.id,
        userId: employee.id,
        period,
        fines: fines
          .filter((f) => n(f.amount) > 0 || f.reason.trim())
          .map((f) => ({ amount: Math.round(n(f.amount)), reason: f.reason.trim() })),
        viewerAuth,
      }),
    onSuccess: onSaved,
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });
  return (
    <Sheet
      title={`${employee.name} — Fine (${periodLabel(period)})`}
      onClose={onClose}
      footer={
        <div className="flex items-center gap-2">
          <p className="flex-1 text-sm tabular-nums text-[var(--dim)]">
            Fine {L("စုစုပေါင်း", "total")}{" "}
            <b className="text-[var(--danger)]">{ks(fines.reduce((s, f) => s + n(f.amount), 0))}</b>
          </p>
          <button type="button" onClick={onClose} className={btnGhost}>{L("မလုပ်တော့", "Cancel")}</button>
          <button
            type="button"
            disabled={save.isPending || payslip?.status === "paid"}
            onClick={() => {
              if (fines.some((f) => n(f.amount) > 0 && !f.reason.trim())) {
                setError(L("Fine တိုင်းမှာ အကြောင်းရင်း ရေးရပါမယ်", "Every Fine needs a reason"));
                return;
              }
              setError("");
              save.mutate();
            }}
            className={btnPrimary}
          >
            {save.isPending ? L("သိမ်းနေပါတယ်…", "Saving…") : L("သိမ်းမယ်", "Save")}
          </button>
        </div>
      }
    >
      <p className="text-sm text-[var(--dim)]">
        {L(
          "Fine ထည့်ရင် အကြောင်းရင်း မဖြစ်မနေ ရေးရပါမယ် — ဘယ်သူထည့်လဲ မှတ်တမ်းကျန်ပြီး Payslip မှာ ပေါ်ပါမယ်။ လစာ ပမာဏတွေကိုတော့ ဒီနေရာက မမြင်ရပါ။",
          "Every Fine needs a reason — who entered it is recorded and shown on the payslip. Salary amounts are not visible here.",
        )}
      </p>
      {payslip?.status === "paid" && (
        <p className="mt-2 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
          {L("ဒီလစာ ပေးပြီးသားပါ — Fine ပြင်လို့ မရတော့ပါ။", "This salary is already paid — fines are locked.")}
        </p>
      )}
      {fines.map((f, i) => (
        <div key={i} className="mt-2">
          <div className="flex gap-1.5">
            <input
              inputMode="numeric"
              value={f.amount}
              onChange={(e) => setFines(fines.map((x, j) => (j === i ? { ...x, amount: e.target.value.replace(/[^0-9]/g, "") } : x)))}
              placeholder="Ks"
              aria-label={`Fine ${i + 1} Ks`}
              className={`${inputCls} w-28 tabular-nums`}
            />
            <input
              value={f.reason}
              onChange={(e) => setFines(fines.map((x, j) => (j === i ? { ...x, reason: e.target.value } : x)))}
              placeholder={L("အကြောင်းရင်း (မဖြစ်မနေ)", "Reason (required)")}
              aria-label={`Fine ${i + 1} ${L("အကြောင်းရင်း", "reason")}`}
              className={`${inputCls} flex-1`}
            />
            <button
              type="button"
              onClick={() => setFines(fines.filter((_, j) => j !== i))}
              aria-label={L("Fine ဖျက်မယ်", "Remove fine")}
              className="rounded-lg px-2 font-bold text-[var(--danger)]"
            >
              ✕
            </button>
          </div>
          {f.by && (
            <p className="mt-0.5 text-xs text-[var(--dim)]">
              {L("ထည့်သူ", "By")} {f.by}
              {f.at ? ` · ${fmtDateTime(f.at)}` : ""}
            </p>
          )}
        </div>
      ))}
      <button
        type="button"
        onClick={() => setFines([...fines, { amount: "", reason: "" }])}
        className="mt-2 text-sm font-bold text-[var(--accent)]"
      >
        + Fine {L("ထပ်ထည့်", "add")}
      </button>
      {error && (
        <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
      )}
    </Sheet>
  );
}

function PayslipLines({ p }: { p: Payslip }) {
  const L = useL();
  const row = (label: string, amount: number | null, sub?: string, danger?: boolean) => (
    <p className="flex items-baseline justify-between gap-3 py-0.5">
      <span className="min-w-0">
        {label}
        {sub && <span className="block text-xs text-[var(--dim)]">{sub}</span>}
      </span>
      <b className={`tabular-nums ${danger ? "text-[var(--danger)]" : ""}`}>
        {amount === null ? "—" : ks(amount)}
      </b>
    </p>
  );
  if (p.amountsMasked) {
    return (
      <div className="text-sm">
        <p className="text-[var(--dim)]">
          {L("လစာ ပမာဏတွေ ဒီ account က မမြင်ရပါ — Fine ပဲ ပြထားပါတယ်။", "Salary amounts are not visible to this account — fines only.")}
        </p>
        {p.fines.length === 0 ? (
          <p className="mt-2">{L("Fine မရှိပါ", "No fines")}</p>
        ) : (
          p.fines.map((f, i) => (
            <div key={i}>{row(`Fine — ${f.reason}`, f.amount, f.by ? `${L("ထည့်သူ", "By")} ${f.by}` : undefined, true)}</div>
          ))
        )}
        {row(L("Fine စုစုပေါင်း", "Fine total"), p.fineTotal, undefined, true)}
      </div>
    );
  }
  return (
    <div className="text-sm">
      <p className="text-xs font-extrabold uppercase tracking-wide text-[var(--dim)]">
        {L("ရငွေ (Earnings)", "Earnings")}
      </p>
      {row("Basic", p.basic)}
      {row(
        "Transportation",
        p.transportationPaid,
        (p.transportationPaid ?? 0) > 0
          ? `${L("လာရက်", "Present")} ${num(p.presentDays)}/${num(p.workDaysPerMonth)}`
          : `${L("လာရက်", "Present")} ${num(p.presentDays)}/${num(p.workDaysPerMonth)} — ${num(p.transportationMinPercent)}% ${L("မပြည့်လို့ မရပါ", "not reached")}`,
        (p.transportationPaid ?? 0) === 0,
      )}
      {row(
        "Attendance",
        p.attendancePaid,
        (p.attendancePaid ?? 0) > 0
          ? undefined
          : L("ပျက်/ခွင့်ရက် ရှိလို့ ပျောက်ပါတယ်", "Lost — absent / leave day"),
        (p.attendancePaid ?? 0) === 0,
      )}
      {p.timeOtMinutes > 0 &&
        row(
          `Time OT (${fmtHours(p.timeOtPaidMinutes)})`,
          p.timeOtAmount,
          `${num(p.timeOtMinutes)} min → ${fmtHours(p.timeOtPaidMinutes)} × ${ks(p.timeOtRatePerHour ?? 0)}/hr`,
        )}
      {p.dayOtMinutes > 0 &&
        row(
          `Day OT (${fmtHours(p.dayOtPaidMinutes)})`,
          p.dayOtAmount,
          `${num(p.dayOtMinutes)} min → ${fmtHours(p.dayOtPaidMinutes)} × ${ks(p.dayOtRatePerHour ?? 0)}/hr`,
        )}
      {(p.targetBonus ?? 0) > 0 && row("Target Bonus", p.targetBonus)}
      {(p.clinicReimbursement ?? 0) > 0 &&
        row(
          L("ဆေးခန်းဖိုး ပြန်ပေး (Medical)", "Clinic fee reimbursement (Medical)"),
          p.clinicReimbursement,
          L("တစ်လ တစ်ခါ · အများဆုံး 10,000 Ks", "Once a month · up to 10,000 Ks"),
        )}
      {(p.annualLeavePayoutAmount ?? 0) > 0 &&
        row(
          `Annual Leave Payout (${num(p.annualLeavePayoutDays)} ${L("ရက် ကျန်", "unused days")})`,
          p.annualLeavePayoutAmount,
          `Basic ÷ ${num(p.workDaysPerMonth)} × ${num(p.annualLeavePayoutDays)}`,
        )}
      {p.extraEarnings.map((l, i) => (
        <div key={`e${i}`}>{row(l.label, l.amount)}</div>
      ))}
      <p className="mt-1 flex justify-between border-t border-[var(--border)] pt-1.5 font-bold">
        <span>{L("ရငွေ စုစုပေါင်း", "Total earnings")}</span>
        <span className="tabular-nums">{ks(p.totalEarnings ?? 0)}</span>
      </p>

      <p className="mt-3 text-xs font-extrabold uppercase tracking-wide text-[var(--dim)]">
        {L("နှုတ်ငွေ (Deductions)", "Deductions")}
      </p>
      {p.lateMinutes > 0 &&
        row(`Late (${num(p.lateMinutes)} min)`, p.lateDeduction, `${num(p.lateMinutes)} × ${num(p.lateRatePerMin)} Ks`, true)}
      {p.earlyOutMinutes > 0 &&
        row(
          `${L("Time out အစောပြန်", "Time out (early)")} (${num(p.earlyOutMinutes)} min)`,
          p.earlyOutDeduction,
          `${num(p.earlyOutMinutes)} × ${num(p.earlyOutRatePerMin)} Ks`,
          true,
        )}
      {p.effectiveUnpaidLeaveDays > 0 &&
        row(
          `Unpaid Leave (${num(p.effectiveUnpaidLeaveDays)} ${L("ရက်", "days")})`,
          p.unpaidLeaveDeduction,
          p.leaveUnpaidDays > 0
            ? `Basic ÷ ${num(p.workDaysPerMonth)} × ${num(p.effectiveUnpaidLeaveDays)} · ${L("Approve ပြီး Leave က", "from approved leave")} ${num(p.leaveUnpaidDays)} ${L("ရက်", "days")}`
            : `Basic ÷ ${num(p.workDaysPerMonth)} × ${num(p.effectiveUnpaidLeaveDays)}`,
          true,
        )}
      {p.fines.map((f, i) => (
        <div key={`f${i}`}>
          {row(`Fine — ${f.reason}`, f.amount, f.by ? `${L("ထည့်သူ", "By")} ${f.by}` : undefined, true)}
        </div>
      ))}
      {p.extraDeductions.map((l, i) => (
        <div key={`d${i}`}>{row(l.label, l.amount, undefined, true)}</div>
      ))}
      <p className="mt-1 flex justify-between border-t border-[var(--border)] pt-1.5 font-bold">
        <span>{L("နှုတ်ငွေ စုစုပေါင်း", "Total deductions")}</span>
        <span className="tabular-nums">− {ks(p.totalDeductions ?? 0)}</span>
      </p>
      {(p.adjustment ?? 0) !== 0 &&
        row(
          "Adjustment",
          p.adjustment,
          L("ထောင်ဂဏန်း ညှိထားပါတယ်", "Rounded to a thousand figure"),
        )}
      <p className="mt-2 flex items-baseline justify-between rounded-xl bg-[var(--surface-alt)] px-3 py-2.5">
        <span className="font-extrabold">Net Pay</span>
        <span className="text-lg font-extrabold tabular-nums text-[var(--accent)]">
          {ks(p.netPay ?? 0)}
        </span>
      </p>
      <p className="mt-2 text-xs tabular-nums text-[var(--dim)]">
        {L("လာရက်", "Present")} {num(p.presentDays)}/{num(p.workDaysPerMonth)}
        {p.effectiveUnpaidLeaveDays > 0 && ` · Unpaid ${num(p.effectiveUnpaidLeaveDays)}`}
        {p.effectivePaidLeaveDays > 0 && ` · ${L("လစာနဲ့ ခွင့်", "Paid leave")} ${num(p.effectivePaidLeaveDays)}`}
        {p.lateMinutes > 0 && ` · Late ${num(p.lateMinutes)} min`}
        {p.earlyOutMinutes > 0 && ` · Time out ${num(p.earlyOutMinutes)} min`}
        {p.timeOtMinutes > 0 && ` · Time OT ${fmtHours(p.timeOtPaidMinutes)}`}
        {p.dayOtMinutes > 0 && ` · Day OT ${fmtHours(p.dayOtPaidMinutes)}`}
      </p>
      {p.note && <p className="mt-1 text-xs text-[var(--dim)]">{L("မှတ်ချက်", "Note")}: {p.note}</p>}
    </div>
  );
}

function PayslipDetail({
  payslip,
  canManage,
  onClose,
  onChanged,
}: {
  payslip: Payslip;
  canManage: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const { visiblePaymentMethods, paymentLabel, settings } = useLocations();
  const [error, setError] = useState("");
  const [method, setMethod] = useState(visiblePaymentMethods[0]?.code ?? "cash");
  const [paidDate, setPaidDate] = useState(todayStr());
  const [confirmDelete, setConfirmDelete] = useState(false);

  const markPaid = useMutation({
    mutationFn: async () =>
      await api.markPayslipPaid({ payslipId: payslip.id, method, paidDate, viewerAuth }),
    onSuccess: onChanged,
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });
  const unmark = useMutation({
    mutationFn: async () => await api.unmarkPayslipPaid({ payslipId: payslip.id, viewerAuth }),
    onSuccess: onChanged,
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });
  const del = useMutation({
    mutationFn: async () => await api.deletePayslip({ payslipId: payslip.id, viewerAuth }),
    onSuccess: onChanged,
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });
  const busy = markPaid.isPending || unmark.isPending || del.isPending;

  return (
    <Sheet
      title={`Payslip — ${payslip.userName} (${periodLabel(payslip.period)})`}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center gap-2">
          {!payslip.amountsMasked && (
            <button type="button" onClick={() => window.print()} className={btnGhost}>
              🖨 {L("Print ထုတ်", "Print")}
            </button>
          )}
          <button type="button" onClick={onClose} className={`${btnGhost} ml-auto`}>
            {L("ပိတ်မယ်", "Close")}
          </button>
        </div>
      }
    >
      <div className="payslip-sheet rounded-xl bg-[var(--surface)] p-4">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="text-base font-extrabold text-[var(--text)]">
            {settings?.businessName ?? "Beauty & Me"} — Payslip
          </h3>
          <StatusBadge status={payslip.status} />
        </div>
        <p className="mt-1 text-sm text-[var(--dim)]">
          {payslip.userName}
          {payslip.roleName ? ` (${payslip.roleName})` : ""} · {L("လစာလ", "Month")} {periodLabel(payslip.period)} ·{" "}
          {payslip.otLevel === "senior" ? "Senior" : "Junior"} OT
        </p>
        {payslip.status === "paid" && payslip.paidAt && (
          <p className="text-sm font-semibold text-[var(--ok)]">
            {L("ပေးပြီး", "Paid")} {fmtDate(payslip.paidAt.slice(0, 10))} · {paymentLabel(payslip.paidMethod)}
            {payslip.paidBy ? ` · ${L("ပေးသူ", "by")} ${payslip.paidBy}` : ""}
          </p>
        )}
        <div className="mt-3">
          <PayslipLines p={payslip} />
        </div>
      </div>

      {payslip.attendanceSheet && (
        <div className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <p className="text-sm font-bold text-[var(--text)]">
            📎 {L("Attendance စာရွက်", "Attendance sheet")}
          </p>
          <p className="mt-0.5 break-all text-xs text-[var(--dim)]">
            {payslip.attendanceSheet.name}
            {payslip.attendanceSheet.by
              ? ` · ${L("attach လုပ်သူ", "attached by")} ${payslip.attendanceSheet.by}`
              : ""}
            {payslip.attendanceSheet.at
              ? ` · ${fmtDateTime(payslip.attendanceSheet.at)}`
              : ""}
          </p>
          {payslip.attendanceSheet.mime.startsWith("image/") ? (
            <a
              href={payslip.attendanceSheet.url}
              target="_blank"
              rel="noreferrer"
              aria-label={L("Attendance စာရွက် ပုံကြီး ကြည့်ရန်", "Open attendance sheet photo")}
            >
              <img
                src={payslip.attendanceSheet.url}
                alt={L("Attendance စာရွက်", "Attendance sheet")}
                className="mt-2 max-h-72 w-full rounded-lg border border-[var(--border)] object-contain"
              />
            </a>
          ) : (
            <a
              href={payslip.attendanceSheet.url}
              target="_blank"
              rel="noreferrer"
              className="mt-2 inline-block text-sm font-bold text-[var(--accent)] underline underline-offset-2"
            >
              {L("ဖိုင် ဖွင့်ကြည့်ရန်", "Open file")}
            </a>
          )}
        </div>
      )}

      {canManage && !payslip.amountsMasked && (
        <div className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          {payslip.status === "draft" ? (
            <>
              <p className="text-sm font-bold text-[var(--text)]">
                {L("လစာ ပေးပြီး မှတ်ရန်", "Mark salary paid")}
              </p>
              <p className="mt-0.5 text-xs text-[var(--dim)]">
                {L(
                  "Paid မှတ်လိုက်ရင် Salary Expense အဖြစ် အလိုအလျောက် ဝင်ပြီး P&L မှာ ပါပါမယ်။ Target Bonus က ၁၀ ရက်နေ့လောက်မှ ဖြည့်ရမှာဆို Bonus ဖြည့်ပြီးမှ Paid မှတ်ပါ။",
                  "Marking paid writes a Salary expense into P&L automatically. If Target Bonus is filled around the 10th, mark paid after filling it.",
                )}
              </p>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <div>
                  <label className={labelCls} htmlFor="hrm-paid-method">{L("ပေးချေနည်း", "Method")}</label>
                  <select
                    id="hrm-paid-method"
                    value={method}
                    onChange={(e) => setMethod(e.target.value)}
                    className={`${inputCls} mt-1 w-auto`}
                    aria-label={L("ပေးချေနည်း", "Method")}
                  >
                    {visiblePaymentMethods.map((m) => (
                      <option key={m.code} value={m.code}>{m.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelCls} htmlFor="hrm-paid-date">{L("ပေးတဲ့နေ့", "Paid date")}</label>
                  <input
                    id="hrm-paid-date"
                    type="date"
                    value={paidDate}
                    onChange={(e) => setPaidDate(e.target.value)}
                    className={`${inputCls} mt-1 w-auto`}
                    aria-label={L("ပေးတဲ့နေ့", "Paid date")}
                  />
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => { setError(""); markPaid.mutate(); }}
                  className={btnPrimary}
                >
                  {L(`Paid မှတ်မယ် (${ks(payslip.netPay ?? 0)})`, `Mark paid (${ks(payslip.netPay ?? 0)})`)}
                </button>
              </div>
              <div className="mt-3 border-t border-[var(--border)] pt-2">
                {confirmDelete ? (
                  <span className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-semibold text-[var(--danger)]">
                      {L("ဒီလစာစာရင်း ဖျက်မှာ သေချာလား?", "Delete this payslip?")}
                    </span>
                    <button type="button" disabled={busy} onClick={() => del.mutate()} className="rounded-lg bg-[var(--danger)] px-3 py-1.5 text-sm font-bold text-white">
                      {L("ဖျက်မယ်", "Delete")}
                    </button>
                    <button type="button" onClick={() => setConfirmDelete(false)} className={btnGhost}>
                      {L("မဖျက်တော့", "Keep")}
                    </button>
                  </span>
                ) : (
                  <button type="button" onClick={() => setConfirmDelete(true)} className="text-sm font-bold text-[var(--danger)]">
                    {L("လစာစာရင်း ဖျက်မယ်", "Delete payslip")}
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <p className="text-sm font-bold text-[var(--text)]">{L("Paid ပြန်ဖြုတ်ရန်", "Unmark paid")}</p>
              <p className="mt-0.5 text-xs text-[var(--dim)]">
                {L(
                  "Bonus ထပ်ဖြည့်ဖို့ / ပြင်ဖို့ Paid ပြန်ဖြုတ်ရင် Salary Expense လည်း ပြန်ပျက်ပါမယ် — ပြင်ပြီးမှ Paid ပြန်မှတ်ပါ။",
                  "Unmarking deletes the Salary expense too — edit (e.g. add Target Bonus), then mark paid again.",
                )}
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => { setError(""); unmark.mutate(); }}
                className={`${btnGhost} mt-2`}
              >
                {L("Paid ပြန်ဖြုတ်မယ်", "Unmark paid")}
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
      )}
    </Sheet>
  );
}

function MySalaryList({ data, compact }: { data?: HrmHome; compact?: boolean }) {
  const L = useL();
  const [period] = useState(currentPeriod());
  const home = useHrmHome(period);
  const d = data ?? home.data;
  const [detail, setDetail] = useState<Payslip | null>(null);

  if (!d)
    return (
      <p className="py-6 text-center text-[var(--dim)]">
        {home.isError
          ? home.error instanceof Error
            ? home.error.message
            : "Error"
          : L("ဖွင့်နေပါတယ်…", "Loading…")}
      </p>
    );
  return (
    <div className={compact ? "mt-3" : "mt-4"}>
      {!compact && (
        <p className="text-sm text-[var(--dim)]">
          {L("ကိုယ့်လစာပဲ ပြထားပါတယ် — သူများလစာ မမြင်ရပါ။", "Only your own salary is shown.")}
        </p>
      )}
      {d.myPayslips.length === 0 ? (
        <p className="mt-3 rounded-xl bg-[var(--surface)] px-4 py-8 text-center text-[var(--dim)]">
          {L("လစာစာရင်း မရှိသေးပါ", "No payslips yet")}
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {d.myPayslips.map((p) => (
            <li key={p.id} className={`${cardCls} !p-3`}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <div>
                  <p className="font-bold text-[var(--text)]">
                    {L("လစာလ", "Month")} {periodLabel(p.period)}
                  </p>
                  <p className="text-xs text-[var(--dim)]">
                    {L("လာရက်", "Present")} {num(p.presentDays)}/{num(p.workDaysPerMonth)}
                    {p.fineTotal > 0 && ` · Fine ${ks(p.fineTotal)}`}
                  </p>
                </div>
                <div className="ml-auto flex items-center gap-2">
                  <StatusBadge status={p.status} />
                  <span className="text-base font-extrabold tabular-nums text-[var(--text)]">
                    {ks(p.netPay ?? 0)}
                  </span>
                  <button type="button" onClick={() => setDetail(p)} className={btnGhost}>
                    Payslip
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {detail && (
        <PayslipDetail
          payslip={detail}
          canManage={false}
          onClose={() => setDetail(null)}
          onChanged={() => setDetail(null)}
        />
      )}
    </div>
  );
}

function SalarySetupView({ data, period }: { data: HrmHome; period: string }) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const qc = useQueryClient();
  const [editingId, setEditingId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState({
    basic: "",
    transport: "",
    attendance: "",
    otLevel: "junior" as "junior" | "senior",
    isPermanent: false,
    leaveStartDate: "",
  });

  const save = useMutation({
    mutationFn: async (userId: number) =>
      await api.saveEmployeeSalarySetup({
        userId,
        basic: Number(draft.basic) || 0,
        transportationAllowance: Number(draft.transport) || 0,
        attendanceAllowance: Number(draft.attendance) || 0,
        otLevel: draft.otLevel,
        isPermanent: draft.isPermanent,
        leaveStartDate: draft.isPermanent ? draft.leaveStartDate || null : draft.leaveStartDate || null,
        viewerAuth,
      }),
    onSuccess: () => {
      setError("");
      setEditingId(null);
      qc.invalidateQueries({ queryKey: ["hrmHome"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const openEdit = (emp: Employee) => {
    setEditingId(emp.id);
    setDraft({
      basic: String(emp.basic ?? 0),
      transport: String(emp.transportationAllowance ?? data.rules.defaultTransportation),
      attendance: String(emp.attendanceAllowance ?? data.rules.defaultAttendance),
      otLevel: emp.otLevel,
      isPermanent: emp.isPermanent,
      leaveStartDate: emp.leaveStartDate ?? "",
    });
  };

  return (
    <div className="mt-4">
      <p className="text-sm text-[var(--dim)]">
        {L(
          `ဝန်ထမ်းတစ်ယောက်ချင်း Basic, Transportation, Attendance နဲ့ OT အဆင့် (Junior/Senior) သတ်မှတ်ပါ။ လက်ရှိ Transportation ${ks(data.rules.defaultTransportation)}, Attendance ${ks(data.rules.defaultAttendance)} ပေးနေပါတယ်။`,
          `Set each employee's Basic, Transportation, Attendance and OT tier. Current defaults: Transportation ${ks(data.rules.defaultTransportation)}, Attendance ${ks(data.rules.defaultAttendance)}.`,
        )}
      </p>
      {error && (
        <p role="alert" className="mt-2 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
      )}
      <ul className="mt-3 space-y-2">
        {data.employees.map((emp) => (
          <li key={emp.id} className={`${cardCls} !p-3`}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <div className="min-w-0">
                <p className="font-bold text-[var(--text)]">
                  {emp.name}
                  {!emp.isActive && (
                    <span className="ml-2 text-xs font-semibold text-[var(--dim)]">{L("(အလုပ်ထွက်ပြီး)", "(inactive)")}</span>
                  )}
                </p>
                <p className="text-xs tabular-nums text-[var(--dim)]">
                  Basic {emp.basic === null ? L("မထည့်ရသေး", "not set") : ks(emp.basic)} · Transportation{" "}
                  {ks(emp.transportationAllowance ?? 0)} · Attendance {ks(emp.attendanceAllowance ?? 0)} ·{" "}
                  {emp.otLevel === "senior" ? "Senior" : "Junior"} OT
                  {emp.isPermanent
                    ? ` · 🌴 Permanent${emp.leaveStartDate ? ` · Leave ${L("စရက်", "from")} ${fmtDate(emp.leaveStartDate)}` : ""}`
                    : ""}
                </p>
              </div>
              <button type="button" onClick={() => openEdit(emp)} className={`${btnGhost} ml-auto`}>
                {L("ပြင်မယ်", "Edit")}
              </button>
            </div>
            {editingId === emp.id && (
              <div className="mt-3 border-t border-[var(--border)] pt-3">
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <NumField label="Basic (Ks)" value={draft.basic} onChange={(v) => setDraft({ ...draft, basic: v })} />
                  <NumField label="Transportation (Ks)" value={draft.transport} onChange={(v) => setDraft({ ...draft, transport: v })} />
                  <NumField label="Attendance (Ks)" value={draft.attendance} onChange={(v) => setDraft({ ...draft, attendance: v })} />
                  <div>
                    <label className={labelCls} htmlFor={`hrm-ot-${emp.id}`}>OT {L("အဆင့်", "tier")}</label>
                    <select
                      id={`hrm-ot-${emp.id}`}
                      value={draft.otLevel}
                      onChange={(e) => setDraft({ ...draft, otLevel: e.target.value as "junior" | "senior" })}
                      className={`${inputCls} mt-1`}
                      aria-label={`OT ${L("အဆင့်", "tier")}`}
                    >
                      <option value="junior">Junior — Time {ks(data.rules.juniorTimeOtRate)} / Day {ks(data.rules.juniorDayOtRate)}</option>
                      <option value="senior">Senior — Time {ks(data.rules.seniorTimeOtRate)} / Day {ks(data.rules.seniorDayOtRate)}</option>
                    </select>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap items-end gap-3 rounded-xl bg-[var(--surface-alt)] p-3">
                  <label className="flex cursor-pointer items-center gap-2 text-sm font-bold text-[var(--text)]">
                    <input
                      type="checkbox"
                      checked={draft.isPermanent}
                      onChange={(e) => setDraft({ ...draft, isPermanent: e.target.checked })}
                      aria-label={`${emp.name} Permanent`}
                      className="h-5 w-5 accent-[var(--accent)]"
                    />
                    🌴 Permanent {L("(Annual 7 + Medical 7 ရက်)", "(Annual 7 + Medical 7 days)")}
                  </label>
                  <div>
                    <label className={labelCls} htmlFor={`hrm-leave-start-${emp.id}`}>
                      {L("Leave စရက်", "Leave-start date")}
                    </label>
                    <input
                      id={`hrm-leave-start-${emp.id}`}
                      type="date"
                      value={draft.leaveStartDate}
                      onChange={(e) => setDraft({ ...draft, leaveStartDate: e.target.value })}
                      aria-label={`${emp.name} ${L("Leave စရက်", "Leave-start date")}`}
                      className={`${inputCls} mt-1`}
                    />
                  </div>
                  <p className="w-full text-xs text-[var(--dim)]">
                    {L(
                      "Permanent ပဲ Leave ရပါတယ် — တစ်လ 0.5 ရက် စုပြီး December မှာ 1 ရက် ထပ်ရလို့ တစ်နှစ် 7 ရက် ပြည့်ပါတယ်။",
                      "Only permanent staff get leave — 0.5 day/month plus 1 extra day in December = 7 days/year.",
                    )}
                  </p>
                </div>
                <div className="mt-2.5 flex gap-2">
                  <button
                    type="button"
                    disabled={save.isPending}
                    onClick={() => {
                      if (draft.isPermanent && !draft.leaveStartDate) {
                        setError(L("Permanent ဆို Leave စရက် ထည့်ရပါမယ်", "Permanent staff need a leave-start date"));
                        return;
                      }
                      setError("");
                      save.mutate(emp.id);
                    }}
                    className={btnPrimary}
                  >
                    {save.isPending ? L("သိမ်းနေပါတယ်…", "Saving…") : L("သိမ်းမယ်", "Save")}
                  </button>
                  <button type="button" onClick={() => setEditingId(null)} className={btnGhost}>
                    {L("မလုပ်တော့", "Cancel")}
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-[var(--dim)]">
        {L(`လက်ရှိလ ${periodLabel(period)} payslip တွေ ပြင်သိမ်းရင် setup အသစ် ပါသွားပါမယ်။`, `Re-saving a ${periodLabel(period)} payslip picks up the new setup.`)}
      </p>
    </div>
  );
}

function RulesView({ data, period }: { data: HrmHome; period: string }) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const qc = useQueryClient();
  const r = data.rules;
  const [form, setForm] = useState<Record<keyof Rules, string> | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const values: Record<keyof Rules, string> =
    form ??
    (Object.fromEntries(
      Object.entries(r).map(([k, v]) => [k, String(v)]),
    ) as Record<keyof Rules, string>);
  const set = (k: keyof Rules) => (v: string) => {
    setSaved(false);
    setForm({ ...values, [k]: v });
  };
  const save = useMutation({
    mutationFn: async () =>
      await api.saveHrmRules({
        lateRatePerMin: Number(values.lateRatePerMin) || 0,
        earlyOutRatePerMin: Number(values.earlyOutRatePerMin) || 0,
        workDaysPerMonth: Number(values.workDaysPerMonth) || 26,
        transportationMinPercent: Number(values.transportationMinPercent) || 0,
        juniorTimeOtRate: Number(values.juniorTimeOtRate) || 0,
        juniorDayOtRate: Number(values.juniorDayOtRate) || 0,
        seniorTimeOtRate: Number(values.seniorTimeOtRate) || 0,
        seniorDayOtRate: Number(values.seniorDayOtRate) || 0,
        defaultTransportation: Number(values.defaultTransportation) || 0,
        defaultAttendance: Number(values.defaultAttendance) || 0,
        viewerAuth,
      }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      setForm(null);
      qc.invalidateQueries({ queryKey: ["hrmHome"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const aiToggle = useMutation({
    mutationFn: async (enabled: boolean) =>
      await api.setHrmAiAttendanceEnabled({ enabled, viewerAuth }),
    onSuccess: () => {
      setError("");
      qc.invalidateQueries({ queryKey: ["hrmHome"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const summary: [string, string][] = [
    [L("Late နှုတ်", "Late deduction"), `${num(r.lateRatePerMin)} Ks/min`],
    [L("Time out (အစောပြန်) နှုတ်", "Time out deduction"), `${num(r.earlyOutRatePerMin)} Ks/min`],
    [L("တစ်လ အလုပ်ရက်", "Work days / month"), `${num(r.workDaysPerMonth)} ${L("ရက်", "days")}`],
    ["Transportation", `${L("လာရက်", "present")} ≥ ${num(r.transportationMinPercent)}% (${L("အနည်းဆုံး", "min")} ${Math.ceil((r.workDaysPerMonth * r.transportationMinPercent) / 100)} ${L("ရက်", "days")})`],
    ["Attendance", L("တစ်ရက်မှ မပျက်မှ ရမယ် (လစာနဲ့ ခွင့်ယူလည်း ပျောက်မယ်)", "Only with zero absent/leave days")],
    ["Unpaid Leave", `Basic ÷ ${num(r.workDaysPerMonth)} × ${L("ရက်", "days")}`],
    ["Junior OT", `Time ${ks(r.juniorTimeOtRate)}/hr · Day ${ks(r.juniorDayOtRate)}/hr`],
    ["Senior OT", `Time ${ks(r.seniorTimeOtRate)}/hr · Day ${ks(r.seniorDayOtRate)}/hr`],
    ["OT", L("၃၀ မိနစ် အပိုင်းလိုက် (၃၀ အောက် ၀ · ၃၀–၅၀ က ၃၀ မိနစ် · ၅၀ ကျော် ၁ နာရီ), အလုပ်ချိန် ၈ နာရီ ထမင်းစား ၁ နာရီ နှုတ်ပြီး", "30-min blocks (under 30 = 0, 30–50 = 30 min, over 50 = 1 hr), beyond 8 worked hours, lunch deducted")],
    ["Day OT", L("ကိုယ့်ပိတ်ရက် လာဆင်းတာ — attendance စာရွက်မှာ OT မှတ်ထားပြီး တစ်ပတ် ၇ ရက် ဆက်တိုက်ဆင်းမှ", "Working one's own off day — sheet-marked OT in a 7-consecutive-day week")],
    [L("Attendance စာရွက်", "Attendance sheet"), L("လကုန်ရင် တစ်ယောက်ချင်း 📎 attach လုပ်ပါ — Excel/CSV import က Late/Time out/OT auto တွက်ပေးပြီး preview စစ်ပြီးမှ အတည်ပြုရမယ်။ MIS နေ့ရဲ့ Late မနှုတ်ပါ၊ device OvTim ကို Time OT အဖြစ် မသုံးပါ (ထမင်းစား ၁ နာရီ မနှုတ်ထားလို့)။", "Attach each person's sheet at month end — Excel/CSV import auto-calculates Late/Time out/OT with a review preview before applying. MIS-day Late is never deducted; device OvTim is never Time OT (lunch not deducted).")],
    ["🌴 Leave", L("Permanent ပဲ Annual 7 ရက် + Medical 7 ရက် — တစ်လ 0.5 စု၊ December 1 ရက် ထပ်ရ (တစ်နှစ် 7 ပြည့်)။ Balance ကျော်ယူရင် ပိုတာ Unpaid Leave ဖြစ်ပြီး payslip ထဲ auto ဝင်တယ် (attendance summary နဲ့ နှစ်ခါ မနှုတ်)။ Medical ဆို ဆေးခန်းစာရွက် ပုံ လိုပြီး ဆေးခန်းဖိုး တစ်လ တစ်ခါ အများဆုံး 10,000 ပြန်ပေးတယ်။ နှစ်ကုန် ကျန် Annual က Basic ÷ 26 × ကျန်ရက် နဲ့ December payslip မှာ ပြန်ပေး၊ ကျန် Medical ပျောက်တယ်။", "Permanent only: Annual 7 + Medical 7 days — 0.5/month plus 1 extra day in December (= 7/yr). Beyond the accrued balance becomes Unpaid Leave and merges into the payslip (never double-counted with the attendance summary). Medical needs the clinic-paper photo; clinic fee reimbursed up to 10,000 once a month. Unused Annual pays out Basic ÷ 26 × unused on the December payslip; unused Medical expires.")],
    ["Payroll List", L("လအလိုက် ဝန်ထမ်းအားလုံး လစာ တစ်စာရင်းတည်း ကြည့်ပြီး Excel ထုတ်လို့ရတယ် (Admin) — လဟောင်းတွေလည်း ပြန်ကြည့်လို့ရတယ်။", "The whole month's payroll in one table with Excel export (Admin) — past months stay reviewable.")],
    [L("AI ပုံ auto ဖတ်", "AI photo read"), data.aiAttendance.enabled
      ? data.aiAttendance.keyConfigured
        ? L(`ဖွင့်ထားတယ် (${data.aiAttendance.model}) — attendance ပုံ attach လုပ်ရင် AI က summary auto ဖြည့်ပေးပြီး စစ်ပြင်အတည်ပြုပြီးမှ သိမ်းရမယ်။ မသေချာတဲ့ ဂဏန်း အဝါရောင် မှတ်ပြမယ်။`, `On (${data.aiAttendance.model}) — attaching an attendance photo auto-fills the summary for review/correction before saving. Uncertain figures are highlighted amber.`)
        : L("ဖွင့်ထားပေမယ့် API key မထည့်ရသေးဘူး — server (Render) မှာ ANTHROPIC_API_KEY ထည့်မှ အလုပ်လုပ်မယ်။ အခုတော့ လက်နဲ့ဖြည့်တဲ့ ပုံစံပဲ။", "On, but no API key yet — set ANTHROPIC_API_KEY on the server (Render) to activate. Manual entry until then.")
      : L("ပိတ်ထားတယ် — AI လုံးဝ မဖတ်ပါ၊ credit မကုန်ပါ၊ လက်နဲ့ဖြည့်တဲ့ ပုံစံပဲ။", "Off — no AI reads, no credit use, manual entry only.")],
  ];

  return (
    <div className="mt-4 space-y-4">
      <section className={cardCls} aria-label="HRM Rules">
        <h2 className="text-base font-extrabold text-[var(--text)]">{L("လစာ စည်းကမ်းများ", "Payroll rules")}</h2>
        <dl className="mt-2 space-y-1.5 text-sm">
          {summary.map(([k, v]) => (
            <div key={k} className="flex flex-wrap gap-x-3">
              <dt className="w-44 shrink-0 font-bold text-[var(--text)]">{k}</dt>
              <dd className="min-w-0 flex-1 text-[var(--dim)]">{v}</dd>
            </div>
          ))}
        </dl>
      </section>
      {data.canManage && (
        <section className={cardCls} aria-label={L("AI ပုံ auto ဖတ် ပိတ်/ဖွင့်", "AI photo read on/off")}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-extrabold text-[var(--text)]">
              🤖 {L("AI ပုံ auto ဖတ်", "AI photo auto-read")}
            </h2>
            <span
              className={`rounded-full px-2 py-0.5 text-xs font-bold ${
                data.aiAttendance.enabled
                  ? "bg-[var(--ok-bg)] text-[var(--ok)]"
                  : "bg-[var(--warn-bg)] text-[var(--warn)]"
              }`}
            >
              {data.aiAttendance.enabled ? L("ဖွင့်ထားတယ် (ON)", "ON") : L("ပိတ်ထားတယ် (OFF)", "OFF")}
            </span>
            <button
              type="button"
              disabled={aiToggle.isPending}
              onClick={() => aiToggle.mutate(!data.aiAttendance.enabled)}
              aria-pressed={data.aiAttendance.enabled}
              aria-label={L("AI ပုံ auto ဖတ် ပိတ်/ဖွင့် ခလုတ်", "Toggle AI photo auto-read")}
              className={`${data.aiAttendance.enabled ? btnGhost : btnPrimary} ml-auto`}
            >
              {aiToggle.isPending
                ? L("ပြောင်းနေပါတယ်…", "Switching…")
                : data.aiAttendance.enabled
                  ? L("AI ပိတ်မယ်", "Turn AI off")
                  : L("AI ဖွင့်မယ်", "Turn AI on")}
            </button>
          </div>
          <p className="mt-2 text-sm text-[var(--dim)]">
            {data.aiAttendance.keyConfigured
              ? L(
                  `API key ထည့်ထားပြီး (${data.aiAttendance.model}) — attendance ပုံ attach လုပ်ရင် AI က လက်ရေးအကျဉ်းကို အဓိကထားဖတ်ပြီး summary auto ဖြည့်ပေးမယ်၊ စစ်ပြင်ပြီး အတည်ပြုပြီးမှ သိမ်းရမယ်။ ပိတ်လိုက်ရင် AI လုံးဝ မဖတ်တော့ဘူး၊ credit မကုန်ဘူး၊ လက်နဲ့ဖြည့်တဲ့ ပုံစံပဲ ပြန်ဖြစ်မယ်။ ပုံက Anthropic (Claude) ဆီ ပို့ရတာမို့ ဝန်ထမ်း နာမည်/အလုပ်ချိန်တွေ ပါသွားမယ် (လစာ ပမာဏ မပါပါ)။`,
                  `API key is set (${data.aiAttendance.model}) — attaching an attendance photo lets AI read it (handwritten summary first) and auto-fill the summary for your review/correction before saving. Turning it off stops all AI reads and credit use; manual entry only. The photo is sent to Anthropic (Claude), so the employee name/work times leave the server (no salary amounts).`,
                )
              : L(
                  "API key မထည့်ရသေးဘူး — Render မှာ ANTHROPIC_API_KEY (POS အတွက် သီးသန့် key) ထည့်ပြီးမှ AI အလုပ်လုပ်မယ်။ Key မရှိသေးသရွေ့ ခလုတ် ဖွင့်ထားလည်း ဘာမှ မဖြစ်ပါ၊ credit မကုန်ပါ၊ လက်နဲ့ဖြည့်တဲ့ ပုံစံပဲ။ Key ကို chat မှာ မပို့ပါနဲ့ — Render မှာပဲ ကိုယ်တိုင် ထည့်ပါ။",
                  "API key မထည့်ရသေးဘူး (not set yet) — set ANTHROPIC_API_KEY (a separate POS key) on Render to activate AI. Until then the switch does nothing, no credit is used, and manual entry works as now. Never send the key in chat — set it on Render yourself.",
                )}
          </p>
          <p className="mt-1 text-xs text-[var(--dim)]">
            {L(
              "AI ဖတ်ခွင့်က Roles မှာ hrm.ai_attendance သီးသန့် ခလုတ် ရှိတယ် (Admin ပဲ ပုံမှန်) — ဖတ်တိုင်း ဘယ်သူ/ဘယ်အချိန် မှတ်တမ်း ကျန်မယ်။",
              "Triggering an AI read needs its own Roles toggle, hrm.ai_attendance (Admin by default) — every read is logged with who/when.",
            )}
          </p>
        </section>
      )}
      {data.canManage && (
        <section className={cardCls} aria-label={L("HRM Rules ပြင်ရန်", "Edit HRM rules")}>
          <h2 className="text-base font-extrabold text-[var(--text)]">{L("နှုန်းတွေ ပြင်ရန်", "Edit rates")}</h2>
          <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            <NumField label={L("Late ၁ မိနစ် (Ks)", "Late per min (Ks)")} value={values.lateRatePerMin} onChange={set("lateRatePerMin")} />
            <NumField label={L("Time out ၁ မိနစ် (Ks)", "Time out per min (Ks)")} value={values.earlyOutRatePerMin} onChange={set("earlyOutRatePerMin")} />
            <NumField label={L("တစ်လ အလုပ်ရက်", "Work days / month")} value={values.workDaysPerMonth} onChange={set("workDaysPerMonth")} />
            <NumField label={L("Transportation အနည်းဆုံး %", "Transportation min %")} value={values.transportationMinPercent} onChange={set("transportationMinPercent")} />
            <NumField label="Junior Time OT /hr" value={values.juniorTimeOtRate} onChange={set("juniorTimeOtRate")} />
            <NumField label="Junior Day OT /hr" value={values.juniorDayOtRate} onChange={set("juniorDayOtRate")} />
            <NumField label="Senior Time OT /hr" value={values.seniorTimeOtRate} onChange={set("seniorTimeOtRate")} />
            <NumField label="Senior Day OT /hr" value={values.seniorDayOtRate} onChange={set("seniorDayOtRate")} />
            <NumField label={L("Transportation ပုံမှန် (Ks)", "Default Transportation (Ks)")} value={values.defaultTransportation} onChange={set("defaultTransportation")} />
            <NumField label={L("Attendance ပုံမှန် (Ks)", "Default Attendance (Ks)")} value={values.defaultAttendance} onChange={set("defaultAttendance")} />
          </div>
          {error && (
            <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
          )}
          <div className="mt-3 flex items-center gap-3">
            <button type="button" disabled={save.isPending} onClick={() => save.mutate()} className={btnPrimary}>
              {save.isPending ? L("သိမ်းနေပါတယ်…", "Saving…") : L("သိမ်းမယ်", "Save")}
            </button>
            {saved && <span className="text-sm font-bold text-[var(--ok)]">{L("သိမ်းပြီးပါပြီ ✓", "Saved ✓")}</span>}
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">
            {L(
              `နှုန်းပြောင်းရင် သိမ်းပြီးသား payslip တွေ မပြောင်းပါ — ပြင်သိမ်းတဲ့ payslip ကမှ နှုန်းအသစ် ပါသွားပါမယ်။ (${periodLabel(period)})`,
              `Saved payslips keep their rates — re-saving a payslip applies the new rates. (${periodLabel(period)})`,
            )}
          </p>
        </section>
      )}
    </div>
  );
}

/** Attendance sheet panel (Pyae, 2026-12-12): attach the employee's
 * monthly fingerprint sheet to the payslip as evidence and turn it
 * into a reviewable summary that drives the existing payslip
 * calculation. Real workflow: staff re-check their printed sheet,
 * handwrite the summary at the bottom (Day OT · Time OT · Late ·
 * Unpaid Leave · Time out), photo it and send it to Pyae — so the
 * photo sits beside the summary fields and the Admin types/confirms
 * the handwritten figures; handwriting OCR is never trusted for
 * those numbers. Excel/CSV import parses the printed rows
 * deterministically in the browser into the same preview. Nothing
 * applies until the Admin checks the preview and taps Apply: from
 * the editor Apply fills the editor fields; from the payroll list
 * Apply saves the payslip directly (bonus/fines/extras kept). */
type SummaryDraft = {
  presentDays: string;
  unpaidLeaveDays: string;
  paidLeaveDays: string;
  lateMinutes: string;
  earlyOutMinutes: string;
  timeOtMinutes: string;
  dayOtMinutes: string;
};

function AttendanceSheetPanel({
  employee,
  payslip,
  period,
  canManage,
  ai,
  onClose,
  onChanged,
  onApplySummary,
}: {
  employee: Employee;
  payslip: Payslip | null;
  period: string;
  canManage: boolean;
  ai: AiAttendanceState;
  onClose: () => void;
  onChanged: () => void;
  onApplySummary?: (s: {
    presentDays: number;
    unpaidLeaveDays: number;
    paidLeaveDays: number;
    lateMinutes: number;
    earlyOutMinutes: number;
    timeOtMinutes: number;
    dayOtMinutes: number;
  }) => void;
}) {
  const L = useL();
  const { viewerAuth } = useAuth();
  const hrmToken = useContext(HrmTokenContext);
  const fileRef = useRef<HTMLInputElement>(null);
  const [sheet, setSheet] = useState(payslip?.attendanceSheet ?? null);
  const [busy, setBusy] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiResult, setAiResult] = useState<AiReadResult | null>(null);
  const [aiLow, setAiLow] = useState<string[]>([]);
  const [lastPhoto, setLastPhoto] = useState<{
    dataBase64: string;
    mimeType: string;
    name: string;
  } | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [applied, setApplied] = useState(false);
  const [extract, setExtract] = useState<AttendanceExtract | null>(null);
  const [summary, setSummary] = useState<AttendanceSummary | null>(null);
  const [draft, setDraft] = useState<SummaryDraft | null>(null);
  const [showRows, setShowRows] = useState(false);
  const [dayOtDaysStr, setDayOtDaysStr] = useState("");
  const [timeOtHoursStr, setTimeOtHoursStr] = useState("");
  const [earlyHoursStr, setEarlyHoursStr] = useState("");

  const n = (v: string) => {
    const x = Number(v);
    return Number.isFinite(x) ? x : 0;
  };

  const clearAi = () => {
    setAiResult(null);
    setAiLow([]);
  };
  const touch = (key: string) =>
    setAiLow((prev) => prev.filter((k) => k !== key));

  /** AI preview: fill the same summary fields from the AI read.
   * Low-confidence (or unreadable) figures keep the current
   * payslip value and stay amber-highlighted until edited —
   * nothing applies until the Admin confirms below. */
  const showAiSummary = (r: AiReadResult) => {
    const cur = {
      presentDays: payslip?.presentDays ?? 0,
      unpaidLeaveDays: payslip?.unpaidLeaveDays ?? 0,
      paidLeaveDays: payslip?.paidLeaveDays ?? 0,
      lateMinutes: payslip?.lateMinutes ?? 0,
      earlyOutMinutes: payslip?.earlyOutMinutes ?? 0,
      timeOtMinutes: payslip?.timeOtMinutes ?? 0,
      dayOtMinutes: payslip?.dayOtMinutes ?? 0,
    };
    const pick = (
      f: { value: number | null; confidence: string },
      fallback: number,
    ) => (f.value === null ? fallback : f.value);
    const low: string[] = [];
    const mark = (
      key: string,
      f: { value: number | null; confidence: string },
    ) => {
      if (f.confidence === "low" || f.value === null) low.push(key);
    };
    mark("presentDays", r.presentDays);
    mark("unpaidLeaveDays", r.unpaidLeaveDays);
    mark("paidLeaveDays", r.paidLeaveDays);
    mark("lateMinutes", r.lateMinutes);
    mark("earlyOutMinutes", r.timeOutMinutes);
    mark("timeOtMinutes", r.timeOtMinutes);
    mark("dayOtMinutes", r.dayOtDays);
    const dayOtMinutes =
      r.dayOtDays.value === null
        ? cur.dayOtMinutes
        : Math.round(r.dayOtDays.value * 480);
    const timeOtMinutes = Math.round(pick(r.timeOtMinutes, cur.timeOtMinutes));
    const earlyOutMinutes = Math.round(
      pick(r.timeOutMinutes, cur.earlyOutMinutes),
    );
    setExtract(null);
    setSummary(null);
    setAiResult(r);
    setAiLow(low);
    setDraft({
      presentDays: String(pick(r.presentDays, cur.presentDays)),
      unpaidLeaveDays: String(pick(r.unpaidLeaveDays, cur.unpaidLeaveDays)),
      paidLeaveDays: String(pick(r.paidLeaveDays, cur.paidLeaveDays)),
      lateMinutes: String(Math.round(pick(r.lateMinutes, cur.lateMinutes))),
      earlyOutMinutes: String(earlyOutMinutes),
      timeOtMinutes: String(timeOtMinutes),
      dayOtMinutes: String(dayOtMinutes),
    });
    setDayOtDaysStr(String(dayOtMinutes / 480));
    setTimeOtHoursStr(String(timeOtMinutes / 60));
    setEarlyHoursStr(String(earlyOutMinutes / 60));
  };

  const showSummary = (ex: AttendanceExtract, handwrittenTrusted = true) => {
    clearAi();
    const s = summarizeAttendance(ex, {
      employeeName: employee.name,
      period,
      handwrittenTrusted,
    });
    setExtract(ex);
    setSummary(s);
    setDraft({
      presentDays: String(s.presentDays),
      unpaidLeaveDays: String(s.unpaidLeaveDays),
      paidLeaveDays: String(s.paidLeaveDays),
      lateMinutes: String(s.lateMinutes),
      earlyOutMinutes: String(s.earlyOutMinutes),
      timeOtMinutes: String(s.timeOtMinutes),
      dayOtMinutes: String(s.dayOtMinutes),
    });
    setDayOtDaysStr(String(s.dayOtMinutes / 480));
    setTimeOtHoursStr(String(s.timeOtMinutes / 60));
    setEarlyHoursStr(String(s.earlyOutMinutes / 60));
  };

  const manualSummary = () => {
    clearAi();
    setExtract(null);
    setSummary(null);
    setDraft({
      presentDays: String(payslip?.presentDays ?? 0),
      unpaidLeaveDays: String(payslip?.unpaidLeaveDays ?? 0),
      paidLeaveDays: String(payslip?.paidLeaveDays ?? 0),
      lateMinutes: String(payslip?.lateMinutes ?? 0),
      earlyOutMinutes: String(payslip?.earlyOutMinutes ?? 0),
      timeOtMinutes: String(payslip?.timeOtMinutes ?? 0),
      dayOtMinutes: String(payslip?.dayOtMinutes ?? 0),
    });
    setDayOtDaysStr(String((payslip?.dayOtMinutes ?? 0) / 480));
    setTimeOtHoursStr(String((payslip?.timeOtMinutes ?? 0) / 60));
    setEarlyHoursStr(String((payslip?.earlyOutMinutes ?? 0) / 60));
    setNote(
      L(
        "စာရွက်အောက်က လက်ရေးအကျဉ်းအတိုင်း ဖြည့်ပါ — Day OT (ရက်)၊ Time OT (နာရီ)၊ Late (မိနစ်)၊ Time out (နာရီ/မိနစ်)၊ Unpaid Leave (ရက်)။",
        "Fill from the handwritten summary at the bottom of the sheet — Day OT (days), Time OT (hours), Late (minutes), Time out (hours/minutes), Unpaid Leave (days).",
      ),
    );
  };

  async function onPickFile(file: File | undefined) {
    if (!file) return;
    setError("");
    setNote("");
    setApplied(false);
    if (file.size > 10 * 1024 * 1024) {
      setError(L("ဖိုင် 10MB ထက် ကြီးနေပါတယ် — ပိုသေးတာ တင်ပါ", "File is over 10MB — upload a smaller one"));
      return;
    }
    const lower = file.name.toLowerCase();
    const isSpreadsheet =
      lower.endsWith(".xlsx") || lower.endsWith(".xls") || lower.endsWith(".csv");
    const isPhoto =
      file.type === "image/jpeg" ||
      file.type === "image/png" ||
      file.type === "image/webp";
    setBusy(true);
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      const mime = isSpreadsheet
        ? lower.endsWith(".csv")
          ? "text/csv"
          : lower.endsWith(".xls")
            ? "application/vnd.ms-excel"
            : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : mimeType;
      if (isPhoto) {
        setLastPhoto({ dataBase64, mimeType, name: file.name });
        setAiBusy(true);
        try {
          // Evidence = original file; AI copy downscaled under
          // Anthropic's per-image limit.
          const aiFile = await downscalePhotoForAi(file, file.name);
          const r = await api.analyzeAttendanceSheet({
            userId: employee.id,
            period,
            file: { dataBase64, mimeType, name: file.name },
            ...(aiFile ? { aiFile } : {}),
            hrmToken,
            viewerAuth,
          });
          setSheet({ ...r.sheet, by: "", at: null });
          if (r.ai) showAiSummary(r.ai);
          else manualSummary();
          // A failed AI read (note carries Anthropic's exact
          // error) shows in the red banner, not the green one.
          if (r.aiStatus === "failed") setError(r.note);
          else setNote(r.note);
          onChanged();
        } finally {
          setAiBusy(false);
        }
        return;
      }
      // PDF / WebP / Excel / CSV: attach as evidence first.
      const r = await api.setPayslipAttendanceSheet({
        userId: employee.id,
        period,
        file: { dataBase64, mimeType: mime, name: file.name },
        viewerAuth,
      });
      setSheet(r.sheet ? { ...r.sheet, by: "", at: null } : null);
      onChanged();
      if (!isSpreadsheet) {
        manualSummary();
        setNote(
          L(
            "ဖိုင်ကို သက်သေအဖြစ် attach လုပ်ပြီးပါပြီ — လက်ရေးအကျဉ်းအတိုင်း summary ဖြည့်ပါ။",
            "File attached as evidence — fill the summary from the handwritten figures.",
          ),
        );
        return;
      }
      // Parse the device report in the browser and preview the summary.
      let grid: unknown[][];
      if (lower.endsWith(".csv")) {
        grid = parseCsv(await file.text());
      } else {
        const XLSX = await import("xlsx");
        const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), {
          type: "array",
        });
        const sheetName = wb.SheetNames[0];
        const ws = sheetName ? wb.Sheets[sheetName] : undefined;
        if (!ws) throw new Error(L("ဖိုင်ထဲမှာ sheet မတွေ့ပါ", "No sheet found in the file"));
        grid = XLSX.utils.sheet_to_json<unknown[]>(ws, {
          header: 1,
          raw: true,
          defval: "",
        });
      }
      const ex = gridToAttendanceExtract(grid);
      if (!ex) {
        setError(
          L(
            "ဖိုင် attach လုပ်ပြီးပါပြီ ဒါပေမယ့် attendance အတန်းတွေ ဖတ်လို့ မရပါ — Date / ArrTim / LateHrs ကော်လံတွေ ပါတဲ့ fingerprint report ဟုတ်/မဟုတ် စစ်ပါ၊ summary ကို လက်နဲ့ ဖြည့်လို့ရပါတယ်။",
            "File attached, but no attendance rows could be read — check it is the fingerprint report with Date / ArrTim / LateHrs columns; the summary can still be filled by hand.",
          ),
        );
        return;
      }
      setNote(
        L(
          `ဖိုင် attach လုပ်ပြီး အတန်း ${num(ex.rows.length)} တန်း ဖတ်ပြီးပါပြီ — summary ကို စစ်ပြီးမှ အတည်ပြုပါ။`,
          `File attached and ${ex.rows.length} rows read — check the summary before applying.`,
        ),
      );
      showSummary(ex);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  const removeSheet = useMutation({
    mutationFn: async () =>
      await api.setPayslipAttendanceSheet({
        userId: employee.id,
        period,
        viewerAuth,
      }),
    onSuccess: () => {
      clearAi();
      setLastPhoto(null);
      setSheet(null);
      setNote(L("စာရွက် ဖြုတ်ပြီးပါပြီ", "Sheet removed"));
      onChanged();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  /** "AI နဲ့ ဖတ်မယ်" on an attached photo / retry after a failed
   * read. Bytes come from the last picked photo, else by fetching
   * the attached image (ctx.blobs has no read-bytes API server-side). */
  async function runAiRead() {
    setError("");
    setAiBusy(true);
    try {
      let photo = lastPhoto;
      if (!photo && sheet?.mime.startsWith("image/")) {
        const res = await fetch(sheet.url);
        if (!res.ok) throw new Error("fetch failed");
        const blob = await res.blob();
        const f = new File([blob], sheet.name, { type: sheet.mime });
        const { dataBase64, mimeType } = await fileToBase64(f);
        photo = { dataBase64, mimeType, name: sheet.name };
        setLastPhoto(photo);
      }
      if (!photo) {
        setError(
          L(
            "ပုံ မတွေ့ပါ — စာရွက် ပုံ အရင် attach လုပ်ပါ",
            "No photo found — attach the sheet photo first",
          ),
        );
        return;
      }
      // AI copy downscaled under Anthropic's per-image limit;
      // the attached evidence is untouched.
      const aiPhoto =
        (await downscalePhotoForAi(
          base64ToBlob(photo.dataBase64, photo.mimeType),
          photo.name,
        )) ?? photo;
      const r = await api.readAttendanceSheetAi({
        userId: employee.id,
        period,
        file: aiPhoto,
        hrmToken,
        viewerAuth,
      });
      if (r.ai) showAiSummary(r.ai);
      else if (!draft) manualSummary();
      if (r.aiStatus === "failed") setError(r.note);
      else setNote(r.note);
    } catch {
      setError(
        L(
          "AI ဖတ်ဖို့ ပုံ ယူလို့ မရပါ — ပုံကို ပြန် attach လုပ်ပြီး စမ်းပါ၊ ဒါမှမဟုတ် summary ကို လက်နဲ့ ဖြည့်ပါ။",
          "Could not load the photo for AI read — re-attach it and retry, or fill the summary by hand.",
        ),
      );
    } finally {
      setAiBusy(false);
    }
  }

  const applySave = useMutation({
    mutationFn: async (s: {
      presentDays: number;
      unpaidLeaveDays: number;
      paidLeaveDays: number;
      lateMinutes: number;
      earlyOutMinutes: number;
      timeOtMinutes: number;
      dayOtMinutes: number;
    }) =>
      await api.savePayslip({
        payslipId: payslip?.id,
        userId: employee.id,
        period,
        ...s,
        targetBonus: payslip?.targetBonus ?? 0,
        extraEarnings: payslip?.extraEarnings ?? [],
        extraDeductions: payslip?.extraDeductions ?? [],
        fines: (payslip?.fines ?? []).map((f) => ({
          amount: f.amount,
          reason: f.reason,
        })),
        adjustment: payslip?.adjustment ?? 0,
        note: payslip?.note ?? "",
        viewerAuth,
      }),
    onSuccess: () => {
      setApplied(true);
      onChanged();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Error"),
  });

  const draftNumbers = draft
    ? {
        presentDays: n(draft.presentDays),
        unpaidLeaveDays: n(draft.unpaidLeaveDays),
        paidLeaveDays: n(draft.paidLeaveDays),
        lateMinutes: Math.round(n(draft.lateMinutes)),
        earlyOutMinutes: Math.round(n(draft.earlyOutMinutes)),
        timeOtMinutes: Math.round(n(draft.timeOtMinutes)),
        dayOtMinutes: Math.round(n(draft.dayOtMinutes)),
      }
    : null;
  const canApply = !!draftNumbers && (!!onApplySummary || canManage);
  const paidLocked = payslip?.status === "paid" && !onApplySummary;

  return (
    <Sheet
      title={`📎 ${employee.name} — ${L("Attendance စာရွက်", "Attendance sheet")} (${periodLabel(period)})`}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onClose} className={`${btnGhost} ml-auto`}>
            {L("ပိတ်မယ်", "Close")}
          </button>
          {canApply && draftNumbers && (
            <button
              type="button"
              disabled={busy || applySave.isPending || paidLocked}
              onClick={() => {
                setError("");
                if (onApplySummary) onApplySummary(draftNumbers);
                else applySave.mutate(draftNumbers);
              }}
              className={btnPrimary}
            >
              {applySave.isPending
                ? L("သိမ်းနေပါတယ်…", "Saving…")
                : onApplySummary
                  ? L("Summary အတည်ပြုပြီး ဖြည့်မယ်", "Confirm summary & fill")
                  : L("Summary အတည်ပြုပြီး လစာ တွက်သိမ်းမယ်", "Confirm summary & save payslip")}
            </button>
          )}
        </div>
      }
    >
      <p className="text-sm text-[var(--dim)]">
        {L(
          "ဝန်ထမ်းက ကိုယ့်စာရွက် ပြန်စစ်ပြီး အောက်မှာ လက်ရေးအကျဉ်း (Day OT · Time OT · Late · Unpaid Leave · Time out) ရေးထားတဲ့ ပုံ/PDF ကို attach လုပ်ပါ — AI က ပုံဖတ်ပြီး အဲ့ဂဏန်းတွေ auto ဖြည့်ပေးမယ် (မသေချာတာ အဝါရောင် မှတ်ပြမယ်) — ပုံနဲ့ တိုက်စစ်ပြင်ပြီး အတည်ပြုမှ လစာ auto တွက်သိမ်းပါမယ်။ Excel/CSV import ဆိုလည်း printed အတန်းတွေကနေ auto တွက်ပြီး preview ပြပါမယ်။ ဘာမှ မျက်စိမှိတ် မသိမ်းပါ။",
          "Attach the photo/PDF of the sheet the staff member re-checked, with their handwritten summary at the bottom (Day OT · Time OT · Late · Unpaid Leave · Time out) — AI reads the photo and auto-fills the summary (handwritten figures first, uncertain ones highlighted), you check/correct beside the photo, and confirming auto-calculates the payslip. Excel/CSV import computes from the printed rows into the same preview. Nothing saves blind.",
        )}
      </p>

      {sheet ? (
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <p className="break-all text-sm font-semibold text-[var(--text)]">
            📎 {sheet.name}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <a
              href={sheet.url}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-semibold text-[var(--text)]"
            >
              {L("ဖိုင် ဖွင့်ကြည့်ရန်", "Open file")}
            </a>
            <button
              type="button"
              disabled={busy || removeSheet.isPending}
              onClick={() => removeSheet.mutate()}
              className="rounded-lg px-3 py-2 text-sm font-bold text-[var(--danger)]"
            >
              {L("စာရွက် ဖြုတ်မယ်", "Remove sheet")}
            </button>
          </div>
        </div>
      ) : (
        <p className="mt-3 rounded-xl bg-[var(--surface)] px-3 py-2.5 text-sm text-[var(--dim)]">
          {L("ဒီလအတွက် စာရွက် မ attach ရသေးပါ", "No sheet attached for this month yet")}
        </p>
      )}

      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,application/pdf,.xlsx,.xls,.csv"
        className="hidden"
        aria-label={L("Attendance စာရွက် ဖိုင် ရွေးရန်", "Choose attendance sheet file")}
        onChange={(e) => void onPickFile(e.target.files?.[0])}
      />
      <div className="mt-3 flex flex-wrap gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
          className={btnPrimary}
        >
          {busy
            ? aiBusy
              ? L("AI ဖတ်နေပါတယ်… (၁၀–၃၀ စက္ကန့်)", "AI reading… (10–30s)")
              : L("ဖတ်နေပါတယ်…", "Reading…")
            : sheet
              ? L("စာရွက် အသစ် တင်/import", "Upload / import new sheet")
              : L("စာရွက် တင်/import လုပ်မယ်", "Upload / import sheet")}
        </button>
        <button type="button" disabled={busy} onClick={manualSummary} className={btnGhost}>
          {L("Summary လက်နဲ့ ဖြည့်မယ်", "Fill summary by hand")}
        </button>
      </div>
      <p className="mt-1.5 text-xs text-[var(--dim)]">
        {L(
          "ပုံ (JPG/PNG) · PDF · Excel (.xlsx/.xls) · CSV — fingerprint report ရဲ့ Date/ArrTim/LateHrs/EarlHrs/PrsAbs ကော်လံတွေ ပါရပါမယ်။",
          "Photo (JPG/PNG) · PDF · Excel (.xlsx/.xls) · CSV — the fingerprint report with Date/ArrTim/LateHrs/EarlHrs/PrsAbs columns.",
        )}
      </p>

      <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-bold text-[var(--text)]">
            🤖 {L("AI ပုံ auto ဖတ်", "AI photo auto-read")}
          </p>
          <button
            type="button"
            disabled={
              busy ||
              aiBusy ||
              !ai.enabled ||
              !ai.keyConfigured ||
              !ai.canUse ||
              !(sheet?.mime.startsWith("image/") || lastPhoto)
            }
            onClick={() => void runAiRead()}
            className={`${btnGhost} ml-auto`}
            aria-label={L("AI နဲ့ attendance ပုံ ဖတ်မယ်", "Read attendance photo with AI")}
          >
            {aiBusy
              ? L("AI ဖတ်နေပါတယ်… (၁၀–၃၀ စက္ကန့် ကြာနိုင်တယ်)", "AI reading… (may take 10–30s)")
              : aiResult
                ? L("AI ပြန်ဖတ်မယ်", "Re-read with AI")
                : L("AI နဲ့ ဖတ်မယ်", "Read with AI")}
          </button>
        </div>
        <p className="mt-1 text-xs text-[var(--dim)]">
          {!ai.enabled
            ? L(
                "AI ပိတ်ထားပါတယ် — HRM Rules မှာ ပြန်ဖွင့်လို့ရတယ်။ အခုတော့ လက်နဲ့ဖြည့်တဲ့ ပုံစံပဲ၊ credit မကုန်ပါ။",
                "AI is off — turn it on in HRM Rules. Manual entry only for now, no credit use.",
              )
            : !ai.keyConfigured
              ? L(
                  "API key မထည့်ရသေးဘူး — Render မှာ ANTHROPIC_API_KEY ထည့်ပြီးမှ AI ဖတ်လို့ ရပါမယ်။ အခုတော့ လက်နဲ့ဖြည့်ပါ။",
                  "API key မထည့်ရသေးဘူး — set ANTHROPIC_API_KEY on Render first. Fill by hand for now.",
                )
              : !ai.canUse
                ? L(
                    "ဒီ account မှာ AI ဖတ်ခွင့် မရှိပါ (hrm.ai_attendance) — လက်နဲ့ဖြည့်ပါ။",
                    "This account cannot trigger AI reads (hrm.ai_attendance) — fill by hand.",
                  )
                : sheet?.mime.startsWith("image/") || lastPhoto
                  ? L(
                      "ပုံ attach လုပ်ရင် AI က လက်ရေးအကျဉ်းကို အဓိကထားဖတ်ပြီး summary auto ဖြည့်ပေးမယ် — စစ်ပြင်ပြီး အတည်ပြုပြီးမှ သိမ်းရမယ်။ MIS နေ့ Late မနှုတ်ပါ၊ OvTim ကို Time OT အဖြစ် မသုံးပါ။",
                      "Attaching a photo lets AI read it (handwritten summary first) and auto-fill the summary — check, correct, then confirm to save. MIS-day Late is excluded; OvTim is never Time OT.",
                    )
                  : L(
                      "ပုံ attach လုပ်လိုက်ရင် AI က summary auto ဖြည့်ပေးမယ် — စစ်ပြင်အတည်ပြုပြီးမှ သိမ်းရမယ်။",
                      "Attach a photo and AI auto-fills the summary — review and confirm before saving.",
                    )}
        </p>
      </div>

      {note && (
        <p className="mt-3 rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">{note}</p>
      )}
      {applied && (
        <p className="mt-3 rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-sm font-semibold text-[var(--ok)]">
          {L(
            "လစာ တွက်သိမ်းပြီးပါပြီ ✓ — Payslip မှာ စစ်ကြည့်ပါ။ Target Bonus က ၁၀ ရက်နေ့လောက် ထပ်ဖြည့်ရင် Paid မမှတ်ခင် ပြင်ထည့်ပါ။",
            "Payslip calculated and saved ✓ — check it in the payslip. Add Target Bonus around the 10th before marking paid.",
          )}
        </p>
      )}
      {paidLocked && draft && (
        <p className="mt-3 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-sm font-semibold text-[var(--warn)]">
          {L(
            "ဒီလစာ ပေးပြီးသားပါ — summary ပြန်ထည့်ချင်ရင် Payslip မှာ Paid အရင် ပြန်ဖြုတ်ပါ။ စာရွက် attach ကတော့ ရပါတယ်။",
            "This salary is already paid — unmark Paid in the payslip before re-applying a summary. Attaching the sheet still works.",
          )}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">{error}</p>
      )}

      {draft && (
        <div className="mt-4">
          <h3 className="text-sm font-extrabold text-[var(--text)]">
            {L("Summary preview — စစ်ပြီး ပြင်လို့ရပါတယ်", "Summary preview — check and edit")}
          </h3>
          {aiResult && (
            <div className="mt-2 space-y-1.5">
              <p className="rounded-lg bg-[var(--ok-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--ok)]">
                🤖{" "}
                {L(
                  `AI ဖြည့်ထားတာပါ (${aiResult.model}) — ပုံနဲ့ တိုက်စစ်ပြီး မှားနေရင် ပြင်ပါ၊ အတည်ပြုပြီးမှ သိမ်းပါမယ်။`,
                  `Filled by AI (${aiResult.model}) — check against the photo, correct anything wrong, then confirm to save.`,
                )}
                {aiLow.length > 0
                  ? L(
                      " အဝါရောင် မှတ်ထားတဲ့ ဂဏန်းတွေက မသေချာလို့ သေချာ စစ်ပါ။",
                      " Amber figures are uncertain — check them carefully.",
                    )
                  : ""}
              </p>
              {aiResult.handwrittenText.trim() && (
                <p className="rounded-lg bg-[var(--surface)] px-3 py-2 text-[13px] text-[var(--dim)]">
                  {L("လက်ရေးအကျဉ်း (AI ဖတ်မိတာ)", "Handwritten summary (as AI read it)")}: "
                  {aiResult.handwrittenText.trim()}"
                </p>
              )}
              {aiResult.warnings.map((w, i) => (
                <p
                  key={i}
                  className="rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]"
                >
                  ⚠ {w}
                </p>
              ))}
            </div>
          )}
          {summary && summary.flags.length > 0 && (
            <ul className="mt-2 space-y-1.5">
              {summary.flags.map((f, i) => (
                <li
                  key={i}
                  className="rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]"
                >
                  ⚠ {L(f.my, f.en)}
                </li>
              ))}
            </ul>
          )}
          <div className={sheet?.mime.startsWith("image/") ? "mt-3 grid gap-3 lg:grid-cols-2" : "mt-3"}>
            {sheet?.mime.startsWith("image/") && (
              <div className="lg:sticky lg:top-0 lg:self-start">
                <a href={sheet.url} target="_blank" rel="noreferrer" aria-label={L("Attendance စာရွက် ပုံကြီး ကြည့်ရန်", "Open attendance sheet photo")}>
                  <img
                    src={sheet.url}
                    alt={L("Attendance စာရွက် — လက်ရေးအကျဉ်း ကြည့်ပြီး ဖြည့်ရန်", "Attendance sheet — read the handwritten summary")}
                    className="max-h-[70vh] w-full rounded-lg border border-[var(--border)] object-contain"
                  />
                </a>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  {L("ပုံကို နှိပ်ရင် အကြီးကြည့်လို့ရပါတယ် — လက်ရေးအကျဉ်းအတိုင်း ဖြည့်ပါ။", "Tap the photo to enlarge — fill from the handwritten summary.")}
                </p>
              </div>
            )}
          <div className="grid grid-cols-2 gap-2.5 self-start">
            <NumField
              label={L("Day OT (ရက် × ၈ နာရီ)", "Day OT (days × 8 hr)")}
              value={dayOtDaysStr}
              warn={aiLow.includes("dayOtMinutes")}
              onChange={(v) => {
                touch("dayOtMinutes");
                setDayOtDaysStr(v);
                setDraft({ ...draft, dayOtMinutes: String(Math.round(n(v) * 480)) });
              }}
              allowDecimal
              hint={`${fmtHours(n(draft.dayOtMinutes))} · ${num(n(draft.dayOtMinutes))} min`}
            />
            <NumField
              label={L("Day OT (မိနစ်)", "Day OT (minutes)")}
              value={draft.dayOtMinutes}
              warn={aiLow.includes("dayOtMinutes")}
              onChange={(v) => {
                touch("dayOtMinutes");
                setDraft({ ...draft, dayOtMinutes: v });
                setDayOtDaysStr(String(n(v) / 480));
              }}
            />
            <NumField
              label={L("Time OT (နာရီ)", "Time OT (hours)")}
              value={timeOtHoursStr}
              warn={aiLow.includes("timeOtMinutes")}
              onChange={(v) => {
                touch("timeOtMinutes");
                setTimeOtHoursStr(v);
                setDraft({ ...draft, timeOtMinutes: String(Math.round(n(v) * 60)) });
              }}
              allowDecimal
              hint={`${num(n(draft.timeOtMinutes))} min`}
            />
            <NumField
              label={L("Time OT (မိနစ်)", "Time OT (minutes)")}
              value={draft.timeOtMinutes}
              warn={aiLow.includes("timeOtMinutes")}
              onChange={(v) => {
                touch("timeOtMinutes");
                setDraft({ ...draft, timeOtMinutes: v });
                setTimeOtHoursStr(String(n(v) / 60));
              }}
            />
            <NumField
              label={L("Late စုစုပေါင်း (မိနစ်)", "Late total (minutes)")}
              value={draft.lateMinutes}
              warn={aiLow.includes("lateMinutes")}
              onChange={(v) => {
                touch("lateMinutes");
                setDraft({ ...draft, lateMinutes: v });
              }}
              hint={summary && summary.computed.misDays > 0 ? L("MIS နေ့ မပါပါ", "MIS days excluded") : undefined}
            />
            <NumField
              label={L("Time out (နာရီ)", "Time out (hours)")}
              value={earlyHoursStr}
              warn={aiLow.includes("earlyOutMinutes")}
              onChange={(v) => {
                touch("earlyOutMinutes");
                setEarlyHoursStr(v);
                setDraft({ ...draft, earlyOutMinutes: String(Math.round(n(v) * 60)) });
              }}
              allowDecimal
              hint={`${num(n(draft.earlyOutMinutes))} min`}
            />
            <NumField
              label={L("Time out / EarlHrs (မိနစ်)", "Time out / EarlHrs (minutes)")}
              value={draft.earlyOutMinutes}
              warn={aiLow.includes("earlyOutMinutes")}
              onChange={(v) => {
                touch("earlyOutMinutes");
                setDraft({ ...draft, earlyOutMinutes: v });
                setEarlyHoursStr(String(n(v) / 60));
              }}
            />
            <NumField
              label={L("Unpaid Leave (ရက်)", "Unpaid leave (days)")}
              value={draft.unpaidLeaveDays}
              warn={aiLow.includes("unpaidLeaveDays")}
              onChange={(v) => {
                touch("unpaidLeaveDays");
                setDraft({ ...draft, unpaidLeaveDays: v });
              }}
              allowDecimal
            />
            <NumField
              label={L("လာရက် (POW အပါ)", "Present days (incl. POW)")}
              value={draft.presentDays}
              warn={aiLow.includes("presentDays")}
              onChange={(v) => {
                touch("presentDays");
                setDraft({ ...draft, presentDays: v });
              }}
              allowDecimal
            />
            <NumField
              label={L("လစာနဲ့ ခွင့် (ရက်)", "Paid leave (days)")}
              value={draft.paidLeaveDays}
              warn={aiLow.includes("paidLeaveDays")}
              onChange={(v) => {
                touch("paidLeaveDays");
                setDraft({ ...draft, paidLeaveDays: v });
              }}
              allowDecimal
            />
          </div>
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">
            {L(
              "အတည်ပြုလိုက်ရင် Transportation (လာရက် ၈၀% ပြည့်မှ)၊ Attendance (ပျက်/ခွင့် ရှိရင် ပျောက်)၊ Late/Time out နှုတ်၊ Unpaid Leave၊ OT နှုန်းတွေ စည်းကမ်းအတိုင်း auto တွက်ပါမယ်။",
              "Confirming auto-calculates Transportation (≥80% present), Attendance (lost with any absence/leave), Late/Time out deductions, Unpaid Leave and OT at the set rates.",
            )}
          </p>
          {!canApply && (
            <p className="mt-2 text-xs font-semibold text-[var(--dim)]">
              {L(
                "ဒီ account က summary ကို လစာထဲ ထည့်ခွင့် မရှိပါ — hrm.manage ရှိသူက အတည်ပြုရပါမယ်။",
                "This account cannot apply the summary to the payslip — an hrm.manage login must confirm it.",
              )}
            </p>
          )}
          {extract && extract.rows.length > 0 && (
            <div className="mt-3">
              <button
                type="button"
                onClick={() => setShowRows((v) => !v)}
                className="text-sm font-bold text-[var(--accent)]"
                aria-expanded={showRows}
              >
                {showRows
                  ? L("ဖတ်ထားတဲ့ အတန်းတွေ ပိတ်မယ်", "Hide read rows")
                  : L(`ဖတ်ထားတဲ့ အတန်း ${num(extract.rows.length)} တန်း ကြည့်မယ်`, `Show ${extract.rows.length} read rows`)}
              </button>
              {showRows && (
                <div className="mt-2 max-h-72 overflow-auto rounded-xl border border-[var(--border)] bg-[var(--surface)]">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead>
                      <tr className="border-b border-[var(--border)] text-[var(--dim)]">
                        <th className="px-2 py-1.5">Date</th>
                        <th className="px-2 py-1.5">Arr</th>
                        <th className="px-2 py-1.5">Late</th>
                        <th className="px-2 py-1.5">Dep</th>
                        <th className="px-2 py-1.5">Earl</th>
                        <th className="px-2 py-1.5">PrsAbs</th>
                        <th className="px-2 py-1.5">{L("မှတ်ချက်", "Mark")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {extract.rows.map((r, i) => (
                        <tr key={i} className="border-b border-[var(--border)] last:border-0">
                          <td className="px-2 py-1">{r.date}</td>
                          <td className="px-2 py-1">{r.arrTim}</td>
                          <td className="px-2 py-1">{r.lateHrs}</td>
                          <td className="px-2 py-1">{r.depTim}</td>
                          <td className="px-2 py-1">{r.earlHrs}</td>
                          <td className="px-2 py-1 font-semibold">{r.prsAbs}</td>
                          <td className="px-2 py-1">
                            {[r.remarks, r.handwritten].filter(Boolean).join(" · ")}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

/** Payroll List (Pyae, 2026-12-12): Admin's month table — every
 * employee's earnings/deductions/net/status in one list, totals row,
 * paid-only filter, Excel/CSV export of exactly the shown payslips,
 * past months reviewable via the month picker. Data comes from
 * getHrmHome (server-masked unless hrm.payroll_list / hrm.manage). */
function PayrollListView({
  data,
  period,
  setPeriod,
}: {
  data: HrmHome;
  period: string;
  setPeriod: (p: string) => void;
}) {
  const L = useL();
  const [paidOnly, setPaidOnly] = useState(false);
  const payslipByUser = new Map(data.payslips.map((p) => [p.userId, p]));
  const rows = data.employees
    .filter((e) => e.isActive || payslipByUser.has(e.id))
    .map((e) => ({ emp: e, p: payslipByUser.get(e.id) ?? null }))
    .filter((r) => !paidOnly || r.p?.status === "paid");
  const shown = rows.flatMap((r) => (r.p ? [r.p] : []));
  const sum = (f: (p: Payslip) => number) => shown.reduce((s, p) => s + f(p), 0);
  const extraEarn = (p: Payslip) => p.extraEarnings.reduce((s, l) => s + l.amount, 0);
  const extraDed = (p: Payslip) => p.extraDeductions.reduce((s, l) => s + l.amount, 0);
  const totals = {
    basic: sum((p) => p.basic ?? 0),
    transportation: sum((p) => p.transportationPaid ?? 0),
    attendance: sum((p) => p.attendancePaid ?? 0),
    dayOt: sum((p) => p.dayOtAmount ?? 0),
    timeOt: sum((p) => p.timeOtAmount ?? 0),
    targetBonus: sum((p) => p.targetBonus ?? 0),
    extraEarn: sum(extraEarn),
    late: sum((p) => p.lateDeduction ?? 0),
    early: sum((p) => p.earlyOutDeduction ?? 0),
    unpaid: sum((p) => p.unpaidLeaveDeduction ?? 0),
    fine: sum((p) => p.fineTotal),
    extraDed: sum(extraDed),
    adjustment: sum((p) => p.adjustment ?? 0),
    net: sum((p) => p.netPay ?? 0),
  };
  const paidCount = shown.filter((p) => p.status === "paid").length;

  const headers = [
    "Name",
    "Role",
    "Present Days",
    "Basic",
    "Transportation",
    "Attendance",
    "Day OT",
    "Time OT",
    "Target Bonus",
    "Extra Earnings",
    "Late Deduction",
    "Time Out Deduction",
    "Unpaid Leave Deduction",
    "Fine",
    "Extra Deductions",
    "Adjustment",
    "Net Pay",
    "Status",
    "Paid Date",
    "Paid Method",
  ];
  const exportRows = shown.map((p) => [
    p.userName,
    p.roleName,
    p.presentDays,
    p.basic ?? 0,
    p.transportationPaid ?? 0,
    p.attendancePaid ?? 0,
    p.dayOtAmount ?? 0,
    p.timeOtAmount ?? 0,
    p.targetBonus ?? 0,
    extraEarn(p),
    p.lateDeduction ?? 0,
    p.earlyOutDeduction ?? 0,
    p.unpaidLeaveDeduction ?? 0,
    p.fineTotal,
    extraDed(p),
    p.adjustment ?? 0,
    p.netPay ?? 0,
    p.status === "paid" ? "Paid" : "Draft",
    p.paidAt ? p.paidAt.slice(0, 10) : "",
    p.paidMethod,
  ]);
  exportRows.push([
    `TOTAL (${periodLabel(period)})`,
    "",
    "",
    totals.basic,
    totals.transportation,
    totals.attendance,
    totals.dayOt,
    totals.timeOt,
    totals.targetBonus,
    totals.extraEarn,
    totals.late,
    totals.early,
    totals.unpaid,
    totals.fine,
    totals.extraDed,
    totals.adjustment,
    totals.net,
    `${paidCount}/${shown.length} Paid`,
    "",
    "",
  ]);

  const th = "whitespace-nowrap px-2.5 py-2 text-right font-bold";
  const td = "whitespace-nowrap px-2.5 py-2 text-right tabular-nums";
  const money = (v: number | null | undefined) =>
    v === null || v === undefined ? "—" : num(v);

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label className={labelCls} htmlFor="hrm-list-period">
            {L("လစာလ", "Salary month")}
          </label>
          <input
            id="hrm-list-period"
            type="month"
            value={period}
            onChange={(e) => e.target.value && setPeriod(e.target.value)}
            className={`${inputCls} mt-1 w-auto`}
            aria-label={L("လစာလ", "Salary month")}
          />
        </div>
        <label className="flex items-center gap-1.5 pb-2 text-sm font-semibold text-[var(--text)]">
          <input
            type="checkbox"
            checked={paidOnly}
            onChange={(e) => setPaidOnly(e.target.checked)}
            aria-label={L("ပေးပြီးသားပဲ ပြရန်", "Paid only")}
          />
          {L("ပေးပြီးသားပဲ (Paid only)", "Paid only")}
        </label>
        <p className="ml-auto pb-2 text-sm tabular-nums text-[var(--dim)]">
          {L("စုစုပေါင်း Net Pay", "Total Net Pay")}{" "}
          <span className="text-base font-extrabold text-[var(--text)]">{ks(totals.net)}</span>
          {" · "}
          {L(`ပေးပြီး ${num(paidCount)}/${num(shown.length)}`, `Paid ${paidCount}/${shown.length}`)}
        </p>
      </div>
      <p className="mt-1 text-[13px] text-[var(--dim)]">
        {L(
          "လဟောင်းတွေ ပြန်ကြည့်ဖို့ လ ရွေးပါ — ပေးပြီးသား payroll ကို Excel ထုတ်ထားလို့ရပါတယ်။ Export က ပြထားတဲ့ စာရင်းအတိုင်းပဲ ထွက်ပါမယ် (Paid only ဖွင့်ထားရင် ပေးပြီးသားပဲ)။",
          "Pick a month to review past payroll — export the paid list to Excel. Export matches exactly what is shown (paid-only when ticked).",
        )}
      </p>
      <ExportButtons
        data={{
          label: `Payroll ${periodLabel(period)}`,
          filename: `payroll-${period}`,
          headers,
          rows: exportRows,
        }}
      />
      {rows.length === 0 ? (
        <p className="mt-4 rounded-xl bg-[var(--surface)] px-4 py-8 text-center text-[var(--dim)]">
          {paidOnly
            ? L("ဒီလမှာ ပေးပြီးသား လစာ မရှိသေးပါ", "No paid salaries this month yet")
            : L("ဝန်ထမ်း မရှိသေးပါ", "No employees yet")}
        </p>
      ) : (
        <div className="mt-3 overflow-x-auto rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
          <table className="pos-table w-full text-left text-[13px]">
            <thead>
              <tr className="border-b border-[var(--border)] text-[var(--dim)]">
                <th className="whitespace-nowrap px-2.5 py-2 font-bold">{L("နာမည်", "Name")}</th>
                <th className={th}>{L("လာရက်", "Present")}</th>
                <th className={th}>Basic</th>
                <th className={th}>Transport</th>
                <th className={th}>Attendance</th>
                <th className={th}>Day OT</th>
                <th className={th}>Time OT</th>
                <th className={th}>Target Bonus</th>
                <th className={th}>{L("အပိုရငွေ", "Extra Earn")}</th>
                <th className={th}>Late</th>
                <th className={th}>Time out</th>
                <th className={th}>Unpaid</th>
                <th className={th}>Fine</th>
                <th className={th}>{L("အပိုနှုတ်", "Extra Ded")}</th>
                <th className={th}>Adjustment</th>
                <th className={th}>Net Pay</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-bold">{L("အခြေအနေ", "Status")}</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-bold">{L("ပေးတဲ့နေ့", "Paid date")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ emp, p }) => (
                <tr key={emp.id} className={p ? "" : "text-[var(--dim)]"}>
                  <td className="whitespace-nowrap px-2.5 py-2 font-semibold text-[var(--text)]">
                    {emp.name}
                    {p?.attendanceSheet ? " 📎" : ""}
                    {!p && (
                      <span className="block text-xs font-normal text-[var(--dim)]">
                        {L("လစာစာရင်း မဆောက်ရသေး", "No payslip yet")}
                      </span>
                    )}
                  </td>
                  <td className={td}>{p ? `${num(p.presentDays)}/${num(p.workDaysPerMonth)}` : "—"}</td>
                  <td className={td}>{money(p?.basic)}</td>
                  <td className={td}>{money(p?.transportationPaid)}</td>
                  <td className={td}>{money(p?.attendancePaid)}</td>
                  <td className={td}>{money(p?.dayOtAmount)}</td>
                  <td className={td}>{money(p?.timeOtAmount)}</td>
                  <td className={td}>{money(p?.targetBonus)}</td>
                  <td className={td}>{p ? num(extraEarn(p)) : "—"}</td>
                  <td className={`${td} text-[var(--danger)]`}>{money(p?.lateDeduction)}</td>
                  <td className={`${td} text-[var(--danger)]`}>{money(p?.earlyOutDeduction)}</td>
                  <td className={`${td} text-[var(--danger)]`}>{money(p?.unpaidLeaveDeduction)}</td>
                  <td className={`${td} text-[var(--danger)]`}>{p ? num(p.fineTotal) : "—"}</td>
                  <td className={`${td} text-[var(--danger)]`}>{p ? num(extraDed(p)) : "—"}</td>
                  <td className={td}>{money(p?.adjustment)}</td>
                  <td className={`${td} font-extrabold text-[var(--text)]`}>{money(p?.netPay)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2">
                    {p ? <StatusBadge status={p.status} /> : "—"}
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-2 tabular-nums">
                    {p?.paidAt ? fmtDate(p.paidAt.slice(0, 10)) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-[var(--border)] font-extrabold text-[var(--text)]">
                <td className="whitespace-nowrap px-2.5 py-2">
                  {L("စုစုပေါင်း", "TOTAL")} ({periodLabel(period)})
                </td>
                <td className={td}>—</td>
                <td className={td}>{num(totals.basic)}</td>
                <td className={td}>{num(totals.transportation)}</td>
                <td className={td}>{num(totals.attendance)}</td>
                <td className={td}>{num(totals.dayOt)}</td>
                <td className={td}>{num(totals.timeOt)}</td>
                <td className={td}>{num(totals.targetBonus)}</td>
                <td className={td}>{num(totals.extraEarn)}</td>
                <td className={td}>{num(totals.late)}</td>
                <td className={td}>{num(totals.early)}</td>
                <td className={td}>{num(totals.unpaid)}</td>
                <td className={td}>{num(totals.fine)}</td>
                <td className={td}>{num(totals.extraDed)}</td>
                <td className={td}>{num(totals.adjustment)}</td>
                <td className={td}>{num(totals.net)}</td>
                <td className="whitespace-nowrap px-2.5 py-2">
                  {num(paidCount)}/{num(shown.length)} Paid
                </td>
                <td className="px-2.5 py-2">—</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <p className="mt-2 text-xs text-[var(--dim)]">
        {L(
          "ပမာဏတွေက Ks ပါ။ 📎 က attendance စာရွက် attach ထားတာကို ပြပါတယ်။",
          "Amounts in Ks. 📎 marks an attached attendance sheet.",
        )}
      </p>
    </div>
  );
}
