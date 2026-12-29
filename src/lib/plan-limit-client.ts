/**
 * Client-side plan-limit (HTTP 402) handling + usage-meter maths.
 *
 * Server enforcement (src/lib/entitlements.ts) answers a blocked action
 * with 402 and a JSON body:
 *   { error, code: "PLAN_LIMIT", action, limit, used, upgradeTo,
 *     plan, planSource, upgradeUrl }
 * `upgradeTo` is need-based (smallest plan covering the need) and may
 * be null when no plan covers it. Every surface that can hit a limit
 * parses that body through here so the user always sees a persistent
 * message with an "Upgrade to X" link to billing — never a transient
 * toast, a raw error string, or a false success.
 *
 * This module is deliberately JSX-free (.ts): the shared notice is
 * built with React.createElement so server code (the usage route) can
 * import the pure meter builder from the same file without pulling a
 * client component into a route bundle. The notice itself is only
 * rendered from client components.
 */
import { createElement, type ReactElement } from "react";
import Link from "next/link";
import { PLAN_ORDER, type PlanId, type PlanLimits } from "@/lib/plans";
import { planDisplayName } from "@/lib/plan-copy";

/** Where every upgrade CTA lands: Settings → Billing & Plan. */
export const BILLING_URL = "/dashboard/settings?tab=billing";

export interface PlanLimitInfo {
  /** Human message from the server (or a friendly default). */
  message: string;
  /** Need-based upgrade target; null when no plan covers the need. */
  upgradeTo: PlanId | null;
  /** Button/link label, e.g. "Upgrade to Growth". */
  upgradeLabel: string;
  /** Billing URL (server-provided when it is a safe local path). */
  upgradeUrl: string;
  action: string | null;
  limit: number | null;
  used: number | null;
  plan: PlanId | null;
  planSource: string | null;
}

function asPlanId(value: unknown): PlanId | null {
  return typeof value === "string" && (PLAN_ORDER as string[]).includes(value)
    ? (value as PlanId)
    : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safeLocalUrl(value: unknown): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//")
    ? value
    : BILLING_URL;
}

/**
 * Parse a response body as a plan-limit error. Returns null when the
 * body is not one — callers then fall back to their generic error.
 *
 * Accepts the canonical entitlement shape (code "PLAN_LIMIT") and any
 * other 402 body except ACCOUNT_ARCHIVED (the archived wall owns that
 * state; it is not an upgrade-to-a-tier prompt).
 */
export function parsePlanLimit(status: number, body: unknown): PlanLimitInfo | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const code = typeof b.code === "string" ? b.code : null;
  if (code === "ACCOUNT_ARCHIVED") return null;
  if (code !== "PLAN_LIMIT" && status !== 402) return null;

  const upgradeTo = asPlanId(b.upgradeTo);
  const message =
    typeof b.error === "string" && b.error.trim()
      ? b.error
      : typeof b.message === "string" && b.message.trim()
        ? b.message
        : "You've reached your plan's limit for this.";

  return {
    message,
    upgradeTo,
    upgradeLabel: upgradeTo ? `Upgrade to ${planDisplayName(upgradeTo)}` : "Upgrade",
    upgradeUrl: safeLocalUrl(b.upgradeUrl),
    action: typeof b.action === "string" ? b.action : null,
    limit: asFiniteNumber(b.limit),
    used: asFiniteNumber(b.used),
    plan: asPlanId(b.plan),
    planSource: typeof b.planSource === "string" ? b.planSource : null,
  };
}

/**
 * Read a fetch Response as a plan-limit error, or null. Consumes a
 * clone so the caller can still read the body for its generic path.
 * Never throws.
 */
export async function readPlanLimit(res: Response): Promise<PlanLimitInfo | null> {
  if (res.ok) return null;
  try {
    const body = await res.clone().json();
    return parsePlanLimit(res.status, body);
  } catch {
    return null;
  }
}

/**
 * Plan-limit info for redirect-style errors that carry no body — e.g.
 * OAuth callbacks landing on /onboarding?error=plan_limit or
 * /dashboard/settings?error=plan_limit. The upgrade target is unknown
 * from a query string, so the label stays generic.
 */
export function planLimitFromErrorKey(errorKey: string | null | undefined): PlanLimitInfo | null {
  if (errorKey !== "plan_limit") return null;
  return {
    message:
      "You've reached your plan's limit for this. Upgrade, or free up room first (for example by disconnecting a store).",
    upgradeTo: null,
    upgradeLabel: "Upgrade",
    upgradeUrl: BILLING_URL,
    action: null,
    limit: null,
    used: null,
    plan: null,
    planSource: null,
  };
}

/**
 * Persistent plan-limit notice: message + "Upgrade to X" link.
 * Rendered inline (role="alert") so it stays until the user acts or
 * dismisses it — plan errors must never auto-expire like a toast.
 */
