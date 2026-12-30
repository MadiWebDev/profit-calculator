import { NextResponse } from "next/server";
import { withRateLimit } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/api-helpers";
import { getPriceId, paddleCreateCheckout } from "@/lib/billing";
import type { BillingInterval, PlanKey } from "@/lib/billing";
import { connectDB } from "@/lib/db";
import UserModel from "@/models/User";
import { logger } from "@/lib/logger";

const VALID_PLANS: PlanKey[]         = ["starter", "growth", "pro"];
const VALID_INTERVALS: BillingInterval[] = ["monthly", "quarterly", "semiannual", "annual"];

export async function POST(req: Request) {
  const rl = await withRateLimit(req, "strict", "billing-checkout");
  if (rl) return rl;

  // Owner-only (manage:billing): a member/viewer must never start a
  // checkout that changes the workspace plan.
  // requireSubscription:false: an archived owner must be able to pay.
  const authed = await requireAuth(req, {
    rateLimitKey: "billing-checkout-auth",
    permission: "manage:billing",
    requireSubscription: false,
  });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;
  if (!session.email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const plan: PlanKey         = body.plan;
    const interval: BillingInterval = body.interval ?? "monthly";

    if (!VALID_PLANS.includes(plan)) {
      return NextResponse.json({ error: "Invalid plan" }, { status: 400 });
    }
    if (!VALID_INTERVALS.includes(interval)) {
      return NextResponse.json({ error: "Invalid billing interval" }, { status: 400 });
    }

    await connectDB();
    const user = await UserModel.findOne({ email: session.email });
    if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 });

    // requireAuth guarantees a teamId, so custom_data always carries
    // it and subscription.created can provision the workspace.
    const teamId = session.teamId;
    const priceId = getPriceId(plan, interval);

    if (!priceId) {
      return NextResponse.json(
        { error: `Paddle price not configured for ${plan}/${interval}. Please set NEXT_PUBLIC_PADDLE_${plan.toUpperCase()}_${interval.toUpperCase()}_PRICE_ID.` },
        { status: 500 }
      );
    }

    const base       = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";
    const successUrl = `${base}/dashboard/settings?upgraded=1`;

    const result = await paddleCreateCheckout({
      priceId,
      customerEmail: user.email,
      teamId,
      successUrl,
    });

    // Paddle returns the hosted checkout URL inside data.checkout.url
    const checkoutUrl: string =
      result?.data?.checkout?.url ??
      result?.data?.url ??
      successUrl;

    return NextResponse.json({ url: checkoutUrl });
  } catch (err) {
    logger.error("[checkout] error", err);
    return NextResponse.json(
      { error: "Failed to create checkout session" },
      { status: 500 }
    );
  }
}
