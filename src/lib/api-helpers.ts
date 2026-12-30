import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { rateLimit, getRateLimitKey } from "@/lib/rate-limit";
import { getAccountStatus } from "@/lib/trial";
import { can, getTeamRole, type Permission } from "@/lib/permissions";
import type { TeamRole } from "@/models/Team";

export interface AuthedSession {
  userId: string;
  teamId: string;
  plan: string;
  role: string;       // platform role: "user" | "superAdmin"
  teamRole: TeamRole | null; // team-level role for permission checks
  email: string;
  /** Locked per-user display currency (User.displayCurrency), null when unset. */
  displayCurrency: string | null;
}

/**
 * Combined auth + rate-limit + subscription + permission guard for API routes.
 * Returns the session or a NextResponse error to return early.
 *
 * Options:
 *   rateLimitKey        — key prefix for rate limiting (default: "api")
 *   requireSubscription — when true (default), archived accounts get 402
 *   permission          — team permission required (403 when the caller's
 *                         team role doesn't grant it; viewer is read-only)
 *   allowNonMember      — account-security routes ONLY (2FA, sessions,
 *                         account deletion): a user removed from a team
 *                         must still secure/delete their own account.
 *                         Never use for workspace data.
 */
export async function requireAuth(
  req: Request,
  options: { rateLimitKey?: string; requireSubscription?: boolean; permission?: Permission; allowNonMember?: boolean } = {}
): Promise<{ session: AuthedSession } | NextResponse> {
  const requireSubscription = options.requireSubscription !== false; // default true

  // Rate limit (may be async when Redis is configured)
  const key = getRateLimitKey(req, options.rateLimitKey ?? "api");
  const rl = await Promise.resolve(rateLimit(key));
  if (!rl.ok) {
    return new NextResponse(JSON.stringify({ error: "Too many requests" }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(rl.resetAt),
        "Retry-After": String(Math.ceil((rl.resetAt - Date.now()) / 1000)),
      },
    });
  }

  // Auth
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const user = session.user as {
    id?: string; teamId?: string; plan?: string; role?: string; teamRole?: TeamRole; email?: string;
    displayCurrency?: string | null;
    twoFactorPending?: boolean;
  };
  // S1: a session that has not completed 2FA cannot call any API route
  // (the 2FA verify route itself uses auth() directly, not requireAuth).
  if (user.twoFactorPending) {
    return NextResponse.json({ error: "Two-factor verification required", code: "TWO_FACTOR_REQUIRED" }, { status: 403 });
  }
  if (!user.teamId || !user.id) {
    return NextResponse.json({ error: "Incomplete session — complete onboarding" }, { status: 403 });
  }

  // ── CSRF / same-origin gate for cookie-authenticated mutations ─────────────
  // Safe methods (GET/HEAD) are exempt; bearer-authenticated callers are
  // exempt inside verifySameOrigin.
  if (req.method !== "GET" && req.method !== "HEAD") {
    const { verifySameOrigin } = await import("@/lib/csrf");
    const csrfBlock = verifySameOrigin(req);
    if (csrfBlock) return csrfBlock;
  }

  // ── Active-membership + team permission gate ───────────────────────────────
  // Membership is ALWAYS verified fresh from the DB — never trusted from
  // the JWT (valid up to 30 days). A removed member therefore loses API
  // access immediately, and demotions/promotions take effect at once
  // instead of lingering until the next sign-in.
  const teamRole: TeamRole | null = await getTeamRole(user.teamId, user.id);
  if (!teamRole && !options.allowNonMember) {
    return NextResponse.json(
      {
        error: "You no longer have access to this workspace.",
        code: "NOT_A_MEMBER",
      },
      { status: 403 }
    );
  }
  if (options.permission && !can(teamRole, options.permission)) {
    return NextResponse.json(
      { error: "Forbidden — insufficient team role", code: "FORBIDDEN" },
      { status: 403 }
    );
  }

  // ── Subscription / trial gate ──────────────────────────────────────────────
  // Checked server-side on every request — cannot be bypassed from the client.
  let effectivePlan = user.plan ?? "free";
  if (user.teamId) {
    const trialInfo = await getAccountStatus(user.teamId);
    if (requireSubscription && trialInfo.isArchived) {
      return NextResponse.json(
        {
          error: "Your free trial has expired. Please upgrade to continue.",
          code: "ACCOUNT_ARCHIVED",
          upgradeUrl: "/dashboard",
        },
        { status: 402 }
      );
    }
    if (trialInfo.plan) {
      effectivePlan = trialInfo.plan;
    }
  }

  return {
    session: {
      userId: user.id,
      teamId: user.teamId,
      plan: effectivePlan,
      role: user.role ?? "user",
      teamRole,
      email: user.email ?? "",
      displayCurrency: user.displayCurrency ?? null,
    },
  };
}

/** Check if a session has a minimum plan level */
export function requirePlan(session: AuthedSession, minPlan: "starter" | "growth" | "pro"): NextResponse | null {
  const order = ["free", "starter", "growth", "pro"];
  const userIdx = order.indexOf(session.plan);
  const reqIdx  = order.indexOf(minPlan);
  if (userIdx < reqIdx) {
    return NextResponse.json(
      { error: `This feature requires the ${minPlan} plan or higher.`, upgradeUrl: "/pricing" },
      { status: 403 }
    );
  }
  return null;
}

/**
 * Standalone subscription guard — use in routes that call auth() directly
 * instead of requireAuth(). Returns a 402 Response when the account is
 * archived, or null when access is allowed.
 *
 * @example
 *   const block = await checkSubscription(teamId);
 *   if (block) return block;
 */
export async function checkSubscription(teamId: string): Promise<NextResponse | null> {
  const trialInfo = await getAccountStatus(teamId);
  if (trialInfo.isArchived) {
    return NextResponse.json(
      {
        error: "Your free trial has expired. Please upgrade to continue.",
        code: "ACCOUNT_ARCHIVED",
        upgradeUrl: "/dashboard",
      },
      { status: 402 }
    );
  }
  return null;
}
