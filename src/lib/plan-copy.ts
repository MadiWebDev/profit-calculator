/**
 * Plan marketing copy, generated from PLAN_LIMITS (src/lib/plans.ts).
 *
 * Every number and feature claim here derives from the enforced
 * limits, so pricing pages, help content and upgrade prompts cannot
 * drift from what the product actually allows. If a limit changes in
 * plans.ts, this copy changes with it.
 *
 * Honesty rules:
 *  - Only features the plan actually includes are listed. No vapor:
 *    no priority/live chat, no Zapier, no white-label — none of
 *    those exist. Support is email on every paid plan; Pro support
 *    requests are tagged priority (support route, later wave), hence
 *    "Priority email support" and nothing stronger.
 *  - Team size is stated as EXTRA members beyond the owner
 *    (teamMembers limit includes the owner: free/starter 1 = owner
 *    only, growth 2 = owner + 1, pro 6 = owner + 5).
 *  - csv_manual stores are exempt from the store limit, so store
 *    copy says "connected stores", never just "stores".
 */
import {
  PLAN_LIMITS,
  INTERVAL_META,
  TRIAL_DAYS,
  TRIAL_PLAN,
  type PlanId,
} from "./plans";
import type { BillingInterval } from "./billing";

export type PaidPlanId = Exclude<PlanId, "free">;

const PLAN_NAMES: Record<PlanId, string> = {
  free: "Free",
  starter: "Starter",
  growth: "Growth",
  pro: "Pro",
};

export function planDisplayName(plan: PlanId): string {
  return PLAN_NAMES[plan];
}

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function plural(n: number, singular: string, pluralForm: string): string {
  return `${fmt(n)} ${n === 1 ? singular : pluralForm}`;
}

function ordersText(plan: PlanId): string {
  const limit = PLAN_LIMITS[plan].ordersPerMonth;
  return limit === -1
    ? "Unlimited orders"
    : `${plural(limit, "order", "orders")} per month`;
}

function storesText(plan: PlanId): string {
  const limit = PLAN_LIMITS[plan].stores;
  return limit === -1
    ? "Unlimited connected stores"
    : plural(limit, "connected store", "connected stores");
}

function adPlatformsText(plan: PlanId): string | null {
  const limit = PLAN_LIMITS[plan].adPlatforms;
  if (limit === 0) return null; // not included — omit, don't advertise a zero
  return limit === -1
    ? "Unlimited ad platforms"
    : plural(limit, "ad platform", "ad platforms");
}

function teamText(plan: PlanId): string {
  const extra = PLAN_LIMITS[plan].teamMembers - 1;
  if (extra <= 0) return "No extra team members";
  return plural(extra, "extra team member", "extra team members");
}

function aiText(plan: PlanId): string | null {
  const limits = PLAN_LIMITS[plan];
  if (!limits.aiInsights) return null;
  return limits.aiInsightsFrequency === "realtime"
    ? "Real-time AI Profit Insights"
    : "Weekly AI Profit Insights";
}

function supportText(plan: PlanId): string | null {
  if (plan === "free") return null;
  return plan === "pro" ? "Priority email support" : "Email support";
}

/**
 * Feature bullet list for a plan card, generated from PLAN_LIMITS.
 * Only included features appear (plus the explicit "No extra team
 * members" where the plan is owner-only, so team size is never
 * implied to be larger than it is).
 */
export function planFeatureStrings(plan: PlanId): string[] {
  const limits = PLAN_LIMITS[plan];
  const features: string[] = [ordersText(plan), storesText(plan)];

  const ads = adPlatformsText(plan);
  if (ads) features.push(ads);

  features.push(teamText(plan));

  const ai = aiText(plan);
  if (ai) features.push(ai);
  if (limits.pdfReports) features.push("PDF reports");
  if (limits.csvImport) features.push("CSV import");
  if (limits.slackAlerts) features.push("Slack alerts");
  if (limits.apiAccess) features.push("Public API access");

  const support = supportText(plan);
  if (support) features.push(support);

  return features;
}

export interface ComparisonRow {
  label: string;
  values: Record<PaidPlanId, string>;
}

const INCLUDED = "Included";
const NOT_INCLUDED = "Not included";

