import "./setup-env";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "crypto";
import {
  EBAY_SCOPES,
  EbayApiError,
  aggregateEbayFees,
  buildEbayAuthUrl,
  ebayDeletionChallengeResponse,
  ebayFetch,
  ebayMarketplaceCurrency,
  ebayOrderPages,
  exchangeEbayCode,
  isValidEbayMarketplace,
  mapEbayOrder,
  mapEbayOrderStatus,
  missingEbayEnvVars,
  refreshEbayAccessToken,
  type EbayOrder,
} from "@/lib/ebay";

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

beforeEach(() => {
  process.env.EBAY_CLIENT_ID = "test-client-id";
  process.env.EBAY_CLIENT_SECRET = "test-client-secret";
  process.env.EBAY_RUNAME = "Test_RuName-abc";
});
afterEach(() => vi.restoreAllMocks());

describe("auth URL / RuName", () => {
  it("uses RuName as redirect_uri and urlencodes scopes", () => {
    const url = new URL(
      buildEbayAuthUrl({ clientId: "cid", runame: "My_RuName-1", state: "st" })
    );
    expect(url.origin + url.pathname).toBe("https://auth.ebay.com/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe("My_RuName-1");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("scope")).toBe(EBAY_SCOPES.join(" "));
    expect(EBAY_SCOPES).toContain("https://api.ebay.com/oauth/api_scope");
    expect(EBAY_SCOPES).toContain(
      "https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly"
    );
    expect(EBAY_SCOPES).toContain("https://api.ebay.com/oauth/api_scope/sell.finances");
  });

  it("reports missing env vars honestly incl. RuName", () => {
    expect(missingEbayEnvVars({})).toEqual([
      "EBAY_CLIENT_ID",
      "EBAY_CLIENT_SECRET",
      "EBAY_RUNAME",
    ]);
    expect(
      missingEbayEnvVars({ EBAY_CLIENT_ID: "x", EBAY_CLIENT_SECRET: "y", EBAY_RUNAME: " " })
    ).toEqual(["EBAY_RUNAME"]);
  });

  it("validates marketplace against registry + currency map", () => {
    expect(isValidEbayMarketplace("EBAY_GB")).toBe(true);
    expect(isValidEbayMarketplace("EBAY_XX")).toBe(false);
    expect(ebayMarketplaceCurrency("EBAY_GB")).toBe("GBP");
    expect(ebayMarketplaceCurrency("EBAY_DE")).toBe("EUR");
  });
});

describe("token exchange / refresh (mocked fetch)", () => {
  it("exchanges code with Basic auth and redirect_uri=RuName", async () => {
    const fetchMock = vi.fn(async () =>
      jsonRes({
        access_token: "at-1",
        refresh_token: "rt-1",
        expires_in: 7200,
        refresh_token_expires_in: 47304000,
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const tokens = await exchangeEbayCode("code-123");
    expect(tokens).toEqual({
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresIn: 7200,
      refreshTokenExpiresIn: 47304000,
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.ebay.com/identity/v1/oauth2/token");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from("test-client-id:test-client-secret").toString("base64")}`
    );
    const body = new URLSearchParams(init.body as string);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code-123");
    expect(body.get("redirect_uri")).toBe("Test_RuName-abc");
  });

  it("refresh sends grant_type + scopes and tolerates no rotation", async () => {
    const fetchMock = vi.fn(async () =>
      jsonRes({ access_token: "at-2", expires_in: 7200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const tokens = await refreshEbayAccessToken("rt-1");
    expect(tokens.accessToken).toBe("at-2");
    expect(tokens.refreshToken).toBeUndefined();
    const body = new URLSearchParams(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string
    );
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt-1");
    expect(body.get("scope")).toBe(EBAY_SCOPES.join(" "));
  });

  it("maps token errors to EbayApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonRes({ error: "invalid_grant", error_description: "code expired" }, 400)
      )
    );
    await expect(exchangeEbayCode("bad")).rejects.toMatchObject({
      name: "EbayApiError",
      status: 400,
    });
  });
});

const sampleOrder: EbayOrder = {
  orderId: "12-34567-89012",
  creationDate: "2026-12-20T10:00:00.000Z",
  orderFulfillmentStatus: "FULFILLED",
  orderPaymentStatus: "PAID",
  pricingSummary: {
    priceSubtotal: { value: "100.00", currency: "USD" },
    priceDiscount: { value: "10.00", currency: "USD" },
    deliveryCost: { value: "5.00", currency: "USD" },
    tax: { value: "7.60", currency: "USD" },
    total: { value: "102.60", currency: "USD" },
  },
  paymentSummary: {
    refunds: [
      { refundAmount: { value: "20.00", currency: "USD" }, refundStatus: "SUCCEEDED" },
      { refundAmount: { value: "5.00", currency: "USD" }, refundStatus: "PENDING" },
    ],
  },
  lineItems: [
    {
      lineItemId: "li-1",
      legacyItemId: "123456789",
      sku: "SKU-A",
      title: "Widget",
      quantity: 2,
      lineItemCost: { value: "90.00", currency: "USD" },
    },
  ],
  buyer: { username: "buyer1" },
};

describe("order mapping (money contract)", () => {
  it("grossRevenue = total − tax; shipping/discounts are memos", () => {
    const mapped = mapEbayOrder(sampleOrder, new Map([["SKU-A", 12.5]]));
    expect(mapped.grossRevenue).toBe(95.0); // 102.60 − 7.60, incl. shipping, net of discount
    expect(mapped.shippingRevenue).toBe(5);
    expect(mapped.discounts).toBe(10);
    expect(mapped.taxes).toBe(7.6);
    expect(mapped.refundAmount).toBe(20); // pending refund excluded
    expect(mapped.currency).toBe("USD");
    expect(mapped.status).toBe("fulfilled");
    expect(mapped.totalCogs).toBe(25);
    expect(mapped.lineItems[0]).toMatchObject({
      productId: "123456789",
      sku: "SKU-A",
      quantity: 2,
      price: 45,
      cogs: 12.5,
      totalRevenue: 90,
      totalCogs: 25,
    });
  });

  it("unknown SKU COGS is an honest 0", () => {
    expect(mapEbayOrder(sampleOrder).totalCogs).toBe(0);
  });

  it("status derivation", () => {
    const base = { orderId: "x" };
    expect(mapEbayOrderStatus({ ...base, orderPaymentStatus: "PENDING", orderFulfillmentStatus: "NOT_STARTED" })).toBe("pending");
    expect(mapEbayOrderStatus({ ...base, orderPaymentStatus: "PAID", orderFulfillmentStatus: "NOT_STARTED" })).toBe("pending");
    expect(mapEbayOrderStatus({ ...base, orderPaymentStatus: "PAID", orderFulfillmentStatus: "IN_PROGRESS" })).toBe("fulfilled");
    expect(mapEbayOrderStatus({ ...base, orderPaymentStatus: "FULLY_REFUNDED", orderFulfillmentStatus: "FULFILLED" })).toBe("refunded");
    expect(
      mapEbayOrderStatus({
        ...base,
        orderPaymentStatus: "PAID",
        orderFulfillmentStatus: "FULFILLED",
        cancelStatus: { cancelState: "CANCELED" },
      })
    ).toBe("cancelled");
  });
});

describe("finances fee aggregation", () => {
  it("sums sale fees, subtracts refund fee returns, reconstructs gross refund", () => {
    const fees = aggregateEbayFees([
      {
        transactionType: "SALE",
        orderId: "o1",
        amount: { value: "82.35", currency: "USD" },
        totalFeeBasisAmount: { value: "95.00", currency: "USD" },
        orderLineItems: [
          {
            marketplaceFees: [
              { feeType: "FINAL_VALUE_FEE", amount: { value: "-12.35", currency: "USD" } },
              { feeType: "FINAL_VALUE_FEE_FIXED_PER_ORDER", amount: { value: "-0.30", currency: "USD" } },
            ],
          },
        ],
      },
      {
        transactionType: "REFUND",
        orderId: "o1",
        amount: { value: "-17.40", currency: "USD" }, // net debit
        orderLineItems: [
          {
            marketplaceFees: [
              { feeType: "FINAL_VALUE_FEE", amount: { value: "2.60", currency: "USD" } },
            ],
          },
        ],
      },
      // Ignored: not an order transaction fee / no orderId
      { transactionType: "NON_SALE_CHARGE", orderId: "o1", amount: { value: "-3.00" } },
      { transactionType: "PAYOUT", amount: { value: "100.00" } },
      {
        transactionType: "CREDIT",
        orderId: "o2",
        amount: { value: "1.00" },
        orderLineItems: [
          { marketplaceFees: [{ feeType: "FINAL_VALUE_FEE", amount: { value: "1.00" } }] },
        ],
      },
    ]);
    expect(fees.get("o1")).toEqual({ transactionFees: 10.05, refundAmount: 20.0 });
    expect(fees.get("o2")?.transactionFees).toBe(0); // clamped, never negative
    expect(fees.size).toBe(2);
  });
});

describe("pagination + error mapping", () => {
  it("pages orders by offset until total exhausted, sends marketplace header", async () => {
    const page = (offset: number, n: number) =>
      jsonRes({
        orders: Array.from({ length: n }, (_, i) => ({ orderId: `o${offset + i}` })),
        total: 3,
        offset,
        limit: 2,
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(page(0, 2))
      .mockResolvedValueOnce(page(2, 1));
    vi.stubGlobal("fetch", fetchMock);

    const seen: string[] = [];
    for await (const p of ebayOrderPages("tok", "EBAY_GB", "creationdate:[2026-01-01T00:00:00.000Z..]", {
      limit: 2,
    })) {
      seen.push(...p.orders.map((o) => o.orderId));
    }
    expect(seen).toEqual(["o0", "o1", "o2"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("sell/fulfillment/v1/order");
    expect(url).toContain("offset=0");
    expect((init.headers as Record<string, string>)["X-EBAY-C-MARKETPLACE-ID"]).toBe("EBAY_GB");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("retries 429 then succeeds; 403 throws typed error with eBay message", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({}, 429, { "retry-after": "0" }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await ebayFetch("https://api.ebay.com/x", "tok", "EBAY_US", {}, {
      sleepFn: async () => undefined,
    });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonRes(
          { errors: [{ errorId: 1100, message: "Access denied", longMessage: "Finances scope not granted" }] },
          403
        )
      )
    );
    const err = await ebayFetch("https://api.ebay.com/x", "tok", "EBAY_US").catch((e) => e);
    expect(err).toBeInstanceOf(EbayApiError);
    expect(err.status).toBe(403);
    expect(err.ebayErrorId).toBe(1100);
    expect(err.message).toContain("Finances scope not granted");
  });
});

describe("account-deletion challenge", () => {
  it("SHA256(challengeCode + verificationToken + endpointUrl) hex", () => {
    const expected = createHash("sha256")
      .update("chal123" + "verify-token" + "https://getprofitcalc.com/api/webhooks/ebay/account-deletion")
      .digest("hex");
    expect(
      ebayDeletionChallengeResponse(
        "chal123",
        "verify-token",
        "https://getprofitcalc.com/api/webhooks/ebay/account-deletion"
      )
    ).toBe(expected);
  });
});
