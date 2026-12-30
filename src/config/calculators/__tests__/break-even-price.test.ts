import { describe, expect, it } from "vitest";
import type { CalculatorConfig } from "@/types/calculator";
import shopifyProfit from "../shopify-profit";
import amazonFbaProfit from "../amazon-fba-profit";
import dropshippingProfit from "../dropshipping-profit";

function values(
  config: CalculatorConfig,
  overrides: Record<string, number> = {},
): Record<string, number> {
  const base: Record<string, number> = {};
  for (const field of config.fields) base[field.name] = field.defaultValue ?? 0;
  return { ...base, ...overrides };
}

/**
 * Break-even price must solve P - P*rate = fixed costs when fees/refunds
 * are %-of-price. Pricing the % fees at the *current* selling price (the
 * old formula) understates break-even whenever price > break-even.
 */
describe("break-even price solves %-of-price fees", () => {
  it("shopify: costs 60, fees 2.9% + 0.30 -> 62.10, profit there is 0", () => {
    const v = values(shopifyProfit, {
      sellingPrice: 100, productCost: 60, shippingCost: 0,
      shopifyFee: 0, gatewayFee: 2.9, gatewayFixed: 0.3,
      adSpendPerUnit: 0, quantity: 1,
    });
    const r = shopifyProfit.compute(v);
    expect(r.breakEvenPrice).toBeCloseTo(62.1, 2);
    const atBreakEven = shopifyProfit.compute({ ...v, sellingPrice: r.breakEvenPrice });
    expect(atBreakEven.netProfitPerUnit).toBeCloseTo(0, 6);
  });

  it("amazon FBA: fixed 60, referral 15% -> 70.59, profit there is 0", () => {
    const v = values(amazonFbaProfit, {
      sellingPrice: 100, productCost: 60, fbaFee: 0, referralFee: 15,
      storageFee: 0, ppcSpend: 0, otherCosts: 0, quantity: 1,
    });
    const r = amazonFbaProfit.compute(v);
    expect(r.breakEvenPrice).toBeCloseTo(70.59, 2);
    const atBreakEven = amazonFbaProfit.compute({ ...v, sellingPrice: r.breakEvenPrice });
    expect(atBreakEven.netProfitPerUnit).toBeCloseTo(0, 6);
  });

  it("dropshipping: fixed 60.30, fee 2.9% + refund 3% -> profit there is 0", () => {
    const v = values(dropshippingProfit, {
      sellingPrice: 100, supplierCost: 60, shippingCost: 0,
      adSpendPerUnit: 0, platformFee: 2.9, platformFixed: 0.3,
      monthlyOrders: 1, refundRate: 3,
    });
    const r = dropshippingProfit.compute(v);
    // 60.30 / (1 - 0.029 - 0.03) = 64.08
    expect(r.breakEvenPrice).toBeCloseTo(64.08, 2);
    const atBreakEven = dropshippingProfit.compute({ ...v, sellingPrice: r.breakEvenPrice });
    expect(atBreakEven.profitPerOrder).toBeCloseTo(0, 6);
  });

  it("unreachable break-even (rates >= 100%) returns 0, not Infinity/negative", () => {
    const drop = dropshippingProfit.compute(
      values(dropshippingProfit, { platformFee: 60, refundRate: 50 }),
    );
    expect(drop.breakEvenPrice).toBe(0);
    const amz = amazonFbaProfit.compute(
      values(amazonFbaProfit, { referralFee: 100 }),
    );
    expect(amz.breakEvenPrice).toBe(0);
  });
});
