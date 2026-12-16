import { NextResponse } from "next/server";
import { withRateLimit } from "@/lib/rate-limit";
import { auth } from "@/lib/auth";
import {
  paddleCancelSubscription,
  paddleClearScheduledChange,
  paddleGetSubscription,
  paddleListCustomerSubscriptions,
} from "@/lib/billing";
import {
  cancelSubscriptionFlow,
  parseCancelEffectiveFrom,
} from "@/lib/cancel-subscription";
import { connectDB } from "@/lib/db";
import SubscriptionModel from "@/models/Subscription";
import TeamModel from "@/models/Team";
import UserModel from "@/models/User";
import { logAudit } from "@/lib/audit";
import mongoose from "mongoose";
import { logger } from "@/lib/logger";

export async function POST(req: Request) {
  const rl = await withRateLimit(req, "strict", "billing-cancel");
  if (rl) return rl;
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // Optional body { effectiveFrom: "immediately" | "next_billing_period" };
  // no body keeps the original period-end behaviour.
  const rawBody = await req.text().catch(() => "");
  let parsedBody: unknown = null;
  if (rawBody.trim()) {
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      return NextResponse.json(
        { error: 'Request body must be JSON like {"effectiveFrom":"immediately"}.' },
        { status: 400 }
      );
    }
  }
  const timing = parseCancelEffectiveFrom(parsedBody);
  if (!timing.ok) {
    return NextResponse.json({ error: timing.error }, { status: 400 });
  }
  const effectiveFrom = timing.effectiveFrom;

  try {
    await connectDB();

    const teamId = (session.user as { teamId?: string }).teamId;
    if (!teamId) return NextResponse.json({ error: "No team found" }, { status: 400 });

    const sub = await SubscriptionModel.findOne({ teamId });
    if (!sub) {
      return NextResponse.json(
        {
          error:
            "No subscription found for this account. You are on the Free plan, so there is nothing to cancel and no charges will be made.",
        },
        { status: 404 }
      );
    }

    // All state decisions (already scheduled/canceled, wrong stored id,
    // local-only record, Paddle error mapping) live in the flow; this
    // route only persists the outcome.
    const outcome = await cancelSubscriptionFlow(
      {
        externalId: sub.externalId,
        customerId: sub.customerId,
        status: sub.status,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        scheduledChangeAction: sub.scheduledChangeAction,
        scheduledChangeAt: sub.scheduledChangeAt,
        currentPeriodEnd: sub.currentPeriodEnd,
      },
      {
        getSubscription: paddleGetSubscription,
        cancelSubscription: paddleCancelSubscription,
        listCustomerSubscriptions: paddleListCustomerSubscriptions,
        clearScheduledChange: paddleClearScheduledChange,
      },
      effectiveFrom
    );

    if (outcome.paddleError) {
      logger.error("[cancel] Paddle cancellation failed", new Error(outcome.paddleError.code), {
        teamId,
        paddleStatus: outcome.paddleError.status,
        paddleCode: outcome.paddleError.code,
        externalIdPrefix: String(sub.externalId ?? "").slice(0, 4),
        status: sub.status,
      });
    }

    if (Object.keys(outcome.patch).length > 0) {
      Object.assign(sub, outcome.patch);
      await sub.save();
    }

    if (outcome.downgradeToFree) {
      const teamOid = mongoose.Types.ObjectId.isValid(teamId)
        ? new mongoose.Types.ObjectId(teamId)
        : teamId;
      await Promise.all([
        TeamModel.findByIdAndUpdate(teamId, { plan: "free" }),
        UserModel.updateMany({ $or: [{ teamId }, { teamId: teamOid }] }, { plan: "free" }),
      ]);
    }

    if (outcome.audit) {
      await logAudit({
        teamId: new mongoose.Types.ObjectId(teamId),
        userId: new mongoose.Types.ObjectId(session.user.id as string),
        action: "subscription.cancelled",
        description: `Subscription cancelled via settings (plan: ${sub.plan}, interval: ${sub.interval}, effective: ${effectiveFrom})`,
      });
    }

    return NextResponse.json(outcome.body, { status: outcome.httpStatus });
  } catch (err) {
    logger.error("[cancel] error", err);
    return NextResponse.json(
      {
        error:
          "Something went wrong while cancelling. Your subscription has not been changed — please try again, or cancel from the Billing Portal.",
      },
      { status: 500 }
    );
  }
}
