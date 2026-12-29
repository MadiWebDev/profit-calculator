/**
 * Plan entitlements — the single enforcement point for plan limits.
 *
 * getEffectivePlan(teamId):
 *   - subscription active/trialing            → subscription plan
 *   - past_due within 7-day grace             → subscription plan (grace)
 *   - past_due beyond grace / paused          → free
 *   - scheduled cancel, end date in future    → subscription plan (until that date)
 *   - cancelled (immediate, or scheduled date passed) → free NOW,
 *     even if a stale future currentPeriodEnd remains on the record
 *   (access rule: src/lib/subscription-access.ts — single source)
 *   - no subscription + trial active          → TRIAL_PLAN limits (trial = full product)
 *   - no subscription + trial expired         → free
 *
 * getUsage(teamId): current-month orders, stores, ad platforms, team
 *   members, AI insights used this month. Units (decided Wave A):
 *   - orders: non-cancelled orders whose orderDate falls in the
 *     current calendar month. Month boundaries are UTC (team-timezone
 *     months are future work). An order counts against the cap of its
 *     OWN orderDate month — see src/lib/order-cap.ts for the import /
 *     sync rule that makes backfill fair and non-bypassable.
 *   - stores: active connected stores EXCLUDING platform
 *     "csv_manual" — manual/CSV stores are exempt from the store
 *     limit and never counted.
 *   - adPlatforms: DISTINCT platforms among active ad accounts
 *     (two Meta accounts = 1 platform).
 *   - teamMembers: active members + pending invites that have not
 *     expired (a pending invite with no expiry still counts).
 *
 * assertCan(teamId, action, { count }): throws EntitlementError
 *   { code: "PLAN_LIMIT", limit, used, upgradeTo, planSource }
 *   → map to HTTP 402. upgradeTo is need-based: the smallest plan
 *   whose limit covers used+count (boolean gates: first plan where
 *   the feature is on).
 *
 * Downgrade allowance (getStoreSyncAllowance / getAdSyncAllowance):
 *   the first N stores (oldest first, csv_manual always allowed) /
 *   first N ad platforms (by earliest active account) keep syncing;
 *   the excess is paused-by-plan. Data is never deleted or hidden.
 *
 * Limit of -1 means unlimited.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import TeamModel from "@/models/Team";
import SubscriptionModel from "@/models/Subscription";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import AdAccountModel from "@/models/AdAccount";
import {
  getPlanLimits,
  PLAN_ORDER,
  TRIAL_PLAN,
  type PlanId,
  type PlanLimits,
} from "@/lib/plans";
import { logger } from "@/lib/logger";
import { subscriptionAccess } from "@/lib/subscription-access";

export type EntitlementAction =
  | "orders.import"      // importing/syncing orders (monthly cap)
  | "stores.connect"     // connecting a new store
  | "adplatforms.connect"// connecting a new ad platform
  | "team.invite"        // inviting a team member
  | "ai.insights"        // generating AI insights
  | "api.access"         // using the public API v1
  | "pdf.reports"        // generating PDF reports
  | "csv.import"         // importing orders via CSV
  | "alerts.slack";      // Slack alert channel

export type PlanSource = "subscription" | "trial" | "grace" | "free";

export interface EntitlementErrorDetails {
  code: "PLAN_LIMIT";
  action: EntitlementAction;
  limit: number;
  used: number;
  upgradeTo: PlanId | null;
  message: string;
  /** Effective plan at the time of the check (e.g. "starter"). */
  plan?: PlanId;
  /**
   * Where the effective plan came from. "trial" means the team is on
   * TRIAL_PLAN limits only for the trial window — UI copy should say
   * "your trial" rather than naming a paid plan the team doesn't have.
   */
  planSource?: PlanSource;
}

export class EntitlementError extends Error {
  details: EntitlementErrorDetails;
  constructor(details: EntitlementErrorDetails) {
    super(details.message);
    this.name = "EntitlementError";
    this.details = details;
  }
}

