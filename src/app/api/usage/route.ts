import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/api-helpers";
import { getEffectivePlan, getUsage } from "@/lib/entitlements";
import { BILLING_URL, buildUsageMeters, ordersResetAt } from "@/lib/plan-limit-client";

/**
 * GET /api/usage
 *
 * Returns the team's effective plan, limits, current usage and per-limit
 * usage meters for the <UsageMeter/> sidebar widget and other client
 * surfaces that need the effective entitlement (Settings store cap,
 * Overview AI-insights gate, Team seats).
 *
 * Limits come from effective.limits — the entitlement actually in
 * force (trial = Growth limits, past-due grace = paid limits,
 * cancelled/past-grace = Free) — never re-derived from a plan name.
 */
export async function GET(req: Request) {
  const authed = await requireAuth(req, { rateLimitKey: "usage", requireSubscription: false });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  const [effective, usage] = await Promise.all([
    getEffectivePlan(session.teamId),
    getUsage(session.teamId),
  ]);

  const meters = buildUsageMeters(effective.limits, usage);

  return NextResponse.json({
    plan: effective.plan,
    planSource: effective.source,
    // Trial window (only when planSource === "trial"): lets the sidebar
    // label the trial honestly — the plan is Free, the trial only grants
    // growth-level limits.
    trialEndsAt: effective.trialEndsAt ?? null,
    daysLeft: effective.daysLeft ?? null,
    limits: effective.limits,
    usage,
    meters,
    ordersResetAt: ordersResetAt().toISOString(),
    upgradeUrl: BILLING_URL,
  });
}