export function PlanLimitNotice({
  info,
  onDismiss,
  className,
}: {
  info: PlanLimitInfo;
  onDismiss?: () => void;
  className?: string;
}): ReactElement {
  return createElement(
    "div",
    {
      role: "alert",
      className:
        className ??
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200",
    },
    createElement("span", { className: "min-w-0 flex-1" }, info.message),
    createElement(
      Link,
      {
        href: info.upgradeUrl,
        className:
          "inline-flex shrink-0 items-center rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-amber-700",
      },
      info.upgradeLabel
    ),
    onDismiss
      ? createElement(
          "button",
          {
            type: "button",
            onClick: onDismiss,
            "aria-label": "Dismiss plan limit message",
            className: "shrink-0 opacity-70 transition-opacity hover:opacity-100",
          },
          "✕"
        )
      : null
  );
}

// ─── Usage meters ────────────────────────────────────────────────────────────

export interface UsageMeterData {
  key: "orders" | "stores" | "adPlatforms" | "teamMembers";
  label: string;
  used: number;
  /** -1 = unlimited, 0 = not included on this plan. */
  limit: number;
  ratio: number;
  warn: boolean;
  exhausted: boolean;
  /** used > limit (downgrade / backfill): new imports are paused. */
  overLimit: boolean;
  unlimited: boolean;
  notIncluded: boolean;
  /** Orders only: ISO date the monthly counter resets (1st, UTC). */
  resetAt: string | null;
}

export interface UsageCounters {
  ordersThisMonth: number;
  stores: number;
  adPlatforms: number;
  teamMembers: number;
}

/** 1st of next month, UTC — when the orders counter resets. */
export function ordersResetAt(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

function buildMeter(
  key: UsageMeterData["key"],
  label: string,
  used: number,
  limit: number,
  resetAt: string | null
): UsageMeterData {
  const unlimited = limit === -1;
  const notIncluded = limit === 0;
  // Owner-only team plans (limit <= 1) are not "exhausted" — there is
  // simply no team to add to. The meter is hidden for those plans.
  const ownerOnlyTeam = key === "teamMembers" && limit <= 1;
  const exhausted = !ownerOnlyTeam && limit > 0 && used >= limit;
  const overLimit = !ownerOnlyTeam && limit > 0 && used > limit;
  const ratio = unlimited || limit <= 0 ? 0 : Math.min(1, used / limit);
  // Warn at 80%, and for small limits also one unit from the cap
  // (1 of 2 stores is 50% but one connect from blocked). used > 0
  // keeps a 0-of-1 meter from warning before anything is connected.
  const warn =
    !exhausted &&
    !ownerOnlyTeam &&
    limit > 0 &&
    used > 0 &&
    (ratio >= 0.8 || (limit <= 10 && used >= limit - 1));
  return {
    key,
    label,
    used,
    limit,
    ratio,
    warn,
    exhausted,
    overLimit,
    unlimited,
    notIncluded,
    resetAt,
  };
}

/**
 * Build the four usage meters from effective limits + counters.
 * Shared by GET /api/usage (server) and unit tests; the sidebar
 * widget renders what the route returns.
 */
export function buildUsageMeters(
  limits: PlanLimits,
  usage: UsageCounters,
  now: Date = new Date()
): UsageMeterData[] {
  return [
    buildMeter("orders", "Orders this month", usage.ordersThisMonth, limits.ordersPerMonth, ordersResetAt(now).toISOString()),
    buildMeter("stores", "Connected stores", usage.stores, limits.stores, null),
    buildMeter("adPlatforms", "Ad platforms", usage.adPlatforms, limits.adPlatforms, null),
    buildMeter("teamMembers", "Team members", usage.teamMembers, limits.teamMembers, null),
  ];
}

/**
 * Which meters the sidebar shows:
 *  - orders always (unless unlimited and nothing anywhere warns —
 *    an "∞" meter with no warning is noise);
 *  - other meters only when warning / exhausted / over limit, or
 *    not-included-but-in-use (downgraded accounts still holding ad
 *    platforms must see why sync paused);
 *  - owner-only team meter (limit <= 1) and unused limit-0 meters
 *    are hidden.
 */
export function visibleUsageMeters(meters: UsageMeterData[]): UsageMeterData[] {
  const visible = meters.filter((m) => {
    if (m.key === "teamMembers" && m.limit <= 1) return false;
    if (m.notIncluded) return m.used > 0;
    if (m.key === "orders") return true;
    return m.warn || m.exhausted || m.overLimit;
  });
  const anyWarning = visible.some((m) => m.warn || m.exhausted || m.overLimit);
  if (!anyWarning) {
    return visible.filter((m) => !(m.key === "orders" && m.unlimited));
  }
  return visible;
}
