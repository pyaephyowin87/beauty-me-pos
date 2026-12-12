// Host-only website sync push (Phase 2, 2026-12-09; product
// auto-create added 2026-12-11).
//
// Action code may not read the server environment, so the actual
// POS → website HTTP calls live here in the privileged bundle: this
// is the ONLY place the sync secret is read, straight from the server
// env (WEBSITE_SYNC_SECRET) at send time. The secret is never stored
// in the database, settings, or code, and never crosses back into
// action code — the handlers return only the website's status/body.
//
// Config: base URL from env WEBSITE_SYNC_URL when set, else the
// Admin-only Settings field passed in as settingsUrl (empty = not
// configured: configured:false comes back and NO network call is
// made). On Render both values are env vars; in the demo sandbox
// they come from the sandbox server env for stub tests.
//
// Two pushes share that config:
//  - pushWebsiteSync: POST {base}/api/pos-sync/products — per-SKU
//    price / in_stock / paused for products the website already has.
//  - pushWebsiteSyncProductCreate: POST
//    {base}/api/pos-sync/products/create — one product payload
//    {name, brand, category, description, photo_base64,
//    options:[{name, sku, price}]} so a NEW POS item is created on
//    the website (retail price only — the one price; qty is
//    never sent).
//
// Website orders (Phase 3, 2026-12-11 — built now, switched on in
// January) share the same config and secret:
//  - fetchWebsiteOrders: GET {base}/api/pos-sync/orders?since=<ISO>
//    → {ok, orders:[...]} — the POS polls; the website never calls in.
//  - pushWebsiteOrderStatus: POST {base}/api/pos-sync/orders/status
//    body {order_no, status} (confirmed / delivering / delivered /
//    cancelled) → {ok}.
// Both refuse with configured:false and NO network call when the base
// URL or the secret is missing, exactly like the pushes. Action code
// additionally gate-checks the master switch before ever calling
// these, so switch OFF means these handlers are never even invoked.
//
// Telegram new-order alert (Phase 3): sendTelegramMessage posts to
// the Telegram Bot API with TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
// from the server env only. Either missing → configured:false, no
// network call, never an error — the caller logs the skip.
//
// Payment screenshot (Phase 3): payment_screenshot_url points at a
// secret-gated endpoint (GET /api/pos-sync/orders/:order_no/
// screenshot) — a browser <img> cannot send the secret header, so
// fetchWebsiteOrderScreenshot fetches the bytes here with the
// header and hands them back base64; action code caches them as an
// owned blob and staff view the cached copy.
//
// HRM AI attendance read (Pyae, 2026-12-12 — "ပိတ်ခလုတ်ပါပါ
// ဆောက်ပေး"): readAttendanceSheetAi sends ONE attendance-sheet
// photo to the Anthropic Messages API (Claude vision) and returns
// the raw response body; action code parses/validates the
// structured tool result and turns it into an editable preview —
// nothing is saved from the AI read without Admin confirmation.
// The API key is read ONLY here, from the server env
// ANTHROPIC_API_KEY (Pyae creates a separate POS key on his
// existing Anthropic account and sets it on Render himself — it is
// never stored in the DB, settings or code, and never crosses back
// into action code). No key → configured:false and NO network call
// (manual summary entry works exactly as before). Model from env
// ANTHROPIC_MODEL, default a cost-efficient vision model. The
// Admin on/off toggle + hrm.ai_attendance permission + HRM
// password re-auth are enforced in action code BEFORE this handler
// is ever invoked, so toggle OFF means zero API calls / zero
// credit use. Removing the env key disables the feature fully.

import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";

