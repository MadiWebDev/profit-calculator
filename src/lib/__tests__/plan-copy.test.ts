import { describe, it, expect } from "vitest";
import {
  planFeatureStrings,
  comparisonRows,
  planSummarySentence,
  trialSentence,
  discountLabel,
  planDisplayName,
} from "@/lib/plan-copy";
import {
  PLAN_LIMITS,
  PLAN_ORDER,
  INTERVAL_META,
  TRIAL_DAYS,
  TRIAL_PLAN,
  type PlanId,
} from "@/lib/plans";

const fmt = (n: number) => n.toLocaleString("en-US");

describe("planFeatureStrings", () => {
  it("free: honest list — real numbers, no paid features, no support claim", () => {
    const features = planFeatureStrings("free");
    expect(features).toContain("50 orders per month");
    expect(features).toContain("1 connected store");
    expect(features).toContain("CSV import");
    expect(features).toContain("No extra team members");
    const joined = features.join(" | ");
    expect(joined).not.toMatch(/ad platform/i);
    expect(joined).not.toMatch(/AI Profit Insights|PDF|Slack|API|support/i);
  });

  it("starter: 2 stores, owner-only team, no growth features", () => {
    expect(PLAN_LIMITS.starter.stores).toBe(2); // owner decision 2026-12-30
    const features = planFeatureStrings("starter");
    expect(features).toContain("100 orders per month");
    expect(features).toContain("2 connected stores");
    expect(features).toContain("1 ad platform");
    expect(features).toContain("No extra team members");
    expect(features).toContain("Email support");
    const joined = features.join(" | ");
    expect(joined).not.toMatch(/AI Profit Insights|PDF|Slack|API access/i);
  });

  it("growth: 5 stores, weekly AI, PDF, Slack, owner + 1 — but no API", () => {
    expect(PLAN_LIMITS.growth.stores).toBe(5); // owner decision 2026-12-30
    const features = planFeatureStrings("growth");
    expect(features).toContain("1,000 orders per month");
    expect(features).toContain("5 connected stores");
    expect(features).toContain("3 ad platforms");
    expect(features).toContain("1 extra team member");
    expect(features).toContain("Weekly AI Profit Insights");
    expect(features).toContain("PDF reports");
    expect(features).toContain("Slack alerts");
    expect(features).toContain("Email support");
    expect(features.join(" | ")).not.toMatch(/API access|Priority/);
  });

  it("pro: unlimited wording, real-time AI, API, priority email support", () => {
    const features = planFeatureStrings("pro");
    expect(features).toContain("Unlimited orders");
    expect(features).toContain("Unlimited connected stores");
    expect(features).toContain("Unlimited ad platforms");
    expect(features).toContain("5 extra team members");
    expect(features).toContain("Real-time AI Profit Insights");
    expect(features).toContain("Public API access");
    expect(features).toContain("Priority email support");
  });

  it("every finite limit number appears in that plan's strings (generated, not typed)", () => {
    for (const plan of PLAN_ORDER) {
      const joined = planFeatureStrings(plan).join(" | ");
      const limits = PLAN_LIMITS[plan];
      for (const limit of [limits.ordersPerMonth, limits.stores, limits.adPlatforms]) {
        if (limit > 0) expect(joined).toContain(fmt(limit));
        if (limit === -1) expect(joined).toContain("Unlimited");
      }
      const extra = limits.teamMembers - 1;
      if (extra > 0) expect(joined).toContain(`${fmt(extra)} extra team member`);
      // Boolean features appear iff the limit allows them.
      expect(joined.includes("Slack alerts")).toBe(limits.slackAlerts);
      expect(joined.includes("PDF reports")).toBe(limits.pdfReports);
      expect(joined.includes("CSV import")).toBe(limits.csvImport);
      expect(joined.includes("Public API access")).toBe(limits.apiAccess);
      expect(joined.includes("AI Profit Insights")).toBe(limits.aiInsights);
    }
  });
});

