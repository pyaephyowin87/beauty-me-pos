import {
createContext,
useContext,
useEffect,
useState,
type ReactNode,
} from "react";
import { useMutation } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { useLang } from "./i18n";

const FIELDS = actionFields<typeof Actions>();

/** The logged-in user summary, exactly as verifyPin / verifyLogin
 * return it (name, phone, role, permissions — never any hash). */
export type SessionUser = NonNullable<
  ApiResponse<typeof api, "verifyPin">["user"]
>;

/** The credentials captured at login, sent back as `viewerAuth` on
 * profit/cost-carrying actions so the server can re-verify who is
 * asking on every call. Kept in sessionStorage only (this tab, until
 * the browser closes) — never in localStorage. */
export type ViewerAuth = {
  phone: string;
  secret: string;
  kind: "pin" | "password";
};

type Session = { user: SessionUser; auth: ViewerAuth };

const SESSION_KEY = "bm-pos-session-v1";

function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Session;
    if (!parsed?.user || !parsed?.auth) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveSession(s: Session | null) {
  try {
    if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // storage blocked — the session simply lasts for this page view
  }
}

type AuthCtx = {
  session: Session | null;
  /** The login credentials to pass as viewerAuth, or undefined in
   * setup mode (no users exist yet — the server treats that as open). */
  viewerAuth: ViewerAuth | undefined;
  /** Admin view: the logged-in user holds the built-in Admin role.
   * In setup mode (no session because no users exist) the caller
   * passes setupMode and the view is open. */
  isAdmin: boolean;
  /** Permission check against the login: Admin holds every key;
   * setup mode (no session) is open. */
  can: (key: string) => boolean;
  login: (user: SessionUser, auth: ViewerAuth) => void;
  logout: () => void;
};

const Ctx = createContext<AuthCtx>({
  session: null,
  viewerAuth: undefined,
  isAdmin: false,
  can: () => false,
  login: () => {},
  logout: () => {},
});

export function useAuth(): AuthCtx {
  return useContext(Ctx);
}

