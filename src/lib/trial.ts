/**
 * Trial / account-archival helpers.
 *
 * Business rules
 * ─────────────
 * • New accounts get a 7-day free trial.
 * • An account is considered "active" when it has a paid subscription with
 *   status "active" | "trialing" | "past_due" (grace period).
 * • When the trial ends AND there is no active subscription, the account is
 *   "archived" — the dashboard is fully blocked and the pricing wall is shown.
 * • past_due subscriptions retain paid access during the 7-day grace
 *   period; beyond grace the account drops to the Free plan with the
 *   distinct "past_due_ended" status (dashboard reachable, Free limits,
 *   update-payment banner) — the same Free outcome getEffectivePlan
 *   already enforced, now also true of the displayed plan.
 * • A scheduled cancellation does NOT revoke access until its date — that
 *   period was paid for. An immediate cancellation revokes paid access
 *   NOW, even if a stale future currentPeriodEnd remains on the record
 *   (access rule: src/lib/subscription-access.ts — single source).
 * • A cancelled-and-ended paid subscription lands on the Free plan:
 *   dashboard, data, settings and billing stay reachable with Free
 *   limits — it is NOT archived. Archival (full wall) is only for
 *   trial-expired accounts that never paid, and paused subscriptions.
 *
 * The canonical list of access-granting statuses lives in paddle.ts so that
 * this file and any future callers stay in sync automatically.
 */

import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import SubscriptionModel from "@/models/Subscription";
import TeamModel from "@/models/Team";
import { subscriptionAccess, PAST_DUE_GRACE_MS } from "@/lib/subscription-access";

export type AccountStatus =
  | "trialing"       // within the 7-day trial window
  | "active"         // paid subscription is active
  | "past_due"       // payment failed — inside the grace period, paid plan kept
  | "past_due_ended" // grace expired — now on Free until payment is fixed
  | "cancelled"      // cancelled: within paid period (plan kept) or ended (Free)
  | "archived";      // trial expired / paused → wall shown (settings still reachable)

export type PlanLevel = "free" | "starter" | "growth" | "pro";

export type ArchivedReason = "trial_expired" | "paused";

export interface TrialInfo {
  status: AccountStatus;
  /** Effective/display plan — Free once paid access has ended. */
  plan: PlanLevel;
  trialEndsAt: Date | null;
  daysLeft: number;        // only meaningful when status === "trialing"
  isArchived: boolean;     // shortcut: status === "archived"
  paddleCustomerId?: string;
  /** Why the account is archived (wall copy); null when not archived. */
  archivedReason?: ArchivedReason | null;
  /**
   * When the past-due grace window ends (status "past_due") or ended
   * (status "past_due_ended"); null otherwise. Banners show this date.
   */
  graceEndsAt?: Date | null;
  /**
   * Scheduled-cancellation effective date while paid access is still
   * running; null when no cancellation is scheduled.
   */
  scheduledCancelAt?: Date | null;
  /**
   * The paid plan that ended / is ending (cancelled-ended,
   * past_due_ended, paused, scheduled cancel) — for honest banner and
   * settings copy ("your Growth plan ended"). Null when not applicable.
   */
  previousPlan?: PlanLevel | null;
}

/**
 * Compute trial/account status for a team.
 * Reads from DB — call from server components / API routes only.
 */
