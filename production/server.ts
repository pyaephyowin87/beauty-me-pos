// Beauty & Me POS — production server (Render).
//
// One Bun process serves everything:
//   POST /actions   the same action RPC the demo artifact uses
//   GET  /api/muse/*  Muse read-only report API (Bearer token, switch
//                   in Settings → Muse Connection; GET only — every
//                   other method is refused 405 in museApi.ts)
//   GET  /blobs/*   uploaded photos (stored in Postgres, see __pos_blobs)
//   GET  /events    SSE refresh signal for other counters
//   GET  /healthz   Render health check
//   GET  /*         the built client (client/dist)
//
// The database comes from DATABASE_URL (wired from the Render Postgres
// in render.yaml). Migrations in drizzle/ run automatically at startup
// (production/migrate.ts) before the port opens, so a deploy with a new
// migration applies it before serving traffic. Action handlers, screens
// and POS behavior are the demo's, unchanged — only the runtime differs
// (Postgres instead of SQLite, photos in Postgres instead of Muse blobs).
import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, types, type PoolClient } from "pg";
import {
  createPrivilegedExecutor,
  type PrivilegedContract,
} from "@hatch/space-sdk";
import { Actions, pollWebsiteOrdersSystem } from "../server/src/actions";
import { handleMuseApiRequest } from "../server/src/museApi";
import {
  websiteSyncContracts,
  websiteSyncHandlers,
} from "../server/src/privileged";
import { runMigrations } from "./migrate";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL is not set — refusing to start without a database.");
  process.exit(1);
}

// Render's internal database hostname needs no SSL; the external
// *.render.com hostname requires it.
function sslFor(url: string) {
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.get("sslmode") === "disable") return undefined;
    if (parsed.hostname.endsWith(".render.com")) return { rejectUnauthorized: false };
  } catch {
    // Let pg surface the connection error.
  }
  return undefined;
}

// Postgres count(*)/sum(integer) return bigint, which pg hands back as
// a string; the demo's SQLite returns numbers and the action code does
// arithmetic and === comparisons on them. Parse int8 as number (every
// value here — counts, MMK sums, epoch-ms — is far below 2^53).
types.setTypeParser(20, (value) => Number(value));

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: sslFor(DATABASE_URL),
  max: 5,
});

// --- Cross-counter refresh (ctx.invalidateQueries -> SSE broadcast) ---
const eventClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();
function broadcastInvalidate() {
  const frame = encoder.encode("event: invalidate\ndata: {}\n\n");
  for (const controller of eventClients) {
    try {
      controller.enqueue(frame);
    } catch {
      eventClients.delete(controller);
    }
  }
}

