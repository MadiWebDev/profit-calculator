import type { CalculatorConfig } from "@/types/calculator";

/**
 * Per-slug calculator config loaders.
 *
 * The config index (./index) imports all 34 configs eagerly —
 * fine on the server (static params, metadata, sitemap), but the
 * client calculator used to import it too, shipping every config's
 * fields/outputs/SEO copy in every calculator page's first-load JS.
 * Each loader below is its own chunk; a page fetches only its own
 * config. Keep in sync with ./index — calculator-load.test.ts
 * asserts every registered slug has a loader and vice versa.
 */
const LOADERS: Record<string, () => Promise<{ default: CalculatorConfig }>> = {
  "amazon-fba-profit": () => import("./amazon-fba-profit"),
  "break-even-point": () => import("./break-even-point"),
  "break-even-roas-calculator": () => import("./break-even-roas"),
  "burn-rate-runway": () => import("./burn-rate-runway"),
  "cap-rate": () => import("./cap-rate"),
  "cod-profit-calculator-pakistan": () => import("./cod-profit-pakistan"),
  "daraz-commission-calculator": () => import("./daraz-commission"),
  "dropshipping-profit": () => import("./dropshipping-profit"),
  "ebay-fee-calculator": () => import("./ebay-fee"),
  "etsy-fee-calculator": () => import("./etsy-fee"),
  "food-cost-percentage": () => import("./food-cost-percentage"),
  "freelancer-profit": () => import("./freelancer-profit"),
  "google-ads-roi": () => import("./google-ads-roi"),
  "house-flipping-profit": () => import("./house-flipping-profit"),
  "ltv-cac": () => import("./ltv-cac"),
  "margin-vs-markup-calculator": () => import("./margin-vs-markup"),
  "menu-price": () => import("./menu-price"),
  "meta-ads-roas": () => import("./meta-ads-roas"),
  "mortgage-affordability": () => import("./mortgage-affordability"),
  "print-on-demand-pricing-calculator": () => import("./print-on-demand-pricing"),
  "profit-margin": () => import("./profit-margin"),
  "property-management-fee": () => import("./property-management-fee"),
  "rent-vs-buy": () => import("./rent-vs-buy"),
  "rental-property-roi": () => import("./rental-property-roi"),
  "restaurant-profit-margin": () => import("./restaurant-profit-margin"),
  "retail-markup": () => import("./retail-markup"),
  "saas-churn-cost": () => import("./saas-churn-cost"),
  "saas-mrr": () => import("./saas-mrr"),
  "saas-pricing-margin": () => import("./saas-pricing-margin"),
  "shopify-profit": () => import("./shopify-profit"),
  "subscription-box-profit": () => import("./subscription-box-profit"),
  "tax-on-sale": () => import("./tax-on-sale"),
  "tiktok-shop-fee-calculator": () => import("./tiktok-shop-fee"),
  "walmart-referral-fee-calculator": () => import("./walmart-referral-fee"),
};

export const CALCULATOR_SLUGS = Object.keys(LOADERS);

export async function loadCalculator(
  slug: string,
): Promise<CalculatorConfig | undefined> {
  const load = LOADERS[slug];
  if (!load) return undefined;
  const mod = await load();
  return mod.default;
}
