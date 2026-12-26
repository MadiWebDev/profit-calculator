import "./setup-env";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  AmazonApiError,
  AmazonClient,
  buildAmazonConsentUrl,
  exchangeAmazonCode,
  fetchAllPages,
  getValidAmazonToken,
  isValidAmazonMarketplace,
  refreshAmazonAccessToken,
} from "@/lib/amazon";
import {
  mapAmazonOrder,
  mapAmazonStatus,
  parseAmazonFinancialEvents,
} from "@/lib/sync/amazon";
import { STORE_SYNC_LOADERS, SYNCABLE_PLATFORMS, getStoreSyncer } from "@/lib/sync/dispatch";
import { missingEnvVars } from "@/lib/store-platforms";
import { encrypt, safeDecrypt } from "@/lib/encryption";

const mockStoreUpdate = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@/models/Store", () => ({
  default: { findByIdAndUpdate: mockStoreUpdate },
}));
vi.mock("@/lib/db", () => ({
  connectDB: vi.fn().mockResolvedValue({}),
}));

function jsonResponse(
  body: unknown,
  opts: { status?: number; headers?: Record<string, string> } = {}
): Response {
  const status = opts.status ?? 200;
  const headers = new Map(
    Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new ArrayBuffer(0),
  } as unknown as Response;
}

beforeEach(() => {
  mockStoreUpdate.mockClear();
  process.env.AMAZON_SP_API_APP_ID = "amzn1.sp.solution.test-app";
  process.env.AMAZON_SP_API_CLIENT_ID = "amzn1.application-oa2-client.test";
  process.env.AMAZON_SP_API_CLIENT_SECRET = "test-client-secret";
});

// ─── Consent URL + registry validation ───────────────────────────────────────

describe("buildAmazonConsentUrl", () => {
  it("uses the regional Seller Central host and application_id", () => {
    expect(
      buildAmazonConsentUrl({ region: "na", applicationId: "app-1", state: "st" })
    ).toBe(
      "https://sellercentral.amazon.com/apps/authorize/consent?application_id=app-1&state=st"
    );
    expect(
      buildAmazonConsentUrl({ region: "eu", applicationId: "app-1", state: "st" })
    ).toContain("https://sellercentral-europe.amazon.com/apps/authorize/consent?");
    expect(
      buildAmazonConsentUrl({ region: "fe", applicationId: "app-1", state: "st" })
    ).toContain("https://sellercentral.amazon.co.jp/apps/authorize/consent?");
  });

  it("adds version=beta only for draft apps", () => {
    const draft = buildAmazonConsentUrl({
      region: "na",
      applicationId: "app-1",
      state: "st",
      version: "beta",
    });
    expect(draft).toContain("version=beta");
    const pub = buildAmazonConsentUrl({ region: "na", applicationId: "app-1", state: "st" });
    expect(pub).not.toContain("version=");
  });
});

describe("marketplace validation", () => {
  it("accepts registry marketplaces in their region only", () => {
    expect(isValidAmazonMarketplace("na", "ATVPDKIKX0DER")).toBe(true);
    expect(isValidAmazonMarketplace("eu", "ATVPDKIKX0DER")).toBe(false);
    expect(isValidAmazonMarketplace("na", "NOPE")).toBe(false);
    expect(isValidAmazonMarketplace("xx", "ATVPDKIKX0DER")).toBe(false);
  });

  it("registry requires APP_ID alongside LWA credentials", () => {
    expect(missingEnvVars("amazon", {})).toEqual([
      "AMAZON_SP_API_APP_ID",
      "AMAZON_SP_API_CLIENT_ID",
      "AMAZON_SP_API_CLIENT_SECRET",
    ]);
  });
});

// ─── LWA token exchange / refresh ────────────────────────────────────────────

