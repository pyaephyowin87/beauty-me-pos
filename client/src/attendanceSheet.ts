// Attendance-sheet summary engine (Pyae, 2026-12-12).
//
// The fingerprint device prints one "Employees DateWise Performance
// Report" per employee per month. Rows arrive here either transcribed
// from the attached photo (server vision read, where available) or
// parsed from the device Excel/CSV export. This module turns rows into
// the payslip summary the Admin reviews/edits before applying — it
// never saves anything by itself.
//
// Traps handled deterministically (from Pyae's Nov 2026 sample sheet):
//  1. Device OvTim does NOT deduct the 1-hour lunch (09:09–18:00 shows
//     OvTim 00:51), so OvTim is NEVER used as Time OT. Real Time OT per
//     day = DepTim − ArrTim − 9h (8 work + 1 lunch), then Pyae's
//     30-minute block rule (<30 = 0, 30–50 = 30, >50 = 60).
//  2. MIS rows (missing punch) show ArrTim ~18:01 and LateHrs ~08:01 —
//     flagged for review, never deducted as 8 hours late.
//  3. EarlHrs is Time out (early departure); LateHrs counts only as
//     the sheet shows it.
//  4. Day OT comes from the sheet's OT marking / handwritten summary
//     (7-consecutive-day rule is the sheet marker's call), never from
//     POW (present on weekly off) alone — POW days are flagged.
//  5. A handwritten summary (Day OT days / Time OT hours) is what
//     staff submitted, so it wins as the default; the computed value
//     is shown as a cross-check flag when they differ.

export type AttendanceRow = {
  date: string;
  shift: string;
  arrTim: string;
  lateHrs: string;
  depTim: string;
  earlHrs: string;
  wrkHrs: string;
  ovTim: string;
  present: number;
  absent: number;
  paidLv: number;
  unpaidLv: number;
  prsAbs: string;
  remarks: string;
  handwritten: string;
};

export type AttendanceExtract = {
  employeeName: string;
  empCode: string;
  reportFrom: string;
  reportTo: string;
  rows: AttendanceRow[];
  handwrittenSummary: {
    dayOtDays: number | null;
    timeOtHours: number | null;
    text: string;
  };
};

export type AttendanceSummary = {
  presentDays: number;
  unpaidLeaveDays: number;
  paidLeaveDays: number;
  lateMinutes: number;
  earlyOutMinutes: number;
  timeOtMinutes: number;
  dayOtMinutes: number;
  /** Cross-checks the Admin should look at before applying. */
  flags: { my: string; en: string }[];
  /** Computed values behind the defaults, for the preview hints. */
  computed: {
    absentDays: number;
    powDays: number;
    misDays: number;
    otMarkedDays: number;
    timeOtComputedMinutes: number;
    dayOtComputedMinutes: number;
  };
};

/** OT paid minutes — 30-minute blocks, floor with >50 round-up
 * (mirrors the server rule). */
export function otPaidMinutes(minutes: number): number {
  const h = Math.floor(minutes / 60);
  const r = minutes % 60;
  if (r < 30) return h * 60;
  if (r <= 50) return h * 60 + 30;
  return (h + 1) * 60;
}

/** "HH:MM" (also "H:MM", Excel day fractions already stringified by
 * the caller) → minutes, or null when blank/unparseable. Hours may
 * exceed 24 in totals, never in a day row. */