export function AuthProvider({
  setupMode,
  children,
}: {
  /** True while no staff user exists yet — no login is possible, so
   * the app opens for setup and every view is treated as open. */
  setupMode: boolean;
  children: ReactNode;
}) {
  const [session, setSession] = useState<Session | null>(() => loadSession());

  // Re-verify a restored session once on load: if the user was
  // deactivated, their PIN/password changed, or the account is gone,
  // drop the session and fall back to the login screen.
  useEffect(() => {
    const s = loadSession();
    if (!s) return;
    let cancelled = false;
    (async () => {
      try {
        const res =
          s.auth.kind === "pin"
            ? await api.verifyPin({ phone: s.auth.phone, pin: s.auth.secret })
            : await api.verifyLogin({
                phone: s.auth.phone,
                password: s.auth.secret,
              });
        if (cancelled) return;
        if (res.ok && res.user) {
          const next = { user: res.user, auth: s.auth };
          setSession(next);
          saveSession(next);
        } else {
          setSession(null);
          saveSession(null);
        }
      } catch {
        // Network hiccup — keep the stored session; the server still
        // re-verifies viewerAuth on every gated call.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const value: AuthCtx = {
    session,
    viewerAuth: session?.auth,
    isAdmin: setupMode || session?.user.roleName === "Admin",
    can: (key) =>
      setupMode ||
      !session ||
      session.user.roleName === "Admin" ||
      session.user.permissions.includes(key),
    login: (user, auth) => {
      const s = { user, auth };
      setSession(s);
      saveSession(s);
    },
    logout: () => {
      setSession(null);
      saveSession(null);
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

const inputCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

/** The POS start screen (Pyae, 2026-12-01): phone + PIN (4 digits) or
 * password, checked against the staff users from the Users tab. Who
 * logs in decides the view — Admin login → profit + cost prices
 * visible; staff login → no profit, no cost prices anywhere. */
export function LoginScreen() {
  const { login } = useAuth();
  const { t, lang } = useLang();
  const [mode, setMode] = useState<"pin" | "password">("pin");
  const [phone, setPhone] = useState("");
  const [pinValue, setPinValue] = useState("");
  const [passwordValue, setPasswordValue] = useState("");
  const [error, setError] = useState("");

  const verify = useMutation({
    mutationFn: async () =>
      mode === "pin"
        ? await api.verifyPin({ phone: phone.trim(), pin: pinValue })
        : await api.verifyLogin({
            phone: phone.trim(),
            password: passwordValue,
          }),
    onSuccess: (res) => {
      if (res.ok && res.user) {
        login(res.user, {
          phone: phone.trim(),
          secret: mode === "pin" ? pinValue : passwordValue,
          kind: mode,
        });
      } else {
        // The server's failure message is Burmese; in English mode show
        // the translated generic failure instead.
        setError(lang === "en" ? t("login.failed") : res.message);
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : t("login.errGeneric")),
  });

  function submit() {
    if (!phone.trim()) return setError(t("login.errPhone"));
    if (mode === "pin" && !/^\d{4}$/.test(pinValue))
      return setError(t("login.errPin"));
    if (mode === "password" && passwordValue === "")
      return setError(t("login.errPassword"));
    setError("");
    verify.mutate();
  }

  return (
    <div className="mx-auto flex min-h-[70vh] w-full max-w-sm flex-col justify-center px-4 py-10">
      <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <h1 className="text-xl font-extrabold text-[var(--text)]">
          {t("login.title")}
        </h1>
        <p className="mt-1 text-sm text-[var(--dim)]">{t("login.subtitle")}</p>

        <div
          className="mt-4 flex rounded-lg border border-[var(--border)] p-1"
          role="group"
          aria-label={t("login.modeAria")}
        >
          {(
            [
              { id: "pin", label: t("login.pinTab") },
              { id: "password", label: "Password" },
            ] as const
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={mode === m.id}
              onClick={() => {
                setMode(m.id);
                setError("");
              }}
              className={`flex-1 rounded-md py-1.5 text-sm font-bold ${
                mode === m.id
                  ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                  : "text-[var(--dim)]"
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div className="mt-4 space-y-3">
          <div>
            <label htmlFor="login-phone" className={labelCls}>
              {t("login.phone")}
            </label>
            <input
              {...FIELDS.verifyPin.phone}
              id="login-phone"
              type="tel"
              inputMode="tel"
              autoComplete="username"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="09xxxxxxxxx"
              className={`mt-0.5 ${inputCls}`}
            />
          </div>
          <div>
            <label htmlFor="login-secret" className={labelCls}>
              {mode === "pin" ? t("login.pinLabel") : "Password"}
            </label>
            {mode === "pin" ? (
              <input
                {...FIELDS.verifyPin.pin}
                id="login-secret"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                value={pinValue}
                onChange={(e) =>
                  setPinValue(e.target.value.replace(/[^\d]/g, ""))
                }
                placeholder="••••"
                className={`mt-0.5 ${inputCls}`}
              />
            ) : (
              <input
                {...FIELDS.verifyLogin.password}
                id="login-secret"
                type="password"
                autoComplete="current-password"
                value={passwordValue}
                onChange={(e) => setPasswordValue(e.target.value)}
                placeholder="Password"
                className={`mt-0.5 ${inputCls}`}
              />
            )}
          </div>
        </div>

        {error && (
          <p
            role="alert"
            className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]"
          >
            {error}
          </p>
        )}

        <button
          type="button"
          onClick={submit}
          disabled={verify.isPending}
          className="mt-4 w-full rounded-xl bg-[var(--accent)] py-3 text-base font-bold text-[var(--accent-ink)] disabled:opacity-50"
        >
          {verify.isPending ? t("login.checking") : t("login.submit")}
        </button>
      </div>
    </div>
  );
}
