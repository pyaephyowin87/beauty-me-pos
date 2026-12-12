// AI attendance-sheet read: prompt + response parsing (Pyae,
// 2026-12-12 — "ပုံ auto ဖတ် … သူဖြည့်တာ မှားနေရင် ငါ က ပြန်
// ပြင်ပေးပေါ့ … ပိတ်ခလုတ်ပါပါ ဆောက်ပေး").
//
// The photo goes to Anthropic Claude vision from the privileged
// handler (server/src/privileged.ts — the only place the
// ANTHROPIC_API_KEY env var is read). This module is pure: it
// builds the prompt with Pyae's payroll rules and validates the
// model's structured tool result before anything reaches the
// preview. The AI result NEVER saves by itself — the Admin sees
// the figures in the existing summary fields, corrects them, and
// confirms; only then does the existing payslip save run.
//
// Rules given to the model (from Pyae's Nov 2026 sample sheet):
//  - The handwritten summary at the bottom is the staff-checked
//    source of truth and wins over printed rows.
//  - MIS rows (missing punch) show LateHrs ~08:01 — never count
//    that as late; flag the MIS days instead.
//  - Device OvTim does not deduct the 1-hour lunch — never use it
//    directly as Time OT (real Time OT per day = DepTim − ArrTim
//    − 9h, 30-minute blocks).
//  - Day OT comes from handwritten OT marks / summary, never POW
//    alone.
//  - Uncertain figures come back confidence "low" so the preview
//    highlights them for the Admin to check against the photo.

import { z } from "zod";

const aiField = (max: number) =>
  z.object({
    value: z.number().min(0).max(max).nullable(),
    confidence: z.enum(["high", "low"]),
    source: z.enum(["handwritten", "printed", "computed", "unknown"]),
  });

export const aiAttendanceResult = z.object({
  employeeName: z.string().max(200),
  empCode: z.string().max(100),
  reportFrom: z.string().max(100),
  reportTo: z.string().max(100),
  handwrittenText: z.string().max(2000),
  presentDays: aiField(31),
  unpaidLeaveDays: aiField(31),
  paidLeaveDays: aiField(31),
  lateMinutes: aiField(10000),
  timeOutMinutes: aiField(10000),
  timeOtMinutes: aiField(10000),
  dayOtDays: aiField(31),
  misDays: z.array(z.string().max(50)).max(31),
  warnings: z.array(z.string().max(500)).max(20),
});

export type AiAttendanceResult = z.infer<typeof aiAttendanceResult>;

/** Prompt for one sheet. Expected employee/month are included so
 * the model itself flags a wrong sheet; action code ALSO checks
 * name/month server-side and adds its own warning. */
export function buildAttendanceAiPrompt(args: {
  employeeName: string;
  period: string;
}): string {
  return [
    "You are reading ONE employee's monthly fingerprint attendance sheet photo for a Myanmar shop's payroll. The sheet is an 'Employees DateWise Performance Report': header with Empcode / CardNo / Name and a report date range, one printed row per day (Date, Shift 001/OFF, ArrTim, LateHrs, DepTim, EarlHrs, WrkHrs, OvTim, Present, Absent, Paid_Lv, UnPaidLv, PrsAbs P/A/POW/MIS, Remarks), handwritten marks on some rows (e.g. OT, off), and a handwritten summary below the table written by the staff member after re-checking (Day OT days, Time OT hours, Late, Unpaid Leave days, Time out hours).",
    `This sheet should belong to employee "${args.employeeName}" for salary month ${args.period}. If the printed name or report month clearly differs, add a warning (in Burmese) saying so.`,
    "",
    "Fill record_attendance_summary with these rules, in priority order:",
    "1. HANDWRITTEN SUMMARY WINS. The handwritten summary at the bottom is the staff-checked, approved figures — when it states a figure (Day OT days, Time OT, Late, Unpaid Leave days, Time out), use exactly that value with source 'handwritten'. Convert Time OT / Time out hours to minutes (e.g. 2 hrs = 120, 1.5 hrs = 90). Transcribe all handwriting below the table into handwrittenText exactly as written.",
    "2. When the handwritten summary does not state a figure, compute it from the printed rows (source 'computed'): presentDays = rows with PrsAbs P or POW (POW = present on weekly off, counts as present); paidLeaveDays = sum of Paid_Lv; unpaidLeaveDays = sum of UnPaidLv, or absent days (PrsAbs A) minus paid leave when UnPaidLv is blank; lateMinutes = sum of LateHrs; timeOutMinutes = sum of EarlHrs.",
    "3. MIS TRAP: rows with PrsAbs MIS or Remarks MIS are missing-punch days — their LateHrs (about 08:01) and EarlHrs must NEVER be counted as late / time out. Exclude them from lateMinutes and timeOutMinutes, list their dates in misDays, and add a Burmese warning that MIS days were excluded and the Admin should check those days were really worked.",
    "4. OvTim TRAP: the device OvTim does NOT deduct the 1-hour lunch, so NEVER use OvTim as Time OT. If Time OT must be computed, per worked day (not MIS, not absent, not a Day OT day) take DepTim − ArrTim − 9 hours (8 work + 1 lunch), ignore negative results, round each day to 30-minute blocks (under 30 min = 0, 30–50 min = 30, over 50 min = 60, per hour remainder), then sum.",
    "5. DAY OT: only from handwritten OT marks on rows and/or the handwritten summary (source 'handwritten'). POW alone is NOT Day OT. If POW days exist but no OT marking, dayOtDays is 0 or null and add a Burmese warning mentioning the POW days.",
    "6. CROSS-CHECK: when a handwritten figure differs from what the printed rows compute (applying rules 3–5), keep the handwritten value and add a Burmese warning naming both numbers so the Admin can compare.",
    "7. CONFIDENCE: mark a figure confidence 'low' whenever the handwriting or print is hard to read, a digit could be misread, rows are cut off/blurry, or you had to guess. Use value null (source 'unknown', confidence 'low') when a figure cannot be read at all — never invent a number.",
    "8. employeeName / empCode / reportFrom / reportTo: exactly as printed in the header (empty string when unreadable).",
    "9. warnings: short Burmese sentences for the Admin (MIS days, handwritten-vs-printed mismatch, name/month mismatch, unreadable parts, 'off'-marked absent days). Empty array when nothing needs checking.",
    "Answer only through the record_attendance_summary tool.",
  ].join("\n");
}