// --- Photos (ctx.blobs) stored in Postgres ---
async function ensureBlobTable() {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS __pos_blobs (
       key text PRIMARY KEY,
       content_type text NOT NULL DEFAULT 'application/octet-stream',
       data bytea NOT NULL,
       created_at bigint NOT NULL DEFAULT (extract(epoch from now()) * 1000)::bigint
     )`,
  );
}

type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: never[] }>;

function makeBlobs(query: QueryFn) {
  const blobs = {
  async put(
    key: string,
    data: string | ArrayBuffer | ArrayBufferView | Blob,
    options?: { contentType?: string },
  ) {
    const bytes =
      typeof data === "string"
        ? Buffer.from(data)
        : data instanceof Blob
          ? Buffer.from(await data.arrayBuffer())
          : Buffer.from(
              data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
            );
    await query(
      `INSERT INTO __pos_blobs (key, content_type, data) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data`,
      [key, options?.contentType ?? "application/octet-stream", bytes],
    );
  },
  async getUrl(key: string) {
    return `/blobs/${key.split("/").map(encodeURIComponent).join("/")}`;
  },
  async delete(key: string) {
    await query("DELETE FROM __pos_blobs WHERE key = $1", [key]);
  },
  async head(key: string) {
    const result = (await query(
      "SELECT content_type, octet_length(data)::text AS size, created_at::text FROM __pos_blobs WHERE key = $1",
      [key],
    )) as { rows: { content_type: string; size: string; created_at: string }[] };
    const row = result.rows[0];
    if (!row) return null;
    return {
      key,
      contentType: row.content_type,
      size: Number(row.size),
      sizeBytes: Number(row.size),
      etag: key,
      visibility: "private" as const,
      createdAtMs: Number(row.created_at),
      updatedAtMs: Number(row.created_at),
      public: false,
    };
  },
  async list(prefix = "") {
    const result = (await query(
      "SELECT key FROM __pos_blobs WHERE key LIKE $1 ORDER BY key",
      [`${prefix}%`],
    )) as { rows: { key: string }[] };
    const metas = [];
    for (const row of result.rows) {
      const meta = await blobs.head(row.key);
      if (meta) metas.push(meta);
    }
    return metas;
  },
  };
  return blobs;
}

// --- Privileged functions (website sync) ---
// In the demo the runtime runs server/src/privileged.ts in a separate
// host bundle; in production this process IS the host, so
// ctx.executePrivileged dispatches straight to those handlers
// (pushWebsiteSync + pushWebsiteSyncProductCreate +
// websiteSyncEnvInfo + the Phase 3 fetchWebsiteOrders /
// pushWebsiteOrderStatus / sendTelegramMessage), matched by
// contract name —
// the descriptors action code carries come from the generated
// @space/privileged module, a separate instance of the same contracts.
// createPrivilegedExecutor keeps the demo's guarantees: only contracts
// the action declared in `privileged: [...]` may run, and request /
// response payloads are validated against the contract schemas. The
// sync secret is read from the server env inside the handler only.
// Nothing here runs on its own: with the website-sync switch OFF (the
// default) the action code never enqueues or flushes, so no push is
// ever dispatched.
const privilegedHandlersByName = new Map(
  websiteSyncHandlers.entries.map((entry) => [entry.contract.name, entry.handler]),
);

// --- Action context ---
// One pooled connection per invocation: db.batch() runs its statements
// inside a real transaction on that connection (the demo's batch is
// atomic too), and concurrent counters never interleave inside a batch.
function makeCtx(
  client: PoolClient,
  declaredPrivileged: readonly PrivilegedContract[] | undefined,
) {
  const db = drizzle(client);
  const dbWithBatch = Object.assign(db, {
    batch: async (statements: readonly unknown[]) => {
      await client.query("BEGIN");
      try {
        const results: unknown[] = [];
        for (const statement of statements) {
          results.push(await statement);
        }
        await client.query("COMMIT");
        return results;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },
  });
  return {
    slug: "beauty-me-pos",
    invocationId: crypto.randomUUID(),
    spaceDir: process.cwd(),
    db: () => dbWithBatch,
    blobs: makeBlobs((text, params) => client.query(text, params as never[])),
    viewer: undefined,
    invalidateQueries: () => broadcastInvalidate(),
    emit: () => {},
    agent: undefined,
    inference: undefined,
    tool: undefined,
    executePrivileged: createPrivilegedExecutor(
      declaredPrivileged,
      async (contract, args) => {
        const handler = privilegedHandlersByName.get(contract.name);
        if (!handler) {
          throw new Error(
            `privileged handler '${contract.name}' is not available in production`,
          );
        }
        return handler(args);
      },
    ).executePrivileged,
  };
}

const GENERIC_ERROR = "Something went wrong. Please try again.";

function errorResponse(message: string, status: number) {
  return Response.json({ error: message }, { status });
}

async function handleAction(request: Request): Promise<Response> {
  let body: { action?: unknown; args?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return errorResponse("Invalid request.", 400);
  }
  const name = typeof body.action === "string" ? body.action : "";
  const definition = (Actions as Record<string, (typeof Actions)[keyof typeof Actions]>)[name];
  if (!definition) return errorResponse(`Unknown action: ${name}`, 404);

  const parsedArgs = definition.request.safeParse(body.args ?? {});
  if (!parsedArgs.success) {
    const message = parsedArgs.error.issues
      .map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`)
      .join("; ");
    return errorResponse(message, 400);
  }

  const client = await pool.connect();
  try {
    const result = await definition.handler(
      makeCtx(client, definition.privileged) as never,
      parsedArgs.data as never,
    );
    const parsedResult = definition.response.safeParse(result);
    if (!parsedResult.success) {
      console.error(`[actions] ${name} response failed validation`, parsedResult.error.issues);
      return errorResponse(GENERIC_ERROR, 500);
    }
    return Response.json({ data: parsedResult.data });
  } catch (error) {
    // Handler errors are written for staff (Burmese, actionable); database
    // and runtime errors are not — log those and show a plain retry line.
    const code = (error as { code?: unknown })?.code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      console.error(`[actions] ${name} database error`, error);
      return errorResponse(GENERIC_ERROR, 500);
    }
    if (error instanceof Error && error.message) {
      return errorResponse(error.message, 400);
    }
    console.error(`[actions] ${name} failed`, error);
    return errorResponse(GENERIC_ERROR, 500);
  } finally {
    client.release();
  }
}

// --- Static client ---
const DIST_DIR = join(process.cwd(), "client", "dist");

