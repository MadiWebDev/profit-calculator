import { describe, it, expect } from "vitest";
import config from "@/config/calculators/margin-vs-markup";

const compute = (cost: number, price: number, targetMarginPct = 40) =>
  config.compute({ cost, price, targetMarginPct });

describe("margin vs markup calculator", () => {
  it("has the Batch A slug and differentiates from sibling calculators", () => {
    expect(config.slug).toBe("margin-vs-markup-calculator");
    expect(config.relatedSlugs).toEqual(
      expect.arrayContaining(["profit-margin", "retail-markup"])
    );
    expect(config.seoContent.intro).toContain("profit margin calculator");
    expect(config.seoContent.intro).toContain("retail markup calculator");
  });

  it("50% margin = 100% markup on the same profit", () => {
    const r = compute(50, 100);
    expect(r.grossProfit).toBe(50);
    expect(r.marginPct).toBe(50);
    expect(r.markupPct).toBe(100);
  });

  it("50% markup = 33.3% margin (the classic pricing mistake)", () => {
    const r = compute(50, 75);
    expect(r.markupPct).toBe(50);
    expect(r.marginPct).toBeCloseTo(33.333, 3);
  });

  it("conversion table values in the guide are arithmetically exact", () => {
    // margin -> markup: markup = margin / (100 - margin)
    const table: Array<[number, number]> = [
      [10, 11.111],
      [20, 25],
      [25, 33.333],
      [40, 66.667],
      [50, 100],
      [60, 150],
      [75, 300],
    ];
    for (const [margin, markup] of table) {
      // cost 100, price chosen so margin is exactly `margin`%
      const price = 100 / (1 - margin / 100);
      const r = compute(100, price);
      expect(r.marginPct).toBeCloseTo(margin, 6);
      expect(r.markupPct).toBeCloseTo(markup, 3);
    }
    expect(config.seoContent.workedExample).toContain("50% margin = 100% markup");
    expect(config.seoContent.workedExample).toContain("75% margin = 300% markup");
  });

  it("target margin gives the price and its equivalent markup", () => {
    const r = compute(50, 100, 40);
    expect(r.targetPrice).toBeCloseTo(83.333, 3);
    expect(r.targetProfit).toBeCloseTo(33.333, 3);
    expect(r.targetMarkupPct).toBeCloseTo(66.667, 3);
    // Round-trip: selling at the target price yields the target margin.
    expect(compute(50, r.targetPrice).marginPct).toBeCloseTo(40, 6);
  });

  it("guards undefined cases instead of Infinity/NaN", () => {
    expect(compute(50, 0).marginPct).toBe(0);
    expect(compute(0, 100).markupPct).toBe(0);
    expect(compute(50, 100, 100).targetPrice).toBe(0);
    expect(compute(50, 100, 150).targetMarkupPct).toBe(0);
    for (const r of [compute(0, 0), compute(50, 100, 100)]) {
      for (const v of Object.values(r)) expect(Number.isFinite(v)).toBe(true);
    }
  });

  it("shows losses as negative margin and markup", () => {
    const r = compute(100, 80);
    expect(r.grossProfit).toBe(-20);
    expect(r.marginPct).toBe(-25);
    expect(r.markupPct).toBe(-20);
  });
});
