/**
 * Paddle webhook event processing — extracted from the route for testability.
 *
 * Delivery guarantees handled here:
 * - Deduplication: the route upserts a WebhookEvent by event_id first; this
 *   module never sees the same event twice.
 * - Ordering: subscription writes carry the event's occurred_at and are only
 *   applied when newer than the subscription's lastEventAt. A stale
 *   subscription.updated arriving after subscription.canceled can never
 *   resurrect the subscription.
 * - Dunning: transaction.payment_failed marks past_due and sends a dunning
 *   email (24h cooldown, counted per episode).
 */
import type {
  SubscriptionCreatedEvent,
  SubscriptionUpdatedEvent,
  SubscriptionCanceledEvent,
  SubscriptionPausedEvent,
  SubscriptionResumedEvent,
  SubscriptionActivatedEvent,
  TransactionCompletedEvent,
  TransactionPaymentFailedEvent,
  CustomerCreatedEvent,
  CustomerUpdatedEvent,
} from "@paddle/paddle-node-sdk";
import mongoose from "mongoose";
import SubscriptionModel from "@/models/Subscription";
import TeamModel from "@/models/Team";
import UserModel from "@/models/User";
import { getAllPriceIds } from "@/lib/billing";
import type { PlanKey, BillingInterval } from "@/lib/billing";
import { sendDunningEmail } from "@/lib/email";
import { logger } from "@/lib/logger";

// ── Price-ID → plan + interval reverse lookup ─────────────────────────────────

interface PlanEntry {
  plan: PlanKey;
  interval: BillingInterval;
}

function buildPriceMap(): Record<string, PlanEntry> {
  const allIds = getAllPriceIds();
  const map: Record<string, PlanEntry> = {};
  for (const [key, priceId] of Object.entries(allIds)) {
    if (!priceId) continue;
    const [plan, interval] = key.split("_") as [PlanKey, BillingInterval];
    map[priceId] = { plan, interval };
  }
  return map;
}

/**
 * Resolve the team a Paddle event belongs to.
 *
 * Primary source: custom_data.teamId, stamped at checkout. Fallback: the
 * team whose paddleCustomerId matches the event's customerId — populated by
 * the customer.created/updated webhook. The fallback exists because the
 * public pricing page used to allow checkout without a signed-in team, and
 * because a stale JWT can lack teamId; without it a paid subscription would
 * be silently dropped (see handleSubscriptionUpsert). Returns null when
 * neither source resolves — the caller must then skip, never guess.
 */
export async function resolveTeamId(
  customTeamId: string | undefined | null,
  customerId: string | undefined | null
): Promise<string | null> {
  if (customTeamId) return customTeamId;
  if (!customerId) return null;
  const team = await TeamModel.findOne({ paddleCustomerId: customerId })
    .select("_id")
    .lean();
  return team ? String(team._id) : null;
}

export function planFromPriceId(priceId: string): PlanEntry {
  const map = buildPriceMap();
  if (map[priceId]) return map[priceId];
  logger.warn("paddle webhook: unknown price id, guessing plan from id string — check env price ids", { priceId });
  const id = priceId.toLowerCase();
  const plan: PlanKey =
    id.includes("pro") ? "pro" : id.includes("growth") ? "growth" : "starter";
  const interval: BillingInterval =
    id.includes("semiannual") ? "semiannual" :
    id.includes("annual")     ? "annual"     :
    id.includes("quarterly")  ? "quarterly"  : "monthly";
  return { plan, interval };
}

function toOid(id: string | mongoose.Types.ObjectId | undefined | null): mongoose.Types.ObjectId | string | undefined {
  if (!id) return undefined;
  if (typeof id === "string" && mongoose.Types.ObjectId.isValid(id)) {
    return new mongoose.Types.ObjectId(id);
  }
  return id;
}

function toDate(value: string | Date | null | undefined): Date {
  if (!value) return new Date();
  return value instanceof Date ? value : new Date(value);
}

/**
 * Ordering guard: only apply the write when the event is newer than the
 * last event applied to this subscription. Returns true when applied.
 */
