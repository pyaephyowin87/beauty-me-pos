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
//  - Staff write the Time out deduction as "Time off" too, often
//    with a Burmese duration ("Time off - နာရီဝက်" = 30 min) —
//    that handwritten figure wins over the printed EarlHrs total
//    (live test 2026-12-12: handwritten 30 vs printed 22; the AI
//    left Time out 0 calling the Burmese unreadable).
//  - A handwritten "off" beside a printed Absent (A) row is the
//    employee's weekly off day (ပိတ်ရက်) — not absent, not unpaid
//    leave, counted nowhere and never losing the Attendance
//    allowance (live test 2026-12-12: Thin Aye Swe Nov 11/17 +
//    11/26 A+off was wrongly counted as Unpaid 2). Unpaid Leave
//    comes ONLY from a handwritten summary line "unpaid - 2" /
//    "unpaid leave - 2"; no such line = 0, however many printed
//    A rows there are. An A row with no off/unpaid mark is
//    flagged for the Admin, never auto-counted as unpaid.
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
    "You are reading ONE employee's monthly fingerprint attendance sheet photo for a Myanmar shop's payroll. The sheet is an 'Employees DateWise Performance Report': header with Empcode / CardNo / Name and a report date range, one printed row per day (Date, Shift 001/OFF, ArrTim, LateHrs, DepTim, EarlHrs, WrkHrs, OvTim, Present, Absent, Paid_Lv, UnPaidLv, PrsAbs P/A/POW/MIS, Remarks), handwritten marks on some rows (e.g. OT, and 'off' = that employee's weekly off day), and a handwritten summary below the table written by the staff member after re-checking (Day OT days, Time OT hours, Late, Time out hours — staff often label Time out as 'Time off' and write its amount in Burmese — and, only when there is unpaid leave, a line like 'unpaid - 2' or 'unpaid leave - 2').",
    `This sheet should belong to employee "${args.employeeName}" for salary month ${args.period}. If the printed name or report month clearly differs, add a warning (in Burmese) saying so.`,
    "",
    "Fill record_attendance_summary with these rules, in priority order:",
    "1. HANDWRITTEN SUMMARY WINS. The handwritten summary at the bottom is the staff-checked, approved figures — when it states a figure (Day OT days, Time OT, Late, Unpaid Leave days, Time out), use exactly that value with source 'handwritten'. Unpaid Leave is stated as 'unpaid - 2' or 'unpaid leave - 2' (the number after the dash is the days; Burmese numerals count too). Convert Time OT / Time out hours to minutes (e.g. 2 hrs = 120, 1.5 hrs = 90). Transcribe all handwriting below the table into handwrittenText exactly as written.",
    "1b. 'TIME OFF' MEANS TIME OUT. In the handwritten summary, 'Time off', 'Time out' and 'အစောပြန်' (leaving early) all mean the same thing: the Time out deduction, recorded in timeOutMinutes. A summary line like 'Time off - နာရီဝက်' is Time out = 30 minutes — it is NOT a day off and NOT paid/unpaid leave (a bare 'off' mark on a daily row is a different thing — that one IS the weekly off day, rule 1c; only 'Time off' with a duration in the summary means Time out). Burmese duration words in any handwritten figure: နာရီဝက် = half an hour = 30 minutes; တစ်နာရီ or ၁ နာရီ = 1 hour = 60 minutes; တစ်နာရီခွဲ = 1.5 hours = 90 minutes; နာရီ = hour(s), မိနစ် = minute(s) (e.g. ၄၅ မိနစ် = 45 minutes); Burmese numerals ၀၁၂၃၄၅၆၇၈၉ are 0123456789. When the handwritten Time off / Time out value differs from the printed EarlHrs total, the handwritten value WINS (source 'handwritten' — it is the staff-checked figure; e.g. handwritten နာရီဝက် = 30 beats a printed EarlHrs total of 22), and add a Burmese warning naming both numbers. If you can read the Burmese duration, record it with confidence 'high' — do not leave Time out 0 or call Burmese handwriting unreadable when it matches the words above.",
    "1c. 'OFF' ROWS ARE OFF DAYS, NEVER UNPAID LEAVE. A handwritten 'off'/'OFF' mark on or beside a daily row means that day is the employee's weekly off day (ပိတ်ရက်) — even when the device printed PrsAbs A / Absent 1 on that row, because the device does not know each person's off day. Such a day is NOT absent, NOT unpaid leave and NOT paid leave: count it nowhere (not in unpaidLeaveDays, not in presentDays), it does not lose the Attendance allowance, and do NOT warn about it — it is normal. A printed Shift OFF row with no punch is likewise a scheduled off day, not an absence. UNPAID LEAVE COMES ONLY FROM THE HANDWRITTEN SUMMARY: unpaidLeaveDays is exactly the number in a summary line 'unpaid - 2' / 'unpaid leave - 2' (source 'handwritten'); when the legible summary has NO such line, unpaidLeaveDays = 0 (source 'handwritten', confidence 'high') — even if printed Absent (A) rows or a printed UnPaidLv total exist, because staff write the unpaid line whenever there really is unpaid leave, and A rows hand-marked 'off' are off days. Example: A rows on 11/17 and 11/26 both hand-marked 'off' with no unpaid summary line means unpaidLeaveDays = 0, NOT 2. Never derive unpaidLeaveDays from Absent rows or the UnPaidLv column. The one exception to flag: a printed A row with NO handwritten 'off' mark and not covered by an unpaid summary line (or unmarked A rows beyond the stated unpaid days) — do not auto-count it as unpaid either; keep unpaidLeaveDays as the summary says (0 when no line) and add a Burmese warning naming that date for the Admin to check. If the summary itself is cut off or unreadable so you cannot tell whether an unpaid line exists, unpaidLeaveDays is null (source 'unknown', confidence 'low') with a warning — still never guess it from A rows.",
    "2. When the handwritten summary does not state a figure, compute it from the printed rows (source 'computed'): presentDays = rows with PrsAbs P or POW (POW = present on weekly off, counts as present; 'off'-marked A rows are not present); paidLeaveDays = sum of Paid_Lv; lateMinutes = sum of LateHrs; timeOutMinutes = sum of EarlHrs. unpaidLeaveDays is NEVER computed from printed rows — rule 1c only.",
    "3. MIS TRAP: rows with PrsAbs MIS or Remarks MIS are missing-punch days — their LateHrs (about 08:01) and EarlHrs must NEVER be counted as late / time out. Exclude them from lateMinutes and timeOutMinutes, list their dates in misDays, and add a Burmese warning that MIS days were excluded and the Admin should check those days were really worked.",
    "4. OvTim TRAP: the device OvTim does NOT deduct the 1-hour lunch, so NEVER use OvTim as Time OT. If Time OT must be computed, per worked day (not MIS, not absent, not a Day OT day) take DepTim − ArrTim − 9 hours (8 work + 1 lunch), ignore negative results, round each day to 30-minute blocks (under 30 min = 0, 30–50 min = 30, over 50 min = 60, per hour remainder), then sum.",
    "5. DAY OT: only from handwritten OT marks on rows and/or the handwritten summary (source 'handwritten'). POW alone is NOT Day OT. If POW days exist but no OT marking, dayOtDays is 0 or null and add a Burmese warning mentioning the POW days.",
    "6. CROSS-CHECK: when a handwritten figure differs from what the printed rows compute (applying rules 3–5), keep the handwritten value and add a Burmese warning naming both numbers so the Admin can compare. Exception (rule 1c): printed Absent/UnPaidLv disagreeing with the handwritten unpaid figure — including unpaid 0 with no unpaid line while 'off'-marked A rows exist — is expected, NOT a mismatch: no warning for off-marked rows, and never write that off days were counted as unpaid.",
    "7. CONFIDENCE: mark a figure confidence 'low' whenever the handwriting or print is hard to read, a digit could be misread, rows are cut off/blurry, or you had to guess. Use value null (source 'unknown', confidence 'low') when a figure cannot be read at all — never invent a number.",
    "8. employeeName / empCode / reportFrom / reportTo: exactly as printed in the header (empty string when unreadable).",
    "9. warnings: short Burmese sentences for the Admin (MIS days, handwritten-vs-printed mismatch, name/month mismatch, unreadable parts, printed Absent days with no 'off'/unpaid mark to explain them). Never warn about 'off'-marked absent rows — those are the employee's off days (rule 1c). Empty array when nothing needs checking.",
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

