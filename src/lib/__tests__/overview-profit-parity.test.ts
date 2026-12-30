/**
 * Overview vs Profit-page parity.
 *
 * Overview headline = calcPeriodSummary over toOrderCosts(order) with
 * other-fee rules folded into otherCosts, minus synced ad spend.
 * Profit API = calcDashboardMetrics over the same orders (extended
 * costs via calcTrueNetProfit, other-fee rules folded into otherCosts),
 * minus synced ad spend. Overview chart = Σ calcOrderProfit(toOrderCosts)
 * per day, minus that day's synced spend.
 *
 * All three must agree on the same orders — extended costs
 * (packaging/COD/subscription/RTO/expense/other) included.
 */
import { describe, expect, it } from "vitest";
import { calcOrderProfit, calcPeriodSummary } from "@/lib/profit-engine";
import {
  calcDashboardMetrics,
  extendedOtherCosts,
  toOrderCosts,
  type DashboardOrderInput,
} from "@/lib/profit-extended";
import { computeOtherFees } from "@/lib/other-fees";

const orders: DashboardOrderInput[] = [
  {
    grossRevenue: 200, discounts: 10, shippingRevenue: 15, shippingCost: 12,
    totalCogs: 60, transactionFees: 6, taxes: 0, refundAmount: 20,
    chargebackAmount: 0, adSpendAllocated: 25,
    otherCosts: 3, packagingCost: 4, codFee: 2, subscriptionShare: 1,
    rtoLoss: 0, expenseAllocation: 5, status: "fulfilled",
  },
  {
    grossRevenue: 120, discounts: 0, shippingRevenue: 0, shippingCost: 8,
    totalCogs: 40, transactionFees: 4, taxes: 0, refundAmount: 0,
    chargebackAmount: 5, adSpendAllocated: 10,
    otherCosts: 0, packagingCost: 2, codFee: 0, subscriptionShare: 1,
    rtoLoss: 9, expenseAllocation: 3, status: "fulfilled",
  },
];

const rules = [
  {
    kind: "percent" as const, value: 2, currency: "USD",
    effectiveFrom: "2026-01-01", effectiveTo: null,
  },
];
const orderDates = [new Date("2026-06-01T00:00:00Z"), new Date("2026-06-02T00:00:00Z")];
const syncedByDay: Record<string, number> = { "2026-06-01": 30, "2026-06-02": 12 };
const syncedTotal = 42;

function otherFeesPerOrder(): number[] {
  return computeOtherFees(
    rules,
    orders.map((o, i) => ({
      grossRevenue: o.grossRevenue,
      orderDate: orderDates[i],
      status: o.status,
    })),
    { baseCurrency: "USD", rates: null },
  ).perOrder;
}

describe("Overview headline === Profit API === Overview chart", () => {
  it("extended costs fold into otherCosts exactly once", () => {
    expect(extendedOtherCosts(orders[0])).toBe(3 + 4 + 2 + 1 + 0 + 5);
    expect(toOrderCosts(orders[1]).otherCosts).toBe(0 + 2 + 0 + 1 + 9 + 3);
  });

  it("headline, profit metrics and chart agree including other-fee rules + synced spend", () => {
    const fees = otherFeesPerOrder();
    expect(fees).toEqual([4, 2.4]); // 2% of gross

    // Overview headline path.
    const overviewCosts = orders.map((o, i) => {
      const c = toOrderCosts(o);
      c.otherCosts = (c.otherCosts ?? 0) + fees[i];
      return c;
    });
    const headline = calcPeriodSummary(overviewCosts);
    const headlineNet = headline.netProfit - syncedTotal;

    // Profit API path (other-fee rules folded into otherCosts first).
    const profitOrders = orders.map((o, i) => ({
      ...o,
      otherCosts: (o.otherCosts ?? 0) + fees[i],
    }));
    const metrics = calcDashboardMetrics(profitOrders);
    const profitNet = metrics.netProfit - syncedTotal;

    // Overview chart path: per-day calcOrderProfit minus synced spend.
    const chartProfit = overviewCosts.reduce((sum, c, i) => {
      const day = orderDates[i].toISOString().slice(0, 10);
      return sum + calcOrderProfit(c).netProfit - (syncedByDay[day] ?? 0);
    }, 0);
    const chartRevenue = overviewCosts.reduce(
      (sum, c) => sum + calcOrderProfit(c).netRevenue,
      0,
    );

    expect(headlineNet).toBeCloseTo(profitNet, 2);
    expect(chartProfit).toBeCloseTo(headlineNet, 2);
    expect(chartRevenue).toBeCloseTo(metrics.revenue, 2);
    // Sanity: extended costs really are in there (dropping them would
    // overstate profit by 15 + 15 = 30).
    const withoutExtended = calcPeriodSummary(
      orders.map((o, i) => ({ ...toOrderCosts(o), otherCosts: fees[i] })),
    );
    expect(withoutExtended.netProfit - headline.netProfit).toBeCloseTo(30, 2);
  });
});
