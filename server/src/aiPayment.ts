// AI payment verification for Banking sale payments (Pyae,
// 2026-12-12 — preview approved: green match / red mismatch / red
// duplicate). Account records a Due voucher's payment with TWO
// evidence photos: (1) the customer's transfer screenshot and
// (2) the bank statement line photo. Claude vision (privileged
// handler, ANTHROPIC_API_KEY env only — same setup as the HRM AI
// attendance read) EXTRACTS the figures from both photos; the
// comparison itself is deterministic code here, never the model's
// judgement, and it NEVER marks anything Paid by itself — Account
// still presses the save button, and may proceed past a red result
// (the override is stamped on the payment record).
//
// This module is pure: prompt building, response parsing, name /
// date normalization, duplicate fingerprints and the verdict.
// Action code owns gates (login + payments.ai_check + Settings
// on/off toggle + API key), duplicate lookup against stored
// payments, and persistence.

import { z } from "zod";

export const aiPaymentExtracted = z.object({
  screenshot: z.object({
    amount: z.number().min(0).max(1000000000).nullable(),
    // As shown, normalized by the model to "YYYY-MM-DD HH:mm" when
    // readable ("" when not).
    dateTime: z.string().max(60),
    receiverName: z.string().max(200),
    receiverAccount: z.string().max(100),
    senderName: z.string().max(200),
    txnRef: z.string().max(100),
  }),
  statement: z.object({
    amount: z.number().min(0).max(1000000000).nullable(),
    date: z.string().max(60),
    reference: z.string().max(200),
    description: z.string().max(300),
  }),
  warnings: z.array(z.string().max(500)).max(20),
});

export type AiPaymentExtracted = z.infer<typeof aiPaymentExtracted>;

/** Prompt for the two evidence photos. The expected amount and the
 * shop's receiver names are deliberately NOT given to the model —
 * extraction stays honest and the comparison happens in code. */
export function buildPaymentAiPrompt(): string {
  return [
    "You are reading TWO payment-evidence photos for a Myanmar shop's accounts team, to cross-check a customer's bank/wallet transfer (KBZPay / CB Pay / AYA Pay / bank transfer).",
    "IMAGE 1 is the customer's transfer screenshot (the success screen they sent). IMAGE 2 is a photo of the shop's bank/wallet statement showing the credit line where the money landed.",
    "",
    "Fill record_payment_check by EXTRACTING only what each image actually shows — never guess, never judge whether things match:",
    "1. screenshot.amount: the transfer amount in MMK as a plain number (e.g. 67000). Burmese numerals ၀၁၂၃၄၅၆၇၈၉ are 0123456789. Null when unreadable.",
    "2. screenshot.dateTime: the transfer date/time normalized to 'YYYY-MM-DD HH:mm' (24h) when readable; date only as 'YYYY-MM-DD' when no time is shown; empty string when unreadable. Myanmar dates may be DD/MM/YYYY — convert carefully.",
    "3. screenshot.receiverName: the name of the person/account RECEIVING the money, exactly as shown (Latin or Burmese). Empty string when not shown. screenshot.receiverAccount: the receiver account / phone number as shown (keep masking like 09***1234 exactly).",
    "4. screenshot.senderName: who SENT the money, exactly as shown; empty when not shown.",
    "5. screenshot.txnRef: transaction ID / reference number as shown; empty when not shown.",
    "6. statement: the CREDIT line (money IN) in image 2. When several lines show, take the highlighted / circled / centered line if there is one; otherwise the credit line whose amount and date match image 1; otherwise the first credit line and add a Burmese warning that several lines were visible. statement.amount = credit amount MMK (null unreadable), statement.date = 'YYYY-MM-DD' (empty unreadable), statement.reference = reference / transaction number on that line, statement.description = the line's description / narration text (sender name etc.) as shown.",
    "7. warnings: short Burmese sentences for anything blurry, cut off, ambiguous, or unreadable (which field, which image). Empty array when both images read cleanly. Never invent a value to fill a field — null / empty string plus a warning instead.",
    "Answer only through the record_payment_check tool.",
  ].join("\n");
}