export const websiteSyncContracts = definePrivilegedContracts({
  pushWebsiteSync: {
    request: z.object({
      settingsUrl: z.string().max(500),
      syncedAt: z.string().max(64),
      items: z
        .array(
          z.object({
            sku: z.string().max(100),
            price: z.number(),
            in_stock: z.boolean(),
            paused: z.boolean(),
          }),
        )
        .max(500),
    }),
    response: z.object({
      configured: z.boolean(),
      missing: z.enum(["", "url", "secret"]),
      urlFromEnv: z.boolean(),
      status: z.number(),
      body: z.string(),
    }),
    timeoutMs: 15000,
  },
  pushWebsiteSyncProductCreate: {
    request: z.object({
      settingsUrl: z.string().max(500),
      syncedAt: z.string().max(64),
      product: z.object({
        name: z.string().max(200),
        brand: z.string().max(100),
        category: z.string().max(100),
        description: z.string().max(4000),
        // Photo bytes as base64 (JPEG/PNG, same cap setProductImage
        // accepts); null = the POS product has no photo to send.
        photo_base64: z.string().max(14000000).nullable(),
        options: z
          .array(
            z.object({
              name: z.string().max(100),
              sku: z.string().max(100),
              price: z.number(),
            }),
          )
          .max(60),
      }),
    }),
    response: z.object({
      configured: z.boolean(),
      missing: z.enum(["", "url", "secret"]),
      urlFromEnv: z.boolean(),
      status: z.number(),
      body: z.string(),
    }),
    // A photo payload can be several MB — give the upload longer
    // than the small per-SKU push.
    timeoutMs: 45000,
  },
  websiteSyncEnvInfo: {
    request: z.object({}),
    response: z.object({ urlFromEnv: z.boolean() }),
  },
  fetchWebsiteOrders: {
    request: z.object({
      settingsUrl: z.string().max(500),
      // ISO watermark — only orders created after this are returned.
      since: z.string().max(64),
    }),
    response: z.object({
      configured: z.boolean(),
      missing: z.enum(["", "url", "secret"]),
      urlFromEnv: z.boolean(),
      status: z.number(),
      body: z.string(),
    }),
    timeoutMs: 20000,
  },
  pushWebsiteOrderStatus: {
    request: z.object({
      settingsUrl: z.string().max(500),
      orderNo: z.string().min(1).max(100),
      status: z.enum(["confirmed", "delivering", "delivered", "cancelled"]),
    }),
    response: z.object({
      configured: z.boolean(),
      missing: z.enum(["", "url", "secret"]),
      urlFromEnv: z.boolean(),
      status: z.number(),
      body: z.string(),
    }),
    timeoutMs: 15000,
  },
  sendTelegramMessage: {
    request: z.object({
      text: z.string().min(1).max(1000),
    }),
    response: z.object({
      configured: z.boolean(),
      status: z.number(),
      body: z.string(),
    }),
    timeoutMs: 15000,
  },
  anthropicEnvInfo: {
    request: z.object({}),
    response: z.object({
      keyConfigured: z.boolean(),
      model: z.string(),
    }),
  },
  readAttendanceSheetAi: {
    request: z.object({
      // Photo bytes as base64 (JPEG/PNG/WebP, same cap the attach
      // action accepts). The prompt (rules + expected employee /
      // month) is built in action code; the key never leaves here.
      dataBase64: z.string().min(1).max(14000000),
      // Sniffed from magic bytes in action code (prepareAiImage) —
      // the claimed/stored mime is never trusted for the API call.
      mimeType: z.enum([
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
      ]),
      prompt: z.string().min(1).max(8000),
    }),
    response: z.object({
      configured: z.boolean(),
      status: z.number(),
      // Raw Anthropic response body (action code parses the
      // tool_use block); capped well above a summary payload.
      body: z.string().max(200000),
      model: z.string(),
    }),
    // Vision read of a dense sheet can take 10–30s+.
    timeoutMs: 120000,
  },
  readPaymentImagesAi: {
    request: z.object({
      // Two evidence photos (customer transfer screenshot + bank
      // statement line), base64, media types sniffed in action
      // code. The extraction prompt is built in action code; the
      // key never leaves here. Same env/model as the attendance
      // read (ANTHROPIC_API_KEY / ANTHROPIC_MODEL, default
      // claude-sonnet-5-5).
      screenshot: z.object({
        dataBase64: z.string().min(1).max(14000000),
        mimeType: z.enum([
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/gif",
        ]),
      }),
      statement: z.object({
        dataBase64: z.string().min(1).max(14000000),
        mimeType: z.enum([
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/gif",
        ]),
      }),
      prompt: z.string().min(1).max(8000),
    }),
    response: z.object({
      configured: z.boolean(),
      status: z.number(),
      body: z.string().max(200000),
      model: z.string(),
    }),
    timeoutMs: 120000,
  },
  fetchWebsiteOrderScreenshot: {
    request: z.object({
      settingsUrl: z.string().max(500),
      orderNo: z.string().min(1).max(100),
      // The payment_screenshot_url the website sent. Only its PATH is
      // ever used, and only when it is a /api/pos-sync/ path — the
      // secret header must never be sent to an arbitrary host named
      // by a payload.
      screenshotUrl: z.string().max(2000),
    }),
    response: z.object({
      configured: z.boolean(),
      missing: z.enum(["", "url", "secret"]),
      status: z.number(),
      contentType: z.string(),
      dataBase64: z.string().max(12000000),
      body: z.string(),
    }),
    timeoutMs: 30000,
  },
});

