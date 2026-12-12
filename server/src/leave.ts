// HRM Leave rules (Pyae, 2026-12-12) — pure calculations, unit-tested
// in leave.test.ts. Permanent staff earn Annual 7 days/yr + Medical
// 7 days/yr, accrued monthly: 0.5 day a month plus a 1-day December top-up
// (Dec = 1.5, year total 7; Feb accrued = 1).
// A mid-year leave-start accrues from that month (June start earns
// Jun–Nov 3 + Dec 1.5 = 4.5 that year). Leave beyond the balance accrued
// by the leave date is Unpaid Leave excess (Feb: accrued 1, take 2 →
// 1 paid + 1 unpaid). Medical clinic-fee reimbursement is capped at
// 10,000 Ks and paid once per month. Unused Annual at year end pays
// out at Basic ÷ 26 × unused days; unused Medical expires.

export const LEAVE_ENTITLEMENT_DAYS = 7;
export const CLINIC_REIMBURSEMENT_CAP = 10000;

export type LeaveType = "annual" | "medical";

/** Accrual for one calendar month (1–12): 0.5, December 1.5
 * (the regular 0.5 + Pyae's 1-day December top-up = 7/year). */
export function monthlyAccrual(month: number): number {
  return month === 12 ? 1.5 : 0.5;
}

/** Days accrued in `year` through the end of `throughMonth` (1–12),
 * counting only months on/after the leave-start month when the
 * leave-start falls in that year. A leave-start after `year` accrues
 * nothing; before `year` accrues the full schedule. Capped at 7. */
export function accruedThroughMonth(
  leaveStartDate: string | null,
  year: number,
  throughMonth: number,
): number {
  if (!leaveStartDate) return 0;
  const [sy = 0, sm = 1] = leaveStartDate.split("-").map(Number);
  if (sy > year) return 0;
  const firstMonth = sy === year ? sm : 1;
  let total = 0;
  for (let m = firstMonth; m <= Math.min(12, Math.max(0, throughMonth)); m++)
    total += monthlyAccrual(m);
  return Math.min(LEAVE_ENTITLEMENT_DAYS, total);
}

/** Full-year accrual (through December). */
export function accruedForYear(
  leaveStartDate: string | null,
  year: number,
): number {
  return accruedThroughMonth(leaveStartDate, year, 12);
}

/** Split a leave of `days` into paid (within accrued balance) and
 * unpaid excess, given the balance accrued by the leave date and the
 * paid days already used by earlier approved leave of the same type
 * and year. Half-day excess stays 0.5. */
export function splitLeaveDays(
  accruedByLeaveDate: number,
  paidDaysAlreadyUsed: number,
  days: number,
): { paidDays: number; unpaidDays: number } {
  const available = Math.max(0, accruedByLeaveDate - paidDaysAlreadyUsed);
  const paidDays = Math.min(days, available);
  return { paidDays, unpaidDays: Math.max(0, days - paidDays) };
}

/** Clinic-fee reimbursement for one approved medical claim: the fee
 * capped at 10,000, and 0 when that month's one claim is already
 * taken by an earlier approved medical leave. */
export function clinicReimbursement(
  clinicFee: number,
  monthAlreadyClaimed: boolean,
): number {
  if (monthAlreadyClaimed || clinicFee <= 0) return 0;
  return Math.min(clinicFee, CLINIC_REIMBURSEMENT_CAP);
}

/** Year-end unused-Annual payout: Basic ÷ workDays × unused days,
 * rounded to whole kyat (same divisor as Unpaid Leave). */
export function annualLeavePayout(
  basic: number,
  unusedDays: number,
  workDaysPerMonth: number,
): number {
  const workDays = workDaysPerMonth > 0 ? workDaysPerMonth : 26;
  if (basic <= 0 || unusedDays <= 0) return 0;
  return Math.round((basic / workDays) * unusedDays);
}

/** Inclusive calendar-day count for a full-day leave range
 * (YYYY-MM-DD both ends). Returns 0 for an invalid/reversed range. */
export function leaveDayCount(startDate: string, endDate: string): number {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.round((end - start) / 86400000) + 1;
}

/** Request guard shared by the action and its tests: returns the
 * Burmese refusal, or null when the request may proceed. Identity
 * (logged-in), permanent status and the medical clinic-paper
 * attachment are all hard requirements. On-behalf requests (Admin /
 * Manager submitting for a staff member, Pyae 2026-12-12) additionally
 * need the hrm.leave_on_behalf permission, and the permanent refusal
 * names the staff member being submitted for. */
export function leaveRequestRefusal(input: {
  loggedIn: boolean;
  isPermanent: boolean;
  type: LeaveType;
  hasAttachment: boolean;
  onBehalf?: boolean;
  hasOnBehalfPermission?: boolean;
  targetName?: string;
}): string | null {
  if (!input.loggedIn)
    return "Login session ကုန်သွားပါပြီ — Logout လုပ်ပြီး ပြန် Login ဝင်ပါ";
  if (input.onBehalf && !input.hasOnBehalfPermission)
    return "ဝန်ထမ်းကိုယ်စား Leave တင်ပေးခွင့် မရှိပါ — hrm.leave_on_behalf permission ရှိတဲ့ role နဲ့ login ဝင်ထားမှ ရပါတယ် (Admin role မှာ အမြဲ ပါပါတယ်)";
  if (!input.isPermanent)
    return input.onBehalf && input.targetName
      ? `${input.targetName} က Permanent ဝန်ထမ်း မဟုတ်ပါ — Permanent ဝန်ထမ်းပဲ Annual / Medical Leave ရပါတယ် (Salary Setup မှာ Permanent သတ်မှတ်ပါ)`
      : "Permanent ဝန်ထမ်းပဲ Annual / Medical Leave ရပါတယ် — Admin ကို Salary Setup မှာ Permanent သတ်မှတ်ခိုင်းပါ";
  if (input.type === "medical" && !input.hasAttachment)
    return "Medical Leave ဆို ဆေးခန်းပြထားတဲ့ စာရွက် ပုံ attach လုပ်ရပါမယ်";
  return null;
}

/** Who submitted a leave request, stamped on the row: the submitter's
 * name + id only when they submitted on behalf of ANOTHER staff
 * member (shown as "… တင်ပေးထား" on the approval card, the staff
 * member's history and the Leave Summary detail). A self-request
 * stamps nothing. */
export function leaveSubmittedBy(
  login: { id: number; name: string },
  targetUserId: number,
): { submittedBy: string; submittedById: number | null } {
  if (targetUserId === login.id)
    return { submittedBy: "", submittedById: null };
  return { submittedBy: login.name, submittedById: login.id };
}