/** Parse + validate the Anthropic Messages API response body —
 * same shape handling as the attendance parser: the tool_use
 * block is searched anywhere in content (a thinking block may
 * come first), with an all-text-blocks JSON fallback. */
export function parseAnthropicPaymentBody(
  body: string,
): AiPaymentExtracted | null {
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
      (b as { name?: unknown }).name === "record_payment_check",
  );
  if (block) {
    const result = aiPaymentExtracted.safeParse(block.input);
    if (result.success) return result.data;
  }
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
  const result = aiPaymentExtracted.safeParse(fromText);
  return result.success ? result.data : null;
}

/** Name comparison key: lower-cased, honorifics (Daw / U / Ma /
 * Mg / ဒေါ် / ဦး / မ / မောင်) and all spacing/punctuation removed,
 * so "Daw Htet Htet Aung", "HTET HTET AUNG" and "HtetHtetAung"
 * are the same receiver. */
export function normalizePersonName(raw: string): string {
  let s = raw.trim().toLowerCase();
  s = s.replace(
    /^(daw|u|ma|mg|mr|mrs|ms|miss|ဒေါ်|ဦး|မောင်|မ)\s+/,
    "",
  );
  return s.replace(/[\s.\-_,/()]+/g, "");
}

/** Receiver match: normalized equality, or one side containing
 * the other (a screenshot may show a shortened name) when the
 * shorter side is long enough to mean something. */
export function receiverNameMatches(
  shown: string,
  shopNames: string[],
): boolean {
  const shownKey = normalizePersonName(shown);
  if (!shownKey) return false;
  return shopNames.some((name) => {
    const key = normalizePersonName(name);
    if (!key) return false;
    if (key === shownKey) return true;
    const shorter = key.length <= shownKey.length ? key : shownKey;
    const longer = key.length <= shownKey.length ? shownKey : key;
    return shorter.length >= 6 && longer.includes(shorter);
  });
}

/** "YYYY-MM-DD" head of an extracted date/datetime, "" when the
 * value carries no ISO date. */
export function isoDatePart(raw: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : "";
}

function dayDiff(a: string, b: string): number | null {
  const da = isoDatePart(a);
  const db = isoDatePart(b);
  if (!da || !db) return null;
  const ms =
    Date.parse(`${db}T00:00:00Z`) - Date.parse(`${da}T00:00:00Z`);
  return Math.round(ms / 86400000);
}

/** Duplicate fingerprint for a screenshot: amount + date +
 * sender/txn. Empty when there is too little to identify the
 * transfer (amount+date alone would false-flag two customers
 * paying the same price on the same day). A txn reference alone
 * with the amount is identifying even without a sender. */
export function screenshotFingerprint(
  s: AiPaymentExtracted["screenshot"],
): string {
  if (s.amount === null) return "";
  const txn = s.txnRef.trim().toLowerCase().replace(/[\s-]/g, "");
  const sender = normalizePersonName(s.senderName);
  if (!txn && !sender) return "";
  return `scr|${s.amount}|${isoDatePart(s.dateTime)}|${txn || sender}`;
}

/** Duplicate fingerprint for a statement line: amount + date +
 * reference/description. Empty without any reference text. */
export function statementFingerprint(
  s: AiPaymentExtracted["statement"],
): string {
  if (s.amount === null) return "";
  const ref = (s.reference || s.description)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (!ref) return "";
  return `stmt|${s.amount}|${isoDatePart(s.date)}|${ref}`;
}

export type AiPaymentVerdict = "match" | "mismatch" | "duplicate";

export type AiPaymentProblem = { code: string; message: string };

export type AiPaymentComparison = {
  verdict: AiPaymentVerdict;
  problems: AiPaymentProblem[];
};

const ksFmt = (n: number) => `${n.toLocaleString("en-US")} Ks`;

/** The deterministic cross-check (preview states):
 *  - screenshot amount vs the payment amount being recorded
 *  - receiver name vs the shop's configured receiver names
 *  - statement credit amount vs screenshot amount
 *  - statement date vs screenshot date (posting may lag a few
 *    days — weekend transfers land Monday — but never precede
 *    the transfer or lag beyond 3 days)
 *  - duplicate evidence (same image hash or same fingerprint
 *    already used on another payment) — `duplicates` carries the
 *    Burmese messages naming the previous voucher, built by the
 *    caller from the database lookup.
 * Unreadable fields are problems too: AI could not verify them,
 * so Account must look by eye before proceeding. */
