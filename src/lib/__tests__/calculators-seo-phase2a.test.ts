/**
 * SEO Phase 2 Batch A calculators — compute() math, worked-example
 * agreement, and edge cases. Imports the configs directly (registry
 * integration is the coordinator's step).
 */
import { describe, it, expect } from "vitest";
import breakEvenRoas from "@/config/calculators/break-even-roas";
import codProfitPakistan from "@/config/calculators/cod-profit-pakistan";
import darazCommission from "@/config/calculators/daraz-commission";
import printOnDemandPricing from "@/config/calculators/print-on-demand-pricing";
import type { CalculatorConfig } from "@/types/calculator";

function defaults(config: CalculatorConfig): Record<string, number> {
  const values: Record<string, number> = {};
  for (const field of config.fields) values[field.name] = field.defaultValue ?? 0;
  return values;
}

const configs = [breakEvenRoas, codProfitPakistan, darazCommission, printOnDemandPricing];

describe("SEO Phase 2 Batch A calculator configs", () => {
  it("have the expected slugs and 5-6 FAQs each", () => {
    expect(configs.map((c) => c.slug)).toEqual([
      "break-even-roas-calculator",
      "cod-profit-calculator-pakistan",
      "daraz-commission-calculator",
      "print-on-demand-pricing-calculator",
    ]);
    for (const config of configs) {
      expect(config.seoContent.faqs.length).toBeGreaterThanOrEqual(5);
      expect(config.seoContent.faqs.length).toBeLessThanOrEqual(6);
      expect(config.seoContent.formula).toBeTruthy();
      expect(config.seoContent.workedExample).toBeTruthy();
    }
  });

  it("produce finite outputs for defaults and all-zero inputs", () => {
    for (const config of configs) {
      for (const values of [defaults(config), Object.fromEntries(config.fields.map((f) => [f.name, 0]))]) {
        for (const output of config.outputs) {
          expect(Number.isFinite(config.compute(values)[output.key])).toBe(true);
        }
      }
    }
  });
});

describe("break-even ROAS calculator", () => {
  it("matches the worked example at defaults", () => {
    const out = breakEvenRoas.compute(defaults(breakEvenRoas));
    expect(out.feeAmount).toBeCloseTo(1.5);
    expect(out.grossProfitPerOrder).toBeCloseTo(22);
    expect(out.grossMargin).toBeCloseTo(44);
    expect(out.breakEvenRoas).toBeCloseTo(50 / 22);
    expect(out.maxCpa).toBeCloseTo(22);
    expect(out.maxCpc).toBeCloseTo(0.44);
  });

  it("at break-even ROAS, ad spend exactly consumes profit before ads", () => {
    const v = defaults(breakEvenRoas);
    const out = breakEvenRoas.compute(v);
    const adSpendPerOrder = v.sellingPrice / out.breakEvenRoas;
    expect(adSpendPerOrder).toBeCloseTo(out.grossProfitPerOrder);
  });

  it("returns 0 break-even ROAS when there is no margin before ads", () => {
    const out = breakEvenRoas.compute({
      sellingPrice: 30, productCost: 25, shippingCost: 5,
      feePercent: 10, otherCostPerOrder: 2, conversionRate: 2,
    });
    expect(out.grossProfitPerOrder).toBeLessThan(0);
    expect(out.breakEvenRoas).toBe(0);
    expect(out.maxCpa).toBeLessThan(0);
  });

  it("clamps out-of-range percents", () => {
    const out = breakEvenRoas.compute({
      sellingPrice: 100, productCost: 10, shippingCost: 0,
      feePercent: 150, otherCostPerOrder: 0, conversionRate: 250,
    });
    expect(out.feeAmount).toBeCloseTo(100);
    expect(out.maxCpc).toBeCloseTo(out.maxCpa);
  });
});