/** Parse + validate the Anthropic Messages API response body.
 * Returns the structured result, or null when the body carries no
 * valid result (caller shows the manual-entry fallback).
 *
 * Sonnet 5.5 may return a thinking block as content[0], so NO
 * block position is ever assumed: the record_attendance_summary
 * tool_use block is searched for anywhere in content, and when
 * there is no usable tool result, ALL type "text" blocks are
 * collected (concatenated in order) and parsed as JSON instead —
 * a thinking block first must never hide the answer behind it. */
export function parseAnthropicAttendanceBody(
  body: string,
): AiAttendanceResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const content = (parsed as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const block = content.find(
    (b): b is { type: string; name?: string; input?: unknown } =>
      typeof b === "object" &&
      b !== null &&
      (b as { type?: unknown }).type === "tool_use" &&
      (b as { name?: unknown }).name === "record_attendance_summary",
  );
  if (block) {
    const result = aiAttendanceResult.safeParse(block.input);
    if (result.success) return result.data;
  }
  // Fallback: collect every text block (skipping thinking and any
  // other block types wherever they sit) and parse the joined
  // text as the JSON result, tolerating a ```json fence or prose
  // around the object. The same zod validation gates it.
  const text = content
    .filter(
      (b): b is { type: string; text: string } =>
        typeof b === "object" &&
        b !== null &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string",
    )
    .map((b) => b.text)
    .join("")
    .trim();
  if (!text) return null;
  const jsonText = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const start = jsonText.indexOf("{");
  const end = jsonText.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let fromText: unknown;
  try {
    fromText = JSON.parse(jsonText.slice(start, end + 1));
  } catch {
    return null;
  }
  const result = aiAttendanceResult.safeParse(fromText);
  return result.success ? result.data : null;
}

/** Server-side cross-checks the model cannot be trusted to catch:
 * sheet name / month vs the payslip being filled. Returns Burmese
 * warnings to append to the model's list. */
export function attendanceAiMismatchWarnings(
  ai: AiAttendanceResult,
  expected: { employeeName: string; period: string },
): string[] {
  const warnings: string[] = [];
  const sheetName = ai.employeeName.trim();
  if (
    sheetName &&
    sheetName.toLowerCase() !== expected.employeeName.trim().toLowerCase()
  )
    warnings.push(
      `စာရွက်ပေါ်က နာမည်က "${sheetName}" — ${expected.employeeName} ရဲ့ စာရွက် ဟုတ်/မဟုတ် စစ်ပါ။`,
    );
  const m = /(\d{4})[-/](\d{1,2})|(\d{1,2})[-/](\d{4})/.exec(ai.reportFrom);
  const sheetPeriod = m
    ? m[1]
      ? `${m[1]}-${String(Number(m[2])).padStart(2, "0")}`
      : `${m[4]}-${String(Number(m[3])).padStart(2, "0")}`
    : "";
  if (sheetPeriod && sheetPeriod !== expected.period)
    warnings.push(
      `စာရွက်က ${sheetPeriod} လအတွက် ဖြစ်နေတယ် — ရွေးထားတဲ့လ ${expected.period} နဲ့ မတူပါ၊ စစ်ပါ။`,
    );
  return warnings;
}
