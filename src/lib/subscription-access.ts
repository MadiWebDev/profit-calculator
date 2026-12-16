/**
 * Single source of truth for "does this subscription still grant paid
 * plan access, and until when?"
 *
 * Rules (user rule 2026-12-16: "when the subscription is cancelled then
 * all the plan access will not access it"):
 *   - Scheduled cancellation (cancelAtPeriodEnd / scheduledChange cancel)
 *     with the end date in the future → paid access until that date.
 *     That period was paid for.
 *   - Cancelled with NO scheduled end (immediate cancel, or the
 *     scheduled date has passed) → NO paid access, regardless of any
 *     stale future currentPeriodEnd left on the record. An immediate
 *     cancel used to leave currentPeriodEnd = the old period end
 *     (e.g. 2027-01-15), and plan resolution kept granting the paid
 *     plan until then — the leak this module closes.
 *   - Active/trialing → paid access (a scheduled cancel whose date has
 *     already passed means the maturity webhook was missed → ended).
 *   - Past due → 7-day grace from the status change, but a scheduled
 *     cancellation bounds it: grace never cuts access before the
 *     scheduled end, and never extends beyond it.
 *   - Paused / unknown → no paid access.
 */

export interface SubscriptionAccessInput {
  status?: string | null;
  cancelAtPeriodEnd?: boolean | null;
  scheduledChangeAction?: string | null;
  scheduledChangeAt?: Date | string | null;
  currentPeriodEnd?: Date | string | null;
  updatedAt?: Date | string | null;
}

export type SubscriptionAccessState =
  | "active"            // paid access, no cancellation scheduled
  | "scheduled-cancel"  // paid access until accessEndsAt, then ends
  | "past-due-grace"    // paid access during the past-due grace window
  | "ended"             // cancellation effective — no paid access
  | "paused"            // no paid access
  | "unknown";          // no paid access

export interface SubscriptionAccess {
  state: SubscriptionAccessState;
  grantsPaidAccess: boolean;
  /** When paid access ends (scheduled cancel), else null. */
  accessEndsAt: Date | null;
}

export const PAST_DUE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function subscriptionAccess(
  sub: SubscriptionAccessInput,
  now: Date = new Date()
): SubscriptionAccess {
  const status = sub.status ?? "";
  const scheduled =
    sub.cancelAtPeriodEnd === true || sub.scheduledChangeAction === "cancel";
  const scheduledEnd = toDate(sub.scheduledChangeAt) ?? toDate(sub.currentPeriodEnd);
  const scheduledInFuture = scheduled && scheduledEnd !== null && scheduledEnd > now;

  if (status === "cancelled" || status === "canceled") {
    // Legacy scheduled representation: cancelled flag set early but the
    // paid period is still running → access until the scheduled end.
    if (scheduledInFuture) {
      return { state: "scheduled-cancel", grantsPaidAccess: true, accessEndsAt: scheduledEnd };
    }
    // Immediate cancel (or scheduled date passed): ended NOW, even if a
    // stale future currentPeriodEnd remains on the record.
    return { state: "ended", grantsPaidAccess: false, accessEndsAt: null };
  }

  if (status === "active" || status === "trialing") {
    if (scheduled) {
      if (scheduledInFuture) {
        return { state: "scheduled-cancel", grantsPaidAccess: true, accessEndsAt: scheduledEnd };
      }
      if (scheduledEnd !== null && scheduledEnd <= now) {
        // Scheduled end passed but status never flipped (missed webhook).
        return { state: "ended", grantsPaidAccess: false, accessEndsAt: null };
      }
    }
    return { state: "active", grantsPaidAccess: true, accessEndsAt: null };
  }

  if (status === "past_due") {
    if (scheduled) {
      // The scheduled end bounds access both ways.
      return scheduledInFuture
        ? { state: "scheduled-cancel", grantsPaidAccess: true, accessEndsAt: scheduledEnd }
        : { state: "ended", grantsPaidAccess: false, accessEndsAt: null };
    }
    const changedAt = toDate(sub.updatedAt) ?? now;
    if (now.getTime() - changedAt.getTime() <= PAST_DUE_GRACE_MS) {
      return { state: "past-due-grace", grantsPaidAccess: true, accessEndsAt: null };
    }
    return { state: "ended", grantsPaidAccess: false, accessEndsAt: null };
  }

  if (status === "paused") {
    return { state: "paused", grantsPaidAccess: false, accessEndsAt: null };
  }

  return { state: "unknown", grantsPaidAccess: false, accessEndsAt: null };
}