// ---------- Anthropic error detail + image guard (2026-12-12,
// live-test round 2) ----------
//
// Round 1: retired model → 404. Round 2 (claude-sonnet-5-5): the
// API answered 400 but the UI only showed the status code, hiding
// the cause. The helpers below surface Anthropic's own error
// type/message (sanitized, truncated — never the key or image) in
// the HRM banner + server log, and make the image block honest:
// media_type is sniffed from the actual magic bytes (a PNG
// screenshot labelled image/jpeg is a 400 — "media type specified
// but image appears to be …"), and oversized phone photos are
// refused before the call (Anthropic caps one image at 5 MB; the
// client downscales for AI, this is the server backstop).

export type AiImageMediaType =
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "image/gif";

/** Decoded-byte cap for one AI image. Anthropic's per-image limit
 * is 5 MB; staying under ~3.5 MB decoded keeps the base64 payload
 * itself under 5 MB too, whichever way the limit is measured. */
export const AI_IMAGE_MAX_BYTES = 3_500_000;

/** Strip a data-URL prefix if one slipped in; the API wants raw
 * base64 only. */
export function stripBase64DataUrl(dataBase64: string): string {
  const m = /^data:[^;,]*;base64,/i.exec(dataBase64.trim());
  return m ? dataBase64.trim().slice(m[0].length) : dataBase64.trim();
}