type PushResult = {
  configured: boolean;
  missing: "" | "url" | "secret";
  urlFromEnv: boolean;
  status: number;
  body: string;
};

/** Resolve base URL + secret: env WEBSITE_SYNC_URL wins over the
 * Admin Settings field; the secret is env-only. missing says which
 * piece is absent — callers then return configured:false and make
 * NO network call. */
function resolveWebsiteConfig(settingsUrl: string): {
  baseUrl: string;
  secret: string;
  urlFromEnv: boolean;
  missing: "" | "url" | "secret";
} {
  const envUrl = (process.env.WEBSITE_SYNC_URL ?? "").trim();
  const baseUrl = (envUrl || settingsUrl.trim()).replace(/\/+$/, "");
  const secret = (process.env.WEBSITE_SYNC_SECRET ?? "").trim();
  const urlFromEnv = envUrl !== "";
  const missing = !baseUrl ? "url" : !secret ? "secret" : "";
  return { baseUrl, secret, urlFromEnv, missing };
}

/** Shared send: resolves base URL + secret from the env, refuses
 * with configured:false (no network call) when either is missing,
 * otherwise POSTs {source:"pos", synced_at, ...payload}. */
async function pushToWebsite(
  settingsUrl: string,
  path: string,
  syncedAt: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<PushResult> {
  const { baseUrl, secret, urlFromEnv, missing } =
    resolveWebsiteConfig(settingsUrl);
  if (missing)
    return {
      configured: false,
      missing,
      urlFromEnv,
      status: 0,
      body: "",
    };
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-POS-Sync-Secret": secret,
      },
      body: JSON.stringify({
        source: "pos",
        synced_at: syncedAt,
        ...payload,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.text()).slice(0, 4000);
    return {
      configured: true,
      missing: "" as const,
      urlFromEnv,
      status: res.status,
      body,
    };
  } catch (e) {
    return {
      configured: true,
      missing: "" as const,
      urlFromEnv,
      status: 0,
      body: e instanceof Error ? e.message : "website ကို ဆက်သွယ်လို့ မရပါ",
    };
  }
}

/** Anthropic config from the server env ONLY: ANTHROPIC_API_KEY
 * (Pyae's separate POS key) + optional ANTHROPIC_MODEL override.
 * Default model: claude-sonnet-5-5, the model Pyae's n8n bot
 * already runs on (the earlier claude-sonnet-4-5 default was
 * retired 2026-11-30 and the API now 404s it — live test
 * 2026-12-12). One sheet read costs cents; the Admin confirms
 * every figure before save. */
function anthropicConfig(): { apiKey: string; model: string } {
  return {
    apiKey: (process.env.ANTHROPIC_API_KEY ?? "").trim(),
    model:
      (process.env.ANTHROPIC_MODEL ?? "").trim() || "claude-sonnet-5-5",
  };
}

