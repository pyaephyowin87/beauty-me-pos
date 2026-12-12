import { useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api } from "./api";
import {
dayRangeMs,
ks,
num,
todayStr,
type EditProductRequest,
type StockInRequest,
} from "./lib";
import { AuthProvider, LoginScreen, useAuth } from "./auth";
import { LanguageProvider, LanguageToggle, useLang } from "./i18n";
import { HomeScreen } from "./HomeScreen";
import { SellScreen } from "./SellScreen";
import { SalesScreen } from "./SalesScreen";
import { ProductsScreen } from "./ProductsScreen";
import { StockScreen } from "./StockScreen";
import { AdjustmentScreen } from "./AdjustmentScreen";
import { PurchaseScreen } from "./PurchaseScreen";
import { MlmScreen } from "./MlmScreen";
import { ExpensesScreen } from "./ExpensesScreen";
import { StationeryScreen } from "./StationeryScreen";
import { ReportsScreen } from "./ReportsScreen";
import { ContactsScreen } from "./ContactsScreen";
import { UsersScreen } from "./UsersScreen";
import { SettingsScreen } from "./SettingsScreen";
import { HrmScreen } from "./HrmScreen";
import { LocationsProvider } from "./locations";

type Tab = "home" | "sell" | "sales" | "products" | "stock" | "adjustment" | "purchase" | "mlm" | "expense" | "stationery" | "reports" | "contacts" | "users" | "hrm" | "settings";