function boolRow(
  label: string,
  pick: (plan: PaidPlanId) => boolean
): ComparisonRow {
  return {
    label,
    values: {
      starter: pick("starter") ? INCLUDED : NOT_INCLUDED,
      growth: pick("growth") ? INCLUDED : NOT_INCLUDED,
      pro: pick("pro") ? INCLUDED : NOT_INCLUDED,
    },
  };
}

function limitCell(limit: number): string {
  return limit === -1 ? "Unlimited" : fmt(limit);
}

function teamCell(plan: PaidPlanId): string {
  const extra = PLAN_LIMITS[plan].teamMembers - 1;
  return extra <= 0 ? "Owner only" : `Owner + ${fmt(extra)}`;
}

function aiCell(plan: PaidPlanId): string {
  const limits = PLAN_LIMITS[plan];
  if (!limits.aiInsights) return NOT_INCLUDED;
  return limits.aiInsightsFrequency === "realtime" ? "Real-time" : "Weekly digest";
}

/**
 * Paid-plan comparison table rows, generated from PLAN_LIMITS.
 * Labels are unique (a previous hand-written table listed
 * "Team members" and "Public API" twice with different values).
 */
export function comparisonRows(): ComparisonRow[] {
  return [
    {
      label: "Orders per month",
      values: {
        starter: limitCell(PLAN_LIMITS.starter.ordersPerMonth),
        growth: limitCell(PLAN_LIMITS.growth.ordersPerMonth),
        pro: limitCell(PLAN_LIMITS.pro.ordersPerMonth),
      },
    },
    {
      label: "Connected stores",
      values: {
        starter: limitCell(PLAN_LIMITS.starter.stores),
        growth: limitCell(PLAN_LIMITS.growth.stores),
        pro: limitCell(PLAN_LIMITS.pro.stores),
      },
    },
    {
      label: "Ad platforms",
      values: {
        starter: limitCell(PLAN_LIMITS.starter.adPlatforms),
        growth: limitCell(PLAN_LIMITS.growth.adPlatforms),
        pro: limitCell(PLAN_LIMITS.pro.adPlatforms),
      },
    },
    {
      label: "Team members",
      values: {
        starter: teamCell("starter"),
        growth: teamCell("growth"),
        pro: teamCell("pro"),
      },
    },
    {
      label: "AI Profit Insights",
      values: { starter: aiCell("starter"), growth: aiCell("growth"), pro: aiCell("pro") },
    },
    boolRow("PDF reports", (p) => PLAN_LIMITS[p].pdfReports),
    boolRow("CSV import", (p) => PLAN_LIMITS[p].csvImport),
    boolRow("Slack alerts", (p) => PLAN_LIMITS[p].slackAlerts),
    boolRow("Public API access", (p) => PLAN_LIMITS[p].apiAccess),
    {
      label: "Support",
      values: {
        starter: supportText("starter") as string,
        growth: supportText("growth") as string,
        pro: supportText("pro") as string,
      },
    },
  ];
}

/** One-sentence plan summary, e.g. for upgrade prompts and help text. */
export function planSummarySentence(plan: PlanId): string {
  const limits = PLAN_LIMITS[plan];
  const ads =
    limits.adPlatforms === 0
      ? "no ad platforms"
      : (adPlatformsText(plan) as string).toLowerCase();
  const extra = limits.teamMembers - 1;
  const team = extra <= 0 ? "owner only" : `owner + ${fmt(extra)} team member${extra === 1 ? "" : "s"}`;
  return (
    `${planDisplayName(plan)}: ${ordersText(plan).toLowerCase()}, ` +
    `${storesText(plan).toLowerCase()}, ${ads}, ${team}.`
  );
}

/**
 * Trial terms sentence. "No card required" is verified: the register
 * flow collects no payment details and existing site copy has long
 * promised it; the trial is granted via team.trialEndsAt.
 */
export function trialSentence(): string {
  return `${TRIAL_DAYS}-day free trial with ${planDisplayName(TRIAL_PLAN)} limits — no card required.`;
}

/** Discount badge text for a billing interval, from INTERVAL_META. */
export function discountLabel(interval: BillingInterval): string {
  const { discountPct } = INTERVAL_META[interval];
  return discountPct > 0 ? `Save ${discountPct}%` : "No discount";
}