export async function applyIfNewer(
  externalId: string,
  occurredAt: Date | undefined,
  apply: () => Promise<unknown>
): Promise<boolean> {
  if (!occurredAt) {
    await apply();
    return true;
  }
  const sub = await SubscriptionModel.findOne({ externalId }).select("lastEventAt").lean();
  if (sub?.lastEventAt && new Date(sub.lastEventAt).getTime() >= occurredAt.getTime()) {
    logger.info("paddle webhook: stale event skipped", { externalId, occurredAt });
    return false;
  }
  await apply();
  await SubscriptionModel.updateOne({ externalId }, { $set: { lastEventAt: occurredAt } });
  return true;
}

// ── Handlers ──────────────────────────────────────────────────────────────────

export async function handleSubscriptionUpsert(
  data: SubscriptionCreatedEvent["data"] |
        SubscriptionUpdatedEvent["data"] |
        SubscriptionActivatedEvent["data"],
  occurredAt?: Date
): Promise<void> {
  const customData = (data.customData ?? {}) as Record<string, string>;
  const teamId     = await resolveTeamId(customData.teamId, data.customerId);

  if (!teamId) {
    logger.warn("paddle webhook: subscription event unresolvable — no teamId in custom_data and no team with this paddleCustomerId — skipping", { subscriptionId: data.id, customerId: data.customerId });
    return;
  }

  const items   = data.items ?? [];
  const priceId = items[0]?.price?.id ?? "";
  const { plan, interval } = planFromPriceId(priceId);
  const billingPeriod = data.currentBillingPeriod;

  const rawStatus = String(data.status ?? "active");
  const statusMap: Record<string, string> = {
    active:    "active",
    trialing:  "trialing",
    past_due:  "past_due",
    paused:    "paused",
    canceled:  "cancelled",
    cancelled: "cancelled",
  };
  const status = statusMap[rawStatus] ?? rawStatus;

  const scheduledChangeAction = data.scheduledChange?.action ? String(data.scheduledChange.action) : null;
  const scheduledChangeAt     = data.scheduledChange?.effectiveAt ? toDate(data.scheduledChange.effectiveAt) : null;

  // Amount in cents from the first item's price, so settings never shows
  // a $0.00 plan for a paying customer (nothing wrote amount before).
  const unitAmountRaw = (items[0]?.price as { unitPrice?: { amount?: string } } | undefined)
    ?.unitPrice?.amount;
  const unitAmount = unitAmountRaw ? Number.parseInt(unitAmountRaw, 10) : NaN;
  const quantity = (items[0] as { quantity?: number } | undefined)?.quantity ?? 1;
  const amount = Number.isFinite(unitAmount) ? unitAmount * quantity : undefined;

  // A cancelled subscription grants no paid access from the moment it
  // ended — never preserve a future billing-period end on it, and never
  // write the paid plan back onto Team/User (that resurrected Starter
  // labels/limits after an immediate cancel).
  const ended = status === "cancelled" && scheduledChangeAction !== "cancel";
  const periodEnd = billingPeriod?.endsAt ? toDate(billingPeriod.endsAt) : new Date();
  const effectivePeriodEnd = ended && periodEnd > new Date() ? new Date() : periodEnd;
  const effectivePlan = ended ? "free" : plan;

  await applyIfNewer(data.id, occurredAt, async () => {
    // Key by teamId when a row already exists for the team: a legacy row
    // can hold a wrong externalId (transaction id from the old sync
    // fallback), and upserting by externalId then violates the unique
    // teamId index — the webhook 500s on every retry and the row never
    // self-heals. Updating the team's row repairs the id in place.
    const existingForTeam = await SubscriptionModel.findOne({ teamId: toOid(teamId) })
      .select("_id")
      .lean();
    await SubscriptionModel.findOneAndUpdate(
      existingForTeam ? { _id: existingForTeam._id } : { externalId: data.id },
      {
        $set: {
          teamId: toOid(teamId),
          gateway:            "paddle",
          externalId:         data.id,
          customerId:         data.customerId,
          plan,
          interval,
          status,
          priceId,
          ...(amount !== undefined ? { amount } : {}),
          currentPeriodStart: billingPeriod?.startsAt ? toDate(billingPeriod.startsAt) : new Date(),
          currentPeriodEnd:   effectivePeriodEnd,
          cancelAtPeriodEnd:  scheduledChangeAction === "cancel",
          scheduledChangeAction,
          scheduledChangeAt,
          // A fresh upsert resets the dunning episode
          ...(status !== "past_due" ? { dunningCount: 0 } : {}),
        },
      },
      { upsert: true, new: true }
    );

    await Promise.all([
      TeamModel.findByIdAndUpdate(teamId, {
        plan: effectivePlan,
        subscriptionId: data.id,
        paddleCustomerId: data.customerId,
      }),
      UserModel.updateMany({ $or: [{ teamId }, { teamId: toOid(teamId) }] }, { plan: effectivePlan }),
    ]);
  });

  logger.info("paddle webhook: subscription upserted", {
    id: data.id, teamId, plan, interval, status,
  });
}