/** Structured-output tool the model answers through: one field
 * object per summary figure (value + confidence + where it came
 * from) so the preview can highlight uncertain values, plus the
 * warnings list. Action code re-validates every value with zod —
 * this schema only guides the model.
 *
 * Round-2 400 hunt (2026-12-12): the field schema is INLINED at
 * every use — no $defs/$ref, which Anthropic's tool input_schema
 * subset does not reliably accept — and only plain keywords
 * (type/properties/required/enum/items) are used. */
const ATTENDANCE_AI_FIELD_SCHEMA = {
  type: "object",
  properties: {
    value: { type: ["number", "null"] },
    confidence: { type: "string", enum: ["high", "low"] },
    source: {
      type: "string",
      enum: ["handwritten", "printed", "computed", "unknown"],
    },
  },
  required: ["value", "confidence", "source"],
} as const;

const ATTENDANCE_AI_TOOL = {
  name: "record_attendance_summary",
  description:
    "Record the attendance summary read from the sheet photo, with a confidence and source per figure and any warnings for the Admin.",
  input_schema: {
    type: "object",
    properties: {
      employeeName: { type: "string" },
      empCode: { type: "string" },
      reportFrom: { type: "string" },
      reportTo: { type: "string" },
      handwrittenText: { type: "string" },
      presentDays: ATTENDANCE_AI_FIELD_SCHEMA,
      unpaidLeaveDays: ATTENDANCE_AI_FIELD_SCHEMA,
      paidLeaveDays: ATTENDANCE_AI_FIELD_SCHEMA,
      lateMinutes: ATTENDANCE_AI_FIELD_SCHEMA,
      timeOutMinutes: ATTENDANCE_AI_FIELD_SCHEMA,
      timeOtMinutes: ATTENDANCE_AI_FIELD_SCHEMA,
      dayOtDays: ATTENDANCE_AI_FIELD_SCHEMA,
      misDays: { type: "array", items: { type: "string" } },
      warnings: { type: "array", items: { type: "string" } },
    },
    required: [
      "employeeName",
      "empCode",
      "reportFrom",
      "reportTo",
      "handwrittenText",
      "presentDays",
      "unpaidLeaveDays",
      "paidLeaveDays",
      "lateMinutes",
      "timeOutMinutes",
      "timeOtMinutes",
      "dayOtDays",
      "misDays",
      "warnings",
    ],
  },
} as const;

/** Structured-output tool for the Banking payment check (Pyae,
 * 2026-12-12): extraction only — screenshot fields + statement
 * line fields + Burmese warnings. The verdict (amount / receiver /
 * statement / duplicate) is deterministic action code
 * (server/src/aiPayment.ts), never the model's judgement. Same
 * inlined plain-keyword schema style as the attendance tool. */
const PAYMENT_AI_TOOL = {
  name: "record_payment_check",
  description:
    "Record the payment details extracted from the customer transfer screenshot (image 1) and the bank statement credit line (image 2), with Burmese warnings for anything unreadable.",
  input_schema: {
    type: "object",
    properties: {
      screenshot: {
        type: "object",
        properties: {
          amount: { type: ["number", "null"] },
          dateTime: { type: "string" },
          receiverName: { type: "string" },
          receiverAccount: { type: "string" },
          senderName: { type: "string" },
          txnRef: { type: "string" },
        },
        required: [
          "amount",
          "dateTime",
          "receiverName",
          "receiverAccount",
          "senderName",
          "txnRef",
        ],
      },
      statement: {
        type: "object",
        properties: {
          amount: { type: ["number", "null"] },
          date: { type: "string" },
          reference: { type: "string" },
          description: { type: "string" },
        },
        required: ["amount", "date", "reference", "description"],
      },
      warnings: { type: "array", items: { type: "string" } },
    },
    required: ["screenshot", "statement", "warnings"],
  },
} as const;

type AnthropicVisionResult = {
  configured: boolean;
  status: number;
  body: string;
  model: string;
};

