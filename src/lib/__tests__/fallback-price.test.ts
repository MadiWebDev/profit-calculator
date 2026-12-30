import { describe, it, expect } from "vitest";
import { fallbackDisplayPrice } from "@/lib/plans";

describe("fallbackDisplayPrice (never —/mo)", () => {
  it("shows real USD monthly prices immediately", () => {
    expect(fallbackDisplayPrice("starter", "month")).toBe("$3.00");
    expect(fallbackDisplayPrice("growth", "month")).toBe("$18.00");
    expect(fallbackDisplayPrice("pro", "month")).toBe("$29.00");
  });
  it("applies interval discounts per month", () => {
    expect(fallbackDisplayPrice("growth", "year")).toBe("$14.40");
    expect(fallbackDisplayPrice("starter", "quarter")).toBe("$2.70");
  });
});
