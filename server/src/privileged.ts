// Host-only website sync push (Phase 2, 2026-12-09).
//
// Action code may not read the server environment, so the actual
// POS → website HTTP call lives here in the privileged bundle: it is
// the ONLY place the sync secret is read, straight from the server
// env (WEBSITE_SYNC_SECRET) at send time. The secret is never stored
// in the database, settings, or code, and never crosses back into
// action code — the handler returns only the website's status/body.
//
// Config: base URL from env WEBSITE_SYNC_URL when set, else the
// Admin-only Settings field passed in as settingsUrl (empty = not
// configured). On Render both values are env vars; in the demo
// sandbox they come from the sandbox server env for stub tests.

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
  websiteSyncEnvInfo: {
    request: z.object({}),
    response: z.object({ urlFromEnv: z.boolean() }),
  },
});

export const websiteSyncHandlers = definePrivilegedHandlers(
  websiteSyncContracts,
  {
    async pushWebsiteSync(args) {
      const envUrl = (process.env.WEBSITE_SYNC_URL ?? "").trim();
      const baseUrl = envUrl || args.settingsUrl.trim();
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
        const res = await fetch(
          `${baseUrl.replace(/\/+$/, "")}/api/pos-sync/products`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-POS-Sync-Secret": secret,
            },
            body: JSON.stringify({
              source: "pos",
              synced_at: args.syncedAt,
              items: args.items,
            }),
            signal: AbortSignal.timeout(10000),
          },
        );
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
    async websiteSyncEnvInfo() {
      return {
        urlFromEnv: (process.env.WEBSITE_SYNC_URL ?? "").trim() !== "",
      };
    },
  },
);
