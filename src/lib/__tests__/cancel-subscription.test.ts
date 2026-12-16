/**
 * Cancel-subscription flow + Paddle billing helpers.
 *
 * Regression context (2026-12-16): clicking Cancel on a Starter record
 * whose externalId was not a Paddle subscription id (legacy checkout-sync
 * stored the transaction id) produced a generic 500 "Failed to cancel
 * subscription". These tests pin every known state to an honest outcome.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  PaddleApiError,
  isPaddleSubscriptionId,
  paddleCancelSubscription,
  resolvePaddleEnvironment,
  paddleApiBase,
} from "@/lib/billing";
import {
  cancelSubscriptionFlow,
  type CancelDeps,
  type CancelSubRecord,
} from "@/lib/cancel-subscription";

const liveSub = {
  id: "sub_01abc",
  status: "active",
  scheduled_change: null,
  current_billing_period: { starts_at: "2026-12-01T00:00:00Z", ends_at: "2027-01-01T00:00:00Z" },
};

function deps(overrides: Partial<CancelDeps> = {}): CancelDeps {
  return {
    getSubscription: vi.fn(async () => ({ data: liveSub })),
    cancelSubscription: vi.fn(async () => ({
      data: {
        ...liveSub,
        scheduled_change: { action: "cancel", effective_at: "2027-01-01T00:00:00Z" },
      },
    })),
    listCustomerSubscriptions: vi.fn(async () => []),
    ...overrides,
  };
}

const record = (overrides: Partial<CancelSubRecord> = {}): CancelSubRecord => ({
  externalId: "sub_01abc",
  customerId: "ctm_01abc",
  status: "active",
  cancelAtPeriodEnd: false,
  ...overrides,
});

describe("billing helpers", () => {
  it("recognises only real subscription ids", () => {
    expect(isPaddleSubscriptionId("sub_01abc")).toBe(true);
    expect(isPaddleSubscriptionId("txn_01abc")).toBe(false);
    expect(isPaddleSubscriptionId("ctm_01abc")).toBe(false);
    expect(isPaddleSubscriptionId("")).toBe(false);
    expect(isPaddleSubscriptionId(null)).toBe(false);
    expect(isPaddleSubscriptionId(undefined)).toBe(false);
  });

  it("derives environment from the API key prefix, env var as fallback", () => {
    expect(resolvePaddleEnvironment("pdl_live_apikey_x", "sandbox")).toBe("production");
    expect(resolvePaddleEnvironment("pdl_sdbx_apikey_x", "production")).toBe("sandbox");
    expect(resolvePaddleEnvironment("unknown-format", "production")).toBe("production");
    expect(resolvePaddleEnvironment(undefined, undefined)).toBe("sandbox");
    expect(paddleApiBase("pdl_live_apikey_x", "sandbox")).toBe("https://api.paddle.com");
    expect(paddleApiBase("pdl_sdbx_apikey_x", "production")).toBe(
      "https://sandbox-api.paddle.com"
    );
  });

  it("refuses to call Paddle cancel with a transaction id", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(paddleCancelSubscription("txn_01abc")).rejects.toMatchObject({
      code: "invalid_subscription_id",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("paddleCancelSubscription request shape", () => {
  const prevKey = process.env.PADDLE_API_KEY;
  beforeEach(() => {
    process.env.PADDLE_API_KEY = "pdl_live_apikey_test";
  });
  afterEach(() => {
    if (prevKey === undefined) delete process.env.PADDLE_API_KEY;
    else process.env.PADDLE_API_KEY = prevKey;
    vi.unstubAllGlobals();
  });

  it("POSTs effective_from next_billing_period to the live API with bearer auth", async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: liveSub }),
    }));
    vi.stubGlobal("fetch", fetchSpy);
    await paddleCancelSubscription("sub_01abc");
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.paddle.com/subscriptions/sub_01abc/cancel");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ effective_from: "next_billing_period" });
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer pdl_live_apikey_test"
    );
  });

  it("preserves Paddle status + error code on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 404,
        text: async () =>
          JSON.stringify({
            error: { code: "subscription_not_found", detail: "Subscription not found" },
          }),
      }))
    );
    await expect(paddleCancelSubscription("sub_missing")).rejects.toMatchObject({
      status: 404,
      code: "subscription_not_found",
    });
  });
});

describe("cancelSubscriptionFlow", () => {
  it("cancels a real paid subscription at period end", async () => {
    const d = deps();
    const out = await cancelSubscriptionFlow(record(), d);
    expect(out.httpStatus).toBe(200);
    expect(out.body.success).toBe(true);
    expect(out.body.cancelAtPeriodEnd).toBe(true);
    expect(out.patch.cancelAtPeriodEnd).toBe(true);
    expect(out.audit).toBe(true);
    expect(d.cancelSubscription).toHaveBeenCalledWith("sub_01abc", "next_billing_period");
  });

  it("is idempotent when already scheduled locally — no Paddle call", async () => {
    const d = deps();
    const out = await cancelSubscriptionFlow(
      record({ cancelAtPeriodEnd: true, currentPeriodEnd: "2027-01-01T00:00:00Z" }),
      d
    );
    expect(out.httpStatus).toBe(200);
    expect(out.body.alreadyScheduled).toBe(true);
    expect(d.getSubscription).not.toHaveBeenCalled();
    expect(d.cancelSubscription).not.toHaveBeenCalled();
  });

  it("is idempotent when already cancelled locally — no Paddle call", async () => {
    const d = deps();
    const out = await cancelSubscriptionFlow(record({ status: "cancelled" }), d);
    expect(out.httpStatus).toBe(200);
    expect(out.body.alreadyCanceled).toBe(true);
    expect(out.downgradeToFree).toBe(true);
    expect(d.cancelSubscription).not.toHaveBeenCalled();
  });

  it("reconciles a portal-side scheduled cancel instead of erroring", async () => {
    const d = deps({
      getSubscription: vi.fn(async () => ({
        data: {
          ...liveSub,
          scheduled_change: { action: "cancel", effective_at: "2027-01-01T00:00:00Z" },
        },
      })),
    });
    const out = await cancelSubscriptionFlow(record(), d);
    expect(out.httpStatus).toBe(200);
    expect(out.body.alreadyScheduled).toBe(true);
    expect(out.patch.cancelAtPeriodEnd).toBe(true);
    expect(d.cancelSubscription).not.toHaveBeenCalled();
  });

  it("reconciles a Paddle-side canceled subscription", async () => {
    const d = deps({
      getSubscription: vi.fn(async () => ({ data: { ...liveSub, status: "canceled" } })),
    });
    const out = await cancelSubscriptionFlow(record(), d);
    expect(out.httpStatus).toBe(200);
    expect(out.body.alreadyCanceled).toBe(true);
    expect(out.patch.status).toBe("cancelled");
    expect(out.downgradeToFree).toBe(true);
  });

  it("maps subscription_locked_pending_changes to already-scheduled", async () => {
    const d = deps({
      cancelSubscription: vi.fn(async () => {
        throw new PaddleApiError(400, "subscription_locked_pending_changes", "pending");
      }),
    });
    const out = await cancelSubscriptionFlow(record(), d);
    expect(out.httpStatus).toBe(200);
    expect(out.body.alreadyScheduled).toBe(true);
    expect(out.patch.cancelAtPeriodEnd).toBe(true);
  });

  it("maps canceled-action errors to already-canceled", async () => {
    const d = deps({
      cancelSubscription: vi.fn(async () => {
        throw new PaddleApiError(400, "subscription_is_canceled_action_invalid", "canceled");
      }),
    });
    const out = await cancelSubscriptionFlow(record(), d);
    expect(out.httpStatus).toBe(200);
    expect(out.body.alreadyCanceled).toBe(true);
  });

  it("cancels a paused subscription immediately (Paddle rejects next_billing_period)", async () => {
    const d = deps({
      getSubscription: vi.fn(async () => ({ data: { ...liveSub, status: "paused" } })),
      cancelSubscription: vi.fn(async () => ({ data: { ...liveSub, status: "canceled" } })),
    });
    const out = await cancelSubscriptionFlow(record({ status: "paused" }), d);
    expect(d.cancelSubscription).toHaveBeenCalledWith("sub_01abc", "immediately");
    expect(out.httpStatus).toBe(200);
    expect(out.patch.status).toBe("cancelled");
    expect(out.downgradeToFree).toBe(true);
  });

  // The reported production state: $0 Starter record, externalId is a
  // transaction id, Paddle has no subscription for the customer.
  it("ends a local-only record (txn_ externalId, nothing at Paddle) without a 500", async () => {
    const d = deps({ listCustomerSubscriptions: vi.fn(async () => []) });
    const out = await cancelSubscriptionFlow(
      record({ externalId: "txn_01abc", amount: 0 } as Partial<CancelSubRecord>),
      d
    );
    expect(out.httpStatus).toBe(200);
    expect(out.body.localOnly).toBe(true);
    expect(out.patch.status).toBe("cancelled");
    expect(out.downgradeToFree).toBe(true);
    expect(d.cancelSubscription).not.toHaveBeenCalled();
    expect(d.getSubscription).not.toHaveBeenCalled();
  });

  it("ends a record with missing externalId and no customer locally", async () => {
    const d = deps();
    const out = await cancelSubscriptionFlow(
      record({ externalId: "", customerId: "" }),
      d
    );
    expect(out.httpStatus).toBe(200);
    expect(out.body.localOnly).toBe(true);
    expect(d.listCustomerSubscriptions).not.toHaveBeenCalled();
  });

  it("repairs a txn_ externalId from Paddle and cancels the real subscription", async () => {
    const d = deps({
      listCustomerSubscriptions: vi.fn(async () => [liveSub]),
    });
    const out = await cancelSubscriptionFlow(record({ externalId: "txn_01abc" }), d);
    expect(out.httpStatus).toBe(200);
    expect(out.body.cancelAtPeriodEnd).toBe(true);
    expect(out.patch.externalId).toBe("sub_01abc");
    expect(d.cancelSubscription).toHaveBeenCalledWith("sub_01abc", "next_billing_period");
  });

  it("recovers by customer when Paddle 404s the stored id (wrong environment)", async () => {
    const d = deps({
      getSubscription: vi.fn(async () => {
        throw new PaddleApiError(404, "subscription_not_found", "not found");
      }),
      listCustomerSubscriptions: vi.fn(async () => [liveSub]),
    });
    const out = await cancelSubscriptionFlow(record({ externalId: "sub_sandbox1" }), d);
    expect(out.httpStatus).toBe(200);
    expect(out.patch.externalId).toBe("sub_01abc");
    expect(d.cancelSubscription).toHaveBeenCalled();
  });

  it("404 id + no Paddle subscription for customer ends locally, no 500", async () => {
    const d = deps({
      getSubscription: vi.fn(async () => {
        throw new PaddleApiError(404, "subscription_not_found", "not found");
      }),
      listCustomerSubscriptions: vi.fn(async () => []),
    });
    const out = await cancelSubscriptionFlow(record(), d);
    expect(out.httpStatus).toBe(200);
    expect(out.body.localOnly).toBe(true);
  });

  it("Paddle auth failure is a specific 502 and leaves local state untouched", async () => {
    const d = deps({
      getSubscription: vi.fn(async () => {
        throw new PaddleApiError(401, "authentication_malformed", "bad key");
      }),
    });
    const out = await cancelSubscriptionFlow(record(), d);
    expect(out.httpStatus).toBe(502);
    expect(String(out.body.error)).toContain("not configured correctly");
    expect(out.patch).toEqual({});
    expect(out.downgradeToFree).toBe(false);
    expect(out.paddleError).toEqual({ status: 401, code: "authentication_malformed" });
  });

  it("renewal lock is a retryable specific message, not a generic 500", async () => {
    const d = deps({
      cancelSubscription: vi.fn(async () => {
        throw new PaddleApiError(409, "subscription_locked_renewal", "renewing");
      }),
    });
    const out = await cancelSubscriptionFlow(record(), d);
    expect(out.httpStatus).toBe(502);
    expect(String(out.body.error)).toContain("being renewed");
    expect(out.patch).toEqual({});
  });
});