const iconProps = {
  width: 22,
  height: 22,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

const ICONS: Record<Tab, ReactNode> = {
  home: (
    <svg {...iconProps}>
      <path d="m3 11 9-8 9 8" />
      <path d="M5 9.5V21h14V9.5" />
      <path d="M9.5 21v-6h5v6" />
    </svg>
  ),
  sell: (
    <svg {...iconProps}>
      <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z" />
      <path d="M3 6h18" />
      <path d="M16 10a4 4 0 0 1-8 0" />
    </svg>
  ),
  sales: (
    <svg {...iconProps}>
      <path d="M6 2h12a1 1 0 0 1 1 1v18l-2.5-1.6L14 21l-2-1.3L10 21l-2.5-1.6L5 21V3a1 1 0 0 1 1-1Z" />
      <path d="M9 7h6" />
      <path d="M9 11h6" />
      <path d="M9 15h4" />
    </svg>
  ),
  products: (
    <svg {...iconProps}>
      <path d="M12.6 2.6 21 11a2 2 0 0 1 0 2.8l-7.2 7.2a2 2 0 0 1-2.8 0L2.6 12.6A2 2 0 0 1 2 11V4a2 2 0 0 1 2-2h7a2 2 0 0 1 1.6.6Z" />
      <circle cx="7.5" cy="7.5" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  ),
  stock: (
    <svg {...iconProps}>
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </svg>
  ),
  adjustment: (
    <svg {...iconProps}>
      <path d="M4 7h10" />
      <path d="M18 7h2" />
      <circle cx="16" cy="7" r="2" />
      <path d="M4 17h4" />
      <path d="M12 17h8" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  ),
  purchase: (
    <svg {...iconProps}>
      <path d="M5 18H3c-.6 0-1-.4-1-1V7c0-.6.4-1 1-1h10c.6 0 1 .4 1 1v11" />
      <path d="M14 9h4l4 4v4c0 .6-.4 1-1 1h-2" />
      <circle cx="7" cy="18" r="2" />
      <path d="M9 18h6" />
      <circle cx="17" cy="18" r="2" />
    </svg>
  ),
  mlm: (
    <svg {...iconProps}>
      <path d="M3 21V9.5L12 4l9 5.5V21" />
      <path d="M3 21h18" />
      <path d="M9.5 21v-6.5h5V21" />
      <path d="M6.5 12h.01" />
      <path d="M17.5 12h.01" />
    </svg>
  ),
  expense: (
    <svg {...iconProps}>
      <rect x="2.5" y="6" width="19" height="13" rx="2.5" />
      <path d="M2.5 10h19" />
      <path d="M6 15h4" />
    </svg>
  ),
  stationery: (
    <svg {...iconProps}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  ),
  reports: (
    <svg {...iconProps}>
      <path d="M3 3v18h18" />
      <path d="M7 15v3" />
      <path d="M12 10v8" />
      <path d="M17 6v12" />
    </svg>
  ),
  contacts: (
    <svg {...iconProps}>
      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z" />
      <circle cx="12" cy="9" r="2.2" />
      <path d="M8.8 15.2c.7-1.4 1.8-2.1 3.2-2.1s2.5.7 3.2 2.1" />
    </svg>
  ),
  users: (
    <svg {...iconProps}>
      <rect x="3" y="4" width="18" height="17" rx="2" />
      <circle cx="9" cy="11" r="2.2" />
      <path d="M5.8 17.5c.6-1.7 1.8-2.5 3.2-2.5s2.6.8 3.2 2.5" />
      <path d="M15.5 9.5h4" />
      <path d="M15.5 13h4" />
      <path d="M15.5 16.5h4" />
    </svg>
  ),
  hrm: (
    <svg {...iconProps}>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 20c.8-3 2.9-4.5 5.5-4.5s4.7 1.5 5.5 4.5" />
      <path d="M16.5 5.5a3.2 3.2 0 0 1 0 5.4" />
      <path d="M17.8 15.7c1.6.7 2.6 2.1 3 4.3" />
    </svg>
  ),
  settings: (
    <svg {...iconProps}>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.64 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.01A1.7 1.7 0 0 0 10 3.09V3a2 2 0 1 1 4 0v.09c0 .68.4 1.3 1 1.55.61.26 1.32.1 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.01c.26.6.87 1 1.55 1H21a2 2 0 1 1 0 4h-.09c-.68 0-1.3.4-1.51 1Z" />
    </svg>
  ),
};

/** Which role permission(s) open each section tab (Pyae, 2026-12-09 —
 * "manager role မှာလေ purchase တွေ ပါနေလို့ရယ်": Manager has no
 * purchase.* at all yet still saw the Purchase tab + List Purchase).
 * A tab shows only when the login holds at least one of its keys —
 * the section's view permission where one exists (purchase.view,
 * products.view, stock.view, sell.view for the Sales list,
 * reports.view, customers.view / suppliers.view for
 * Contacts), otherwise the section's own working permission
 * (sell.add for the POS screen, stock.adjustment, expense.manage,
 * stationery.*). Home is the landing screen for every login (its
 * figures are already masked server-side). MLM opens on any of its
 * sub-views' keys; MlmScreen filters the sub-views the same way, so
 * MLM Purchase stays hidden without purchase.view. This only hides
 * sections — it never changes which permissions a role holds, and
 * the server enforces the same gates (listPurchases refuses without
 * purchase.view). */
const TAB_ACCESS: Record<Tab, string[] | null> = {
  home: null,
  sell: ["sell.add"],
  // The Website Orders queue lives in the Sales tab (Phase 3), so
  // its toggle alone also opens the tab — straight onto the queue.
  sales: ["sell.view", "sell.website_orders"],
  // products.photo alone also opens the tab (Pyae, 2026-12-11):
  // read-only list + 📷 per product, no edit/create/delete — the
  // screen hides those controls and the server refuses them.
  products: ["products.view", "products.photo"],
  stock: ["stock.view"],
  adjustment: ["stock.adjustment"],
  purchase: ["purchase.view"],
  mlm: ["stock.view", "stock.transfer", "purchase.view"],
  expense: ["expense.manage"],
  stationery: [
    "stationery.issue",
    "stationery.purchase",
    "stationery.adjust",
    "stationery.manage",
  ],
  // reports.view opens the tab; each report inside has its own
  // reports.* checkbox (the dropdown lists only ticked reports).
  // Voucher Edit History (2026-12-11) is the one exception: its own
  // toggle alone opens the tab (view-only, that report only) so a
  // supervisor/editor without reports.view can still review edits —
  // the full Activity Log stays behind reports.activity.
  reports: ["reports.view", "reports.voucher_edit_history"],
  contacts: ["customers.view", "suppliers.view"],
  users: ["users.view", "roles.view"],
  // HRM (Pyae, 2026-12-12): own-salary view is seeded to every role,
  // so every staff login gets the tab and sees only their own
  // payslips; view_all/manage/fine widen it. Entering always re-asks
  // the account's own password (HrmScreen gate).
  hrm: ["hrm.my_salary", "hrm.view_all", "hrm.manage", "hrm.fine", "hrm.leave_request", "hrm.leave_approve", "hrm.leave_summary", "hrm.leave_on_behalf"],
  // settings.muse_connection alone also opens the tab — onto the
  // Muse Connection section only (SettingsScreen hides the rest).
  settings: ["settings.access", "settings.muse_connection"],
};

const TABS: { id: Tab; labelKey: string }[] = [
  { id: "home", labelKey: "tab.home" },
  { id: "sell", labelKey: "tab.sell" },
  { id: "sales", labelKey: "tab.sales" },
  { id: "products", labelKey: "tab.products" },
  { id: "stock", labelKey: "tab.stock" },
  { id: "adjustment", labelKey: "tab.adjustment" },
  { id: "purchase", labelKey: "tab.purchase" },
  { id: "mlm", labelKey: "tab.mlm" },
  { id: "expense", labelKey: "tab.expense" },
  { id: "stationery", labelKey: "tab.stationery" },
  { id: "reports", labelKey: "tab.reports" },
  { id: "contacts", labelKey: "tab.contacts" },
  { id: "users", labelKey: "tab.users" },
  { id: "hrm", labelKey: "tab.hrm" },
  { id: "settings", labelKey: "tab.settings" },
];

export function App() {
  // Login bootstrap: while no staff user exists the app is in setup
  // mode (no login possible — the owner creates the first Admin user
  // in the Users tab); once a user exists, the POS starts at login.
  const authState = useQuery({
    queryKey: ["authState"],
    queryFn: () => api.getAuthState({}),
  });
  const setupMode = authState.data ? !authState.data.hasUsers : false;

  return (
    <LanguageProvider>
      <AuthProvider setupMode={setupMode}>
        <LocationsProvider>
          <Shell authReady={authState.data !== undefined} setupMode={setupMode} />
        </LocationsProvider>
      </AuthProvider>
    </LanguageProvider>
  );
}

function Shell({
  authReady,
  setupMode,
}: {
  authReady: boolean;
  setupMode: boolean;
}) {
  const { session, viewerAuth, isAdmin, can, logout } = useAuth();
  // Every section tab is permission-gated (TAB_ACCESS above): a tab
  // the login has no view/working permission for does not exist for
  // that login at all — no Purchase tab without purchase.view, no
  // Settings/Users without their keys (Admin-only by default).
  const canSettings =
    can("settings.access") || can("settings.muse_connection");
  const canUsers = can("users.view") || can("roles.view");
  const visibleTabs = TABS.filter((tb) => {
    const keys = TAB_ACCESS[tb.id];
    return keys === null || keys.some((k) => can(k));
  });
  const tabVisible = (id: Tab) => visibleTabs.some((tb) => tb.id === id);
  const { t, lang } = useLang();
  // "ဘောင်ချာ ၂ စောင်" in Burmese, "2 vouchers" in English — the word
  // order differs, so the count phrase is composed per language.
  const voucherCount = (n: number) =>
    lang === "en" ? `${num(n)} vouchers` : `ဘောင်ချာ ${num(n)} စောင်`;
  // The Home screen is the landing tab after login (Pyae, 2026-12-01).
  const [tab, setTab] = useState<Tab>("home");
  // If the selected tab is not visible to this login (permission
  // removed, a handoff aimed at a hidden section, login switched),
  // fall back to Home instead of rendering a hidden screen.
  const activeTab: Tab = tabVisible(tab) ? tab : "home";
  // One-shot handoff: a supplier's "New Purchase" quick action jumps to the
  // Purchase tab with Add Purchase open and that supplier preselected.
  const [purchaseRequest, setPurchaseRequest] = useState<StockInRequest | null>(null);
  // One-shot handoff: a stock row's "Edit" action jumps to the Products
  // tab with that product's edit form open.
  const [editProductRequest, setEditProductRequest] =
    useState<EditProductRequest | null>(null);
  // Header awaiting-approval badge handoff: nonce opens the queue.
  const [approvalQueueRequest, setApprovalQueueRequest] = useState(0);
  const today = todayStr();
  const range = dayRangeMs(today);
  const loggedIn = setupMode || session !== null;
  const dash = useQuery({
    queryKey: ["dashboard", today, isAdmin ? "admin" : "staff"],
    queryFn: () =>
      api.getDashboard({
        fromMs: range.fromMs,
        toMs: range.toMs,
        today,
        viewerAuth,
      }),
    refetchInterval: 30000,
    enabled: loggedIn,
  });
  const alertTotal =
    (dash.data?.lowStockCount ?? 0) +
    (dash.data?.expiringSoonCount ?? 0) +
    (dash.data?.expiredCount ?? 0);
  // Header badges jump to Stock / MLM — only show them when that
  // section is visible to this login.
  const showTransferBadge =
    tabVisible("stock") && (dash.data?.pendingTransferCount ?? 0) > 0;
  const showMlmBadge =
    tabVisible("mlm") && (dash.data?.pendingMlmTransferCount ?? 0) > 0;
  const showAlertBadge = tabVisible("stock") && alertTotal > 0;
  // Website Orders (Phase 3): pending-count badge on the Sales nav
  // item + a poll when the POS opens and every 2 minutes while it
  // stays open. Only for logins holding sell.website_orders; the
  // server no-ops the poll while the master switch is OFF (no
  // network call), so this is inert until the January connection.
  const queryClient = useQueryClient();
  const canWebsiteOrders = can("sell.website_orders");
  const websiteBadge = useQuery({
    queryKey: ["websiteOrdersBadge"],
    queryFn: () => api.getWebsiteOrdersBadge({ viewerAuth }),
    enabled: loggedIn && canWebsiteOrders,
    refetchInterval: 60000,
  });
  const websitePending = websiteBadge.data?.pendingCount ?? 0;
  useEffect(() => {
    if (!loggedIn || !canWebsiteOrders) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const r = await api.pollWebsiteOrders({ viewerAuth });
        if (!cancelled && r.inserted > 0) queryClient.invalidateQueries();
        else if (!cancelled)
          queryClient.invalidateQueries({
            queryKey: ["websiteOrdersBadge"],
          });
      } catch {
        // Poll failures surface on the queue screen's manual refresh;
        // the background poll stays silent.
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 120000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // viewerAuth identity changes only on login/logout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loggedIn, canWebsiteOrders, viewerAuth?.phone]);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[var(--bg)] font-sans">
        <SafeAreaTopScrim backgroundColor="var(--surface)" />
        <p className="py-16 text-center text-[var(--dim)]">{t("shell.loading")}</p>
      </div>
    );
  }

  // Users exist but nobody is logged in → the POS starts at login. The
  // language toggle sits above the login card too, so staff can switch
  // before signing in; the choice is on the device, not the account.
  if (!loggedIn) {
    return (
      <div className="min-h-screen bg-[var(--bg)] font-sans">
        <SafeAreaTopScrim backgroundColor="var(--surface)" />
        <div className="mx-auto flex max-w-[1800px] justify-end px-3 pt-3 sm:px-4">
          <LanguageToggle />
        </div>
        <LoginScreen />
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-[var(--bg)] font-sans">
      <SafeAreaTopScrim backgroundColor="var(--surface)" />

      {/* Today strip — one quiet line, UltimatePOS-style. The profit
          figure only exists in the Admin view: the server returns it
          as null for staff logins, so it simply never arrives here. */}
      <header className="order-1 border-b border-[var(--border)] bg-[var(--surface)]">
        <div className="mx-auto flex max-w-[1800px] flex-wrap items-baseline gap-x-4 gap-y-0.5 px-3 py-2 sm:px-4">
          <p className="text-sm text-[var(--dim)]">
            {t("shell.today")}{" "}
            <span className="text-base font-bold tabular-nums text-[var(--text)]">
              {dash.data ? ks(dash.data.revenue) : "…"}
            </span>
          </p>
          <p className="text-[13px] tabular-nums text-[var(--dim)]">
            Retail {dash.data ? ks(dash.data.retailRevenue) : "…"} · Wholesale{" "}
            {dash.data ? ks(dash.data.wholesaleRevenue) : "…"}
          </p>
          {dash.data && dash.data.profit !== null && (
            <p className="text-[13px] tabular-nums text-[var(--dim)]">
              {t("shell.profit")}{" "}
              <span className="font-semibold text-[var(--ok)]">
                {ks(dash.data.profit)}
              </span>{" "}
              · {voucherCount(dash.data.vouchers)}
            </p>
          )}
          {dash.data && dash.data.profit === null && (
            <p className="text-[13px] tabular-nums text-[var(--dim)]">
              {voucherCount(dash.data.vouchers)}
            </p>
          )}
          {/* Awaiting-approval queue (owner-approval gate): Pending
              transfers waiting for an Admin to approve the send. */}
          {showTransferBadge && (
            <button
              type="button"
              onClick={() => {
                setApprovalQueueRequest(Date.now());
                setTab("stock");
              }}
              className="ml-auto rounded-full bg-[var(--warn-bg)] px-2.5 py-0.5 text-[13px] font-bold tabular-nums text-[var(--warn)]"
              aria-label={t("shell.transferApprovalAria")}
            >
              ⏳ {t("shell.transferApproval")} {num(dash.data?.pendingTransferCount ?? 0)}
            </button>
          )}
          {showMlmBadge && (
            <button
              type="button"
              onClick={() => {
                setApprovalQueueRequest(Date.now());
                setTab("mlm");
              }}
              className={`${showTransferBadge ? "" : "ml-auto "}rounded-full bg-[var(--warn-bg)] px-2.5 py-0.5 text-[13px] font-bold tabular-nums text-[var(--warn)]`}
              aria-label={t("shell.transferApprovalAria")}
            >
              ⏳ {t("shell.mlmTransferApproval")} {num(dash.data?.pendingMlmTransferCount ?? 0)}
            </button>
          )}
          {showAlertBadge && (
            <button
              type="button"
              onClick={() => setTab("stock")}
              className={`${showTransferBadge || showMlmBadge ? "" : "ml-auto "}text-[13px] font-semibold text-[var(--warn)] underline underline-offset-2`}
              aria-label={t("shell.stockAlertsAria")}
            >
              {t("shell.stockAlerts")} {num(alertTotal)} {t("shell.items")}
            </button>
          )}
        </div>
        <div className="mx-auto flex max-w-[1800px] flex-wrap items-center gap-x-3 gap-y-0.5 px-3 pb-2 sm:px-4">
          {setupMode ? (
            <p className="text-[13px] font-semibold text-[var(--warn)]">
              {t("shell.setupMode")}
            </p>
          ) : (
            session && (
              <>
                <p className="text-[13px] text-[var(--dim)]">
                  👤{" "}
                  <span className="font-semibold text-[var(--text)]">
                    {session.user.name}
                  </span>{" "}
                  ({session.user.roleName || t("shell.roleNone")})
                  {isAdmin ? ` · ${t("shell.adminView")}` : ` · ${t("shell.staffView")}`}
                </p>
                <button
                  type="button"
                  onClick={logout}
                  aria-label={t("shell.logoutAria")}
                  className="text-[13px] font-semibold text-[var(--accent)] underline underline-offset-2"
                >
                  {t("shell.logout")}
                </button>
              </>
            )
          )}
          {/* Language switcher — next to the logged-in user (Pyae,
              2026-12-02); the choice is remembered on this device. */}
          <span className="ml-auto">
            <LanguageToggle />
          </span>
        </div>
      </header>

      <main className="order-3 w-full flex-1">
        {activeTab === "home" && (
          <HomeScreen
            onGoSell={() => setTab("sell")}
            onGoPurchase={() => setTab("purchase")}
            onGoStock={() => setTab("stock")}
          />
        )}
        {activeTab === "sell" && <SellScreen />}
        {activeTab === "sales" && <SalesScreen />}
        {activeTab === "products" && (
          <ProductsScreen
            editProductRequest={editProductRequest}
            onEditProductHandled={() => setEditProductRequest(null)}
          />
        )}
        {activeTab === "stock" && (
          <StockScreen
            approvalQueueRequest={approvalQueueRequest}
            onApprovalQueueHandled={() => setApprovalQueueRequest(0)}
            onEditProduct={
              // The stock row's Edit action needs products.edit —
              // a photo-only login (products.photo opens the Products
              // tab read-only) must not land in the edit form.
              can("products.edit")
                ? (productId) => {
                    setEditProductRequest({ productId, nonce: Date.now() });
                    setTab("products");
                  }
                : undefined
            }
          />
        )}
        {activeTab === "adjustment" && <AdjustmentScreen />}
        {activeTab === "purchase" && (
          <PurchaseScreen
            purchaseRequest={purchaseRequest}
            onPurchaseHandled={() => setPurchaseRequest(null)}
          />
        )}
        {activeTab === "mlm" && <MlmScreen approvalQueueRequest={approvalQueueRequest} onApprovalQueueHandled={() => setApprovalQueueRequest(0)} />}
        {activeTab === "expense" && <ExpensesScreen />}
        {activeTab === "stationery" && <StationeryScreen />}
        {activeTab === "reports" && <ReportsScreen />}
        {activeTab === "contacts" && (
          <ContactsScreen
            onNewPurchase={(supplierId) => {
              setPurchaseRequest({ supplierId, nonce: Date.now() });
              setTab("purchase");
            }}
          />
        )}
        {activeTab === "users" && canUsers && <UsersScreen />}
        {activeTab === "hrm" && <HrmScreen />}
        {activeTab === "settings" && canSettings && <SettingsScreen />}
      </main>

      <nav
        aria-label={t("shell.navAria")}
        className="fixed inset-x-0 bottom-0 z-40 order-2 border-t border-[var(--border)] bg-[var(--surface)] pb-safe lg:sticky lg:inset-x-auto lg:top-0 lg:border-b lg:border-t-0 lg:pb-0"
      >
        <div
          className="mx-auto grid max-w-2xl lg:flex lg:max-w-[1800px] lg:items-stretch lg:gap-0.5 lg:overflow-x-auto lg:px-4"
          style={{
            gridTemplateColumns: `repeat(${visibleTabs.length}, minmax(0, 1fr))`,
          }}
        >
          {visibleTabs.map((tb) => (
            <button
              key={tb.id}
              type="button"
              onClick={() => setTab(tb.id)}
              aria-pressed={activeTab === tb.id}
              className={`relative flex min-w-0 flex-col items-center gap-0.5 overflow-hidden px-0 py-2 text-center text-[9px] font-semibold leading-tight lg:min-w-fit lg:flex-row lg:gap-1.5 lg:whitespace-nowrap lg:px-3 lg:py-2.5 lg:text-[13px] ${
                activeTab === tb.id
                  ? "text-[var(--accent)] lg:bg-[var(--surface-alt)] lg:shadow-[inset_0_-2px_0_var(--accent)]"
                  : "text-[var(--dim)]"
              }`}
            >
              {ICONS[tb.id]}
              <span className="w-full break-words lg:w-auto lg:break-normal">{t(tb.labelKey)}</span>
              {tb.id === "sales" && websitePending > 0 && (
                <span
                  aria-label={`${t("wo.newBadge")} ${num(websitePending)}`}
                  className="absolute right-0.5 top-0.5 rounded-full bg-[var(--danger)] px-1.5 py-px text-[10px] font-extrabold leading-tight text-white lg:static lg:px-2 lg:text-[11px]"
                >
                  {num(websitePending)}
                </span>
              )}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}
