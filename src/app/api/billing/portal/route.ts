/**
 * POST /api/billing/portal
 *
 * Mints a Paddle customer portal session for the authenticated user and
 * returns the portal URL to redirect to. The portal is fully Paddle-hosted —
 * customers update payment methods, cancel, and view invoices there.
 *
 * Security
 * ────────
 * 1. User MUST be authenticated — 401 if no valid session.
 * 2. The Paddle customerId is resolved server-side from the session → DB.
 *    We NEVER trust a customerId supplied by the client.
 * 3. teamId comes from the JWT — never from the request body.
 *
 * Paddle REST API
 * ───────────────
 * POST /customers/{customer_id}/portal-sessions
 * Response: { data: { urls: { general: { overview: string }, subscriptions: [...] } } }
 * Docs: https://developer.paddle.com/api-reference/customer-portals/create-customer-portal-session
 *
 * Environment variables
 * ─────────────────────
 *   PADDLE_API_KEY          — Paddle live/sandbox secret key
 *   NEXT_PUBLIC_PADDLE_ENV  — "production" | "sandbox"
 */

import { NextResponse } from "next/server";
import { withRateLimit } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/api-helpers";
import { connectDB } from "@/lib/db";
import { isPaddleSubscriptionId, paddleRequest } from "@/lib/billing";
import TeamModel from "@/models/Team";
import SubscriptionModel from "@/models/Subscription";
import { logger } from "@/lib/logger";

// Paddle REST calls go through the shared helper in @/lib/billing so the
// environment (derived from the API key), auth header, and error shape can
// never drift from the cancel/checkout paths.

// ── Route handler ─────────────────────────────────────────────────────────────

export async function POST(req: Request) {
  const rl = await withRateLimit(req, "strict", "billing-portal");
  if (rl) return rl;

  // 1. Authenticate + owner-only billing permission (manage:billing).
  //    teamId is resolved server-side, never from the request body.
  //    requireSubscription:false: an archived owner must still reach
  //    the portal to fix payment.
  const authed = await requireAuth(req, {
    rateLimitKey: "billing-portal-auth",
    permission: "manage:billing",
    requireSubscription: false,
  });
  if (authed instanceof NextResponse) return authed;
  const teamId = authed.session.teamId;

  // 2. Resolve the Paddle customerId server-side from the DB
  await connectDB();

  const [team, sub] = await Promise.all([
    TeamModel.findById(teamId).select("paddleCustomerId name").lean(),
    SubscriptionModel.findOne({ teamId }).select("customerId externalId").lean(),
  ]);

  // Team.paddleCustomerId is populated by the customer.created/updated webhook.
  // Fall back to Subscription.customerId which is set by subscription.created.
  const paddleCustomerId: string =
    (team as { paddleCustomerId?: string } | null)?.paddleCustomerId ||
    sub?.customerId ||
    "";

  if (!paddleCustomerId) {
    return NextResponse.json(
      {
        error:
          "No Paddle customer found. Complete a checkout first before accessing the billing portal.",
      },
      { status: 404 }
    );
  }

  // 3. Parse optional subscriptionId from request body for a deep link.
  // Only honour it when it matches this team's own subscription in our DB —
  // a client-supplied id must never deep-link the portal to someone else's
  // subscription (Paddle would reject it, but we do not rely on that).
  let subscriptionIds: string[] = [];
  try {
    const body = await req.json().catch(() => ({}));
    if (typeof body.subscriptionId === "string" && body.subscriptionId && body.subscriptionId === sub?.externalId) {
      subscriptionIds = [body.subscriptionId];
    }
  } catch {
    // non-fatal — subscriptionIds is optional
  }

  // If no explicit sub ID was passed, try to use the one from our DB
  // Only deep-link with a real subscription id — a legacy row can hold a
  // transaction id, which Paddle rejects and breaks the whole portal call.
  if (subscriptionIds.length === 0 && isPaddleSubscriptionId(sub?.externalId)) {
    subscriptionIds = [sub.externalId];
  }

  // 4. Create portal session via Paddle REST API
  //    POST /customers/{customer_id}/portal-sessions
  //    Body: { subscription_ids: string[] }  — optional, for deep links
  try {
    const payload: { subscription_ids?: string[] } = {};
    if (subscriptionIds.length > 0) {
      payload.subscription_ids = subscriptionIds;
    }

    const json = await paddleRequest(
      `/customers/${paddleCustomerId}/portal-sessions`,
      {
        method: "POST",
        body:   JSON.stringify(payload),
      }
    );

    // The response shape:
    // { data: { urls: { general: { overview: string }, subscriptions: [...] } } }
    const portalUrl: string =
      json?.data?.urls?.general?.overview ??
      json?.data?.url ??
      `${process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"}/dashboard/settings`;

    return NextResponse.json({ url: portalUrl });
  } catch (err) {
    logger.error("[portal] Failed to create Paddle portal session", err);
    return NextResponse.json(
      { error: "Failed to create billing portal session. Please try again." },
      { status: 500 }
    );
  }
}
