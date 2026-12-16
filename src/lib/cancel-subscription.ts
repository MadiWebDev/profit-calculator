/**
 * Cancel-subscription decision flow — extracted from the route for
 * testability (no DB, no Next.js; Paddle access is injected).
 *
 * Why this exists: the old route blindly called
 * POST /subscriptions/{externalId}/cancel and collapsed every failure to
 * 500 "Failed to cancel subscription". In production that fired for
 * accounts whose stored externalId was not a Paddle subscription id at all
 * (the checkout-sync fallback once stored the transaction id), for
 * subscriptions already canceled/scheduled at Paddle, and for any
 * environment mismatch — with no way for the user (or support) to tell
 * which, and no self-healing.
 *
 * Rules:
 * - Known states (already scheduled, already canceled, no Paddle
 *   subscription behind the record) are successes with a clear message,
 *   never a 500. Repeat clicks are idempotent.
 * - A wrong/missing externalId is repaired from Paddle by customer lookup
 *   before giving up; a real paid subscription is always canceled at
 *   Paddle first — local state is only ended without Paddle when Paddle
 *   itself confirms there is nothing to cancel (or there is no customer
 *   to look up), so we never stop local access while charges continue.
 * - Paddle auth/config failures are a specific 502, and local state is
 *   left untouched.
 *
 * Timing: effectiveFrom "next_billing_period" (default) keeps access
 * until period end; "immediately" ends access now (Paddle gives no
 * refund/credit for unused time) and downgrades to Free at once. An
 * already-scheduled cancellation can be converted to immediate: if
 * Paddle locks the subscription for the pending change, the scheduled
 * change is cleared (PATCH scheduled_change: null) and the immediate
 * cancel is retried once.
 */

export type CancelEffectiveFrom = "next_billing_period" | "immediately";

/** Parse the optional cancel request body. No body = period-end cancel. */
export function parseCancelEffectiveFrom(
  body: unknown
): { ok: true; effectiveFrom: CancelEffectiveFrom } | { ok: false; error: string } {
  if (body === null || body === undefined) return { ok: true, effectiveFrom: "next_billing_period" };
  if (typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be a JSON object like {"effectiveFrom":"immediately"}.' };
  }
  const value = (body as Record<string, unknown>).effectiveFrom;
  if (value === undefined) return { ok: true, effectiveFrom: "next_billing_period" };
  if (value === "immediately" || value === "next_billing_period") {
    return { ok: true, effectiveFrom: value };
  }
  return {
    ok: false,
    error: 'effectiveFrom must be "immediately" or "next_billing_period".',
  };
}
import { PaddleApiError, isPaddleSubscriptionId } from "@/lib/billing";

export interface CancelSubRecord {
  externalId?: string | null;
  customerId?: string | null;
  status?: string | null;
  cancelAtPeriodEnd?: boolean;
  scheduledChangeAction?: string | null;
  scheduledChangeAt?: Date | string | null;
  currentPeriodEnd?: Date | string | null;
}

export interface PaddleSubShape {
  id: string;
  status?: string;
  scheduled_change?: { action?: string; effective_at?: string } | null;
  current_billing_period?: { starts_at?: string; ends_at?: string } | null;
  next_billed_at?: string | null;
}

export interface CancelDeps {
  getSubscription: (id: string) => Promise<{ data: PaddleSubShape }>;
  cancelSubscription: (
    id: string,
    effectiveFrom: "next_billing_period" | "immediately"
  ) => Promise<{ data: PaddleSubShape }>;
  listCustomerSubscriptions: (customerId: string) => Promise<PaddleSubShape[]>;
  clearScheduledChange: (id: string) => Promise<{ data: PaddleSubShape }>;
}

export interface CancelOutcome {
  httpStatus: number;
  body: Record<string, unknown>;
  /** Fields to persist on the local Subscription record. */
  patch: Record<string, unknown>;
  /** Downgrade Team + Users to the free plan (subscription has ended). */
  downgradeToFree: boolean;
  /** Write the subscription.cancelled audit entry. */
  audit: boolean;
  /** Paddle error that produced this outcome, for server-side logging. */
  paddleError?: { status: number; code: string };
}