export async function handleSubscriptionCanceled(
  data: SubscriptionCanceledEvent["data"],
  occurredAt?: Date
): Promise<void> {
  const existing = await SubscriptionModel.findOne({ externalId: data.id }).select("teamId currentPeriodEnd").lean();
  if (!existing) {
    logger.warn("paddle webhook: subscription.canceled — no matching sub", { id: data.id });
    return;
  }
  const applied = await applyIfNewer(data.id, occurredAt, async () => {
    await SubscriptionModel.findOneAndUpdate(
      { externalId: data.id },
      {
        $set: {
          status: "cancelled",
          cancelledAt: new Date(),
          cancelAtPeriodEnd: false,
          scheduledChangeAction: null,
          scheduledChangeAt: null,
          // Truthful record: access ended at the earlier of the stored
          // period end and now — never a future date on a cancelled sub.
          currentPeriodEnd:
            existing.currentPeriodEnd && new Date(existing.currentPeriodEnd) < new Date()
              ? existing.currentPeriodEnd
              : new Date(),
          dunningCount: 0,
        },
      }
    );
  });
  if (!applied) return;
  // Downgrade the team to free immediately — the "instant cancel" guarantee
  await Promise.all([
    TeamModel.findByIdAndUpdate(existing.teamId, { plan: "free" }),
    UserModel.updateMany({ $or: [{ teamId: existing.teamId }, { teamId: toOid(existing.teamId) }] }, { plan: "free" }),
  ]);
  logger.info("paddle webhook: subscription canceled", { id: data.id });
}

export async function handleSubscriptionPaused(
  data: SubscriptionPausedEvent["data"],
  occurredAt?: Date
): Promise<void> {
  await applyIfNewer(data.id, occurredAt, async () => {
    await SubscriptionModel.findOneAndUpdate({ externalId: data.id }, { $set: { status: "paused" } });
  });
  logger.info("paddle webhook: subscription paused", { id: data.id });
}

export async function handleSubscriptionResumed(
  data: SubscriptionResumedEvent["data"],
  occurredAt?: Date
): Promise<void> {
  const applied = await applyIfNewer(data.id, occurredAt, async () => {
    await SubscriptionModel.findOneAndUpdate(
      { externalId: data.id },
      { $set: { status: "active", dunningCount: 0 } }
    );
  });
  if (applied) {
    const sub = await SubscriptionModel.findOne({ externalId: data.id }).select("teamId plan").lean();
    if (sub?.teamId && sub.plan) {
      await Promise.all([
        TeamModel.findByIdAndUpdate(sub.teamId, { plan: sub.plan }),
        UserModel.updateMany({ $or: [{ teamId: sub.teamId }, { teamId: toOid(sub.teamId) }] }, { plan: sub.plan }),
      ]);
    }
    logger.info("paddle webhook: subscription resumed", { id: data.id });
  }
}

