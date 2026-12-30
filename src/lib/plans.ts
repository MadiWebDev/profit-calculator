import type { BillingInterval } from "./billing";

export type PlanId = "free" | "starter" | "growth" | "pro";

/** Plans in ascending order of capability (upgrade suggestions walk this). */
export const PLAN_ORDER: PlanId[] = ["free", "starter", "growth", "pro"];

/**
 * Free-trial terms — single source for enforcement AND copy.
 * New accounts get TRIAL_DAYS days at TRIAL_PLAN limits with no card
 * taken at signup (register flow collects no payment details; the
 * trial is granted by setting team.trialEndsAt). When the trial ends
 * without a subscription the account is ARCHIVED: dashboard read-only
 * behind the pricing wall, Settings/billing and data export still
 * reachable (src/lib/trial.ts, ArchivedWall). It does NOT simply fall
 * back to Free limits — copy must never promise that.
 */
export const TRIAL_DAYS = 7;
export const TRIAL_PLAN: PlanId = "growth";

/**
 * Plan limit numbers (unchanged) and their units — enforcement lives
 * in src/lib/entitlements.ts / src/lib/order-cap.ts, copy is generated
 * from these numbers in src/lib/plan-copy.ts:
 *  - ordersPerMonth: non-cancelled orders counted against the calendar
 *    month (UTC boundaries) of each order's own orderDate.
 *  - stores: connected stores EXCLUDING csv_manual (manual/CSV stores
 *    are exempt and never counted).
 *  - adPlatforms: DISTINCT platforms among active ad accounts (two
 *    Meta accounts = 1 platform).
 *  - teamMembers: total incl. owner; usage = active members + pending
 *    invites that have not expired.
 *  - On downgrade the first N stores (oldest first) / first N ad
 *    platforms keep syncing; the excess is paused-by-plan, never
 *    deleted or hidden.
 */
export interface PlanLimits {
  ordersPerMonth: number;   // -1 = unlimited
  stores: number;
  adPlatforms: number;
  aiInsights: boolean;
  aiInsightsFrequency: "none" | "weekly" | "realtime";
  /**
   * Total active team members INCLUDING the owner (getUsage counts
   * every active member, owner included). So the number of extra
   * members a plan may invite is teamMembers - 1:
   *   free/starter 1 = owner only, no invites
   *   growth      2 = owner + 1 member
   *   pro         6 = owner + 5 members
   * Marketing copy states the extra-member number (0 / 1 / 5).
   */
  teamMembers: number;
  csvImport: boolean;
  apiAccess: boolean;
  pdfReports: boolean;
  /** Slack alert channel (pricing has long promised it on Growth+). */
  slackAlerts: boolean;
}

export const PLAN_LIMITS: Record<PlanId, PlanLimits> = {
  free: {
    ordersPerMonth: 50,
    stores: 1,
    adPlatforms: 0,
    aiInsights: false,
    aiInsightsFrequency: "none",
    teamMembers: 1,
    csvImport: true,
    apiAccess: false,
    pdfReports: false,
    slackAlerts: false,
  },
  starter: {
    ordersPerMonth: 100,
    stores: 2,
    adPlatforms: 1,
    aiInsights: false,
    aiInsightsFrequency: "none",
    teamMembers: 1,
    csvImport: true,
    apiAccess: false,
    pdfReports: false,
    slackAlerts: false,
  },
  growth: {
    ordersPerMonth: 1000,
    stores: 5,
    adPlatforms: 3,
    aiInsights: true,
    aiInsightsFrequency: "weekly",
    teamMembers: 2,
    csvImport: true,
    apiAccess: false,
    pdfReports: true,
    slackAlerts: true,
  },
  pro: {
    ordersPerMonth: -1,
    stores: -1,
    adPlatforms: -1,
    aiInsights: true,
    aiInsightsFrequency: "realtime",
    teamMembers: 6,
    csvImport: true,
    apiAccess: true,
    pdfReports: true,
    slackAlerts: true,
  },
};

/**
 * Billing interval metadata.
 *
 * months          — how many calendar months this interval covers
 * discountPct     — percentage off the monthly rate
 * label           — human-readable toggle label
 * billedLabel     — "billed every X months / year" suffix shown under price
 */
export interface IntervalMeta {
  months: number;
  discountPct: number;
  label: string;
  billedLabel: string;
}

export const INTERVAL_META: Record<BillingInterval, IntervalMeta> = {
  monthly: {
    months: 1,
    discountPct: 0,
    label: "Monthly",
    billedLabel: "billed monthly",
  },
  quarterly: {
    months: 3,
    discountPct: 10,
    label: "Quarterly",
    billedLabel: "billed every 3 months",
  },
  semiannual: {
    months: 6,
    discountPct: 15,
    label: "Semiannual",
    billedLabel: "billed every 6 months",
  },
  annual: {
    months: 12,
    discountPct: 20,
    label: "Annual",
    billedLabel: "billed annually",
  },
};

/**
 * Base monthly prices in cents (used as fallback when Paddle prices
 * cannot be fetched — the live Paddle price always takes precedence).
 */
export const PLAN_BASE_PRICES: Record<Exclude<PlanId, "free">, number> = {
  starter: 300,   // $3/mo
  growth:  1800,  // $18/mo
  pro:     2900,  // $29/mo
};

/**
 * Compute the effective per-month price (in cents) for a given plan+interval,
 * applying the interval discount to the base monthly rate.
 *
 * This is a fallback for display purposes only. Actual charge amounts come
 * from Paddle and are fetched via /api/billing/prices.
 */
export function getEffectiveMonthlyPrice(
  plan: Exclude<PlanId, "free">,
  interval: BillingInterval
): number {
  const base = PLAN_BASE_PRICES[plan];
  const discount = INTERVAL_META[interval].discountPct / 100;
  return Math.round(base * (1 - discount));
}

/**
 * Total amount charged for one billing cycle (cents).
 */
export function getTotalCyclePrice(
  plan: Exclude<PlanId, "free">,
  interval: BillingInterval
): number {
  return getEffectiveMonthlyPrice(plan, interval) * INTERVAL_META[interval].months;
}

/**
 * Human-readable display metadata for the plan cards.
 * Prices shown here are static fallbacks — the /api/billing/prices
 * endpoint provides real Paddle prices.
 */
export const PLAN_DISPLAY = {
  starter: { name: "Starter", monthlyPrice: 3.00  },
  growth:  { name: "Growth",  monthlyPrice: 18.00 },
  pro:     { name: "Pro",     monthlyPrice: 29.00 },
} as const;

/**
 * USD fallback display price (per month) shown immediately, before any
 * Paddle preview / FX rate arrives — never a "—/mo" placeholder. The
 * localised Paddle price replaces it when it loads.
 */
export function fallbackDisplayPrice(
  plan: Exclude<PlanId, "free">,
  interval: "month" | "quarter" | "semiannual" | "year",
): string {
  const billing: BillingInterval =
    interval === "month" ? "monthly"
    : interval === "quarter" ? "quarterly"
    : interval === "semiannual" ? "semiannual" : "annual";
  return `$${(getEffectiveMonthlyPrice(plan, billing) / 100).toFixed(2)}`;
}

export function getPlanLimits(plan: PlanId): PlanLimits {
  return PLAN_LIMITS[plan] ?? PLAN_LIMITS.free;
}

export const ALL_INTERVALS: BillingInterval[] = [
  "monthly",
  "quarterly",
  "semiannual",
  "annual",
];