describe("LWA tokens", () => {
  it("exchanges the consent code with redirect_uri", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 })
    );
    const tokens = await exchangeAmazonCode(
      "spapi-code",
      "https://getprofitcalc.com/api/stores/amazon/callback",
      fetchFn as unknown as typeof fetch
    );
    expect(tokens).toEqual({ accessToken: "at-1", refreshToken: "rt-1", expiresIn: 3600 });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://api.amazon.com/auth/o2/token");
    const form = new URLSearchParams(init.body as string);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("spapi-code");
    expect(form.get("redirect_uri")).toBe(
      "https://getprofitcalc.com/api/stores/amazon/callback"
    );
    expect(form.get("client_id")).toBe("amzn1.application-oa2-client.test");
  });

  it("refreshes with grant_type=refresh_token", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(jsonResponse({ access_token: "at-2", expires_in: 3600 }));
    const tokens = await refreshAmazonAccessToken("rt-1", fetchFn as unknown as typeof fetch);
    expect(tokens.accessToken).toBe("at-2");
    expect(tokens.refreshToken).toBeUndefined();
    const form = new URLSearchParams(fetchFn.mock.calls[0][1].body as string);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("rt-1");
  });

  it("maps LWA errors to a typed AmazonApiError with the error code", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse(
        { error: "invalid_grant", error_description: "code expired" },
        { status: 400 }
      )
    );
    await expect(
      exchangeAmazonCode("bad", "https://x/cb", fetchFn as unknown as typeof fetch)
    ).rejects.toMatchObject({ name: "AmazonApiError", status: 400, code: "invalid_grant" });
  });

  it("fails honestly when credentials are not configured", async () => {
    delete process.env.AMAZON_SP_API_CLIENT_ID;
    await expect(refreshAmazonAccessToken("rt")).rejects.toMatchObject({
      code: "not_configured",
    });
  });
});

describe("getValidAmazonToken", () => {
  const baseStore = {
    _id: "507f1f77bcf86cd799439011" as never,
    accessToken: encrypt("stored-access"),
    refreshToken: encrypt("stored-refresh"),
    tokenExpiresAt: new Date(Date.now() + 3600_000),
  };

  it("returns the stored token while valid, without a network call", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(getValidAmazonToken(baseStore)).resolves.toBe("stored-access");
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("refreshes when expired and persists rotated tokens encrypted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 })
      )
    );
    const expired = { ...baseStore, tokenExpiresAt: new Date(Date.now() - 1000) };
    await expect(getValidAmazonToken(expired)).resolves.toBe("new-access");
    expect(mockStoreUpdate).toHaveBeenCalledTimes(1);
    const update = mockStoreUpdate.mock.calls[0][1];
    expect(safeDecrypt(update.accessToken)).toBe("new-access");
    expect(safeDecrypt(update.refreshToken)).toBe("new-refresh");
    expect(update.tokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
    vi.unstubAllGlobals();
  });

  it("keeps the stored refresh token when LWA does not rotate it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ access_token: "new-access", expires_in: 3600 }))
    );
    const expired = { ...baseStore, tokenExpiresAt: new Date(Date.now() - 1000) };
    await getValidAmazonToken(expired);
    const update = mockStoreUpdate.mock.calls[0][1];
    expect(update.refreshToken).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("throws a typed error when expired with no refresh token", async () => {
    const noRefresh = {
      ...baseStore,
      refreshToken: null,
      tokenExpiresAt: new Date(Date.now() - 1000),
    };
    await expect(getValidAmazonToken(noRefresh)).rejects.toMatchObject({
      code: "no_refresh_token",
    });
  });
});

// ─── SP-API client: retry, pacing, error mapping ─────────────────────────────

describe("AmazonClient", () => {
  it("sends x-amz-access-token to the regional endpoint", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ payload: { Orders: [] } }));
    const client = new AmazonClient("eu", "tok", {
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async () => {},
    });
    await client.get("/orders/v0/orders", { MarketplaceIds: "A1F83G8C2ARO7P" });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(
      "https://sellingpartnerapi-eu.amazon.com/orders/v0/orders?MarketplaceIds=A1F83G8C2ARO7P"
    );
    expect(init.headers["x-amz-access-token"]).toBe("tok");
  });

  it("retries 429 honouring Retry-After, then succeeds", async () => {
    const sleeps: number[] = [];
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, { status: 429, headers: { "retry-after": "7" } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    const client = new AmazonClient("na", "tok", {
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async (ms) => { sleeps.push(ms); },
    });
    await expect(client.get("/orders/v0/orders")).resolves.toEqual({ ok: true });
    expect(sleeps).toEqual([7000]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("backs off exponentially on 5xx and gives up with a typed error", async () => {
    const sleeps: number[] = [];
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({}, { status: 503 }));
    const client = new AmazonClient("na", "tok", {
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async (ms) => { sleeps.push(ms); },
      maxAttempts: 3,
    });
    await expect(client.get("/orders/v0/orders")).rejects.toMatchObject({
      name: "AmazonApiError",
      status: 503,
    });
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("maps 4xx error bodies without retrying", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse(
        { errors: [{ code: "Unauthorized", message: "Access denied" }] },
        { status: 403 }
      )
    );
    const client = new AmazonClient("na", "tok", {
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async () => {},
    });
    const err = await client.get("/orders/v0/orders").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AmazonApiError);
    expect((err as AmazonApiError).code).toBe("Unauthorized");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("paces per-operation: burst first, then the sustained rate", async () => {
    const sleeps: number[] = [];
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ payload: [] }));
    const client = new AmazonClient("na", "tok", {
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async (ms) => { sleeps.push(ms); },
      nowFn: () => 1_000_000, // frozen clock: no refill
    });
    // getMarketplaceParticipations burst = 15
    for (let i = 0; i < 15; i++) {
      await client.get("/sellers/v1/marketplaceParticipations");
    }
    expect(sleeps).toEqual([]);
    // A different operation has its own bucket — no wait.
    await client.get("/orders/v0/orders");
    expect(sleeps).toEqual([]);
    // 16th participations call waits ~1/0.0167s for a token.
    await client.get("/sellers/v1/marketplaceParticipations");
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(50_000);
  });
});