const CANCELED_CODES = new Set([
  "subscription_is_canceled_action_invalid",
  "subscription_update_when_canceled",
  "subscription_is_inactive_action_invalid",
]);

function iso(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function alreadyScheduled(sub: CancelSubRecord, effectiveAt?: string): CancelOutcome {
  const endsAt = effectiveAt ?? iso(sub.scheduledChangeAt) ?? iso(sub.currentPeriodEnd);
  return {
    httpStatus: 200,
    body: {
      success: true,
      alreadyScheduled: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: endsAt,
      message: endsAt
        ? `Your subscription is already scheduled to cancel on ${new Date(endsAt).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}. You keep access until then.`
        : "Your subscription is already scheduled to cancel at the end of the current period.",
    },
    patch: {
      cancelAtPeriodEnd: true,
      scheduledChangeAction: "cancel",
      ...(endsAt ? { scheduledChangeAt: new Date(endsAt), currentPeriodEnd: new Date(endsAt) } : {}),
    },
    downgradeToFree: false,
    audit: false,
  };
}

function alreadyCanceled(patch: Record<string, unknown> = {}): CancelOutcome {
  const endedAt = new Date();
  return {
    httpStatus: 200,
    body: {
      success: true,
      alreadyCanceled: true,
      status: "cancelled",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: endedAt.toISOString(),
      message: "Your subscription is already canceled. No further charges will be made.",
    },
    patch: {
      // Caller patch first (id repair etc.): the ended state must win
      // over a recovered record's pre-cancel status ("active") — and
      // over any recovered future billing-period end: an ended
      // subscription's period ends now, so the record itself never
      // claims paid access into the future.
      ...patch,
      status: "cancelled",
      cancelledAt: endedAt,
      currentPeriodEnd: endedAt,
      cancelAtPeriodEnd: false,
      scheduledChangeAction: null,
      scheduledChangeAt: null,
    },
    downgradeToFree: true,
    audit: false,
  };
}

function cancelledImmediately(patch: Record<string, unknown> = {}): CancelOutcome {
  const outcome = alreadyCanceled(patch);
  delete outcome.body.alreadyCanceled;
  outcome.body.message =
    "Subscription cancelled immediately. Your access has ended and no further charges will be made.";
  outcome.audit = true;
  return outcome;
}

function scheduled(
  paddleSub: PaddleSubShape | undefined,
  patch: Record<string, unknown> = {}
): CancelOutcome {
  const effectiveAt =
    paddleSub?.scheduled_change?.effective_at ??
    paddleSub?.current_billing_period?.ends_at ??
    undefined;
  return {
    httpStatus: 200,
    body: {
      success: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: effectiveAt,
      message: effectiveAt
        ? `Subscription cancelled. You keep access until ${new Date(effectiveAt).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}.`
        : "Subscription cancelled. Access continues until the end of your billing period.",
    },
    patch: {
      cancelAtPeriodEnd: true,
      scheduledChangeAction: "cancel",
      ...(effectiveAt
        ? { scheduledChangeAt: new Date(effectiveAt), currentPeriodEnd: new Date(effectiveAt) }
        : {}),
      ...patch,
    },
    downgradeToFree: false,
    audit: true,
  };
}

function localOnlyCanceled(effectiveFrom: CancelEffectiveFrom = "next_billing_period"): CancelOutcome {
  const endedAt = new Date();
  return {
    httpStatus: 200,
    body: {
      success: true,
      localOnly: true,
      status: "cancelled",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: endedAt.toISOString(),
      message:
        effectiveFrom === "immediately"
          ? "No active paid subscription was found for this account, so there is nothing to cancel at Paddle and no charges will be made. Your plan has ended now and has been set to Free."
          : "No active paid subscription was found for this account, so there is nothing to cancel at Paddle and no charges will be made. Your plan has been set to Free.",
    },
    patch: {
      status: "cancelled",
      cancelledAt: endedAt,
      currentPeriodEnd: endedAt,
      cancelAtPeriodEnd: false,
      scheduledChangeAction: null,
      scheduledChangeAt: null,
    },
    downgradeToFree: true,
    audit: true,
  };
}

function paddleFailure(err: PaddleApiError, messageOverride?: string): CancelOutcome {
  const configProblem =
    err.code === "paddle_not_configured" || err.status === 401 || err.status === 403;
  return {
    httpStatus: 502,
    body: {
      error: messageOverride ?? (configProblem
        ? "Billing is not configured correctly on our side, so we could not reach Paddle to cancel. Your subscription has not been changed — please contact support."
        : err.code === "subscription_locked_renewal" ||
            err.code === "subscription_locked_processing"
          ? "Your subscription is being renewed right now and cannot be changed for a few minutes. Please try again shortly."
          : "Paddle could not process the cancellation right now. Your subscription has not been changed — please try again, or cancel from the Billing Portal."),
      code: err.code,
    },
    patch: {},
    downgradeToFree: false,
    audit: false,
    paddleError: { status: err.status, code: err.code },
  };
}

function isNotFound(err: unknown): boolean {
  return (
    err instanceof PaddleApiError &&
    (err.status === 404 || err.code === "subscription_not_found" || err.code === "not_found")
  );
}

/** Pick the customer's live subscription, preferring non-canceled ones. */
function pickLiveSubscription(list: PaddleSubShape[]): PaddleSubShape | undefined {
  const live = list.filter((s) => isPaddleSubscriptionId(s.id) && s.status !== "canceled");
  return (
    live.find((s) => s.status === "active" || s.status === "trialing" || s.status === "past_due") ??
    live[0]
  );
}

async function cancelAtPaddle(
  sub: CancelSubRecord,
  paddleSub: PaddleSubShape,
  deps: CancelDeps,
  patch: Record<string, unknown>,
  effectiveFrom: CancelEffectiveFrom
): Promise<CancelOutcome> {
  if (paddleSub.status === "canceled") return alreadyCanceled(patch);

  const scheduledCancel = paddleSub.scheduled_change?.action === "cancel";
  if (scheduledCancel && effectiveFrom === "next_billing_period") {
    return alreadyScheduled(sub, paddleSub.scheduled_change?.effective_at);
  }

  // A paused subscription can only be canceled immediately at Paddle;
  // next_billing_period is rejected. It is not billing while paused, so
  // ending it now does not take away paid time.
  const timing: CancelEffectiveFrom =
    paddleSub.status === "paused" ? "immediately" : effectiveFrom;

  const attempt = async (): Promise<CancelOutcome> => {
    const res = await deps.cancelSubscription(paddleSub.id, timing);
    if (timing === "immediately") {
      // Paused subscriptions were already not billing; keep the plainer
      // message unless the user explicitly asked to end now.
      if (effectiveFrom === "immediately") return cancelledImmediately(patch);
      const outcome = alreadyCanceled(patch);
      outcome.audit = true;
      outcome.body.message = "Subscription cancelled. No further charges will be made.";
      return outcome;
    }
    return scheduled(res.data, patch);
  };

  try {
    return await attempt();
  } catch (err) {
    if (!(err instanceof PaddleApiError)) throw err;
    if (CANCELED_CODES.has(err.code)) return alreadyCanceled(patch);
    if (err.code === "subscription_locked_pending_changes") {
      if (timing === "next_billing_period") {
        // Already scheduled (e.g. canceled via the Paddle portal) —
        // reconcile local state instead of erroring forever.
        return alreadyScheduled(sub);
      }
      // Converting a scheduled cancel to immediate: Paddle locks the
      // subscription while the change is pending. Clear the scheduled
      // change, then retry the immediate cancel exactly once.
      try {
        await deps.clearScheduledChange(paddleSub.id);
      } catch (clearErr) {
        if (clearErr instanceof PaddleApiError) {
          if (CANCELED_CODES.has(clearErr.code)) return alreadyCanceled(patch);
          return paddleFailure(clearErr);
        }
        throw clearErr;
      }
      try {
        return await attempt();
      } catch (retryErr) {
        if (!(retryErr instanceof PaddleApiError)) throw retryErr;
        if (CANCELED_CODES.has(retryErr.code)) return alreadyCanceled(patch);
        // The scheduled cancellation was removed but the immediate
        // cancel failed — the subscription is still active. Say so
        // honestly instead of claiming nothing changed.
        return paddleFailure(
          retryErr,
          "We removed the scheduled cancellation, but Paddle could not cancel the subscription immediately. It is still active — please try again, or cancel from the Billing Portal."
        );
      }
    }
    return paddleFailure(err);
  }
}

/**
 * Recover the real Paddle subscription for a record whose externalId is
 * missing/wrong or unknown to Paddle. Returns an outcome when recovery
 * settles the request, or null when Paddle confirms there is nothing.
 */
async function recoverViaCustomer(
  sub: CancelSubRecord,
  deps: CancelDeps,
  effectiveFrom: CancelEffectiveFrom
): Promise<CancelOutcome | null> {
  const customerId = sub.customerId?.trim();
  if (!customerId) return null;
  let list: PaddleSubShape[];
  try {
    list = await deps.listCustomerSubscriptions(customerId);
  } catch (err) {
    if (isNotFound(err)) return null; // customer unknown to this Paddle env
    if (err instanceof PaddleApiError) return paddleFailure(err);
    throw err;
  }
  const live = pickLiveSubscription(list);
  if (!live) {
    // Paddle knows the customer but has no live subscription: if it has a
    // canceled one, repair the id so future state stays consistent.
    const canceled = list.find((s) => isPaddleSubscriptionId(s.id));
    return canceled
      ? alreadyCanceled({ externalId: canceled.id, customerId })
      : null;
  }
  // Repair the stored id (and period) from Paddle, then cancel for real.
  const patch: Record<string, unknown> = {
    externalId: live.id,
    customerId,
    ...(live.current_billing_period?.ends_at
      ? { currentPeriodEnd: new Date(live.current_billing_period.ends_at) }
      : {}),
    ...(live.status ? { status: live.status === "canceled" ? "cancelled" : live.status } : {}),
  };
  return cancelAtPaddle(sub, live, deps, patch, effectiveFrom);
}

export async function cancelSubscriptionFlow(
  sub: CancelSubRecord,
  deps: CancelDeps,
  effectiveFrom: CancelEffectiveFrom = "next_billing_period"
): Promise<CancelOutcome> {
  // Already ended locally — idempotent success, no Paddle call.
  if (sub.status === "cancelled" || sub.status === "canceled") {
    return alreadyCanceled();
  }
  // Already scheduled locally + period-end request — idempotent success,
  // no Paddle call. An immediate request must convert the schedule, so
  // it falls through to Paddle below.
  if (
    effectiveFrom === "next_billing_period" &&
    (sub.cancelAtPeriodEnd || sub.scheduledChangeAction === "cancel")
  ) {
    return alreadyScheduled(sub);
  }

  // Stored id is not a Paddle subscription id (transaction id, empty,
  // placeholder): never call the cancel endpoint with it. Try to recover
  // the real subscription from Paddle; if there is none, this is a
  // local-only/free record and cancelling locally is the honest success.
  if (!isPaddleSubscriptionId(sub.externalId)) {
    const recovered = await recoverViaCustomer(sub, deps, effectiveFrom);
    return recovered ?? localOnlyCanceled(effectiveFrom);
  }

  // Real-looking id: read Paddle's current truth first so portal-side
  // cancellations/schedules reconcile instead of erroring.
  let paddleSub: PaddleSubShape;
  try {
    const res = await deps.getSubscription(sub.externalId);
    paddleSub = res.data;
  } catch (err) {
    if (isNotFound(err)) {
      // Unknown to this Paddle environment (wrong env, deleted, or a
      // sandbox id against live keys). Recover by customer if possible;
      // otherwise there is provably nothing to cancel at Paddle.
      const recovered = await recoverViaCustomer(sub, deps, effectiveFrom);
      return recovered ?? localOnlyCanceled(effectiveFrom);
    }
    if (err instanceof PaddleApiError) return paddleFailure(err);
    throw err;
  }

  return cancelAtPaddle(sub, paddleSub, deps, {}, effectiveFrom);
}
