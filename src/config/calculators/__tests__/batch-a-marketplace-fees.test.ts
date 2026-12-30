import { describe, expect, it } from "vitest";
import type { CalculatorConfig } from "@/types/calculator";
import etsyFee from "../etsy-fee";
import ebayFee from "../ebay-fee";
import tiktokShopFee from "../tiktok-shop-fee";
import walmartReferralFee from "../walmart-referral-fee";

const configs: CalculatorConfig[] = [
  etsyFee,
  ebayFee,
  tiktokShopFee,
  walmartReferralFee,
];

/** Build a values record from a config's field defaults, with overrides. */
function values(
  config: CalculatorConfig,
  overrides: Record<string, number> = {},
): Record<string, number> {
  const base: Record<string, number> = {};
  for (const field of config.fields) {
    base[field.name] = field.defaultValue ?? 0;
  }
  return { ...base, ...overrides };
}

describe("batch A marketplace fee calculators — config shape", () => {
  it("uses the expected slugs", () => {
    expect(configs.map((c) => c.slug)).toEqual([
      "etsy-fee-calculator",
      "ebay-fee-calculator",
      "tiktok-shop-fee-calculator",
      "walmart-referral-fee-calculator",
    ]);
  });

  it("labels every fee default as editable in helpText", () => {
    for (const config of configs) {
      const feeFields = config.fields.filter((f) =>
        /fee|commission|subsidy/i.test(f.name),
      );
      expect(feeFields.length).toBeGreaterThan(0);
      for (const field of feeFields) {
        expect(field.helpText, `${config.slug}.${field.name}`).toContain(
          "default — edit to your current rate, verify current fees",
        );
      }
    }
  });

  it("states Upcoming sync, CSV today, and the Dec 2026 fee note in seoContent", () => {
    for (const config of configs) {
      expect(config.seoContent.intro).toContain("Upcoming");
      expect(config.seoContent.intro).toContain("CSV");
      expect(config.seoContent.intro).toContain("December 2026");
      expect(config.seoContent.faqs.length).toBeGreaterThanOrEqual(5);
      expect(config.seoContent.faqs.length).toBeLessThanOrEqual(6);
    }
  });

  it("only links related calculators that already exist", () => {
    const existing = new Set([
      "shopify-profit",
      "amazon-fba-profit",
      "dropshipping-profit",
      "meta-ads-roas",
      "profit-margin",
      "retail-markup",
    ]);
    for (const config of configs) {
      for (const slug of config.relatedSlugs ?? []) {
        expect(existing.has(slug), `${config.slug} -> ${slug}`).toBe(true);
      }
    }
  });
});

describe("etsy-fee-calculator compute()", () => {
  it("matches the worked example at defaults", () => {
    const out = etsyFee.compute(values(etsyFee));
    expect(out.totalRevenue).toBeCloseTo(40, 6);
    expect(out.transactionFeeAmt).toBeCloseTo(2.6, 6);
    expect(out.paymentProcessingAmt).toBeCloseTo(1.45, 6);
    expect(out.totalFees).toBeCloseTo(4.25, 6);
    expect(out.netProfit).toBeCloseTo(20.25, 6);
    expect(out.profitMargin).toBeCloseTo(50.625, 6);
    expect(out.breakEvenPrice).toBeCloseTo(12.6243, 3);
  });

  it("adds regulatory and offsite ads percentages on price + shipping", () => {
    const out = etsyFee.compute(
      values(etsyFee, { regulatoryFeePct: 1, offsiteAdsPct: 15 }),
    );
    // Extra 16% of $40 = $6.40 on top of the default $4.25.
    expect(out.totalFees).toBeCloseTo(10.65, 6);
    expect(out.netProfit).toBeCloseTo(13.85, 6);
  });

  it("break-even price really breaks even", () => {
    const base = values(etsyFee);
    const { breakEvenPrice } = etsyFee.compute(base);
    const out = etsyFee.compute({ ...base, sellingPrice: breakEvenPrice });
    expect(out.netProfit).toBeCloseTo(0, 6);
  });
});

describe("ebay-fee-calculator compute()", () => {
  it("matches the worked example at defaults", () => {
    const out = ebayFee.compute(values(ebayFee));
    expect(out.totalRevenue).toBeCloseTo(56, 6);
    expect(out.finalValueFeeAmt).toBeCloseTo(7.616, 6);
    expect(out.totalFees).toBeCloseTo(8.016, 6);
    expect(out.netProfit).toBeCloseTo(20.984, 6);
    expect(out.profitMargin).toBeCloseTo(37.4714285714, 6);
    expect(out.breakEvenPrice).toBeCloseTo(25.713, 3);
  });

  it("adds promoted listings percentage and insertion fee", () => {
    const out = ebayFee.compute(
      values(ebayFee, { promotedListingPct: 5, insertionFee: 0.35 }),
    );
    // Promoted: 5% of $56 = $2.80; total = 8.016 + 2.80 + 0.35.
    expect(out.promotedFeeAmt).toBeCloseTo(2.8, 6);
    expect(out.totalFees).toBeCloseTo(11.166, 6);
    expect(out.netProfit).toBeCloseTo(17.834, 6);
  });

  it("break-even price really breaks even", () => {
    const base = values(ebayFee, { promotedListingPct: 4 });
    const { breakEvenPrice } = ebayFee.compute(base);
    const out = ebayFee.compute({ ...base, sellingPrice: breakEvenPrice });
    expect(out.netProfit).toBeCloseTo(0, 6);
  });
});

