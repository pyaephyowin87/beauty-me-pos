// MLM tab (Pyae, 2026-12-04) — MLM Warehouse in Mawlamyine is its own
// supply-chain leg (Korea → MLM → Yangon), so it gets its own tab
// instead of living inside the Yangon Purchase / Stock Transfer lists:
//   · Stock     — what is sitting in MLM Warehouse right now
//   · Purchase  — Korea purchases landing in MLM (location fixed)
//   · Transfers — MLM → Yangon moves, priced by kg: the trip's
//                 shipping is split over the lines by weight and
//                 lands in each item's cost at receipt (never a
//                 separate Delivery expense)
// The Purchase and Transfers sub-views reuse PurchaseScreen /
// StockScreen in their MLM scope, so the kg allocation preview, the
// receive-confirm sheet and the Admin-only reversal behave exactly
// like the Yangon flows — only the locations are pinned.

import { Fragment, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { flattenOptions, fmtDate, ks, num, todayStr } from "./lib";
import { useAuth } from "./auth";
import { useLocations } from "./locations";
import { PurchaseScreen } from "./PurchaseScreen";
import { StockScreen } from "./StockScreen";
import { ActionsMenu, DataTable, ExportButtons, Td, Th } from "./DataTable";

type MlmView = "stock" | "purchase" | "transfers";

function expiryBadge(days: number | null): { text: string; cls: string } | null {
  if (days === null) return null;
  if (days < 0)
    return { text: `Exp လွန်ပြီး ${num(-days)} ရက်`, cls: "text-[var(--danger)]" };
  if (days <= 90) return { text: `Exp နောက် ${num(days)} ရက်`, cls: "text-[var(--warn)]" };
  return null;
}

export function MlmScreen({
  approvalQueueRequest = 0,
  onApprovalQueueHandled,
}: {
  approvalQueueRequest?: number;
  onApprovalQueueHandled?: () => void;
}) {
  const { mlmLocation, label: locLabel } = useLocations();
  const { can } = useAuth();
  const [view, setView] = useState<MlmView>("stock");
  const mlmCode = mlmLocation?.code;

  // Sub-views follow the same hide-without-permission rule as the
  // section tabs (Pyae, 2026-12-09): MLM Purchase exists only with
  // purchase.view (Manager keeps MLM Stock + Transfers on his
  // stock.view / stock.transfer, but never sees a purchase list),
  // MLM Stock needs stock.view, MLM Transfers stock.view or
  // stock.transfer.
  const views: { id: MlmView; label: string }[] = [
    ...(can("stock.view")
      ? [{ id: "stock" as const, label: "MLM Stock" }]
      : []),
    ...(can("purchase.view")
      ? [{ id: "purchase" as const, label: "MLM Purchase" }]
      : []),
    ...(can("stock.view") || can("stock.transfer")
      ? [{ id: "transfers" as const, label: "MLM Transfers" }]
      : []),
  ];
  const activeView: MlmView | undefined = views.some((v) => v.id === view)
    ? view
    : views[0]?.id;
  useEffect(() => {
    if (approvalQueueRequest > 0) setView("transfers");
  }, [approvalQueueRequest]);

  return (
    <>
      <div className="mx-auto max-w-[1800px] px-3 pt-3 sm:px-4">
        <p className="mb-2 text-[13px] text-[var(--dim)]">
          Korea → MLM (မော်လမြိုင်) → ရန်ကုန် — MLM Warehouse ရဲ့ ကိုယ်ပိုင်
          အဝယ် နဲ့ အရွှေ့ စာရင်း။ ရန်ကုန် အတွင်း အရွှေ့တွေနဲ့ မရောပါ။
        </p>
        <div
          className="flex gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
          role="group"
          aria-label="MLM အပိုင်း ရွေးရန်"
        >
          {views.map((v) => (
            <button
              key={v.id}
              type="button"
              onClick={() => setView(v.id)}
              aria-pressed={activeView === v.id}
              className={`flex-1 rounded-md px-2 py-2 text-sm font-bold ${
                activeView === v.id
                  ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                  : "text-[var(--dim)]"
              }`}
            >
              {v.label}
            </button>
          ))}
        </div>
        {mlmLocation && (
          <p className="mt-2 text-[13px] text-[var(--dim)]">
            နေရာ:{" "}
            <span className="font-semibold text-[var(--text)]">
              {locLabel(mlmLocation.code)}
            </span>{" "}
            · လက်ရှိ Stock{" "}
            <span className="font-semibold tabular-nums text-[var(--text)]">
              {num(mlmLocation.stockQty)} ခု
            </span>
          </p>
        )}
      </div>

      {mlmCode === undefined ? (
        <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
          <p className="rounded-lg border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-3 text-sm font-semibold text-[var(--warn)]">
            MLM Warehouse location မရှိသေးပါ — Admin က Settings → Business
            Locations မှာ «MLM Warehouse» ကို အရင် ထည့်ပါ
          </p>
        </div>
      ) : activeView === "stock" ? (
        <MlmStockView mlmCode={mlmCode} />
      ) : activeView === "purchase" ? (
        <PurchaseScreen scope="mlm" />
      ) : activeView === "transfers" ? (
        <StockScreen mode="mlm" approvalQueueRequest={approvalQueueRequest} onApprovalQueueHandled={onApprovalQueueHandled} />
      ) : null}
    </>
  );
}

/** MLM Stock sub-view: ONLY what MLM Warehouse holds — one row per
 * product option with its MLM batches, near-expiry badge, and the
 * honest empty state while nothing has been purchased into MLM yet. */
function MlmStockView({ mlmCode }: { mlmCode: string }) {
  const { viewerAuth, isAdmin } = useAuth();
  const today = todayStr();
  const stock = useQuery({
    queryKey: ["stock", today, isAdmin ? "admin" : "staff"],
    queryFn: () => api.getStockReport({ today, viewerAuth }),
  });
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: () => api.getCatalog({}) });
  const [filter, setFilter] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const flat = useMemo(
    () => flattenOptions(catalog.data?.products ?? []),
    [catalog.data],
  );

  const rows = useMemo(() => {
    const flatByOption = new Map(flat.map((f) => [f.option.id, f]));
    const out = (stock.data?.groups ?? [])
      .filter((g) => g.location === mlmCode && g.totalStock > 0)
      .map((g) => {
        const f = flatByOption.get(g.optionId);
        let nearestDays: number | null = null;
        for (const b of g.batches) {
          if (
            b.daysToExpiry !== null &&
            (nearestDays === null || b.daysToExpiry < nearestDays)
          ) {
            nearestDays = b.daysToExpiry;
          }
        }
        return {
          optionId: g.optionId,
          productName: g.productName,
          optionName: g.optionName,
          sku: f?.option.sku ?? "",
          price: f?.option.price ?? 0,
          imageUrl: f?.product.imageUrl ?? null,
          total: g.totalStock,
          lowStock: g.lowStock,
          batches: g.batches,
          nearestDays,
        };
      });
    const q = filter.trim().toLowerCase();
    return out.filter(
      (r) =>
        !q ||
        r.productName.toLowerCase().includes(q) ||
        r.optionName.toLowerCase().includes(q) ||
        r.sku.toLowerCase().includes(q),
    );
  }, [stock.data, flat, filter, mlmCode]);

  const totalQty = rows.reduce((s, r) => s + r.total, 0);
  const mlmValue =
    stock.data && stock.data.canViewCost
      ? (stock.data.stockValueByLocation[mlmCode] ?? 0)
      : null;

  return (
    <div className="mx-auto max-w-[1800px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      {stock.data && rows.length > 0 && (
        <p className="text-[13px] text-[var(--dim)]">
          MLM မှာ ပစ္စည်း {num(rows.length)} မျိုး · စုစုပေါင်း{" "}
          <span className="font-semibold tabular-nums text-[var(--text)]">
            {num(totalQty)} ခု
          </span>
          {mlmValue !== null && (
            <>
              {" "}· Stock တန်ဖိုး (Korea → MLM အရင်း){" "}
              <span className="font-semibold tabular-nums text-[var(--text)]">
                {ks(mlmValue)}
              </span>
            </>
          )}
        </p>
      )}

      <div className="mt-2.5">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="MLM Stock ရှာပါ…"
          aria-label="MLM Stock ရှာရန်"
          className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
      </div>

      {stock.isPending && (
        <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>
      )}
      {stock.data && rows.length === 0 && (
        <p className="py-10 text-center text-[var(--dim)]">
          {filter.trim()
            ? `«${filter.trim()}» နဲ့ ကိုက်တဲ့ ပစ္စည်း မတွေ့ပါ`
            : "MLM Warehouse မှာ stock မရှိသေးပါ — Purchase မှာ MLM ရွေးပြီး အရင် သွင်းပါ"}
        </p>
      )}

      {rows.length > 0 && (
        <>
          <ExportButtons
            data={{
              label: "MLM Stock",
              filename: "mlm-stock",
              headers: ["Product", "Option", "SKU", "Selling Price", "MLM Stock", "Expiry"],
              rows: rows.map((r) => [
                r.productName,
                r.optionName,
                r.sku,
                r.price,
                r.total,
                expiryBadge(r.nearestDays)?.text ?? "",
              ]),
            }}
          />
          <DataTable ariaLabel="MLM Stock" minWidth={760}>
            <thead>
              <tr>
                <Th>Action</Th>
                <Th>Product</Th>
                <Th>SKU</Th>
                <Th numeric>Selling Price</Th>
                <Th numeric>MLM Stock</Th>
                <Th>Expiry</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const badge = expiryBadge(r.nearestDays);
                const expanded = expandedId === r.optionId;
                return (
                  <Fragment key={r.optionId}>
                    <tr>
                      <Td>
                        <ActionsMenu
                          ariaLabel={`${r.productName} Actions`}
                          items={[
                            {
                              label: expanded ? "Close" : "View",
                              ariaLabel: `${r.productName}${r.optionName ? ` (${r.optionName})` : ""} MLM batch အသေးစိတ် ${expanded ? "Close" : "View"}`,
                              onClick: () =>
                                setExpandedId(expanded ? null : r.optionId),
                            },
                          ]}
                        />
                      </Td>
                      <Td className="min-w-52">
                        <span className="flex items-center gap-2.5">
                          {r.imageUrl && (
                            <img
                              src={r.imageUrl}
                              alt=""
                              className="h-10 w-10 shrink-0 rounded-md object-cover"
                            />
                          )}
                          <button
                            type="button"
                            onClick={() => setExpandedId(expanded ? null : r.optionId)}
                            aria-expanded={expanded}
                            aria-label={`${r.productName}${r.optionName ? ` (${r.optionName})` : ""} MLM batch အသေးစိတ် ကြည့်ရန်`}
                            className="text-left font-medium text-[var(--text)]"
                          >
                            {r.productName}
                            {r.optionName && (
                              <span className="text-[var(--dim)]"> ({r.optionName})</span>
                            )}
                          </button>
                        </span>
                      </Td>
                      <Td className="whitespace-nowrap tabular-nums">{r.sku || "—"}</Td>
                      <Td numeric>{ks(r.price)}</Td>
                      <Td
                        numeric
                        className={`text-base font-bold ${
                          r.total === 0
                            ? "text-[var(--danger)]"
                            : r.lowStock
                              ? "text-[var(--warn)]"
                              : ""
                        }`}
                      >
                        {num(r.total)} ခု
                      </Td>
                      <Td className="whitespace-nowrap">
                        {badge ? (
                          <span className={`text-[13px] font-semibold ${badge.cls}`}>
                            {badge.text}
                          </span>
                        ) : (
                          "—"
                        )}
                      </Td>
                    </tr>
                    {expanded && (
                      <tr>
                        <Td colSpan={6}>
                      {/* Batch detail as a table, like the Purchase
                          View (Pyae, 2026-12-09). */}
                      {r.batches.length === 0 ? (
                        <p className="mt-2 text-[13px] text-[var(--dim)]">
                          Batch မရှိသေးပါ
                        </p>
                      ) : (
                        <DataTable
                          ariaLabel={`${r.productName} MLM batch စာရင်း`}
                          minWidth={
                            r.batches.some((b) => b.costPrice !== null)
                              ? 640
                              : 480
                          }
                        >
                          <thead>
                            <tr>
                              <Th>Batch</Th>
                              <Th numeric>ကျန်</Th>
                              <Th numeric>မူလ</Th>
                              {r.batches.some((b) => b.costPrice !== null) && (
                                <Th numeric>ဝယ်ဈေး</Th>
                              )}
                              <Th>Exp</Th>
                            </tr>
                          </thead>
                          <tbody>
                            {r.batches.map((b, bi) => {
                              const bBadge = expiryBadge(b.daysToExpiry);
                              const showCost = r.batches.some(
                                (x) => x.costPrice !== null,
                              );
                              return (
                                <tr key={b.id}>
                                  <Td className="whitespace-nowrap font-semibold">
                                    Batch {bi + 1}
                                  </Td>
                                  <Td numeric className="font-bold">
                                    {num(b.qtyRemaining)}
                                  </Td>
                                  <Td numeric>{num(b.qtyIn)}</Td>
                                  {showCost && (
                                    <Td numeric>
                                      {b.costPrice !== null
                                        ? ks(b.costPrice)
                                        : "—"}
                                    </Td>
                                  )}
                                  <Td className="whitespace-nowrap">
                                    {b.expiryDate
                                      ? fmtDate(b.expiryDate)
                                      : "Expiry မရှိ"}
                                    {bBadge && (
                                      <span
                                        className={`block text-xs font-semibold ${bBadge.cls}`}
                                      >
                                        {bBadge.text}
                                      </span>
                                    )}
                                  </Td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </DataTable>
                      )}
                        </Td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </DataTable>
        </>
      )}
    </div>
  );
}
