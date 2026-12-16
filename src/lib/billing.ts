/**
 * Billing — Paddle only.
 *
 * All checkout, cancellation, and subscription management goes through Paddle.
 * Price IDs for each plan × interval combination are read from environment
 * variables (12 total: 3 plans × 4 intervals).
 *
 * Environment variables expected (server-side):
 *   PADDLE_API_KEY               — Paddle API secret key
 *   PADDLE_WEBHOOK_SECRET        — HMAC secret for webhook verification
 *
 * Price ID env vars (NEXT_PUBLIC_ so the client can also reference them):
 *   NEXT_PUBLIC_PADDLE_STARTER_MONTHLY_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_STARTER_QUARTERLY_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_STARTER_SEMIANNUAL_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_STARTER_ANNUAL_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_GROWTH_MONTHLY_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_GROWTH_QUARTERLY_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_GROWTH_SEMIANNUAL_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_GROWTH_ANNUAL_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_PRO_MONTHLY_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_PRO_QUARTERLY_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_PRO_SEMIANNUAL_PRICE_ID
 *   NEXT_PUBLIC_PADDLE_PRO_ANNUAL_PRICE_ID
 */

export type PlanKey = "starter" | "growth" | "pro";
export type BillingInterval = "monthly" | "quarterly" | "semiannual" | "annual";

// ── Price ID helpers ─────────────────────────────────────────────────────────

const PRICE_ID_MAP: Record<PlanKey, Record<BillingInterval, string>> = {
  starter: {
    monthly:    process.env.NEXT_PUBLIC_PADDLE_STARTER_MONTHLY_PRICE_ID    ?? "",
    quarterly:  process.env.NEXT_PUBLIC_PADDLE_STARTER_QUARTERLY_PRICE_ID  ?? "",
    semiannual: process.env.NEXT_PUBLIC_PADDLE_STARTER_SEMIANNUAL_PRICE_ID ?? "",
    annual:     process.env.NEXT_PUBLIC_PADDLE_STARTER_ANNUAL_PRICE_ID     ?? "",
  },
  growth: {
    monthly:    process.env.NEXT_PUBLIC_PADDLE_GROWTH_MONTHLY_PRICE_ID    ?? "",
    quarterly:  process.env.NEXT_PUBLIC_PADDLE_GROWTH_QUARTERLY_PRICE_ID  ?? "",
    semiannual: process.env.NEXT_PUBLIC_PADDLE_GROWTH_SEMIANNUAL_PRICE_ID ?? "",
    annual:     process.env.NEXT_PUBLIC_PADDLE_GROWTH_ANNUAL_PRICE_ID     ?? "",
  },
  pro: {
    monthly:    process.env.NEXT_PUBLIC_PADDLE_PRO_MONTHLY_PRICE_ID    ?? "",
    quarterly:  process.env.NEXT_PUBLIC_PADDLE_PRO_QUARTERLY_PRICE_ID  ?? "",
    semiannual: process.env.NEXT_PUBLIC_PADDLE_PRO_SEMIANNUAL_PRICE_ID ?? "",
    annual:     process.env.NEXT_PUBLIC_PADDLE_PRO_ANNUAL_PRICE_ID     ?? "",
  },
};

export function getPriceId(plan: PlanKey, interval: BillingInterval): string {
  return PRICE_ID_MAP[plan][interval] ?? "";
}

/**
 * Returns all 12 price IDs keyed by "plan_interval".
 * Useful for server-side price lookup tables.
 */
export function getAllPriceIds(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const plan of ["starter", "growth", "pro"] as PlanKey[]) {
    for (const interval of ["monthly", "quarterly", "semiannual", "annual"] as BillingInterval[]) {
      result[`${plan}_${interval}`] = PRICE_ID_MAP[plan][interval];
    }
  }
  return result;
}

// ── Paddle REST API helpers ───────────────────────────────────────────────────

export type PaddleEnvironment = "production" | "sandbox";

/**
 * Which Paddle environment server-side calls must target.
 *
 * The API key itself is authoritative: a live key (pdl_live_…) only works
 * against api.paddle.com and a sandbox key (pdl_sdbx_…) only against
 * sandbox-api.paddle.com. Deriving the base URL from
 * NEXT_PUBLIC_PADDLE_ENV alone meant one mismatched env var sent every
 * server call (cancel, portal, checkout) to the wrong environment, where
 * Paddle answers 401/404 and the user saw a generic failure. When the key
 * prefix is recognisable it wins; the env var is only a fallback for
 * unrecognised key formats.
 */
export function resolvePaddleEnvironment(
  apiKey: string | undefined = process.env.PADDLE_API_KEY,
  envVar: string | undefined = process.env.NEXT_PUBLIC_PADDLE_ENV
): PaddleEnvironment {
  if (apiKey?.startsWith("pdl_live_")) return "production";
  if (apiKey?.startsWith("pdl_sdbx_")) return "sandbox";
  return envVar === "production" ? "production" : "sandbox";
}

export function paddleApiBase(
  apiKey: string | undefined = process.env.PADDLE_API_KEY,
  envVar: string | undefined = process.env.NEXT_PUBLIC_PADDLE_ENV
): string {
  return resolvePaddleEnvironment(apiKey, envVar) === "production"
    ? "https://api.paddle.com"
    : "https://sandbox-api.paddle.com";
}

/** True only for a real Paddle subscription id (sub_…), never txn_/ctm_/empty. */
export function isPaddleSubscriptionId(id: string | null | undefined): id is string {
  return typeof id === "string" && /^sub_[a-z0-9]+$/i.test(id.trim());
}