/** One Anthropic Messages vision call shared by the attendance
 * read and the payment check. No key → configured:false and NO
 * network call. Round-2 400 lessons (2026-12-12, claude-sonnet-5-5)
 * apply to both: NO temperature (newest models reject sampling
 * params), NO forced tool_choice (conflicts with thinking, on by
 * default — auto choice + the prompt's "answer only through the
 * tool" + the parsers' text-JSON fallback cover both shapes),
 * max_tokens 8192 (thinking tokens count against it). */
async function anthropicVisionCall(args: {
  tool: typeof ATTENDANCE_AI_TOOL | typeof PAYMENT_AI_TOOL;
  images: { dataBase64: string; mimeType: string }[];
  prompt: string;
}): Promise<AnthropicVisionResult> {
  const { apiKey, model } = anthropicConfig();
  if (!apiKey) return { configured: false, status: 0, body: "", model };
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 8192,
        tools: [args.tool],
        messages: [
          {
            role: "user",
            content: [
              ...args.images.map((img) => ({
                type: "image",
                source: {
                  type: "base64",
                  media_type: img.mimeType,
                  data: img.dataBase64,
                },
              })),
              { type: "text", text: args.prompt },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(110000),
    });
    const body = (await res.text()).slice(0, 200000);
    return { configured: true, status: res.status, body, model };
  } catch (e) {
    return {
      configured: true,
      status: 0,
      body: e instanceof Error ? e.message : "AI ကို ဆက်သွယ်လို့ မရပါ",
      model,
    };
  }
}