function serveStatic(pathname: string): Response {
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const filePath = normalize(join(DIST_DIR, relative));
  if (filePath.startsWith(DIST_DIR) && existsSync(filePath)) {
    const headers: Record<string, string> = {};
    if (relative.startsWith("assets/")) {
      headers["cache-control"] = "public, max-age=31536000, immutable";
    } else {
      headers["cache-control"] = "no-cache";
    }
    return new Response(Bun.file(filePath), { headers });
  }
  // SPA fallback: unknown paths load the app shell.
  return new Response(Bun.file(join(DIST_DIR, "index.html")), {
    headers: { "cache-control": "no-cache", "content-type": "text/html; charset=utf-8" },
  });
}

await runMigrations(pool);
await ensureBlobTable();

const port = Number(process.env.PORT ?? 3000);
const server = Bun.serve({
  port,
  hostname: "0.0.0.0",
  maxRequestBodySize: 64 * 1024 * 1024,
  async fetch(request) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/healthz") return Response.json({ ok: true });
    if (pathname === "/actions" && request.method === "POST") return handleAction(request);

    // Muse read-only connection (Pyae, 2026-12-12): every method
    // routes to the handler, which itself refuses non-GET with 405 —
    // no write route exists under /api/muse. Auth (switch + Bearer
    // token hash), rate limit and the call log all live in museApi.ts.
    if (pathname === "/api/muse" || pathname.startsWith("/api/muse/")) {
      const client = await pool.connect();
      try {
        return await handleMuseApiRequest(
          makeCtx(client, undefined) as never,
          request,
        );
      } finally {
        client.release();
      }
    }

    if (pathname.startsWith("/blobs/") && request.method === "GET") {
      const key = pathname
        .slice("/blobs/".length)
        .split("/")
        .map(decodeURIComponent)
        .join("/");
      const result = await pool.query<{ content_type: string; data: Buffer }>(
        "SELECT content_type, data FROM __pos_blobs WHERE key = $1",
        [key],
      );
      const row = result.rows[0];
      if (!row) return new Response("Not found", { status: 404 });
      return new Response(new Uint8Array(row.data), {
        headers: {
          "content-type": row.content_type,
          "cache-control": "private, max-age=86400",
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (pathname === "/events" && request.method === "GET") {
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          eventClients.add(controller);
          controller.enqueue(encoder.encode(": connected\n\n"));
          heartbeat = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": ping\n\n"));
            } catch {
              if (heartbeat) clearInterval(heartbeat);
            }
          }, 25_000);
        },
        cancel(controller) {
          eventClients.delete(controller);
          if (heartbeat) clearInterval(heartbeat);
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    if (request.method === "GET") return serveStatic(pathname);
    return new Response("Not found", { status: 404 });
  },
});

console.log(`[pos] Beauty & Me POS listening on port ${server.port}`);

// --- Website orders poll (Phase 3, 2026-12-11) ---
// Every 2 minutes the server polls the website for new orders and
// queues them, so the Telegram alert fires even when nobody has the
// POS open. pollWebsiteOrdersSystem gate-checks the master switch
// first: switch OFF (the default until January) = complete no-op,
// no network call, no queue rows — this interval is then just a
// cheap settings read. Missing WEBSITE_SYNC_URL / WEBSITE_SYNC_SECRET
// env likewise returns configured:false with no network call, and
// missing Telegram env skips the alert quietly (logged). Failures
// are logged and retried on the next tick; the interval never takes
// the server down.
const WEBSITE_ORDERS_POLL_MS = 2 * 60 * 1000;
let websiteOrdersPollRunning = false;
async function pollWebsiteOrdersTick() {
  if (websiteOrdersPollRunning) return;
  websiteOrdersPollRunning = true;
  const client = await pool.connect();
  try {
    const result = await pollWebsiteOrdersSystem(
      makeCtx(client, [
        websiteSyncContracts.fetchWebsiteOrders,
        websiteSyncContracts.pushWebsiteOrderStatus,
        websiteSyncContracts.sendTelegramMessage,
      ]) as never,
    );
    if (result.inserted > 0 || result.statusPushFailed > 0) {
      console.log(
        `[website-orders] poll: inserted=${result.inserted} pending=${result.pendingCount} telegramSent=${result.telegramSent} telegramSkipped=${result.telegramSkipped} statusPushed=${result.statusPushed} statusPushFailed=${result.statusPushFailed}`,
      );
    }
  } catch (error) {
    console.error("[website-orders] poll failed", error);
  } finally {
    client.release();
    websiteOrdersPollRunning = false;
  }
}
const websiteOrdersPollTimer = setInterval(() => {
  void pollWebsiteOrdersTick();
}, WEBSITE_ORDERS_POLL_MS);
websiteOrdersPollTimer.unref?.();

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, async () => {
    console.log(`[pos] ${signal} — shutting down`);
    server.stop(true);
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
