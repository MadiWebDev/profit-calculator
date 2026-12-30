import { describe, expect, it } from "vitest";
import { calculators } from "@/config/calculators";
import { CALCULATOR_SLUGS, loadCalculator } from "@/config/calculators/load";

describe("per-slug calculator config loading", () => {
  it("has a loader for every registered calculator and no extras", () => {
    expect([...CALCULATOR_SLUGS].sort()).toEqual(
      calculators.map((c) => c.slug).sort(),
    );
  });

  it("loads a config identical to the registry entry", async () => {
    const loaded = await loadCalculator("shopify-profit");
    const registered = calculators.find((c) => c.slug === "shopify-profit");
    expect(loaded?.slug).toBe("shopify-profit");
    expect(loaded?.title).toBe(registered?.title);
    expect(typeof loaded?.compute).toBe("function");
  });

  it("returns undefined for an unknown slug", async () => {
    expect(await loadCalculator("no-such-calculator")).toBeUndefined();
  });
});