/** Approximate decoded size of a base64 string (padding-aware). */
export function base64DecodedBytes(dataBase64: string): number {
  const clean = stripBase64DataUrl(dataBase64).replace(/\s+/g, "");
  if (!clean) return 0;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Sniff the real media type from magic bytes — never trust the
 * claimed/stored mime (iOS screenshots are PNG whatever the file
 * was named; blob content-types can lie too). Null = not a
 * JPEG/PNG/WebP/GIF image Anthropic accepts. */
export function sniffImageMediaType(
  dataBase64: string,
): AiImageMediaType | null {
  const clean = stripBase64DataUrl(dataBase64).replace(/\s+/g, "");
  // 16 bytes ≈ 24 base64 chars; decode a small head only.
  let head: string;
  try {
    head = atob(clean.slice(0, 32));
  } catch {
    return null;
  }
  const b = (i: number) => head.charCodeAt(i);
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return "image/jpeg";
  if (
    b(0) === 0x89 &&
    b(1) === 0x50 &&
    b(2) === 0x4e &&
    b(3) === 0x47 &&
    b(4) === 0x0d &&
    b(5) === 0x0a &&
    b(6) === 0x1a &&
    b(7) === 0x0a
  )
    return "image/png";
  if (
    head.slice(0, 4) === "RIFF" &&
    head.slice(8, 12) === "WEBP"
  )
    return "image/webp";
  if (head.slice(0, 6) === "GIF87a" || head.slice(0, 6) === "GIF89a")
    return "image/gif";
  return null;
}

export type PreparedAiImage =
  | { ok: true; dataBase64: string; mimeType: AiImageMediaType; bytes: number }
  | { ok: false; reason: "not_image" | "too_large"; bytes: number };

/** Prepare one photo for the Anthropic image block: sniffed
 * media_type wins over the claimed mime, data-URL prefix stripped,
 * oversized payloads refused before any API call (no credit). */
export function prepareAiImage(file: {
  dataBase64: string;
  mimeType: string;
}): PreparedAiImage {
  const dataBase64 = stripBase64DataUrl(file.dataBase64).replace(/\s+/g, "");
  const bytes = base64DecodedBytes(dataBase64);
  const sniffed = sniffImageMediaType(dataBase64);
  if (!sniffed) return { ok: false, reason: "not_image", bytes };
  if (bytes > AI_IMAGE_MAX_BYTES)
    return { ok: false, reason: "too_large", bytes };
  return { ok: true, dataBase64, mimeType: sniffed, bytes };
}

/** Parse Anthropic's error body ({type:"error", error:{type,
 * message}}) into a safe detail for the banner + server log.
 * Sanitized: anything key-shaped is redacted, whitespace
 * collapsed, message truncated — the owner's screenshot then shows
 * the exact cause (e.g. "`temperature` is deprecated…") without
 * ever leaking the key or image. Null when the body carries no
 * Anthropic error object. */
export function parseAnthropicErrorDetail(
  body: string,
): { type: string; message: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const err = (parsed as { error?: unknown }).error;
  if (typeof err !== "object" || err === null) return null;
  const rawType = (err as { type?: unknown }).type;
  const rawMessage = (err as { message?: unknown }).message;
  if (typeof rawMessage !== "string" || !rawMessage.trim()) return null;
  const clean = (s: string, max: number) =>
    s
      .replace(/sk-ant-[A-Za-z0-9_-]+/g, "sk-ant-…")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);
  return {
    type: typeof rawType === "string" ? clean(rawType, 80) : "",
    message: clean(rawMessage, 300),
  };
}

/** stop_reason of a 200 body whose content carried no usable
 * result (e.g. "max_tokens" = truncated tool input) — shown in
 * the banner/log instead of a bare "could not read". */
export function anthropicStopReason(body: string): string {
  try {
    const parsed = JSON.parse(body) as { stop_reason?: unknown };
    return typeof parsed.stop_reason === "string"
      ? parsed.stop_reason.slice(0, 80)
      : "";
  } catch {
    return "";
  }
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
