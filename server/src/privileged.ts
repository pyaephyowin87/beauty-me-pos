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
//    the website (retail price only; wholesale price and qty are
//    never sent).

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
});

type PushResult = {
  configured: boolean;
  missing: "" | "url" | "secret";
  urlFromEnv: boolean;
  status: number;
  body: string;
};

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
  const envUrl = (process.env.WEBSITE_SYNC_URL ?? "").trim();
  const baseUrl = envUrl || settingsUrl.trim();
  const secret = (process.env.WEBSITE_SYNC_SECRET ?? "").trim();
  const urlFromEnv = envUrl !== "";
  if (!baseUrl)
    return {
      configured: false,
      missing: "url" as const,
      urlFromEnv,
      status: 0,
      body: "",
    };
  if (!secret)
    return {
      configured: false,
      missing: "secret" as const,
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
  },
);