export function comparePaymentCheck(args: {
  extracted: AiPaymentExtracted;
  paymentAmount: number;
  receiverNames: string[];
  duplicates: string[];
}): AiPaymentComparison {
  const { screenshot: scr, statement: stmt } = args.extracted;
  const problems: AiPaymentProblem[] = [];

  for (const message of args.duplicates)
    problems.push({ code: "duplicate", message });

  if (scr.amount === null)
    problems.push({
      code: "screenshot_amount_unreadable",
      message:
        "Customer screenshot ထဲက ပမာဏကို AI ဖတ်လို့ မရပါ — ပုံကို ကိုယ်တိုင် စစ်ပါ",
    });
  else if (scr.amount !== args.paymentAmount)
    problems.push({
      code: "amount_mismatch",
      message: `Screenshot ပမာဏ ${ksFmt(scr.amount)} က မှတ်မယ့် ပမာဏ ${ksFmt(args.paymentAmount)} နဲ့ မကိုက်ပါ`,
    });

  if (!scr.receiverName.trim())
    problems.push({
      code: "receiver_unreadable",
      message: scr.receiverAccount.trim()
        ? `Screenshot မှာ လက်ခံသူ နာမည် မတွေ့ပါ (account ${scr.receiverAccount.trim()}) — ဆိုင်ရဲ့ account ဟုတ်/မဟုတ် ကိုယ်တိုင် စစ်ပါ`
        : "Screenshot မှာ လက်ခံသူ နာမည် မတွေ့ပါ — ဆိုင်ဆီ လွှဲထားတာ ဟုတ်/မဟုတ် ကိုယ်တိုင် စစ်ပါ",
    });
  else if (!receiverNameMatches(scr.receiverName, args.receiverNames))
    problems.push({
      code: "receiver_mismatch",
      message: `လက်ခံသူ "${scr.receiverName.trim()}" က ဆိုင်ရဲ့ လက်ခံသူနာမည်စာရင်း (${args.receiverNames.join(", ")}) ထဲမှာ မပါပါ`,
    });

  if (stmt.amount === null)
    problems.push({
      code: "statement_amount_unreadable",
      message:
        "Bank statement ပုံထဲက ဝင်ငွေ ပမာဏကို AI ဖတ်လို့ မရပါ — ပုံကို ကိုယ်တိုင် စစ်ပါ",
    });
  else if (scr.amount !== null && stmt.amount !== scr.amount)
    problems.push({
      code: "statement_amount_mismatch",
      message: `Statement ဝင်ငွေ ${ksFmt(stmt.amount)} က Screenshot ပမာဏ ${ksFmt(scr.amount)} နဲ့ မကိုက်ပါ`,
    });

  const lag = dayDiff(scr.dateTime, stmt.date);
  if (isoDatePart(scr.dateTime) && isoDatePart(stmt.date) && lag !== null) {
    if (lag < 0)
      problems.push({
        code: "statement_date_before",
        message: `Statement ရက်စွဲ ${isoDatePart(stmt.date)} က Screenshot ရက်စွဲ ${isoDatePart(scr.dateTime)} ထက် စောနေပါတယ် — တခြား စာကြောင်း ဖြစ်နိုင်ပါတယ်`,
      });
    else if (lag > 3)
      problems.push({
        code: "statement_date_late",
        message: `Statement ရက်စွဲ ${isoDatePart(stmt.date)} က Screenshot ရက်စွဲ ${isoDatePart(scr.dateTime)} ထက် ${lag} ရက် နောက်ကျနေပါတယ် — တခြား စာကြောင်း ဖြစ်နိုင်ပါတယ်`,
      });
  }

  const verdict: AiPaymentVerdict =
    args.duplicates.length > 0
      ? "duplicate"
      : problems.length > 0
        ? "mismatch"
        : "match";
  return { verdict, problems };
}