export const websiteSyncHandlers = definePrivilegedHandlers(
  websiteSyncContracts,
  {
    async pushWebsiteSync(args) {
      return pushToWebsite(
        args.settingsUrl,
        "/api/pos-sync/products",
        args.syncedAt,
        { items: args.items },
        10000,
      );
    },
    async pushWebsiteSyncProductCreate(args) {
      return pushToWebsite(
        args.settingsUrl,
        "/api/pos-sync/products/create",
        args.syncedAt,
        { product: args.product },
        30000,
      );
    },
    async websiteSyncEnvInfo() {
      return {
        urlFromEnv: (process.env.WEBSITE_SYNC_URL ?? "").trim() !== "",
      };
    },
    async fetchWebsiteOrders(args) {
      const { baseUrl, secret, urlFromEnv, missing } =
        resolveWebsiteConfig(args.settingsUrl);
      if (missing)
        return { configured: false, missing, urlFromEnv, status: 0, body: "" };
      try {
        const res = await fetch(
          `${baseUrl}/api/pos-sync/orders?since=${encodeURIComponent(args.since)}`,
          {
            method: "GET",
            headers: { "X-POS-Sync-Secret": secret },
            signal: AbortSignal.timeout(15000),
          },
        );
        // Orders payloads are bigger than a push ack — keep up to
        // ~2 MB of body (hundreds of orders) instead of the 4 KB cap.
        const body = (await res.text()).slice(0, 2000000);
        return {
          configured: true,
          missing: "" as const,
          urlFromEnv,
          status: res.status,
          body,
        };
      } catch (e) {
        return {
          configured: true,
          missing: "" as const,
          urlFromEnv,
          status: 0,
          body: e instanceof Error ? e.message : "website ကို ဆက်သွယ်လို့ မရပါ",
        };
      }
    },
    async pushWebsiteOrderStatus(args) {
      const { baseUrl, secret, urlFromEnv, missing } =
        resolveWebsiteConfig(args.settingsUrl);
      if (missing)
        return { configured: false, missing, urlFromEnv, status: 0, body: "" };
      try {
        const res = await fetch(`${baseUrl}/api/pos-sync/orders/status`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-POS-Sync-Secret": secret,
          },
          // Contract body exactly: {order_no, status}.
          body: JSON.stringify({
            order_no: args.orderNo,
            status: args.status,
          }),
          signal: AbortSignal.timeout(10000),
        });
        const body = (await res.text()).slice(0, 4000);
        return {
          configured: true,
          missing: "" as const,
          urlFromEnv,
          status: res.status,
          body,
        };
      } catch (e) {
        return {
          configured: true,
          missing: "" as const,
          urlFromEnv,
          status: 0,
          body: e instanceof Error ? e.message : "website ကို ဆက်သွယ်လို့ မရပါ",
        };
      }
    },
    async fetchWebsiteOrderScreenshot(args) {
      const { baseUrl, secret, missing } = resolveWebsiteConfig(
        args.settingsUrl,
      );
      if (missing)
        return {
          configured: false,
          missing,
          status: 0,
          contentType: "",
          dataBase64: "",
          body: "",
        };
      // Path only, and only a pos-sync path: the secret header goes
      // to the configured website base and nowhere else, whatever
      // host the payload named. Fallback is the contract endpoint.
      let path = `/api/pos-sync/orders/${encodeURIComponent(args.orderNo)}/screenshot`;
      try {
        const parsed = new URL(args.screenshotUrl, baseUrl);
        if (parsed.pathname.startsWith("/api/pos-sync/"))
          path = parsed.pathname;
      } catch {
        // Keep the contract endpoint path.
      }
      try {
        const res = await fetch(`${baseUrl}${path}`, {
          method: "GET",
          headers: { "X-POS-Sync-Secret": secret },
          signal: AbortSignal.timeout(20000),
        });
        const contentType = res.headers.get("content-type") ?? "";
        if (res.status < 200 || res.status >= 300) {
          const body = (await res.text()).slice(0, 1000);
          return {
            configured: true,
            missing: "" as const,
            status: res.status,
            contentType,
            dataBase64: "",
            body,
          };
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        // Screenshots are phone photos — cap well above that, refuse
        // anything absurd instead of hauling it through the action.
        if (bytes.length > 8000000)
          return {
            configured: true,
            missing: "" as const,
            status: 413,
            contentType,
            dataBase64: "",
            body: "screenshot file က ကြီးလွန်းပါတယ်",
          };
        let binary = "";
        const chunk = 32768;
        for (let i = 0; i < bytes.length; i += chunk)
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        return {
          configured: true,
          missing: "" as const,
          status: res.status,
          contentType,
          dataBase64: btoa(binary),
          body: "",
        };
      } catch (e) {
        return {
          configured: true,
          missing: "" as const,
          status: 0,
          contentType: "",
          dataBase64: "",
          body: e instanceof Error ? e.message : "website ကို ဆက်သွယ်လို့ မရပါ",
        };
      }
    },
    async anthropicEnvInfo() {
      const { apiKey, model } = anthropicConfig();
      return { keyConfigured: apiKey !== "", model };
    },
    async readAttendanceSheetAi(args) {
      return anthropicVisionCall({
        tool: ATTENDANCE_AI_TOOL,
        images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType }],
        prompt: args.prompt,
      });
    },
    async readPaymentImagesAi(args) {
      // Image order matters: the prompt calls image 1 the customer
      // screenshot and image 2 the statement line.
      return anthropicVisionCall({
        tool: PAYMENT_AI_TOOL,
        images: [args.screenshot, args.statement],
        prompt: args.prompt,
      });
    },
    async sendTelegramMessage(args) {
      const token = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
      const chatId = (process.env.TELEGRAM_CHAT_ID ?? "").trim();
      // No env → skip quietly, no network call, never an error.
      if (!token || !chatId)
        return { configured: false, status: 0, body: "" };
      try {
        const res = await fetch(
          `https://api.telegram.org/bot${token}/sendMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: args.text }),
            signal: AbortSignal.timeout(10000),
          },
        );
        const body = (await res.text()).slice(0, 1000);
        return { configured: true, status: res.status, body };
      } catch (e) {
        return {
          configured: true,
          status: 0,
          body: e instanceof Error ? e.message : "Telegram ပို့လို့ မရပါ",
        };
      }
    },
  },
);