describe("tiktok-shop-fee-calculator compute()", () => {
  it("matches the worked example at defaults", () => {
    const out = tiktokShopFee.compute(values(tiktokShopFee));
    expect(out.totalRevenue).toBeCloseTo(34, 6);
    expect(out.referralFeeAmt).toBeCloseTo(2.04, 6);
    expect(out.totalFees).toBeCloseTo(2.04, 6);
    expect(out.netProfit).toBeCloseTo(17.96, 6);
    expect(out.profitMargin).toBeCloseTo(52.8235, 3);
    expect(out.breakEvenPrice).toBeCloseTo(10.8936, 3);
  });

  it("applies affiliate commission and adds back a shipping subsidy", () => {
    const out = tiktokShopFee.compute(
      values(tiktokShopFee, {
        affiliateCommissionPct: 10,
        shippingSubsidy: 2,
      }),
    );
    expect(out.affiliateFeeAmt).toBeCloseTo(3.4, 6);
    expect(out.totalFees).toBeCloseTo(5.44, 6);
    // 17.96 - 3.40 affiliate + 2.00 subsidy.
    expect(out.netProfit).toBeCloseTo(16.56, 6);
  });

  it("break-even price really breaks even, subsidy included", () => {
    const base = values(tiktokShopFee, {
      affiliateCommissionPct: 10,
      shippingSubsidy: 2,
    });
    const { breakEvenPrice } = tiktokShopFee.compute(base);
    const out = tiktokShopFee.compute({
      ...base,
      sellingPrice: breakEvenPrice,
    });
    expect(out.netProfit).toBeCloseTo(0, 6);
  });
});

describe("walmart-referral-fee-calculator compute()", () => {
  it("matches the worked example at defaults", () => {
    const out = walmartReferralFee.compute(values(walmartReferralFee));
    expect(out.totalRevenue).toBeCloseTo(45, 6);
    expect(out.referralFeeAmt).toBeCloseTo(6.75, 6);
    expect(out.totalFees).toBeCloseTo(6.75, 6);
    expect(out.netProfit).toBeCloseTo(17.25, 6);
    expect(out.profitMargin).toBeCloseTo(38.3333, 3);
    expect(out.breakEvenPrice).toBeCloseTo(19.7059, 3);
  });

  it("supports a lower category rate and an optional WFS fee", () => {
    const out = walmartReferralFee.compute(
      values(walmartReferralFee, { referralFeePct: 8, fulfillmentFee: 3.5 }),
    );
    // Referral: 8% of $45 = $3.60; total fees = 3.60 + 3.50.
    expect(out.referralFeeAmt).toBeCloseTo(3.6, 6);
    expect(out.totalFees).toBeCloseTo(7.1, 6);
    expect(out.netProfit).toBeCloseTo(16.9, 6);
  });

  it("break-even price really breaks even", () => {
    const base = values(walmartReferralFee, { fulfillmentFee: 3.5 });
    const { breakEvenPrice } = walmartReferralFee.compute(base);
    const out = walmartReferralFee.compute({
      ...base,
      sellingPrice: breakEvenPrice,
    });
    expect(out.netProfit).toBeCloseTo(0, 6);
  });
});

describe("edge cases for all four calculators", () => {
  it("zero price and zero shipping: margin is 0, profit is negative costs + fixed fees", () => {
    for (const config of configs) {
      const out = config.compute(
        values(config, { sellingPrice: 0, shippingCharged: 0 }),
      );
      expect(out.totalRevenue, config.slug).toBe(0);
      expect(out.profitMargin, config.slug).toBe(0);
      expect(out.netProfit, config.slug).toBeLessThan(0);
      expect(Number.isFinite(out.netProfit), config.slug).toBe(true);
      expect(Number.isFinite(out.breakEvenPrice), config.slug).toBe(true);
    }
  });

  it("all-zero inputs produce zeros, not NaN", () => {
    for (const config of configs) {
      const zeros = Object.fromEntries(
        config.fields.map((f) => [f.name, 0]),
      );
      const out = config.compute(zeros);
      for (const [key, value] of Object.entries(out)) {
        expect(Number.isFinite(value), `${config.slug}.${key}`).toBe(true);
      }
      expect(out.netProfit, config.slug).toBe(0);
      expect(out.totalFees, config.slug).toBe(0);
      expect(out.breakEvenPrice, config.slug).toBe(0);
    }
  });

  it("reports negative profit and margin when costs exceed the sale", () => {
    for (const config of configs) {
      const out = config.compute(
        values(config, { productCost: 500, shippingCost: 50 }),
      );
      expect(out.netProfit, config.slug).toBeLessThan(0);
      expect(out.profitMargin, config.slug).toBeLessThan(0);
      // Break-even must then sit above the current price.
      const price = values(config).sellingPrice;
      expect(out.breakEvenPrice, config.slug).toBeGreaterThan(price);
    }
  });

  it("free shipping (shipping charged 0) still charges % fees on the price", () => {
    const etsy = etsyFee.compute(values(etsyFee, { shippingCharged: 0 }));
    expect(etsy.transactionFeeAmt).toBeCloseTo(35 * 0.065, 6);
    const walmart = walmartReferralFee.compute(
      values(walmartReferralFee, { shippingCharged: 0 }),
    );
    expect(walmart.referralFeeAmt).toBeCloseTo(40 * 0.15, 6);
  });

  it("percentage fees at or above 100% do not produce Infinity/NaN break-even", () => {
    const ebay = ebayFee.compute(values(ebayFee, { finalValueFeePct: 100 }));
    expect(ebay.breakEvenPrice).toBe(0);
    expect(Number.isFinite(ebay.netProfit)).toBe(true);
    const tiktok = tiktokShopFee.compute(
      values(tiktokShopFee, {
        referralFeePct: 60,
        affiliateCommissionPct: 50,
      }),
    );
    expect(tiktok.breakEvenPrice).toBe(0);
    expect(Number.isFinite(tiktok.netProfit)).toBe(true);
  });
});
