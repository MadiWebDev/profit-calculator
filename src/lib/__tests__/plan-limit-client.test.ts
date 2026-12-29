/**
 * Wave B5 plan UX: shared 402 parsing + usage-meter maths + /api/usage.
 *
 * The meter rules under test are the ones the sidebar depends on:
 * exhausted only when limit > 0 and used >= limit, owner-only team
 * meter never exhausted/hidden, limit-0 = not included, warn one unit
 * from small caps, unlimited orders hidden when nothing warns, and
 * the orders reset date (1st of next month, UTC).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  BILLING_URL,
  buildUsageMeters,
  ordersResetAt,
  parsePlanLimit,
  planLimitFromErrorKey,
  readPlanLimit,
  visibleUsageMeters,
} from "@/lib/plan-limit-client";
import { getPlanLimits } from "@/lib/plans";

const usage = (over: Partial<Parameters<typeof buildUsageMeters>[1]> = {}) => ({
  ordersThisMonth: 0,
  stores: 0,
  adPlatforms: 0,
  teamMembers: 1,
  ...over,
});

const meter = (
  plan: Parameters<typeof getPlanLimits>[0],
  over: Parameters<typeof usage>[0],
  key: string
) => buildUsageMeters(getPlanLimits(plan), usage(over)).find((m) => m.key === key)!;

describe("parsePlanLimit", () => {
  const body = {
    error: "You've reached your plan's limit of 1 connected stores (1 used).",
    code: "PLAN_LIMIT",
    action: "stores.connect",
    limit: 1,
    used: 1,
    upgradeTo: "growth",
    plan: "free",
    planSource: "free",
    upgradeUrl: "/dashboard/settings?tab=billing",
  };

  it("parses the canonical entitlement 402", () => {
    const info = parsePlanLimit(402, body);
    expect(info).not.toBeNull();
    expect(info!.message).toContain("connected stores");
    expect(info!.upgradeTo).toBe("growth");
    expect(info!.upgradeLabel).toBe("Upgrade to Growth");
    expect(info!.upgradeUrl).toBe(BILLING_URL);
    expect(info!.limit).toBe(1);
    expect(info!.used).toBe(1);
  });

  it("null upgradeTo (no plan covers the need) keeps a generic label", () => {
    const info = parsePlanLimit(402, { ...body, upgradeTo: null });
    expect(info!.upgradeTo).toBeNull();
    expect(info!.upgradeLabel).toBe("Upgrade");
  });

  it("rejects non-plan errors and the archived-wall 402", () => {
    expect(parsePlanLimit(500, { error: "boom" })).toBeNull();
    expect(parsePlanLimit(403, { error: "forbidden", code: "FORBIDDEN" })).toBeNull();
    expect(
      parsePlanLimit(402, { error: "trial expired", code: "ACCOUNT_ARCHIVED" })
    ).toBeNull();
    expect(parsePlanLimit(402, null)).toBeNull();
    expect(parsePlanLimit(402, "nope")).toBeNull();
  });

  it("accepts a bare 402 and sanitises a hostile upgradeUrl", () => {
    const info = parsePlanLimit(402, {
      error: "limit hit",
      upgradeUrl: "https://evil.example/phish",
    });
    expect(info!.upgradeUrl).toBe(BILLING_URL);
    const protoRelative = parsePlanLimit(402, {
      error: "limit hit",
      upgradeUrl: "//evil.example/phish",
    });
    expect(protoRelative!.upgradeUrl).toBe(BILLING_URL);
  });

  it("falls back to a friendly message when the body has none", () => {
    const info = parsePlanLimit(402, { code: "PLAN_LIMIT", upgradeTo: "pro" });
    expect(info!.message).toMatch(/plan's limit/);
    expect(info!.upgradeLabel).toBe("Upgrade to Pro");
  });

  it("readPlanLimit clones the body and never throws", async () => {
    const res = new Response(JSON.stringify(body), { status: 402 });
    const info = await readPlanLimit(res);
    expect(info!.upgradeTo).toBe("growth");
    // Original body still readable by the caller's generic path.
    expect((await res.json()).code).toBe("PLAN_LIMIT");

    expect(await readPlanLimit(new Response("ok", { status: 200 }))).toBeNull();
    expect(await readPlanLimit(new Response("<html>", { status: 402 }))).toBeNull();
  });

  it("planLimitFromErrorKey only handles plan_limit redirects", () => {
    const info = planLimitFromErrorKey("plan_limit");
    expect(info!.upgradeUrl).toBe(BILLING_URL);
    expect(info!.upgradeLabel).toBe("Upgrade");
    expect(planLimitFromErrorKey("invalid_state")).toBeNull();
    expect(planLimitFromErrorKey(null)).toBeNull();
  });
});

describe("buildUsageMeters", () => {
  it("exhausted only when limit > 0 and used >= limit", () => {
    expect(meter("free", { ordersThisMonth: 49 }, "orders").exhausted).toBe(false);
    expect(meter("free", { ordersThisMonth: 50 }, "orders").exhausted).toBe(true);
    const over = meter("free", { ordersThisMonth: 73 }, "orders");
    expect(over.exhausted).toBe(true);
    expect(over.overLimit).toBe(true);
    expect(meter("free", { ordersThisMonth: 50 }, "orders").overLimit).toBe(false);
  });

  it("limit 0 is not-included, never exhausted", () => {
    const ads = meter("free", { adPlatforms: 2 }, "adPlatforms");
    expect(ads.limit).toBe(0);
    expect(ads.notIncluded).toBe(true);
    expect(ads.exhausted).toBe(false);
    expect(ads.warn).toBe(false);
  });

  it("owner-only team meter is not exhausted", () => {
    const team = meter("free", { teamMembers: 1 }, "teamMembers");
    expect(team.limit).toBe(1);
    expect(team.exhausted).toBe(false);
    expect(team.warn).toBe(false);
    expect(meter("starter", { teamMembers: 1 }, "teamMembers").exhausted).toBe(false);
  });

  it("warns at 80% and one unit from small caps, not at 0-of-1", () => {
    expect(meter("free", { ordersThisMonth: 39 }, "orders").warn).toBe(false);
    expect(meter("free", { ordersThisMonth: 40 }, "orders").warn).toBe(true);
    // 1 of 2 stores (Starter) = 50% but one connect from blocked.
    expect(meter("starter", { stores: 1 }, "stores").warn).toBe(true);
    // 4 of 5 stores (Growth) = 80% warning.
    expect(meter("growth", { stores: 4 }, "stores").warn).toBe(true);
    expect(meter("growth", { stores: 1 }, "stores").warn).toBe(false);
    expect(meter("growth", { adPlatforms: 2 }, "adPlatforms").warn).toBe(true);
    // Nothing connected yet on a 1-store plan: no warning.
    expect(meter("free", { stores: 0 }, "stores").warn).toBe(false);
    // Exhausted is not also warn.
    expect(meter("growth", { stores: 2 }, "stores").warn).toBe(false);
  });

  it("unlimited meters never warn or exhaust", () => {
    const orders = meter("pro", { ordersThisMonth: 99999 }, "orders");
    expect(orders.unlimited).toBe(true);
    expect(orders.warn).toBe(false);
    expect(orders.exhausted).toBe(false);
    expect(orders.ratio).toBe(0);
  });

  it("orders reset date is the 1st of next month (UTC)", () => {
    expect(ordersResetAt(new Date("2026-12-29T17:00:00Z")).toISOString()).toBe(
      "2027-01-01T00:00:00.000Z"
    );
    expect(ordersResetAt(new Date("2026-01-31T23:59:59Z")).toISOString()).toBe(
      "2026-02-01T00:00:00.000Z"
    );
    const orders = buildUsageMeters(
      getPlanLimits("free"),
      usage(),
      new Date("2026-12-29T00:00:00Z")
    ).find((m) => m.key === "orders")!;
    expect(orders.resetAt).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("visibleUsageMeters", () => {
  const visibleKeys = (
    plan: Parameters<typeof getPlanLimits>[0],
    over: Parameters<typeof usage>[0]
  ) =>
    visibleUsageMeters(buildUsageMeters(getPlanLimits(plan), usage(over))).map(
      (m) => m.key
    );

  it("hides owner-only team and unused limit-0 meters", () => {
    expect(visibleKeys("free", {})).toEqual(["orders"]);
    expect(visibleKeys("starter", { adPlatforms: 0 })).toEqual(["orders"]);
  });

  it("shows not-included meters still in use (downgraded account)", () => {
    expect(visibleKeys("free", { adPlatforms: 2 })).toContain("adPlatforms");
  });

  it("shows warning/exhausted non-orders meters only", () => {
    expect(visibleKeys("growth", { stores: 0, teamMembers: 1 })).toContain("teamMembers");
    expect(visibleKeys("growth", { stores: 4 })).toContain("stores");
    expect(visibleKeys("pro", { teamMembers: 3 })).toEqual([]);
  });

  it("hides unlimited orders when nothing warns, shows it when something does", () => {
    expect(visibleKeys("pro", { ordersThisMonth: 5000, teamMembers: 1 })).toEqual([]);
    // Team at cap on Pro: orders meter rides along with the warning.
    expect(visibleKeys("pro", { ordersThisMonth: 5000, teamMembers: 6 })).toEqual([
      "orders",
      "teamMembers",
    ]);
  });
});

// ─── GET /api/usage ──────────────────────────────────────────────────────────

const requireAuthMock = vi.fn();
const getEffectivePlanMock = vi.fn();
const getUsageMock = vi.fn();
vi.mock("@/lib/api-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}));
vi.mock("@/lib/entitlements", () => ({
  getEffectivePlan: (...args: unknown[]) => getEffectivePlanMock(...args),
  getUsage: (...args: unknown[]) => getUsageMock(...args),
}));

import { GET } from "@/app/api/usage/route";
import { NextResponse } from "next/server";

describe("GET /api/usage", () => {
  beforeEach(() => {
    requireAuthMock.mockReset();
    getEffectivePlanMock.mockReset();
    getUsageMock.mockReset();
    requireAuthMock.mockResolvedValue({ session: { teamId: "team1" } });
  });

  it("passes through auth failures", async () => {
    requireAuthMock.mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    );
    const res = await GET(new Request("http://localhost/api/usage"));
    expect(res.status).toBe(401);
  });

  it("uses effective.limits (trial = Growth limits, plan still labelled by source)", async () => {
    getEffectivePlanMock.mockResolvedValue({
      plan: "growth",
      source: "trial",
      limits: getPlanLimits("growth"),
      trialEndsAt: "2027-01-05T00:00:00.000Z",
      daysLeft: 6,
    });
    getUsageMock.mockResolvedValue({
      ordersThisMonth: 1000,
      stores: 2,
      adPlatforms: 0,
      teamMembers: 1,
      aiInsightsThisMonth: 0,
    });

    const res = await GET(new Request("http://localhost/api/usage"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.planSource).toBe("trial");
    expect(json.daysLeft).toBe(6);
    expect(json.limits.aiInsights).toBe(true);
    expect(json.upgradeUrl).toBe(BILLING_URL);
    const orders = json.meters.find((m: { key: string }) => m.key === "orders");
    expect(orders.limit).toBe(1000);
    expect(orders.exhausted).toBe(true);
    expect(orders.resetAt).toBeTruthy();
    const team = json.meters.find((m: { key: string }) => m.key === "teamMembers");
    expect(team.exhausted).toBe(false);
  });

  it("free plan: ad platforms not included, owner-only team not exhausted", async () => {
    getEffectivePlanMock.mockResolvedValue({
      plan: "free",
      source: "free",
      limits: getPlanLimits("free"),
    });
    getUsageMock.mockResolvedValue({
      ordersThisMonth: 60,
      stores: 1,
      adPlatforms: 1,
      teamMembers: 1,
      aiInsightsThisMonth: 0,
    });

    const res = await GET(new Request("http://localhost/api/usage"));
    const json = await res.json();
    const byKey = Object.fromEntries(
      json.meters.map((m: { key: string }) => [m.key, m])
    );
    expect(byKey.orders.overLimit).toBe(true);
    expect(byKey.stores.exhausted).toBe(true);
    expect(byKey.adPlatforms.notIncluded).toBe(true);
    expect(byKey.adPlatforms.exhausted).toBe(false);
    expect(byKey.teamMembers.exhausted).toBe(false);
  });
});