describe("fetchAllPages", () => {
  it("follows NextToken until exhausted", async () => {
    const pages = [
      { items: [1, 2], nextToken: "t2" },
      { items: [3], nextToken: "t3" },
      { items: [4] },
    ];
    const seen: (string | undefined)[] = [];
    const run = await fetchAllPages(async (token) => {
      seen.push(token);
      return pages[seen.length - 1];
    }, 10);
    expect(seen).toEqual([undefined, "t2", "t3"]);
    expect(run).toEqual({ items: [1, 2, 3, 4], pages: 3, truncated: false });
  });

  it("reports truncation at maxPages instead of pretending completeness", async () => {
    const run = await fetchAllPages(
      async () => ({ items: [1], nextToken: "more" }),
      2
    );
    expect(run.pages).toBe(2);
    expect(run.truncated).toBe(true);
  });
});

// ─── Order mapping ───────────────────────────────────────────────────────────

const ctx = {
  teamId: "507f1f77bcf86cd799439011",
  storeId: "507f1f77bcf86cd799439012",
  storeCurrency: "USD",
  cogsByKey: new Map([["SKU-1", 6]]),
};

const money = (Amount: string, CurrencyCode = "USD") => ({ Amount, CurrencyCode });

describe("mapAmazonOrder", () => {
  const items = [
    {
      ASIN: "B001TEST",
      SellerSKU: "SKU-1",
      Title: "Widget",
      QuantityOrdered: 2,
      ItemPrice: money("40.00"),
      ShippingPrice: money("5.00"),
      ItemTax: money("3.20"),
      ShippingTax: money("0.40"),
      PromotionDiscount: money("4.00"),
      ShippingDiscount: money("1.00"),
    },
  ];

  it("maps money per the contract: gross tax-exclusive incl. shipping, memos separate", () => {
    const mapped = mapAmazonOrder(
      {
        AmazonOrderId: "111-2222222-3333333",
        PurchaseDate: "2026-12-01T10:00:00Z",
        OrderStatus: "Shipped",
        OrderTotal: money("43.60"), // 40 + 5 + 3.60 tax − 5 discounts
      },
      items,
      ctx
    );
    expect(mapped.externalId).toBe("111-2222222-3333333");
    expect(mapped.grossRevenue).toBe(40);
    expect(mapped.taxes).toBe(3.6);
    expect(mapped.discounts).toBe(5);
    expect(mapped.shippingRevenue).toBe(4);
    expect(mapped.currency).toBe("USD");
    expect(mapped.status).toBe("fulfilled");
    // Fees/refunds come from the Finances pass — undefined preserves stored.
    expect(mapped.transactionFees).toBeUndefined();
    expect(mapped.refundAmount).toBeUndefined();
    expect(mapped.lineItems?.[0]).toMatchObject({
      productId: "B001TEST",
      sku: "SKU-1",
      quantity: 2,
      price: 20,
      cogs: 6,
      totalRevenue: 36,
      totalCogs: 12,
    });
    expect(mapped.totalCogs).toBe(12);
  });

  it("computes gross from items while Pending (no OrderTotal)", () => {
    const mapped = mapAmazonOrder(
      { AmazonOrderId: "111-pending", PurchaseDate: "2026-12-02T10:00:00Z", OrderStatus: "Pending" },
      items,
      ctx
    );
    expect(mapped.grossRevenue).toBe(40);
    expect(mapped.status).toBe("pending");
  });

  it("falls back to store currency and 0 COGS for unknown items", () => {
    const mapped = mapAmazonOrder(
      { AmazonOrderId: "111-x", PurchaseDate: "2026-12-02T10:00:00Z", OrderStatus: "Unshipped" },
      [{ ASIN: "B999", SellerSKU: "UNKNOWN", Title: "Mystery", QuantityOrdered: 1, ItemPrice: { Amount: "10.00" } }],
      { ...ctx, storeCurrency: "GBP" }
    );
    expect(mapped.currency).toBe("GBP");
    expect(mapped.totalCogs).toBe(0);
    expect(mapped.status).toBe("fulfilled");
  });

  it("maps statuses, unknown → pending (never fake-fulfilled)", () => {
    expect(mapAmazonStatus("Canceled")).toBe("cancelled");
    expect(mapAmazonStatus("PartiallyShipped")).toBe("fulfilled");
    expect(mapAmazonStatus("SomethingNew")).toBe("pending");
    expect(mapAmazonStatus(undefined)).toBe("pending");
  });
});