export interface EffectivePlan {
  plan: PlanId;
  source: PlanSource;
  limits: PlanLimits;
  /**
   * Trial window (only when source === "trial"): the team's trial end
   * date and whole days left. Display code uses these to label the
   * trial honestly — the account's plan is Free, the trial only grants
   * growth-level limits (see the trial branch below).
   */
  trialEndsAt?: string | null;
  daysLeft?: number;
}

/**
 * UTC calendar-month window containing `date`:
 * [start, end) plus a stable "YYYY-MM" key. Order-cap accounting is
 * keyed by this window (see header). Team-timezone months are future
 * work; UTC keeps the rule identical for every writer.
 */
export function monthWindow(date: Date = new Date()): {
  start: Date;
  end: Date;
  key: string;
} {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  const key = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
  return { start, end, key };
}

/**
 * Resolve the team's effective plan, honouring subscription lifecycle states.
 * A malformed teamId resolves to Free (no such team → no paid limits)
 * instead of throwing a Mongoose CastError.
 */
export async function getEffectivePlan(teamId: string): Promise<EffectivePlan> {
  const free: EffectivePlan = { plan: "free", source: "free", limits: getPlanLimits("free") };
  if (!mongoose.Types.ObjectId.isValid(teamId)) return free;

  await connectDB();
  const teamOid = new mongoose.Types.ObjectId(teamId);

  const [team, sub] = await Promise.all([
    TeamModel.findById(teamOid).select("plan trialEndsAt").lean(),
    SubscriptionModel.findOne({
      $or: [{ teamId }, { teamId: teamOid }],
    }).sort({ updatedAt: -1 }).lean(),
  ]);

  const now = new Date();

  if (sub) {
    const plan = (sub.plan ?? "free") as PlanId;
    const access = subscriptionAccess(sub, now);
    if (access.grantsPaidAccess) {
      return {
        plan,
        source: access.state === "past-due-grace" ? "grace" : "subscription",
        limits: getPlanLimits(plan),
      };
    }
    if (sub.status === "past_due") {
      logger.info("entitlements: past_due grace expired", { teamId });
    }
    // Cancelled/ended/paused → Free. Deliberately NO fallthrough to
    // team.plan or the trial: a cancelled paid plan must not resurrect
    // paid limits from a stale team plan or a leftover trial window.
    return free;
  }

  // Check if team has a direct paid plan
  const teamPlan = (team?.plan ?? "free") as PlanId;
  if (teamPlan !== "free") {
    return { plan: teamPlan, source: "subscription", limits: getPlanLimits(teamPlan) };
  }

  // No subscription — check the free trial (TRIAL_DAYS at TRIAL_PLAN limits)
  const trialEndsAt = team?.trialEndsAt ? new Date(team.trialEndsAt) : null;
  if (trialEndsAt && trialEndsAt > now) {
    // Assumption: trial users get the full product (growth-level limits)
    // so they can evaluate every feature before paying.
    //
    // The LIMITS are growth-level, but the account's PLAN is still Free —
    // every other plan source (getAccountStatus, Settings) reports "free"
    // for a trialing account. The trial end date and days left ride along
    // so display code (UsageMeter, /api/usage) can label the trial
    // honestly instead of calling it a "Growth plan".
    const daysLeft = Math.ceil((trialEndsAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
    return {
      plan: TRIAL_PLAN,
      source: "trial",
      limits: getPlanLimits(TRIAL_PLAN),
      trialEndsAt: trialEndsAt.toISOString(),
      daysLeft,
    };
  }

  return free;
}

export interface TeamUsage {
  ordersThisMonth: number;
  stores: number;
  adPlatforms: number;
  teamMembers: number;
  aiInsightsThisMonth: number;
}

const ZERO_USAGE: TeamUsage = {
  ordersThisMonth: 0,
  stores: 0,
  adPlatforms: 0,
  teamMembers: 0,
  aiInsightsThisMonth: 0,
};

/** Current usage counters for a team (units documented in the header). */
export async function getUsage(teamId: string): Promise<TeamUsage> {
  // Guard like getEffectivePlan: a malformed id has no usage, and
  // `new ObjectId(teamId)` would throw instead of answering.
  if (!mongoose.Types.ObjectId.isValid(teamId)) return { ...ZERO_USAGE };

  await connectDB();
  const teamOid = new mongoose.Types.ObjectId(teamId);
  const { start: monthStart, end: nextMonthStart } = monthWindow();
  const now = new Date();

  const [ordersThisMonth, stores, adPlatformList, team] = await Promise.all([
    OrderModel.countDocuments({
      teamId: teamOid,
      orderDate: { $gte: monthStart, $lt: nextMonthStart },
      status: { $ne: "cancelled" },
    }),
    // csv_manual stores are exempt from the store limit — not counted.
    StoreModel.countDocuments({
      teamId: teamOid,
      isActive: true,
      platform: { $ne: "csv_manual" },
    }),
    // Ad limit unit = distinct platforms among active ad accounts.
    AdAccountModel.distinct("platform", { teamId: teamOid, isActive: true }),
    TeamModel.findById(teamOid).select("members").lean(),
  ]);

  const members = team?.members ?? [];
  const teamMembers = members.filter(
    (m: { status?: string; inviteExpires?: Date | string | null }) =>
      m.status === "active" ||
      // Pending invites reserve a seat until they expire; an invite
      // with no recorded expiry never lapses, so it still counts.
      (m.status === "pending" &&
        (!m.inviteExpires || new Date(m.inviteExpires) > now))
  ).length;

  // AI insights usage is tracked in the Insight collection (Phase 9); 0 until then
  let aiInsightsThisMonth = 0;
  try {
    const { default: InsightModel } = await import("@/models/Insight");
    aiInsightsThisMonth = await InsightModel.countDocuments({
      teamId: teamOid,
      createdAt: { $gte: monthStart, $lt: nextMonthStart },
    });
  } catch {
    aiInsightsThisMonth = 0; // model not yet created — Phase 9
  }

  return {
    ordersThisMonth,
    stores,
    adPlatforms: adPlatformList.length,
    teamMembers,
    aiInsightsThisMonth,
  };
}

const ACTION_LIMIT_KEY: Record<EntitlementAction, keyof PlanLimits> = {
  "orders.import": "ordersPerMonth",
  "stores.connect": "stores",
  "adplatforms.connect": "adPlatforms",
  "team.invite": "teamMembers",
  "ai.insights": "aiInsights",
  "api.access": "apiAccess",
  "pdf.reports": "pdfReports",
  "csv.import": "csvImport",
  "alerts.slack": "slackAlerts",
};

const ACTION_LABEL: Record<EntitlementAction, string> = {
  "orders.import": "monthly orders",
  "stores.connect": "connected stores",
  "adplatforms.connect": "ad platforms",
  "team.invite": "team members",
  "ai.insights": "AI insights",
  "api.access": "API access",
  "pdf.reports": "PDF reports",
  "csv.import": "CSV import",
  "alerts.slack": "Slack alerts",
};

/**
 * Need-based upgrade suggestion: the smallest plan that satisfies the
 * need. Numeric limits: first plan whose limit is >= `needed` (or
 * unlimited -1). Boolean features: first plan where the feature is on
 * (`needed` ignored). Returns null when no plan satisfies the need
 * (e.g. needing 7 team members — Pro caps at 6).
 */
export function suggestUpgrade(key: keyof PlanLimits, needed: number): PlanId | null {
  for (const plan of PLAN_ORDER) {
    const v = getPlanLimits(plan)[key];
    if (typeof v === "boolean") {
      if (v) return plan;
    } else if (typeof v === "number" && (v === -1 || v >= needed)) {
      return plan;
    }
    // aiInsightsFrequency (string) is not an entitlement gate — skip.
  }
  return null;
}

/**
 * Assert that a team may perform `action`.
 * @param count how many units the action would add (default 1)
 * @throws EntitlementError when the plan limit is reached
 */
export async function assertCan(
  teamId: string,
  action: EntitlementAction,
  opts: { count?: number } = {}
): Promise<EffectivePlan> {
  const count = opts.count ?? 1;
  const effective = await getEffectivePlan(teamId);
  const key = ACTION_LIMIT_KEY[action];
  const rawLimit = effective.limits[key];

  // Boolean gates (aiInsights, apiAccess, csvImport, pdfReports, slackAlerts)
  if (typeof rawLimit === "boolean") {
    if (!rawLimit) {
      throw new EntitlementError({
        code: "PLAN_LIMIT",
        action,
        limit: 0,
        used: 1,
        upgradeTo: suggestUpgrade(key, 1),
        message: `${ACTION_LABEL[action]} not available on your plan.`,
        plan: effective.plan,
        planSource: effective.source,
      });
    }
    return effective;
  }

  const limit = rawLimit as number;
  if (limit === -1) return effective; // unlimited

  const usage = await getUsage(teamId);
  const used =
    action === "orders.import" ? usage.ordersThisMonth
    : action === "stores.connect" ? usage.stores
    : action === "adplatforms.connect" ? usage.adPlatforms
    : action === "team.invite" ? usage.teamMembers
    : action === "ai.insights" ? usage.aiInsightsThisMonth
    : 0;

  if (used + count > limit) {
    // A limit of 1 total member means owner-only: there is no team to
    // add to, so say so plainly instead of "limit of 1 team members".
    const message =
      action === "team.invite" && limit <= 1
        ? "Team invites are not available on your plan."
        : `You've reached your plan's limit of ${limit} ${ACTION_LABEL[action]} (${used} used).`;
    throw new EntitlementError({
      code: "PLAN_LIMIT",
      action,
      limit,
      used,
      // Need-based: smallest plan covering what this action requires,
      // which for bulk/over-limit use may skip a tier.
      upgradeTo: suggestUpgrade(key, used + count),
      message,
      plan: effective.plan,
      planSource: effective.source,
    });
  }
  return effective;
}

/** Convert an EntitlementError to a 402 JSON response shape. */
export function entitlementResponse(err: EntitlementError) {
  const d = err.details;
  return {
    status: 402 as const,
    body: {
      error: d.message,
      code: d.code,
      action: d.action,
      limit: d.limit,
      used: d.used,
      upgradeTo: d.upgradeTo,
      plan: d.plan ?? null,
      planSource: d.planSource ?? null,
      upgradeUrl: "/dashboard/settings?tab=billing",
    },
  };
}

/** True when `used` is at or above `pct` of `limit` (for usage meters). */
export function usageRatio(used: number, limit: number): number {
  if (limit === -1) return 0;
  if (limit <= 0) return used > 0 ? 1 : 0;
  return Math.min(1, used / limit);
}

// ─── Downgrade allowance ────────────────────────────────────────────────────
// When a team ends up with more stores / ad platforms than its plan
// allows (downgrade, trial end, grace expiry), the first N keep
// syncing and the excess is paused-by-plan. Nothing is deleted or
// hidden; upgrading (or disconnecting an earlier store) un-pauses.

export interface StoreSyncAllowance {
  /** Plan store limit (-1 = unlimited). */
  limit: number;
  /** Active store ids allowed to sync (csv_manual always included). */
  allowedStoreIds: Set<string>;
  /** Active store ids paused by plan (beyond the allowance). */
  pausedStoreIds: Set<string>;
}

/**
 * Which of the team's active stores may sync under its plan.
 * Non-csv_manual stores are ranked oldest-first (createdAt, then _id
 * for a stable tiebreak); the first `limit` are allowed, the rest
 * paused. csv_manual stores are exempt and always allowed. Inactive
 * stores appear in neither set.
 */
export async function getStoreSyncAllowance(
  teamId: string
): Promise<StoreSyncAllowance> {
  const effective = await getEffectivePlan(teamId);
  const limit = effective.limits.stores;
  const allowedStoreIds = new Set<string>();
  const pausedStoreIds = new Set<string>();
  if (!mongoose.Types.ObjectId.isValid(teamId)) {
    return { limit, allowedStoreIds, pausedStoreIds };
  }

  await connectDB();
  const stores = await StoreModel.find({
    teamId: new mongoose.Types.ObjectId(teamId),
    isActive: true,
  })
    .select("_id platform createdAt")
    .sort({ createdAt: 1, _id: 1 })
    .lean();

  let ranked = 0;
  for (const store of stores) {
    const id = String(store._id);
    if (store.platform === "csv_manual" || limit === -1 || ranked < limit) {
      allowedStoreIds.add(id);
    } else {
      pausedStoreIds.add(id);
    }
    if (store.platform !== "csv_manual") ranked += 1;
  }
  return { limit, allowedStoreIds, pausedStoreIds };
}

/**
 * True when this store's sync is paused by the team's plan allowance.
 * csv_manual, inactive and unknown stores are never paused-by-plan.
 * Prefer getStoreSyncAllowance when checking more than one store.
 */
export async function isStorePausedByPlan(
  teamId: string,
  storeId: string
): Promise<boolean> {
  const { pausedStoreIds } = await getStoreSyncAllowance(teamId);
  return pausedStoreIds.has(storeId);
}

export interface AdSyncAllowance {
  /** Plan ad-platform limit (-1 = unlimited). */
  limit: number;
  /** Distinct platforms allowed to sync. */
  allowedPlatforms: Set<string>;
  /** Distinct platforms paused by plan (beyond the allowance). */
  pausedPlatforms: Set<string>;
}

/**
 * Which ad platforms may sync under the team's plan. Platforms are
 * ranked by their earliest active ad account (createdAt, then
 * platform name for a stable tiebreak); the first `limit` distinct
 * platforms are allowed, the rest paused.
 */
export async function getAdSyncAllowance(
  teamId: string
): Promise<AdSyncAllowance> {
  const effective = await getEffectivePlan(teamId);
  const limit = effective.limits.adPlatforms;
  const allowedPlatforms = new Set<string>();
  const pausedPlatforms = new Set<string>();
  if (!mongoose.Types.ObjectId.isValid(teamId)) {
    return { limit, allowedPlatforms, pausedPlatforms };
  }

  await connectDB();
  const accounts = await AdAccountModel.find({
    teamId: new mongoose.Types.ObjectId(teamId),
    isActive: true,
  })
    .select("platform createdAt")
    .sort({ createdAt: 1, platform: 1 })
    .lean();

  const rankedPlatforms: string[] = [];
  for (const account of accounts) {
    if (!rankedPlatforms.includes(account.platform)) {
      rankedPlatforms.push(account.platform);
    }
  }
  rankedPlatforms.forEach((platform, i) => {
    if (limit === -1 || i < limit) allowedPlatforms.add(platform);
    else pausedPlatforms.add(platform);
  });
  return { limit, allowedPlatforms, pausedPlatforms };
}

import { NextResponse } from "next/server";

/**
 * Route-level entitlement check. Returns a 402 NextResponse when the plan
 * limit is hit, or null when the action is allowed. Also returns the
 * effective plan so routes can use limits (e.g. orderCap for syncs).
 */
export async function checkEntitlement(
  teamId: string,
  action: EntitlementAction,
  opts: { count?: number } = {}
): Promise<{ response: NextResponse } | { effective: EffectivePlan }> {
  try {
    const effective = await assertCan(teamId, action, opts);
    return { effective };
  } catch (e) {
    if (e instanceof EntitlementError) {
      const r = entitlementResponse(e);
      return { response: NextResponse.json(r.body, { status: r.status }) };
    }
    throw e;
  }
}
