// Production shim: browser surface of @hatch/space-sdk used by the POS.
// Same wire protocol as the demo: POST ./actions { action, args } -> { data }.
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { createElement } from "react";

export class SpaceActionError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "SpaceActionError";
    this.status = status;
    this.retrySafe = false;
    this.issues = [];
    this.detail = message;
  }
}

function showFailureNotice(message) {
  if (typeof document === "undefined") return;
  const el = document.createElement("div");
  el.textContent = message;
  el.setAttribute("role", "alert");
  el.style.cssText =
    "position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom,0px) + 76px);z-index:9999;max-width:min(92vw,480px);background:#40202a;color:#ffd7de;border:1px solid #c22e4d;border-radius:10px;padding:10px 14px;font-size:14px;box-shadow:0 8px 24px rgba(0,0,0,.35)";
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 6000);
}

// Mirrors the demo QueryClient behavior the screens rely on: a successful
// mutation refreshes cached queries, a failed one with no handler of its
// own shows a notice instead of failing silently. No automatic retries:
// re-posting a sale after a network drop could double-record it.
export const spaceQueryClient = new QueryClient({
  mutationCache: new MutationCache({
    onSuccess: () => {
      void spaceQueryClient.invalidateQueries();
    },
    onError: (error, _variables, _context, mutation) => {
      if (mutation.options.onError === undefined && mutation.options.onSettled === undefined) {
        showFailureNotice(error instanceof Error ? error.message : String(error));
      }
    },
  }),
  defaultOptions: {
    queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false },
    mutations: { retry: false },
  },
});

// Cross-terminal refresh: production/server.ts broadcasts an SSE event
// whenever an action calls ctx.invalidateQueries(), so another counter's
// sale shows up here without a manual reload (as in the demo).
if (typeof window !== "undefined" && typeof EventSource !== "undefined") {
  try {
    const source = new EventSource(new URL("./events", window.location.href).toString());
    source.addEventListener("invalidate", () => {
      void spaceQueryClient.invalidateQueries();
    });
  } catch {
    // Live refresh is best-effort; screens still refetch on navigation.
  }
}

export function createActionClient(options = {}) {
  const endpoint =
    options.endpoint ??
    (typeof window !== "undefined"
      ? new URL("./actions", window.location.href).toString()
      : "./actions");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  return new Proxy(
    {},
    {
      get(_target, name) {
        if (typeof name !== "string") return undefined;
        if (name === "then" || name === "catch" || name === "finally") return undefined;
        return async (args) => {
          let response;
          try {
            response = await fetchImpl(endpoint, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: name, args: args ?? {} }),
            });
          } catch {
            throw new SpaceActionError(
              "The app could not confirm the result. Reload to check your changes before trying again.",
              0,
            );
          }
          const body = await response.json().catch(() => null);
          if (!response.ok) {
            const message =
              body && typeof body === "object" && typeof body.error === "string"
                ? body.error
                : "Something went wrong. Please try again.";
            throw new SpaceActionError(message, response.status);
          }
          if (body && typeof body === "object" && body.error) {
            throw new SpaceActionError(String(body.error), response.status);
          }
          return body?.data;
        };
      },
    },
  );
}

export function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { dataBase64: bytesToBase64(bytes), mimeType: file.type || "application/octet-stream" };
}

// In production there is no Muse shell header to clear; keep only the
// device safe-area inset so phone layout matches the demo.
export function SafeAreaTopScrim({ backgroundColor, className, style, ...props }) {
  return createElement("div", {
    ...props,
    "aria-hidden": true,
    className,
    style: {
      ...style,
      position: "fixed",
      top: 0,
      left: 0,
      right: 0,
      zIndex: 40,
      pointerEvents: "none",
      height: "env(safe-area-inset-top, 0px)",
      backgroundColor: backgroundColor ?? style?.backgroundColor ?? "var(--bg)",
    },
  });
}

export function setFailureNoticeText() {}
export function getSpaceViewer() {
  return Promise.resolve(null);
}
export function subscribeSpaceViewer() {
  return () => {};
}
