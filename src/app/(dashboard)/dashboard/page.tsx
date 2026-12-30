import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { connectDB } from "@/lib/db";
import OrderModel from "@/models/Order";
import StoreModel from "@/models/Store";
import ProfitGoalModel from "@/models/ProfitGoal";
import ProductModel from "@/models/Product";
import AdAccountModel from "@/models/AdAccount";
import CourierModel from "@/models/Courier";
import CogsRuleModel from "@/models/CogsRule";
import { calcOrderProfit, calcPeriodSummary, type OrderCosts, type PeriodSummary } from "@/lib/profit-engine";
import { extendedOtherCosts } from "@/lib/profit-extended";
import OtherFeeRuleModel from "@/models/OtherFeeRule";
import { computeOtherFees } from "@/lib/other-fees";
import { getFxRates } from "@/lib/fx";
import { getSyncedAdSpend } from "@/lib/ad-spend";
import { logger } from "@/lib/logger";
import { convertOrdersToBase, sumCosts } from "@/lib/report-currency";
import { getTeamBaseCurrency } from "@/lib/reporting";
import { OverviewClient } from "./OverviewClient";
import { recordProductEvent } from "@/lib/product-events";

// ── Helpers ───────────────────────────────────────────────────────────────────

function parseDateParam(s: string | null, fallback: Date): Date {
  if (!s) return fallback;
  const d = new Date(s);
  return isNaN(d.getTime()) ? fallback : d;
}

function isoDate(d?: Date | string | null): string {
  if (!d) return new Date().toISOString().slice(0, 10);
  const parsed = d instanceof Date ? d : new Date(d);
  return isNaN(parsed.getTime()) ? new Date().toISOString().slice(0, 10) : parsed.toISOString().slice(0, 10);
}

function round2(n: number) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// ── Data Fetching ─────────────────────────────────────────────────────────────

