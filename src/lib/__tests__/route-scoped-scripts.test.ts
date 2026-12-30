import { describe, expect, it } from "vitest";
import {
  isAdSenseRoute,
  isPaddleRoute,
} from "@/components/RouteScopedScripts";
import {
  CURRENCIES,
  getCurrencyDef,
  normalizeSavedCurrency,
} from "@/components/dashboard/CurrencyContext";

describe("route-scoped third-party scripts", () => {
  it("loads AdSense only on public marketing/calculator/blog routes", () => {
    for (const p of ["/", "/pricing", "/calculators/shopify-profit", "/blog/x", "/features"]) {
      expect(isAdSenseRoute(p)).toBe(true);
    }
    for (const p of [
      "/dashboard",
      "/dashboard/profit",
      "/admin/blogs",
      "/auth/login",
      "/portal",
      "/shared/abc",
      "/onboarding",
      "/welcome",
      null,
    ]) {
      expect(isAdSenseRoute(p)).toBe(false);
    }
  });

  it("warms Paddle only on billing-intent routes", () => {
    expect(isPaddleRoute("/pricing")).toBe(true);
    expect(isPaddleRoute("/dashboard/settings")).toBe(true);
    for (const p of ["/", "/dashboard", "/calculators/shopify-profit", "/auth/login", null]) {
      expect(isPaddleRoute(p)).toBe(false);
    }
  });
});

describe("compact currency registry", () => {
  it("keeps all 148 currencies with derived labels", () => {
    expect(CURRENCIES).toHaveLength(148);
    expect(new Set(CURRENCIES.map((c) => c.code)).size).toBe(148);
    for (const c of CURRENCIES) {
      expect(c.label).toBe(`${c.name} (${c.symbol})`);
      expect(c.locale).toMatch(/^[a-z]{2,3}-[A-Z]{2}$/);
    }
    expect(getCurrencyDef("USD")).toMatchObject({ symbol: "$", name: "US Dollar" });
    expect(normalizeSavedCurrency("pkr")).toBe("PKR");
    expect(normalizeSavedCurrency("XXX")).toBeNull();
  });
});