describe("COD profit calculator (Pakistan)", () => {
  it("matches the worked example at defaults", () => {
    const out = codProfitPakistan.compute(defaults(codProfitPakistan));
    expect(out.codFeeAmount).toBeCloseTo(50);
    expect(out.profitPerDelivered).toBeCloseTo(900);
    expect(out.lossPerRto).toBeCloseTo(-800);
    expect(out.expectedProfitPerDispatched).toBeCloseTo(560);
    expect(out.expectedRevenuePerDispatched).toBeCloseTo(2000);
    expect(out.breakEvenRtoRate).toBeCloseTo((900 / 1700) * 100);
  });

  it("expected profit is zero at the break-even RTO rate", () => {
    const v = defaults(codProfitPakistan);
    const { breakEvenRtoRate } = codProfitPakistan.compute(v);
    const out = codProfitPakistan.compute({ ...v, returnRate: breakEvenRtoRate });
    expect(out.expectedProfitPerDispatched).toBeCloseTo(0);
  });

  it("supports a flat COD fee instead of a percentage", () => {
    const out = codProfitPakistan.compute({
      ...defaults(codProfitPakistan), codFeePercent: 0, codFeeFlat: 75,
    });
    expect(out.codFeeAmount).toBeCloseTo(75);
    expect(out.profitPerDelivered).toBeCloseTo(875);
  });

  it("at 100% RTO every dispatched order takes the full RTO loss", () => {
    const out = codProfitPakistan.compute({
      ...defaults(codProfitPakistan), returnRate: 100,
    });
    expect(out.expectedProfitPerDispatched).toBeCloseTo(out.lossPerRto);
    expect(out.expectedRevenuePerDispatched).toBe(0);
  });

  it("returns 0 break-even RTO when delivered orders already lose money", () => {
    const out = codProfitPakistan.compute({
      ...defaults(codProfitPakistan), sellingPrice: 1200,
    });
    expect(out.profitPerDelivered).toBeLessThan(0);
    expect(out.breakEvenRtoRate).toBe(0);
  });

  it("clamps an RTO rate above 100%", () => {
    const v = defaults(codProfitPakistan);
    expect(codProfitPakistan.compute({ ...v, returnRate: 140 }).expectedProfitPerDispatched)
      .toBeCloseTo(codProfitPakistan.compute({ ...v, returnRate: 100 }).expectedProfitPerDispatched);
  });
});

describe("Daraz commission calculator", () => {
  it("matches the worked example at defaults", () => {
    const out = darazCommission.compute(defaults(darazCommission));
    expect(out.commissionAmount).toBeCloseTo(200);
    expect(out.paymentFeeAmount).toBeCloseTo(40);
    expect(out.vatAmount).toBe(0);
    expect(out.totalFees).toBeCloseTo(240);
    expect(out.netPayout).toBeCloseTo(1560);
    expect(out.netProfit).toBeCloseTo(560);
    expect(out.profitMargin).toBeCloseTo(28);
    expect(out.breakEvenPrice).toBeCloseTo(1200 / 0.88);
  });

  it("net profit is zero at the break-even price", () => {
    const v = defaults(darazCommission);
    const { breakEvenPrice } = darazCommission.compute(v);
    const out = darazCommission.compute({ ...v, sellingPrice: breakEvenPrice });
    expect(out.netProfit).toBeCloseTo(0);
  });

  it("adds VAT/GST on top of commission and payment fees when set", () => {
    const out = darazCommission.compute({
      ...defaults(darazCommission), vatOnFeesPercent: 10,
    });
    expect(out.vatAmount).toBeCloseTo(24);
    expect(out.totalFees).toBeCloseTo(264);
    expect(out.netProfit).toBeCloseTo(536);
  });

  it("returns 0 break-even price when percentage fees reach 100%", () => {
    const out = darazCommission.compute({
      ...defaults(darazCommission), commissionPercent: 90, paymentFeePercent: 20,
    });
    expect(out.breakEvenPrice).toBe(0);
    expect(out.netProfit).toBeLessThan(0);
  });
});

describe("print-on-demand pricing calculator", () => {
  it("matches the worked example at defaults", () => {
    const out = printOnDemandPricing.compute(defaults(printOnDemandPricing));
    expect(out.totalCharged).toBeCloseTo(35);
    expect(out.platformFeeAmount).toBeCloseTo(3.5);
    expect(out.totalCostPerUnit).toBeCloseTo(23.5);
    expect(out.profitPerUnit).toBeCloseTo(11.5);
    expect(out.profitMargin).toBeCloseTo((11.5 / 35) * 100);
    expect(out.priceForTargetMargin).toBeCloseTo(35);
  });

  it("pricing at the target-margin price yields the target margin", () => {
    const v = defaults(printOnDemandPricing);
    const { priceForTargetMargin } = printOnDemandPricing.compute(v);
    const out = printOnDemandPricing.compute({ ...v, sellingPrice: priceForTargetMargin });
    expect(out.profitMargin).toBeCloseTo(v.targetMarginPercent);
  });

  it("free shipping model: shipping charged 0, price raised by the same amount", () => {
    const out = printOnDemandPricing.compute({
      ...defaults(printOnDemandPricing), sellingPrice: 35, shippingCharged: 0,
    });
    expect(out.profitPerUnit).toBeCloseTo(11.5);
    expect(out.priceForTargetMargin).toBeCloseTo(40);
  });

  it("returns 0 target price when fee % + target margin % reaches 100%", () => {
    const out = printOnDemandPricing.compute({
      ...defaults(printOnDemandPricing), platformFeePercent: 60, targetMarginPercent: 40,
    });
    expect(out.priceForTargetMargin).toBe(0);
  });
});