async function getOverviewData(
  teamId: string,
  from: Date,
  to: Date,
  dateLabel: string
) {
  await connectDB();

  const now    = new Date();
  const toEOD  = new Date(to);
  toEOD.setHours(23, 59, 59, 999);

  const periodMs  = toEOD.getTime() - from.getTime();
  const priorTo   = new Date(from.getTime() - 1);
  const priorFrom = new Date(priorTo.getTime() - periodMs);

  // Run all DB queries in parallel. ONE current-period order query
  // serves the headline metrics, the daily chart, the status split,
  // the in-period count and the recent-orders list — the previous
  // version fetched the same period three times (non-cancelled,
  // all-status, recent-5) plus two countDocuments for numbers that
  // are already in hand.
  const [
    chartOrders,
    lastOrders,
    stores,
    totalOrderCount,
    priorPeriodOrderCount,
    activeGoal,
    productsWithCogs,
    totalProducts,
    activeAdAccounts,
    couriersOrShipments,
    cogsRules,
    teamBaseCurrency,
    otherFeeRules,
  ] = await Promise.all([

    // ── Current-period orders, ALL statuses. Money fields are
    // converted per order in JS below — a Mongo $sum cannot convert
    // currencies, so these series cannot come from $group aggregates
    // (which summed mixed currencies 1:1). Non-cancelled subset =
    // headline metrics; length = in-period count; top 5 by date =
    // recent orders.
    OrderModel.find({
      teamId,
      orderDate: { $gte: from, $lte: toEOD },
    })
      .select(
        "orderDate status grossRevenue discounts shippingRevenue shippingCost " +
        "totalCogs transactionFees taxes refundAmount chargebackAmount " +
        "adSpendAllocated otherCosts packagingCost codFee subscriptionShare " +
        "rtoLoss expenseAllocation shippingCountry paymentMethod lineItems.tags currency " +
        "orderNumber externalId netProfit profitMargin customerEmail"
      )
      .lean(),

    // ── Prior-period orders (non-cancelled only — for financial metrics) ──
    // currency is selected here too: prior-period conversion needs each
    // order's own currency, not an assumed one.
    OrderModel.find({
      teamId,
      orderDate: { $gte: priorFrom, $lte: priorTo },
      status: { $ne: "cancelled" },
    })
      .select(
        "grossRevenue discounts shippingRevenue shippingCost totalCogs " +
        "transactionFees taxes refundAmount chargebackAmount adSpendAllocated " +
        "otherCosts packagingCost codFee subscriptionShare rtoLoss expenseAllocation " +
        "orderDate status shippingCountry paymentMethod lineItems.tags currency"
      )
      .lean(),

    // ── Connected stores ──────────────────────────────────────────────────
    StoreModel.find({ teamId, isActive: true })
      .select("name platform syncStatus lastSyncAt ordersCount currency")
      .lean(),

    // ── Total order count (ever, any status) — for hasOrders flag ────────
    OrderModel.countDocuments({ teamId }),

    // ── Prior-period order count (ALL statuses) — for Orders % change.
    // Kept as a count: lastOrders above is non-cancelled only, so the
    // all-status prior count cannot be derived from it.
    OrderModel.countDocuments({
      teamId,
      orderDate: { $gte: priorFrom, $lte: priorTo },
    }),

    // ── Active goal ───────────────────────────────────────────────────────
    ProfitGoalModel.findOne({
      teamId,
      month: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`,
    })
      .select("month targetProfit targetRevenue currentProfit currentRevenue progressPercent")
      .lean()
      .catch(() => null),

    // ── Onboarding checklist signals (Phase 7) ──────────────────────────
    // Product has no `cogs` field — costs live in defaultCogs /
    // variantCogs (and in CogsRule for hub-managed costs). The old
    // `cogs: { $gt: 0 }` count matched nothing, so the checklist COGS
    // item could never complete and coverage always read all-missing.
    ProductModel.countDocuments({
      teamId,
      $or: [{ defaultCogs: { $gt: 0 } }, { "variantCogs.cogs": { $gt: 0 } }],
    }),
    ProductModel.countDocuments({ teamId }),
    AdAccountModel.countDocuments({ teamId, isActive: true }),
    CourierModel.countDocuments({ teamId }),
    CogsRuleModel.countDocuments({ teamId, cogs: { $gt: 0 } }),

    // Team base currency + other-fee rules have no dependency on the
    // order queries — fetch them in the same round trip.
    getTeamBaseCurrency(teamId),
    OtherFeeRuleModel.find({ teamId, isActive: true }).lean(),
  ]);

  const periodOrderCount = chartOrders.length;
  const recentOrders = [...chartOrders]
    .sort((a, b) => new Date(b.orderDate as Date).getTime() - new Date(a.orderDate as Date).getTime())
    .slice(0, 5);

  // ── Base currency + per-order FX conversion ─────────────────────────────
  // Base = most common store currency. Every money figure below is first
  // converted, order by order, from that order's own Shopify currency into
  // base — never summed 1:1 across currencies. Single-currency teams are
  // exact (same-currency conversion is a no-op). If FX is unavailable,
  // conversion is skipped and the old 1:1 sums are used rather than
  // failing the whole dashboard.
  // A store with no (valid) currency does not vote — counting it as USD
  // would skew the base toward USD for teams that never sold in USD.
  // When no store has a currency, the team's own base currency decides,
  // not a hardcoded USD.
  const baseCurrency = (() => {
    const counts = new Map<string, number>();
    for (const st of stores) {
      const raw = (st as { currency?: string }).currency;
      if (typeof raw !== "string" || !/^[A-Za-z]{3}$/.test(raw.trim())) continue;
      const c = raw.toUpperCase();
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    let best = teamBaseCurrency;
    let bestN = 0;
    for (const [c, n] of counts) if (n > bestN) { best = c; bestN = n; }
    return best;
  })();

  let fxRates: Record<string, number> | null = null;
  try {
    fxRates = (await getFxRates(baseCurrency)).rates;
  } catch (e) {
    logger.warn("dashboard: FX rates unavailable, aggregating unconverted", {
      error: e instanceof Error ? e.message : "unknown",
    });
  }

  // F5: synced ad spend (AdSpendDaily) for this period and the prior
  // period. The headline figures used to read only per-order
  // adSpendAllocated, which Shopify sync always writes as 0, so
  // synced spend never reached the dashboard. rates=null here means
  // "no FX available": the helper sums unconverted, matching this
  // page's existing fail-open convention for orders.
  const [syncedSpend, priorSyncedSpend] = await Promise.all([
    getSyncedAdSpend(teamId, from, toEOD, baseCurrency, { rates: fxRates }),
    getSyncedAdSpend(teamId, priorFrom, priorTo, baseCurrency, { rates: fxRates }),
  ]);

  // ONE shared per-order breakdown (lib/profit-extended): extended
  // costs (packaging/COD/subscription/RTO/expense) fold into otherCosts,
  // and other-fee rules add on top — exactly as the Profit page API
  // computes it. Headline, prior period and daily chart all derive from
  // this, so Overview and Profit cannot disagree on the same orders.
  const otherFeeRuleInputs = otherFeeRules.map((r) => ({
    kind: r.kind, value: r.value, currency: r.currency,
    country: r.country, productTag: r.productTag, paymentMethod: r.paymentMethod,
    effectiveFrom: r.effectiveFrom, effectiveTo: r.effectiveTo,
  }));

  type MoneyOrder = (typeof chartOrders)[number] | (typeof lastOrders)[number];
  const toCosts = (orders: MoneyOrder[]): OrderCosts[] => {
    const converted = convertOrdersToBase(
      orders.map((o) => ({
        currency: (o as { currency?: string }).currency ?? baseCurrency,
        grossRevenue: o.grossRevenue,
        discounts: o.discounts,
        shippingRevenue: o.shippingRevenue,
        shippingCost: o.shippingCost,
        totalCogs: o.totalCogs,
        transactionFees: o.transactionFees,
        taxes: o.taxes,
        refundAmount: o.refundAmount,
        chargebackAmount: o.chargebackAmount,
        adSpendAllocated: o.adSpendAllocated,
        otherCosts: extendedOtherCosts(o),
      })),
      baseCurrency,
      fxRates,
    );
    if (otherFeeRuleInputs.length > 0) {
      const { perOrder } = computeOtherFees(
        otherFeeRuleInputs,
        orders.map((o, i) => ({
          grossRevenue: converted[i].grossRevenue,
          shippingCountry: (o as { shippingCountry?: string }).shippingCountry,
          paymentMethod: (o as { paymentMethod?: string }).paymentMethod,
          orderDate: o.orderDate as Date,
          status: (o as { status?: string }).status,
          lineItems: ((o as { lineItems?: { tags?: string[] }[] }).lineItems ?? []).map(
            (li) => ({ tags: li.tags ?? null }),
          ),
        })),
        { baseCurrency, rates: fxRates },
      );
      converted.forEach((c, i) => {
        c.otherCosts = (c.otherCosts ?? 0) + perOrder[i];
      });
    }
    return converted;
  };

  const lastCosts = toCosts(lastOrders);

  // Daily chart + status split from the SAME converted per-order costs
  // as the headline (not stored netProfit, which predates extended
  // costs/other-fee rules). Money only from non-cancelled orders;
  // order counts include all statuses. Headline costs are the
  // non-cancelled subset of the chart conversion — converted once.
  const chartCosts = toCosts(chartOrders);
  const currentCosts = chartCosts.filter((_, i) => chartOrders[i].status !== "cancelled");
  const dailyMap = new Map<string, { revenue: number; profit: number; orders: number; adSpend: number; cogs: number }>();
  const statusAgg = new Map<string, { count: number; revenue: number }>();
  chartOrders.forEach((o, i) => {
    const costs = chartCosts[i];
    const key = isoDate(o.orderDate as Date);
    const entry = dailyMap.get(key) ?? { revenue: 0, profit: 0, orders: 0, adSpend: 0, cogs: 0 };
    entry.orders += 1;
    const st = statusAgg.get(o.status) ?? { count: 0, revenue: 0 };
    st.count += 1;
    st.revenue += costs.grossRevenue;
    statusAgg.set(o.status, st);
    if (o.status !== "cancelled") {
      const profit = calcOrderProfit(costs);
      entry.revenue += profit.netRevenue;
      entry.profit += profit.netProfit;
      entry.adSpend += costs.adSpendAllocated;
      entry.cogs += costs.totalCogs;
    }
    dailyMap.set(key, entry);
  });

  // F5: add synced spend to the daily chart (byDay is keyed YYYY-MM-DD)
  // AND subtract it from that day's profit, matching the headline's
  // withSyncedSpend. Days with synced spend but no orders get an entry
  // so the chart shows the spend instead of dropping it.
  for (const [day, spend] of Object.entries(syncedSpend.byDay)) {
    const entry = dailyMap.get(day) ?? { revenue: 0, profit: 0, orders: 0, adSpend: 0, cogs: 0 };
    entry.adSpend += spend;
    entry.profit -= spend;
    dailyMap.set(day, entry);
  }

  // ── Build filled daily chart data ─────────────────────────────────────────
  const chartData: {
    date: string;
    revenue: number;
    profit: number;
    orders: number;
    adSpend: number;
    cogs: number;
  }[] = [];
  const dayCount = Math.round((toEOD.getTime() - from.getTime()) / 86_400_000) + 1;
  const step = Math.max(1, Math.floor(dayCount / 90));
  for (let i = 0; i < dayCount; i += step) {
    const d   = new Date(from.getTime() + i * 86_400_000);
    const key = isoDate(d);
    const e   = dailyMap.get(key);
    chartData.push({
      date:    key,
      revenue: round2(e?.revenue  ?? 0),
      profit:  round2(e?.profit   ?? 0),
      orders:  e?.orders   ?? 0,
      adSpend: round2(e?.adSpend  ?? 0),
      cogs:    round2(e?.cogs     ?? 0),
    });
  }

  // ── Period summaries (from converted costs) ───────────────────────────────
  // F5: fold synced spend into the summaries. calcPeriodSummary only
  // sees per-order adSpendAllocated, so add the synced total to ad
  // spend and subtract it from net profit (plus the figures derived
  // from net profit). Revenue/COGS are untouched — the profit
  // definition does not change beyond the added spend term.
  const withSyncedSpend = (s: PeriodSummary, syncedTotal: number): PeriodSummary => {
    const totalAdSpend = round2(s.totalAdSpend + syncedTotal);
    const netProfit = round2(s.netProfit - syncedTotal);
    const netRevenue = s.totalRevenue - s.totalRefunds - s.totalChargebacks;
    return {
      ...s,
      totalAdSpend,
      netProfit,
      netMargin: netRevenue > 0 ? round2((netProfit / netRevenue) * 100) : 0,
      avgNetProfit: s.orderCount > 0 ? round2(netProfit / s.orderCount) : 0,
    };
  };
  const current = withSyncedSpend(calcPeriodSummary(currentCosts), syncedSpend.total);
  const last    = withSyncedSpend(calcPeriodSummary(lastCosts), priorSyncedSpend.total);

  const pct = (curr: number, prev: number) =>
    prev !== 0 ? round2(((curr - prev) / Math.abs(prev)) * 100) : 0;

  // Orders % change uses the all-status in-period counts, not just non-cancelled
  const ordersChange = pct(periodOrderCount, priorPeriodOrderCount);

  // ── Cost breakdown from converted current-period costs ────────────────────
  // Money contract (see profit-engine.ts): order grossRevenue is tax-exclusive
  // and already net of discounts, with shipping included — so net revenue is
  // gross minus refunds/chargebacks only. discounts/shippingRevenue are memos.
  const cbSums = sumCosts(currentCosts);
  const grossRev   = cbSums.grossRevenue;
  // F5: total ad spend = synced spend + Σ per-order adSpendAllocated
  // (dictated formula). The two sources are disjoint by construction,
  // so there is no double-counting.
  const totalAdSpend = round2(cbSums.adSpendAllocated + syncedSpend.total);
  const totalCosts = cbSums.totalCogs + cbSums.shippingCost + cbSums.transactionFees + totalAdSpend + (cbSums.otherCosts ?? 0);
  const netRev     = grossRev - cbSums.refundAmount - cbSums.chargebackAmount;

  // ROAS: net revenue generated per $ of ad spend (synced + allocated)
  const roas = totalAdSpend > 0 ? round2(netRev / totalAdSpend) : 0;

  // Gross revenue already includes shipping charged to the customer
  const totalGrossRevenue = grossRev;

  // ── Status map (from converted chart orders above) ────────────────────────
  const statusMap: Record<string, { count: number; revenue: number }> = {};
  for (const [status, agg] of statusAgg) {
    statusMap[status] = { count: agg.count, revenue: round2(agg.revenue) };
  }

  // ── Goal progress ─────────────────────────────────────────────────────────
  let goalProgress: {
    label: string;
    target: number;
    current: number;
    pct: number;
    type: string;
  } | null = null;

  if (activeGoal) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = activeGoal as any;
    // Show profit goal if set, fallback to revenue goal
    const hasProfit  = (g.targetProfit  ?? 0) > 0;
    const hasRevenue = (g.targetRevenue ?? 0) > 0;
    const target  = hasProfit  ? (g.targetProfit  as number) : hasRevenue ? (g.targetRevenue as number) : 0;
    const goalCur = hasProfit  ? current.netProfit            : hasRevenue ? current.totalRevenue         : 0;
    const type    = hasProfit  ? "profit"                     : "revenue";
    const label   = hasProfit  ? "Profit Goal"                : "Revenue Goal";

    if (target > 0) {
      goalProgress = {
        label,
        target,
        current: round2(goalCur),
        pct:     Math.min(100, round2((goalCur / target) * 100)),
        type,
      };
    }
  }

  return {
    current,
    last,
    changes: {
      revenue:  pct(current.totalRevenue, last.totalRevenue),
      profit:   pct(current.netProfit,    last.netProfit),
      margin:   round2(current.netMargin  - last.netMargin),
      orders:   ordersChange,
      adSpend:  pct(current.totalAdSpend, last.totalAdSpend),
      cogs:     pct(current.totalCogs,    last.totalCogs),
      refunds:  pct(current.totalRefunds, last.totalRefunds),
      aov:      pct(current.avgOrderValue, last.avgOrderValue),
    },
    totalOrdersInPeriod: periodOrderCount,
    chartData,
    costBreakdown: {
      grossRevenue:     round2(grossRev),
      totalGrossRevenue: round2(totalGrossRevenue),
      discounts:        round2(cbSums.discounts),
      refunds:          round2(cbSums.refundAmount),
      chargebacks:      round2(cbSums.chargebackAmount),
      cogs:             round2(cbSums.totalCogs),
      shippingCost:     round2(cbSums.shippingCost),
      shippingRevenue:  round2(cbSums.shippingRevenue),
      transactionFees:  round2(cbSums.transactionFees),
      otherCosts:       round2(cbSums.otherCosts ?? 0),
      adSpend:          totalAdSpend,
      taxes:            round2(cbSums.taxes),
      netProfit:        round2(current.netProfit),
      totalCosts:       round2(totalCosts),
      roas,
      netRevenue:       round2(netRev),
    },
    statusMap,
    recentOrders: recentOrders.map((o) => ({
      id:           o._id.toString(),
      orderNumber:  o.orderNumber ?? o.externalId,
      currency:     (o as { currency?: string }).currency ?? baseCurrency,
      orderDate:    o.orderDate ? (o.orderDate instanceof Date ? o.orderDate.toISOString() : new Date(o.orderDate).toISOString()) : new Date().toISOString(),
      grossRevenue: o.grossRevenue,
      netProfit:    o.netProfit,
      profitMargin: o.profitMargin ?? 0,
      status:       o.status,
      customerEmail: o.customerEmail ?? null,
    })),
    stores: stores.map((s) => ({
      id:          s._id.toString(),
      name:        s.name,
      platform:    s.platform,
      syncStatus:  s.syncStatus,
      lastSyncAt:  s.lastSyncAt ? (s.lastSyncAt as Date).toISOString() : undefined,
      ordersCount: s.ordersCount ?? 0,
      currency:    (s as { currency?: string }).currency ?? baseCurrency,
    })),
    // Base currency for FX display conversion = most common store currency.
    // Every aggregate above was converted order-by-order into this currency
    // before summing, so the totals are in baseCurrency even for
    // mixed-currency teams (single-currency teams are exact).
    baseCurrency,
    goalProgress,
    hasOrders: totalOrderCount > 0,
    hasCogs: productsWithCogs > 0 || cogsRules > 0,
    cogsCoverage: {
      total: totalProducts,
      missing: Math.max(0, totalProducts - productsWithCogs),
    },
    hasAds: activeAdAccounts > 0,
    hasCouriers: couriersOrShipments > 0,
    dateRange: { from: isoDate(from), to: isoDate(to), label: dateLabel },
  };
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default async function DashboardPage({
  searchParams,
}: {
  searchParams?: Promise<{ from?: string; to?: string; label?: string }>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/auth/login");

  const user = session.user as { teamId?: string; role?: string };
  if (!user.teamId) redirect("/onboarding");

  const params = (await (searchParams ?? Promise.resolve({}))) as {
    from?: string;
    to?: string;
    label?: string;
  };

  const now         = new Date();
  // Default to Last 30 Days — wide enough to catch any recent CSV import
  const defaultFrom = new Date(now.getTime() - 29 * 86_400_000);
  const defaultTo   = now;

  const from      = parseDateParam(params.from ?? null, defaultFrom);
  const to        = parseDateParam(params.to   ?? null, defaultTo);
  const dateLabel = params.label ?? "Last 30 Days";

  let data = await getOverviewData(user.teamId, from, to, dateLabel);

  // If the selected range has zero orders but orders exist in the DB,
  // automatically widen the window so the user sees their data. The
  // fallback is bounded to the last 2 years (labelled as such) — the
  // old all-time re-run re-fetched every order ever, unbounded, on
  // the most-visited page. Picking "All Time" explicitly still works.
  if (data.totalOrdersInPeriod === 0 && data.hasOrders) {
    const fallbackFrom = new Date(now.getTime() - 730 * 86_400_000);
    data = await getOverviewData(user.teamId, fallbackFrom, now, "Last 2 Years");
  }

  // Funnel: first time a team with orders sees their profit figures.
  // Idempotent + non-fatal; empty-state views do not count.
  if (data.hasOrders) {
    const uid = (session.user as { id?: string }).id;
    await recordProductEvent(user.teamId, "first_profit_viewed", uid);
  }

  return <OverviewClient data={data} />;
}