describe("comparisonRows", () => {
  it("labels are unique and every row covers exactly the paid plans", () => {
    const rows = comparisonRows();
    const labels = rows.map((r) => r.label);
    expect(new Set(labels).size).toBe(labels.length);
    for (const row of rows) {
      expect(Object.keys(row.values).sort()).toEqual(["growth", "pro", "starter"]);
      for (const value of Object.values(row.values)) {
        expect(value.length).toBeGreaterThan(0);
      }
    }
  });

  it("values are generated from PLAN_LIMITS", () => {
    const byLabel = new Map(comparisonRows().map((r) => [r.label, r.values]));
    expect(byLabel.get("Orders per month")).toEqual({
      starter: fmt(PLAN_LIMITS.starter.ordersPerMonth),
      growth: fmt(PLAN_LIMITS.growth.ordersPerMonth),
      pro: "Unlimited",
    });
    expect(byLabel.get("Connected stores")?.growth).toBe(fmt(PLAN_LIMITS.growth.stores));
    expect(byLabel.get("Ad platforms")?.pro).toBe("Unlimited");
    expect(byLabel.get("Team members")).toEqual({
      starter: "Owner only",
      growth: "Owner + 1",
      pro: "Owner + 5",
    });
    expect(byLabel.get("Slack alerts")).toEqual({
      starter: "Not included",
      growth: "Included",
      pro: "Included",
    });
    expect(byLabel.get("Public API access")?.growth).toBe("Not included");
    expect(byLabel.get("Support")).toEqual({
      starter: "Email support",
      growth: "Email support",
      pro: "Priority email support",
    });
  });
});

describe("planSummarySentence / trialSentence / discountLabel", () => {
  it("summary carries the plan's real numbers", () => {
    expect(planSummarySentence("free")).toBe(
      "Free: 50 orders per month, 1 connected store, no ad platforms, owner only."
    );
    expect(planSummarySentence("growth")).toContain("1,000 orders per month");
    expect(planSummarySentence("growth")).toContain("owner + 1 team member");
    expect(planSummarySentence("pro")).toContain("unlimited orders");
    expect(planSummarySentence("pro")).toContain("owner + 5 team members");
    for (const plan of PLAN_ORDER) {
      expect(planSummarySentence(plan).startsWith(`${planDisplayName(plan)}:`)).toBe(true);
    }
  });

  it("trial sentence uses the trial constants", () => {
    const sentence = trialSentence();
    expect(sentence).toContain(`${TRIAL_DAYS}-day free trial`);
    expect(sentence).toContain(`${planDisplayName(TRIAL_PLAN)} limits`);
    expect(sentence).toContain("no card required");
  });

  it("discount labels come from INTERVAL_META", () => {
    for (const interval of ["monthly", "quarterly", "semiannual", "annual"] as const) {
      const pct = INTERVAL_META[interval].discountPct;
      if (pct > 0) expect(discountLabel(interval)).toBe(`Save ${pct}%`);
      else expect(discountLabel(interval)).toBe("No discount");
    }
  });
});

describe("no vapor claims anywhere in generated copy", () => {
  it("no chat/Zapier/white-label/phone/dedicated/unlimited-team claims", () => {
    const allCopy = [
      ...PLAN_ORDER.flatMap((plan: PlanId) => planFeatureStrings(plan)),
      ...PLAN_ORDER.map((plan: PlanId) => planSummarySentence(plan)),
      ...comparisonRows().flatMap((r) => [r.label, ...Object.values(r.values)]),
      trialSentence(),
    ].join("\n");
    expect(allCopy).not.toMatch(/zapier/i);
    expect(allCopy).not.toMatch(/white[- ]label/i);
    expect(allCopy).not.toMatch(/live chat|priority chat|chat support/i);
    expect(allCopy).not.toMatch(/phone support|dedicated/i);
    expect(allCopy).not.toMatch(/unlimited team/i);
    // "Priority" may only ever qualify email support.
    for (const line of allCopy.split("\n")) {
      if (/priority/i.test(line)) expect(line).toMatch(/priority email support/i);
    }
  });
});