/**
 * A Paddle API failure with the HTTP status and Paddle's machine-readable
 * error code preserved, so callers can map known states (already canceled,
 * already scheduled, not found) instead of collapsing everything to a 500.
 * The message never contains the API key.
 */
export class PaddleApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string;

  constructor(status: number, code: string, detail: string) {
    super(`Paddle API error ${status} (${code}): ${detail}`);
    this.name = "PaddleApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export async function paddleRequest(path: string, options: RequestInit = {}) {
  const apiKey = process.env.PADDLE_API_KEY;
  if (!apiKey) {
    throw new PaddleApiError(0, "paddle_not_configured", "PADDLE_API_KEY is not set");
  }

  const res = await fetch(`${paddleApiBase(apiKey)}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let code = "paddle_api_error";
    let detail = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as {
        error?: { code?: string; detail?: string; message?: string };
      };
      if (parsed.error?.code) code = parsed.error.code;
      detail = parsed.error?.detail ?? parsed.error?.message ?? detail;
    } catch {
      // Non-JSON error body — keep the truncated text as the detail.
    }
    throw new PaddleApiError(res.status, code, detail);
  }
  return res.json();
}

// ── Checkout ─────────────────────────────────────────────────────────────────

export async function paddleCreateCheckout({
  priceId,
  customerEmail,
  teamId,
  successUrl,
}: {
  priceId: string;
  customerEmail: string;
  teamId: string;
  successUrl: string;
}) {
  if (!priceId) throw new Error("Paddle price ID is not configured for this plan/interval");

  return paddleRequest("/transactions", {
    method: "POST",
    body: JSON.stringify({
      items: [{ price_id: priceId, quantity: 1 }],
      customer: { email: customerEmail },
      custom_data: { teamId },
      checkout: { url: successUrl },
    }),
  });
}

// ── Subscription management ───────────────────────────────────────────────────

export async function paddleCancelSubscription(
  subscriptionId: string,
  effectiveFrom: "next_billing_period" | "immediately" = "next_billing_period"
) {
  if (!isPaddleSubscriptionId(subscriptionId)) {
    // Never send a transaction/customer/placeholder id to the cancel
    // endpoint — Paddle can only answer 404, which used to surface to the
    // user as a generic "Failed to cancel subscription".
    throw new PaddleApiError(
      0,
      "invalid_subscription_id",
      "Stored externalId is not a Paddle subscription id"
    );
  }
  return paddleRequest(`/subscriptions/${subscriptionId}/cancel`, {
    method: "POST",
    body: JSON.stringify({ effective_from: effectiveFrom }),
  });
}

/**
 * Clear a pending scheduled change (e.g. a scheduled cancellation) so the
 * subscription can be changed again — required before converting a
 * scheduled cancel into an immediate one when Paddle locks the
 * subscription with subscription_locked_pending_changes.
 */
export async function paddleClearScheduledChange(subscriptionId: string) {
  if (!isPaddleSubscriptionId(subscriptionId)) {
    throw new PaddleApiError(
      0,
      "invalid_subscription_id",
      "Stored externalId is not a Paddle subscription id"
    );
  }
  return paddleRequest(`/subscriptions/${subscriptionId}`, {
    method: "PATCH",
    body: JSON.stringify({ scheduled_change: null }),
  });
}

export async function paddleGetSubscription(subscriptionId: string) {
  return paddleRequest(`/subscriptions/${subscriptionId}`);
}

/**
 * List a customer's subscriptions — the recovery path when the stored
 * externalId is missing/wrong (e.g. a transaction id written by an older
 * checkout-sync fallback). Returns the raw Paddle subscription objects.
 */
export async function paddleListCustomerSubscriptions(customerId: string) {
  const json = await paddleRequest(
    `/subscriptions?customer_id=${encodeURIComponent(customerId)}&per_page=50`
  );
  return Array.isArray(json?.data) ? json.data : [];
}

export async function paddlePauseSubscription(subscriptionId: string) {
  return paddleRequest(`/subscriptions/${subscriptionId}/pause`, { method: "POST" });
}

export async function paddleResumeSubscription(subscriptionId: string) {
  return paddleRequest(`/subscriptions/${subscriptionId}/resume`, { method: "POST" });
}

// ── Price fetching ────────────────────────────────────────────────────────────

/**
 * Fetches a single price object from Paddle.
 * Returns null if the price ID is empty or the fetch fails.
 */
export async function paddleGetPrice(priceId: string): Promise<PaddlePrice | null> {
  if (!priceId) return null;
  try {
    const json = await paddleRequest(`/prices/${priceId}`);
    return json.data ?? null;
  } catch {
    return null;
  }
}

export interface PaddlePrice {
  id: string;
  description: string;
  unit_price: { amount: string; currency_code: string };
  billing_cycle: { interval: string; frequency: number } | null;
  trial_period: { interval: string; frequency: number } | null;
}

/**
 * Fetches all 12 configured prices from Paddle in parallel.
 * Skips any price IDs that are empty (not yet configured).
 * Returns a map of priceId → PaddlePrice.
 */
export async function paddleFetchAllPrices(): Promise<Record<string, PaddlePrice>> {
  const ids = Object.values(getAllPriceIds()).filter(Boolean);
  const results = await Promise.allSettled(ids.map((id) => paddleGetPrice(id)));

  const map: Record<string, PaddlePrice> = {};
  ids.forEach((id, i) => {
    const r = results[i];
    if (r.status === "fulfilled" && r.value) {
      map[id] = r.value;
    }
  });
  return map;
}