export async function getAccountStatus(teamId: string): Promise<TrialInfo> {
  await connectDB();

  const teamOid = mongoose.Types.ObjectId.isValid(teamId)
    ? new mongoose.Types.ObjectId(teamId)
    : teamId;

  const [team, sub] = await Promise.all([
    TeamModel.findById(teamId).lean(),
    SubscriptionModel.findOne({
      $or: [{ teamId }, { teamId: teamOid }],
    })
      .sort({ updatedAt: -1 })
      .lean(),
  ]);

  const customerId = (sub?.customerId || team?.paddleCustomerId) as string | undefined;
  const now = new Date();

  // ── Paid subscription takes priority ─────────────────────────────────────
  if (sub) {
    const s = sub.status as string;
    const subPlan = (sub.plan as PlanLevel) || "free";

    const access = subscriptionAccess(sub, now);
    const scheduledCancelAt =
      access.state === "scheduled-cancel" ? access.accessEndsAt : null;
    // Grace is measured from the past_due status change (updatedAt),
    // matching subscriptionAccess. A scheduled end bounds access
    // instead — that date is when paid access actually stops.
    const graceEndsAt =
      s === "past_due"
        ? scheduledCancelAt ??
          (sub.updatedAt
            ? new Date(new Date(sub.updatedAt).getTime() + PAST_DUE_GRACE_MS)
            : null)
        : null;

    if (access.grantsPaidAccess) {
      // A legacy cancelled-with-scheduled-end row also grants until its date.
      const status: AccountStatus =
        s === "past_due" ? "past_due" : s === "cancelled" ? "cancelled" : "active";
      return {
        status,
        plan: subPlan,
        trialEndsAt: team?.trialEndsAt ?? null,
        daysLeft: 0,
        isArchived: false,
        paddleCustomerId: customerId,
        archivedReason: null,
        graceEndsAt: status === "past_due" ? graceEndsAt : null,
        scheduledCancelAt,
        previousPlan: scheduledCancelAt ? subPlan : null,
      };
    }

    if (s === "past_due" && !sub.cancelAtPeriodEnd && sub.scheduledChangeAction !== "cancel") {
      // Past due beyond the grace window, no scheduled cancel: paid
      // access has ended. The account stays reachable on Free limits
      // (not archived) with a distinct status so banners/settings can
      // say "payment failed — you're now on Free, update your card"
      // instead of still labelling the account with the paid plan.
      return {
        status: "past_due_ended",
        plan: "free",
        trialEndsAt: team?.trialEndsAt ?? null,
        daysLeft: 0,
        isArchived: false,
        paddleCustomerId: customerId,
        archivedReason: null,
        graceEndsAt,
        scheduledCancelAt: null,
        previousPlan: subPlan,
      };
    }

    if (s === "cancelled" || access.state === "ended") {
      // Cancellation effective (immediate, scheduled date passed, or a
      // past-due scheduled end that has passed): paid access stops NOW
      // — Free plan/limits/labels — but the account is not archived:
      // data, settings and billing remain reachable so the user can
      // resubscribe or manage billing.
      return {
        status: "cancelled",
        plan: "free",
        trialEndsAt: team?.trialEndsAt ?? null,
        daysLeft: 0,
        isArchived: false,
        paddleCustomerId: customerId,
        archivedReason: null,
        graceEndsAt: null,
        scheduledCancelAt: null,
        previousPlan: subPlan,
      };
    }

    // "paused" — access revoked immediately
    if (s === "paused") {
      return {
        status: "archived",
        plan: "free",
        trialEndsAt: team?.trialEndsAt ?? null,
        daysLeft: 0,
        isArchived: true,
        paddleCustomerId: customerId,
        archivedReason: "paused",
        graceEndsAt: null,
        scheduledCancelAt: null,
        previousPlan: subPlan,
      };
    }
  }

  // ── Paid team plan takes priority if no sub or sub lookup is desynced ──────
  const teamPlan = (team?.plan as PlanLevel) || "free";
  if (teamPlan !== "free") {
    return {
      status: "active",
      plan: teamPlan,
      trialEndsAt: team?.trialEndsAt ?? null,
      daysLeft: 0,
      isArchived: false,
      paddleCustomerId: customerId,
      archivedReason: null,
      graceEndsAt: null,
      scheduledCancelAt: null,
      previousPlan: null,
    };
  }

  // ── No active subscription or paid plan — check trial ─────────────────────
  const trialEndsAt = team?.trialEndsAt ? new Date(team.trialEndsAt) : null;

  if (trialEndsAt && trialEndsAt > now) {
    const msLeft   = trialEndsAt.getTime() - now.getTime();
    const daysLeft = Math.ceil(msLeft / (1000 * 60 * 60 * 24));
    return {
      status: "trialing",
      plan: "free",
      trialEndsAt,
      daysLeft,
      isArchived: false,
      paddleCustomerId: customerId,
      archivedReason: null,
      graceEndsAt: null,
      scheduledCancelAt: null,
      previousPlan: null,
    };
  }

  // Trial has expired and no paid subscription → archived
  return {
    status: "archived",
    plan: "free",
    trialEndsAt,
    daysLeft: 0,
    isArchived: true,
    paddleCustomerId: customerId,
    archivedReason: "trial_expired",
    graceEndsAt: null,
    scheduledCancelAt: null,
    previousPlan: null,
  };
}

/**
 * Lightweight check — returns true when the account should be blocked.
 * Use in dashboard layout to decide whether to render the paywall.
 */
export function isAccountArchived(info: TrialInfo): boolean {
  return info.isArchived;
}