export function parseHm(raw: string): number | null {
  const m = /^\s*(\d{1,3}):([0-5]\d)(?::\d{2})?\s*$/.exec(raw ?? "");
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

const upper = (s: string) => (s ?? "").trim().toUpperCase();
const isMis = (r: AttendanceRow) =>
  upper(r.prsAbs).includes("MIS") || upper(r.remarks).includes("MIS");
const isPow = (r: AttendanceRow) => upper(r.prsAbs) === "POW";
const isAbsentRow = (r: AttendanceRow) =>
  upper(r.prsAbs) === "A" || (r.absent >= 1 && upper(r.prsAbs) !== "P" && !isPow(r));
const isPresentRow = (r: AttendanceRow) =>
  upper(r.prsAbs) === "P" || isPow(r) || (r.present >= 1 && !isAbsentRow(r));
const otMarked = (r: AttendanceRow) =>
  /\bOT\b/i.test(r.handwritten ?? "") || /\bOT\b/i.test(r.remarks ?? "");
const offMarked = (r: AttendanceRow) => /\boff\b/i.test(r.handwritten ?? "");

export function summarizeAttendance(
  extract: AttendanceExtract,
  opts: {
    employeeName?: string;
    period?: string;
    /** False when the extract came from photo OCR: the handwritten
     * summary is staff-checked figures the Admin reads off the photo
     * and types — handwriting OCR is never trusted for those numbers,
     * so defaults come from the printed rows and the handwriting is
     * only flagged for comparison. */
    handwrittenTrusted?: boolean;
  },
): AttendanceSummary {
  const rows = extract.rows;
  const flags: { my: string; en: string }[] = [];

  const misRows = rows.filter(isMis);
  const powRows = rows.filter(isPow);
  const absentRows = rows.filter((r) => isAbsentRow(r) && !isMis(r));
  const presentDays = rows.filter(isPresentRow).length;
  const paidLeaveDays = rows.reduce((s, r) => s + (r.paidLv || 0), 0);
  const unpaidLvTotal = rows.reduce((s, r) => s + (r.unpaidLv || 0), 0);
  const unpaidLeaveDays =
    unpaidLvTotal > 0
      ? unpaidLvTotal
      : Math.max(0, absentRows.length - paidLeaveDays);

  // Late / Time out exactly as the sheet shows, MIS excluded.
  let lateMinutes = 0;
  let misLateExcluded = 0;
  let earlyOutMinutes = 0;
  for (const r of rows) {
    const late = parseHm(r.lateHrs) ?? 0;
    if (isMis(r)) misLateExcluded += late;
    else lateMinutes += late;
    if (!isMis(r)) earlyOutMinutes += parseHm(r.earlHrs) ?? 0;
  }
  if (misRows.length > 0)
    flags.push({
      my: `MIS (fingerprint မမိတဲ့နေ့) ${misRows.length} ရက် (${misRows.map((r) => r.date).join(", ")}) — Late ${misLateExcluded} မိနစ်ကို မနှုတ်ထားပါ၊ အဲ့နေ့တွေ တကယ်လာတာ သေချာလား စစ်ပါ။`,
      en: `${misRows.length} MIS (missing punch) day(s) (${misRows.map((r) => r.date).join(", ")}) — their ${misLateExcluded} Late minutes are NOT deducted; check those days were really worked.`,
    });

  const offAbsent = absentRows.filter(offMarked);
  if (offAbsent.length > 0)
    flags.push({
      my: `ပျက်ရက် ${offAbsent.length} ရက်မှာ "off" လို့ လက်ရေးမှတ်ထားတယ် (${offAbsent.map((r) => r.date).join(", ")}) — Unpaid Leave ဟုတ်/မဟုတ် စစ်ပြီး လိုရင် ပြင်ပါ။`,
      en: `${offAbsent.length} absent day(s) are hand-marked "off" (${offAbsent.map((r) => r.date).join(", ")}) — check whether they are really Unpaid Leave and edit if not.`,
    });

  // Time OT from arrival/departure span minus 9h — never OvTim.
  // OT-marked days are Day OT, so they stay out of Time OT. POW days
  // count only their beyond-9h part (staying late on an off day).
  let timeOtComputedMinutes = 0;
  let dayOtComputedMinutes = 0;
  const otRows = rows.filter(otMarked);
  for (const r of rows) {
    if (isMis(r) || isAbsentRow(r)) continue;
    const arr = parseHm(r.arrTim);
    const dep = parseHm(r.depTim);
    if (arr === null || dep === null || dep <= arr) continue;
    const span = dep - arr;
    if (otMarked(r)) {
      dayOtComputedMinutes += otPaidMinutes(Math.max(0, span - 60));
    } else {
      timeOtComputedMinutes += otPaidMinutes(Math.max(0, span - 540));
    }
  }

  const hw = extract.handwrittenSummary;
  const hwTrusted = opts.handwrittenTrusted !== false;
  const timeOtMinutes =
    hwTrusted && hw.timeOtHours !== null && hw.timeOtHours >= 0
      ? Math.round(hw.timeOtHours * 60)
      : timeOtComputedMinutes;
  if (
    hwTrusted &&
    hw.timeOtHours !== null &&
    Math.round(hw.timeOtHours * 60) !== timeOtComputedMinutes
  )
    flags.push({
      my: `Time OT လက်ရေးမှတ် ${hw.timeOtHours} နာရီကို ယူထားတယ် — Arr/Dep ကနေ တွက်ရင် ${timeOtComputedMinutes} မိနစ် ရတယ်၊ တိုက်စစ်ပါ။ (Device OvTim က ထမင်းစားချိန် မနှုတ်လို့ မသုံးပါ။)`,
      en: `Time OT uses the handwritten ${hw.timeOtHours} hr — Arr/Dep spans compute ${timeOtComputedMinutes} min; cross-check. (Device OvTim is never used: it does not deduct lunch.)`,
    });

  const dayOtMinutes =
    hwTrusted && hw.dayOtDays !== null && hw.dayOtDays >= 0
      ? Math.round(hw.dayOtDays * 8 * 60)
      : dayOtComputedMinutes;
  if (!hwTrusted && (hw.dayOtDays !== null || hw.timeOtHours !== null || hw.text.trim()))
    flags.push({
      my: `လက်ရေးအကျဉ်း ဖတ်မိတာက "${hw.text.trim() || `Day OT ${hw.dayOtDays ?? "?"} ရက် · Time OT ${hw.timeOtHours ?? "?"} နာရီ`}" — လက်ရေး auto ဖတ်တာကို မယုံလို့ အလိုအလျောက် မထည့်ထားပါ၊ ပုံကြည့်ပြီး Day OT / Time OT ကို ကိုယ်တိုင် ဖြည့်ပါ။`,
      en: `Handwriting read as "${hw.text.trim() || `Day OT ${hw.dayOtDays ?? "?"} days · Time OT ${hw.timeOtHours ?? "?"} hr`}" — not applied automatically (handwriting OCR is not trusted); read the photo and type Day OT / Time OT yourself.`,
    });
  if (hwTrusted && hw.dayOtDays !== null && otRows.length > 0 && hw.dayOtDays !== otRows.length)
    flags.push({
      my: `Day OT လက်ရေးမှတ် ${hw.dayOtDays} ရက် (တစ်ရက် ၈ နာရီနဲ့ တွက်ထားတယ်) — စာရွက်မှာ OT မှတ်ထားတာ ${otRows.length} ရက် တွေ့တယ်၊ တိုက်စစ်ပါ။`,
      en: `Day OT uses the handwritten ${hw.dayOtDays} day(s) at 8 hr/day — the sheet has ${otRows.length} OT-marked day(s); cross-check.`,
    });
  else if (hwTrusted && hw.dayOtDays !== null && hw.dayOtDays > 0)
    flags.push({
      my: `Day OT ${hw.dayOtDays} ရက်ကို တစ်ရက် ၈ နာရီနဲ့ တွက်ထားတယ် — နာရီ မတူရင် ပြင်ပါ။`,
      en: `Day OT ${hw.dayOtDays} day(s) counted at 8 hr/day — edit the minutes if the hours differ.`,
    });
  if (powRows.length > 0 && hw.dayOtDays === null && otRows.length === 0)
    flags.push({
      my: `POW (ပိတ်ရက် လာဆင်းတာ) ${powRows.length} ရက် ရှိတယ် — Day OT က စာရွက်မှာ OT မှတ်ထားပြီး တစ်ပတ် ၇ ရက် ဆက်တိုက်ဆင်းမှ ရတာမို့ အလိုအလျောက် မထည့်ထားပါ၊ ရသင့်ရင် Day OT မိနစ် ကိုယ်တိုင် ထည့်ပါ။`,
      en: `${powRows.length} POW day(s) (present on weekly off) — Day OT needs the sheet's OT marking in a 7-consecutive-day week, so none is added automatically; enter Day OT minutes yourself if earned.`,
    });

  if (
    opts.employeeName &&
    extract.employeeName &&
    extract.employeeName.trim().toLowerCase() !==
      opts.employeeName.trim().toLowerCase()
  )
    flags.push({
      my: `စာရွက်ပေါ်က နာမည်က "${extract.employeeName}" — ${opts.employeeName} ရဲ့ စာရွက် ဟုတ်/မဟုတ် စစ်ပါ။`,
      en: `The sheet name reads "${extract.employeeName}" — check it is really ${opts.employeeName}'s sheet.`,
    });
  if (opts.period && extract.reportFrom) {
    const m = /(\d{4})[-/](\d{1,2})|(\d{1,2})[-/](\d{4})/.exec(extract.reportFrom);
    const sheetPeriod = m
      ? m[1]
        ? `${m[1]}-${String(Number(m[2])).padStart(2, "0")}`
        : `${m[4]}-${String(Number(m[3])).padStart(2, "0")}`
      : "";
    if (sheetPeriod && sheetPeriod !== opts.period)
      flags.push({
        my: `စာရွက်က ${sheetPeriod} လအတွက် ဖြစ်နေတယ် — ရွေးထားတဲ့လ ${opts.period} နဲ့ မတူပါ၊ စစ်ပါ။`,
        en: `The sheet is for ${sheetPeriod}, not the selected month ${opts.period} — check before applying.`,
      });
  }
  if (hw.text.trim())
    flags.push({
      my: `စာရွက်အောက်က လက်ရေး: "${hw.text.trim()}"`,
      en: `Handwriting below the table: "${hw.text.trim()}"`,
    });

  return {
    presentDays,
    unpaidLeaveDays,
    paidLeaveDays,
    lateMinutes,
    earlyOutMinutes,
    timeOtMinutes,
    dayOtMinutes,
    flags,
    computed: {
      absentDays: absentRows.length,
      powDays: powRows.length,
      misDays: misRows.length,
      otMarkedDays: otRows.length,
      timeOtComputedMinutes,
      dayOtComputedMinutes,
    },
  };
}

// ---------- Excel / CSV import of the same report ----------

/** Minimal RFC-4180 CSV parser: quotes, escaped quotes, CRLF, BOM. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] ?? "";
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const HEADER_ALIASES: Record<string, keyof AttendanceRow> = {
  date: "date",
  shift: "shift",
  arrtim: "arrTim",
  arrtime: "arrTim",
  latehrs: "lateHrs",
  deptim: "depTim",
  deptime: "depTim",
  earlhrs: "earlHrs",
  wrkhrs: "wrkHrs",
  ovtim: "ovTim",
  ovtime: "ovTim",
  present: "present",
  absent: "absent",
  paidlv: "paidLv",
  paid_lv: "paidLv",
  unpaidlv: "unpaidLv",
  prsabs: "prsAbs",
  remarks: "remarks",
  remark: "remarks",
};

/** Excel time cells arrive as day fractions (0.385 = 09:14) or Date
 * objects depending on the reader; normalize everything to "HH:MM"
 * or a plain string. Durations over a day keep total hours. */
function cellToTime(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  if (v instanceof Date) {
    const h = v.getHours();
    const m = v.getMinutes();
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }
  if (typeof v === "number") {
    if (v > 0 && v < 2) {
      const mins = Math.round(v * 24 * 60);
      return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
    }
    return String(v);
  }
  return String(v).trim();
}

function cellToNum(v: unknown): number {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  return Number.isFinite(n) ? n : 0;
}

/** Map a sheet grid (array of row arrays, as xlsx sheet_to_json with
 * header:1 or parseCsv returns) to attendance rows. Finds the header
 * row by its Date + ArrTim/LateHrs columns, reads the employee name
 * from an Empcode/Name header line when present, and stops at the
 * totals row. Returns null when no such header exists. */
export function gridToAttendanceExtract(
  grid: unknown[][],
): AttendanceExtract | null {
  let headerIdx = -1;
  let colMap = new Map<number, keyof AttendanceRow>();
  for (let i = 0; i < Math.min(grid.length, 15); i++) {
    const cells = (grid[i] ?? []).map((c) =>
      String(c ?? "").trim().toLowerCase().replace(/[\s_]+/g, ""),
    );
    const map = new Map<number, keyof AttendanceRow>();
    cells.forEach((c, j) => {
      const field = HEADER_ALIASES[c] ?? HEADER_ALIASES[c.replace(/_/g, "")];
      if (field) map.set(j, field);
    });
    const fields = new Set(map.values());
    if (fields.has("date") && (fields.has("arrTim") || fields.has("lateHrs"))) {
      headerIdx = i;
      colMap = map;
      break;
    }
  }
  if (headerIdx < 0) return null;

  // Employee name / report range from the lines above the header.
  let employeeName = "";
  let empCode = "";
  let reportFrom = "";
  let reportTo = "";
  for (let i = 0; i < headerIdx; i++) {
    const cells = (grid[i] ?? []).map((c) => String(c ?? "").trim());
    const joined = cells.join(" ");
    const nameMatch = /\bName\b[:\s]+([A-Za-z][A-Za-z .'-]*)/.exec(joined);
    if (nameMatch?.[1]) employeeName = nameMatch[1].trim();
    const codeMatch = /\bEmpcode\b[:\s]+(\S+)/i.exec(joined);
    if (codeMatch?.[1]) empCode = codeMatch[1].trim();
    const rangeMatch =
      /(\d{1,2}[-/]\d{1,2}[-/]\d{4})\s*(?:To|-|–)\s*(\d{1,2}[-/]\d{1,2}[-/]\d{4})/i.exec(
        joined,
      );
    if (rangeMatch) {
      reportFrom = rangeMatch[1] ?? "";
      reportTo = rangeMatch[2] ?? "";
    }
  }

  const rows: AttendanceRow[] = [];
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const cells = grid[i] ?? [];
    const first = String(cells[0] ?? "").trim();
    if (/^total/i.test(first)) break;
    const row: AttendanceRow = {
      date: "",
      shift: "",
      arrTim: "",
      lateHrs: "",
      depTim: "",
      earlHrs: "",
      wrkHrs: "",
      ovTim: "",
      present: 0,
      absent: 0,
      paidLv: 0,
      unpaidLv: 0,
      prsAbs: "",
      remarks: "",
      handwritten: "",
    };
    for (const [j, field] of colMap) {
      const v = cells[j];
      if (field === "present" || field === "absent" || field === "paidLv" || field === "unpaidLv") {
        row[field] = cellToNum(v);
      } else if (
        field === "arrTim" || field === "lateHrs" || field === "depTim" ||
        field === "earlHrs" || field === "wrkHrs" || field === "ovTim"
      ) {
        row[field] = cellToTime(v);
      } else if (field === "date" && typeof v === "number" && v > 20000) {
        // Excel date serial → YYYY-MM-DD.
        const d = new Date(Math.round((v - 25569) * 86400 * 1000));
        row.date = Number.isNaN(d.getTime())
          ? String(v)
          : d.toISOString().slice(0, 10);
      } else if (field === "date" && v instanceof Date) {
        row.date = v.toISOString().slice(0, 10);
      } else {
        row[field] = String(v ?? "").trim();
      }
    }
    // A data row needs a date; blank separator rows are skipped.
    if (!row.date) continue;
    rows.push(row);
  }
  if (rows.length === 0) return null;
  return {
    employeeName,
    empCode,
    reportFrom,
    reportTo,
    rows,
    handwrittenSummary: { dayOtDays: null, timeOtHours: null, text: "" },
  };
}