export async function handleTransactionCompleted(
  data: TransactionCompletedEvent["data"],
  // Kept for signature parity with the other handlers; ordering is handled
  // by the route-level dedup + the create-if-absent rule below, not by
  // occurredAt (see the comment at the provisioning block).
  occurredAt?: Date
): Promise<void> {
  void occurredAt;
  const subscriptionId = data.subscriptionId;
  const customData     = (data.customData ?? {}) as Record<string, string>;
  const teamId         = await resolveTeamId(customData.teamId, data.customerId);

  if (!subscriptionId || !teamId) return;

  // Only provision when no record exists — never overwrite a more complete
  // subscription.created payload with a thinner transaction one. Deliberately
  // NOT routed through applyIfNewer: stamping lastEventAt here would make a
  // later subscription.created (earlier occurredAt) look stale and be skipped,
  // leaving the record without billing-period dates. Route-level dedup already
  // guarantees a single delivery is processed once.
  const existing = await SubscriptionModel.findOne({ externalId: subscriptionId });
  let applied = false;
  if (!existing) {
    const items   = data.items ?? [];
    const priceId = items[0]?.price?.id ?? "";
    const { plan, interval } = planFromPriceId(priceId);

    await SubscriptionModel.findOneAndUpdate(
      { externalId: subscriptionId },
      {
        $set: {
          teamId,
          gateway:    "paddle",
          externalId: subscriptionId,
          customerId: data.customerId ?? "",
          plan,
          interval,
          status:     "active",
          priceId,
        },
      },
      { upsert: true, new: true }
    );
    await Promise.all([
      TeamModel.findByIdAndUpdate(teamId, { plan, subscriptionId }),
      UserModel.updateMany({ teamId }, { plan }),
    ]);
    applied = true;
  }

  logger.info("paddle webhook: transaction.completed", {
    subscriptionId, teamId, applied,
  });
}

export async function handlePaymentFailed(
  data: TransactionPaymentFailedEvent["data"],
  occurredAt?: Date
): Promise<void> {
  const subscriptionId = data.subscriptionId;
  if (!subscriptionId) return;

  const applied = await applyIfNewer(subscriptionId, occurredAt, async () => {
    await SubscriptionModel.findOneAndUpdate(
      { externalId: subscriptionId },
      { $set: { status: "past_due" } }
    );
  });
  if (!applied) return;
  logger.info("paddle webhook: payment failed — marked past_due", { subscriptionId });

  // Dunning email (24h cooldown, counted per episode)
  const sub = await SubscriptionModel.findOne({ externalId: subscriptionId }).lean();
  if (!sub) return;
  const cooldownOk = !sub.dunningLastSentAt ||
    Date.now() - new Date(sub.dunningLastSentAt).getTime() > 24 * 3600 * 1000;
  if (!cooldownOk) return;

  const teamId = sub.teamId;
  const owner = await UserModel.findOne({
    _id: { $in: await ownerIdsForTeam(teamId) },
  }).select("email name").lean();

  const attempt = (sub.dunningCount ?? 0) + 1;
  const recipient = owner as { email?: string; name?: string } | null;
  if (recipient?.email) {
    try {
      await sendDunningEmail(recipient.email, recipient.name ?? "there", sub.plan, attempt);
      await SubscriptionModel.updateOne(
        { externalId: subscriptionId },
        { $set: { dunningLastSentAt: new Date(), dunningCount: attempt } }
      );
      logger.info("paddle webhook: dunning email sent", { subscriptionId, attempt });
    } catch (err) {
      logger.error(
        "paddle webhook: dunning email failed",
        err instanceof Error ? err : new Error("unknown"),
        { subscriptionId }
      );
    }
  }
}

async function ownerIdsForTeam(teamId: unknown): Promise<mongoose.Types.ObjectId[]> {
  const team = await TeamModel.findById(teamId).lean();
  const members = (team as unknown as {
    members?: Array<{ userId: mongoose.Types.ObjectId; role: string }>;
  } | null)?.members ?? [];
  return members.filter((m) => m.role === "owner").map((m) => m.userId);
}

export async function handleCustomerUpsert(
  data: CustomerCreatedEvent["data"] | CustomerUpdatedEvent["data"]
): Promise<void> {
  const email  = data.email;
  const custId = data.id;
  if (!email || !custId) return;
  const user = await UserModel.findOne({ email: email.toLowerCase() }).select("teamId").lean();
  if (user?.teamId) {
    await TeamModel.findByIdAndUpdate(user.teamId, { paddleCustomerId: custId });
    logger.info("paddle webhook: stored paddleCustomerId on team", { custId });
  }
}