// ─── Financial events ────────────────────────────────────────────────────────

describe("parseAmazonFinancialEvents", () => {
  it("nets shipment fees against refund fee credits; refund excludes tax", () => {
    const fees = parseAmazonFinancialEvents({
      ShipmentEventList: [
        {
          AmazonOrderId: "111-1",
          PostedDate: "2026-12-05T00:00:00Z",
          ShipmentFeeList: [{ FeeType: "ClosingFee", FeeAmount: money("-1.00") }],
          ShipmentItemList: [
            {
              ItemFeeList: [
                { FeeType: "Commission", FeeAmount: money("-6.00") },
                { FeeType: "FBAPerUnitFulfillmentFee", FeeAmount: money("-3.50") },
              ],
              ItemChargeList: [
                { ChargeType: "Principal", ChargeAmount: money("40.00") },
                { ChargeType: "Tax", ChargeAmount: money("3.20") },
              ],
            },
          ],
        },
      ],
      RefundEventList: [
        {
          AmazonOrderId: "111-1",
          PostedDate: "2026-12-20T00:00:00Z",
          ShipmentItemAdjustmentList: [
            {
              ItemFeeAdjustmentList: [
                { FeeType: "Commission", FeeAmount: money("2.70") },
              ],
              ItemChargeAdjustmentList: [
                { ChargeType: "Principal", ChargeAmount: money("-18.00") },
                { ChargeType: "ShippingCharge", ChargeAmount: money("-2.00") },
                { ChargeType: "Tax", ChargeAmount: money("-1.60") },
              ],
            },
          ],
        },
      ],
    });
    const entry = fees.get("111-1");
    expect(entry?.transactionFees).toBe(7.8); // 1 + 6 + 3.5 − 2.7
    expect(entry?.refundAmount).toBe(20); // principal + shipping, tax excluded
    expect(entry?.currency).toBe("USD");
  });

  it("clamps fee credits without the original fee at 0 (window edge)", () => {
    const fees = parseAmazonFinancialEvents({
      RefundEventList: [
        {
          AmazonOrderId: "111-2",
          ShipmentItemAdjustmentList: [
            {
              ItemFeeAdjustmentList: [{ FeeType: "Commission", FeeAmount: money("2.00") }],
              ItemChargeAdjustmentList: [
                { ChargeType: "Principal", ChargeAmount: money("-10.00") },
              ],
            },
          ],
        },
      ],
    });
    expect(fees.get("111-2")?.transactionFees).toBe(0);
    expect(fees.get("111-2")?.refundAmount).toBe(10);
  });

  it("leaves fees/refund undefined when no components were seen", () => {
    const fees = parseAmazonFinancialEvents({
      ShipmentEventList: [{ AmazonOrderId: "111-3", ShipmentItemList: [{}] }],
    });
    expect(fees.get("111-3")?.transactionFees).toBeUndefined();
    expect(fees.get("111-3")?.refundAmount).toBeUndefined();
  });
});

// ─── Dispatch registration ───────────────────────────────────────────────────

describe("dispatch", () => {
  it("registers the amazon loader so cron/manual sync pick it up", async () => {
    expect(STORE_SYNC_LOADERS.amazon).toBeTypeOf("function");
    expect(SYNCABLE_PLATFORMS).toContain("amazon");
    const syncer = await getStoreSyncer("amazon");
    expect(syncer).toBeTypeOf("function");
  });
});
