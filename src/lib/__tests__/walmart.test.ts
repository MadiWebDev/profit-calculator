/**
 * Walmart Marketplace connector tests — auth URL + callback-uri
 * validation, token exchange/refresh, WM_* headers, order/fee
 * mapping, recon commission parsing, cursor pagination, 429/5xx
 * backoff. All HTTP is mocked; no live API calls.
 */
import "./setup-env";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Store persistence is mocked so token refresh can be asserted
// without a database; encryption itself is the real implementation.
vi.mock("@/lib/db", () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock("@/models/Store", () => ({
  default: { findByIdAndUpdate: vi.fn(async () => ({})) },
}));

import {
  WalmartApiError,
  buildWalmartAuthUrl,
  computeWalmartBackoffMs,
  exchangeWalmartCode,
  getValidWalmartToken,
  marketFromClientType,
  paginateWalmartOrders,
  refreshWalmartAccessToken,
  resolveWalmartAuthBase,
  storeWalmartMarket,
  walmartCredentials,
  walmartFetch,
  walmartMoneyToMajor,
  type WalmartOrder,
} from "@/lib/walmart";
import {
  fetchWalmartReconFees,
  isWalmartCommissionRow,
  mapWalmartOrder,
  mapWalmartStatus,
  parseReconFees,
  parseReconReportDates,
  walmartOrderMoney,
} from "@/lib/sync/walmart";
import { encrypt } from "@/lib/encryption";
import StoreModel from "@/models/Store";

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

beforeEach(() => {
  process.env.WALMART_CLIENT_ID = "test-client-id";
  process.env.WALMART_CLIENT_SECRET = "test-client-secret";
  delete process.env.WALMART_CONSUMER_CHANNEL_TYPE;
  vi.mocked(StoreModel.findByIdAndUpdate).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.WALMART_CLIENT_ID;
  delete process.env.WALMART_CLIENT_SECRET;
  delete process.env.WALMART_CONSUMER_CHANNEL_TYPE;
});

// ─── Credentials + markets ──────────────────────────────────────────────────

describe("walmartCredentials", () => {
  it("returns null when id/secret missing or blank", () => {
    expect(walmartCredentials({})).toBeNull();
    expect(
      walmartCredentials({ WALMART_CLIENT_ID: "id", WALMART_CLIENT_SECRET: "  " })
    ).toBeNull();
  });

  it("includes the optional consumer channel type only when set", () => {
    expect(
      walmartCredentials({ WALMART_CLIENT_ID: "id", WALMART_CLIENT_SECRET: "s" })
    ).toEqual({ clientId: "id", clientSecret: "s" });
    expect(
      walmartCredentials({
        WALMART_CLIENT_ID: "id",
        WALMART_CLIENT_SECRET: "s",
        WALMART_CONSUMER_CHANNEL_TYPE: "channel-1",
      })?.consumerChannelType
    ).toBe("channel-1");
  });
});

describe("markets", () => {
  it("maps clientType ↔ market", () => {
    expect(marketFromClientType("seller")).toBe("us");
    expect(marketFromClientType("seller-ca")).toBe("ca");
    expect(marketFromClientType("seller-mx")).toBe("mx");
    expect(marketFromClientType("buyer")).toBeNull();
    expect(marketFromClientType(null)).toBeNull();
  });

  it("reads the market from marketplaceId, then metadata, defaulting US", () => {
    expect(storeWalmartMarket({ marketplaceId: "ca" })).toBe("ca");
    expect(storeWalmartMarket({ marketplaceId: "EBAY_US", metadata: { market: "mx" } })).toBe("mx");
    expect(storeWalmartMarket({})).toBe("us");
  });
});

// ─── Authorization URL ──────────────────────────────────────────────────────

describe("buildWalmartAuthUrl", () => {
  it("builds the documented authorize URL for US", () => {
    const url = new URL(
      buildWalmartAuthUrl({
        clientId: "client-123",
        redirectUri: "https://getprofitcalc.com/api/stores/walmart/callback",
        state: "signed-state",
        market: "us",
        nonce: "nonce-1",
      })
    );
    expect(url.origin + url.pathname).toBe(
      "https://login.account.wal-mart.com/authorize"
    );
    expect(url.searchParams.get("responseType")).toBe("code");
    expect(url.searchParams.get("clientId")).toBe("client-123");
    expect(url.searchParams.get("redirectUri")).toBe(
      "https://getprofitcalc.com/api/stores/walmart/callback"
    );
    expect(url.searchParams.get("nonce")).toBe("nonce-1");
    expect(url.searchParams.get("state")).toBe("signed-state");
    expect(url.searchParams.get("clientType")).toBe("seller");
  });

  it("uses seller-ca / seller-mx clientType for CA/MX", () => {
    for (const [market, clientType] of [
      ["ca", "seller-ca"],
      ["mx", "seller-mx"],
    ] as const) {
      const url = new URL(
        buildWalmartAuthUrl({
          clientId: "id",
          redirectUri: "https://example.com/cb",
          state: "s",
          market,
        })
      );
      expect(url.searchParams.get("clientType")).toBe(clientType);
      expect(url.searchParams.get("nonce")).toBeTruthy();
    }
  });

  it("honours a Walmart walmartCallbackUri but rejects foreign hosts", () => {
    expect(
      resolveWalmartAuthBase("https://login.account.wal-mart.com/authorize?x=1")
    ).toBe("https://login.account.wal-mart.com/authorize");
    expect(resolveWalmartAuthBase("https://evil.example.com/authorize")).toBe(
      "https://login.account.wal-mart.com/authorize"
    );
    expect(resolveWalmartAuthBase("http://login.account.wal-mart.com/authorize")).toBe(
      "https://login.account.wal-mart.com/authorize"
    );
    expect(resolveWalmartAuthBase("not a url")).toBe(
      "https://login.account.wal-mart.com/authorize"
    );
    expect(resolveWalmartAuthBase(null)).toBe(
      "https://login.account.wal-mart.com/authorize"
    );
  });
});

// ─── Token endpoint ─────────────────────────────────────────────────────────

describe("token endpoint", () => {
  it("exchanges a code with Basic app auth + WM_PARTNER.ID/WM_MARKET headers", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        access_token: "access-1",
        refresh_token: "refresh-1",
        expires_in: 900,
        token_type: "Bearer",
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await exchangeWalmartCode({
      code: "auth-code",
      redirectUri: "https://getprofitcalc.com/api/stores/walmart/callback",
      sellerId: "456782346",
      market: "ca",
    });
    expect(tokens).toEqual({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresIn: 900,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://marketplace.walmartapis.com/v3/token");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("test-client-id:test-client-secret").toString("base64")}`
    );
    expect(headers["WM_PARTNER.ID"]).toBe("456782346");
    expect(headers["WM_MARKET"]).toBe("ca");
    expect(headers["WM_SVC.NAME"]).toBe("Walmart Marketplace");
    expect(headers["WM_QOS.CORRELATION_ID"]).toBeTruthy();
    expect(headers["WM_CONSUMER.CHANNEL.TYPE"]).toBeUndefined();
    const body = new URLSearchParams(init.body as string);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("auth-code");
    expect(body.get("redirect_uri")).toBe(
      "https://getprofitcalc.com/api/stores/walmart/callback"
    );
  });

  it("refreshes with the refresh_token grant and sends the channel type when configured", async () => {
    process.env.WALMART_CONSUMER_CHANNEL_TYPE = "channel-9";
    const fetchMock = vi.fn(async () =>
      jsonResponse({ access_token: "access-2", expires_in: 900 })
    );
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await refreshWalmartAccessToken({
      refreshToken: "refresh-1",
      sellerId: "123",
      market: "us",
    });
    expect(tokens.accessToken).toBe("access-2");
    expect(tokens.refreshToken).toBeUndefined();
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    const headers = init.headers as Record<string, string>;
    expect(headers["WM_CONSUMER.CHANNEL.TYPE"]).toBe("channel-9");
    const body = new URLSearchParams(init.body as string);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("refresh-1");
  });

  it("throws a typed error on token failure and when not configured", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: "invalid_grant", error_description: "bad code" }, 400)
      )
    );
    await expect(
      exchangeWalmartCode({
        code: "x",
        redirectUri: "https://example.com/cb",
        sellerId: "1",
        market: "us",
      })
    ).rejects.toMatchObject({ code: "TOKEN_EXCHANGE_FAILED", status: 400 });

    delete process.env.WALMART_CLIENT_SECRET;
    await expect(
      refreshWalmartAccessToken({ refreshToken: "r", sellerId: "1", market: "us" })
    ).rejects.toMatchObject({ code: "NOT_CONFIGURED", status: 503 });
  });

  it("getValidWalmartToken returns a fresh token without refreshing", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const store = {
      _id: { toString: () => "store-1" },
      accessToken: encrypt("still-valid"),
      refreshToken: encrypt("refresh-1"),
      tokenExpiresAt: new Date(Date.now() + 10 * 60_000),
      externalShopId: "123",
      marketplaceId: "us",
    } as never;
    await expect(getValidWalmartToken(store)).resolves.toBe("still-valid");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("getValidWalmartToken refreshes an expired token and persists it encrypted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ access_token: "access-new", expires_in: 900 }))
    );
    const store = {
      _id: { toString: () => "store-1" },
      accessToken: encrypt("stale"),
      refreshToken: encrypt("refresh-1"),
      tokenExpiresAt: new Date(Date.now() - 1000),
      externalShopId: "123",
      marketplaceId: "mx",
    } as never;
    await expect(getValidWalmartToken(store)).resolves.toBe("access-new");
    const update = vi.mocked(StoreModel.findByIdAndUpdate).mock.calls[0][1] as {
      accessToken: string;
      tokenExpiresAt: Date;
    };
    expect(update.accessToken).not.toBe("access-new"); // encrypted at rest
    expect(update.tokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("getValidWalmartToken fails honestly with no refresh token", async () => {
    const store = {
      _id: { toString: () => "store-1" },
      accessToken: encrypt("stale"),
      refreshToken: null,
      tokenExpiresAt: new Date(Date.now() - 1000),
      externalShopId: "123",
      marketplaceId: "us",
    } as never;
    await expect(getValidWalmartToken(store)).rejects.toMatchObject({
      code: "NO_REFRESH_TOKEN",
    });
  });
});

// ─── Authenticated fetch ────────────────────────────────────────────────────

describe("walmartFetch", () => {
  it("sends WM_SEC.ACCESS_TOKEN + WM_GLOBAL_VERSION + correlation id", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await walmartFetch("/v3/orders?limit=1", "token-1", "us");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://marketplace.walmartapis.com/v3/orders?limit=1");
    const headers = init.headers as Record<string, string>;
    expect(headers["WM_SEC.ACCESS_TOKEN"]).toBe("token-1");
    expect(headers["WM_GLOBAL_VERSION"]).toBe("3.1");
    expect(headers["WM_MARKET"]).toBe("us");
    expect(headers["WM_SVC.NAME"]).toBe("Walmart Marketplace");
    expect(headers["WM_QOS.CORRELATION_ID"]).toBeTruthy();
  });

  it("retries 429 honouring Retry-After, then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 429, { "retry-after": "2" }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const sleeps: number[] = [];
    const res = await walmartFetch("/v3/orders", "t", "us", {}, {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(res.status).toBe(200);
    expect(sleeps).toEqual([2000]);
    // Fresh correlation id per attempt.
    const ids = fetchMock.mock.calls.map(
      (c) =>
        ((c as unknown as [string, RequestInit])[1].headers as Record<string, string>)[
          "WM_QOS.CORRELATION_ID"
        ]
    );
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("backs off exponentially on 5xx and throws RATE_LIMITED/API_ERROR when exhausted", async () => {
    expect(computeWalmartBackoffMs(500, null, 0)).toBe(1000);
    expect(computeWalmartBackoffMs(500, null, 2)).toBe(4000);
    expect(computeWalmartBackoffMs(429, "120", 0)).toBe(60_000); // capped
    expect(computeWalmartBackoffMs(429, null, 10)).toBe(30_000); // capped

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, 503)));
    await expect(
      walmartFetch("/v3/orders", "t", "us", {}, {
        maxAttempts: 2,
        sleepFn: async () => undefined,
      })
    ).rejects.toMatchObject({ status: 503, code: "API_ERROR" });

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, 429)));
    await expect(
      walmartFetch("/v3/orders", "t", "us", {}, {
        maxAttempts: 1,
        sleepFn: async () => undefined,
      })
    ).rejects.toBeInstanceOf(WalmartApiError);
  });

  it("does not retry a 400 and surfaces the body", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: "bad" }, 400));
    vi.stubGlobal("fetch", fetchMock);
    await expect(walmartFetch("/v3/orders", "t", "us")).rejects.toMatchObject({
      status: 400,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ─── Pagination ─────────────────────────────────────────────────────────────

describe("paginateWalmartOrders", () => {
  const page = (ids: string[], nextCursor: string | null) => ({
    list: {
      meta: { totalCount: ids.length, limit: 2, nextCursor },
      elements: { order: ids.map((id) => ({ purchaseOrderId: id })) },
    },
  });

  it("follows nextCursor until null", async () => {
    const paths: string[] = [];
    const result = await paginateWalmartOrders(
      async (path) => {
        paths.push(path);
        return path.includes("cursor=2")
          ? page(["3"], null)
          : page(["1", "2"], "?limit=2&cursor=2");
      },
      "/v3/orders?limit=2"
    );
    expect(result.items.map((o) => o.purchaseOrderId)).toEqual(["1", "2", "3"]);
    expect(result.pages).toBe(2);
    expect(result.truncated).toBe(false);
    expect(paths[1]).toBe("/v3/orders?limit=2&cursor=2");
  });

  it("reports truncated when maxPages cuts a paginated set", async () => {
    const result = await paginateWalmartOrders(
      async () => page(["1", "2"], "?limit=2&cursor=next"),
      "/v3/orders?limit=2",
      { maxPages: 2 }
    );
    expect(result.pages).toBe(2);
    expect(result.truncated).toBe(true);
  });
});

// ─── Money + order mapping ──────────────────────────────────────────────────

const sampleOrder: WalmartOrder = {
  purchaseOrderId: "109007446257350",
  customerOrderId: "100000715749900",
  customerEmailId: "buyer@example.com",
  orderDate: 1741929263638,
  shippingInfo: {
    phone: "5103295632",
    postalAddress: {
      name: "Astro Test",
      city: "Mesa",
      postalCode: "85213",
      country: "USA",
    },
  },
  orderLines: {
    orderLine: [
      {
        lineNumber: "1",
        item: { productName: "Dryer", sku: "SKU-1" },
        charges: {
          charge: [
            {
              chargeType: "PRODUCT",
              chargeName: "ItemPrice",
              chargeAmount: { currency: "USD", amount: 231 },
              tax: { taxName: "Tax1", taxAmount: { currency: "USD", amount: 19.17 } },
            },
            {
              chargeType: "SHIPPING",
              chargeName: "Shipping",
              chargeAmount: { currency: "USD", amount: 10 },
              tax: { taxAmount: { currency: "USD", amount: 0.83 } },
            },
            {
              chargeType: "DISCOUNT",
              chargeName: "WALMART_COUPON_DISC",
              chargeAmount: { currency: "USD", amount: -30 },
              tax: { taxAmount: { currency: "USD", amount: 0 } },
            },
          ],
        },
        orderLineQuantity: { unitOfMeasurement: "EACH", amount: "1" },
        orderLineStatuses: {
          orderLineStatus: [
            {
              status: "Shipped",
              trackingInfo: {
                trackingNumber: "1Z999",
                carrierName: { carrier: "UPS" },
              },
            },
          ],
        },
        refund: null,
      },
      {
        lineNumber: "2",
        item: { productName: "Widget", sku: "SKU-2" },
        charges: {
          charge: [
            {
              chargeType: "PRODUCT",
              chargeAmount: { currency: "USD", amount: 180 },
              tax: { taxAmount: { currency: "USD", amount: 16.88 } },
            },
          ],
        },
        orderLineQuantity: { unitOfMeasurement: "EACH", amount: "2" },
        orderLineStatuses: { orderLineStatus: [{ status: "Acknowledged" }] },
        refund: {
          refundCharges: {
            refundCharge: [
              {
                refundReason: "Customer returned",
                charge: {
                  chargeType: "PRODUCT",
                  chargeAmount: { currency: "USD", amount: 90 },
                  tax: { taxAmount: { currency: "USD", amount: 8.44 } },
                },
              },
            ],
          },
        },
      },
    ],
  },
};

describe("walmartOrderMoney + mapWalmartOrder", () => {
  it("converts money objects, never inventing amounts", () => {
    expect(walmartMoneyToMajor({ currency: "USD", amount: 19.175 })).toBe(19.18);
    expect(walmartMoneyToMajor(undefined)).toBe(0);
    expect(walmartMoneyToMajor({ amount: Number.NaN })).toBe(0);
  });

  it("gross is tax-exclusive, discount-net, shipping-included; memos separate", () => {
    const money = walmartOrderMoney(sampleOrder);
    // 231 + 10 shipping − 30 discount + 180 = 391
    expect(money.grossRevenue).toBe(391);
    expect(money.discounts).toBe(30);
    expect(money.shippingRevenue).toBe(10);
    expect(money.taxes).toBe(36.88); // 19.17 + 0.83 + 16.88
    expect(money.refundAmount).toBe(90); // tax-exclusive refund charge
    expect(money.currency).toBe("USD");
  });

  it("maps identity, status, line items, COGS by SKU and tracking", () => {
    const mapped = mapWalmartOrder(sampleOrder, {
      teamId: "team",
      storeId: "store",
      storeCurrency: "USD",
      transactionFees: 58.65,
      cogsBySku: new Map([["SKU-2", 40]]),
    });
    expect(mapped.externalId).toBe("109007446257350");
    expect(mapped.orderNumber).toBe("100000715749900");
    expect(mapped.status).toBe("fulfilled");
    expect(mapped.fulfillmentStatus).toBe("shipped");
    expect(mapped.transactionFees).toBe(58.65);
    expect(mapped.totalCogs).toBe(80); // 40 × 2, SKU-1 unknown → 0
    expect(mapped.lineItems?.[1]).toMatchObject({
      sku: "SKU-2",
      quantity: 2,
      price: 90, // line total 180 / qty 2
      totalRevenue: 180,
    });
    expect(mapped.trackingNumber).toBe("1Z999");
    expect(mapped.trackingCompany).toBe("UPS");
    expect(mapped.shippingCity).toBe("Mesa");
    expect(mapped.source).toBe("walmart");
  });

  it("leaves transactionFees undefined when no recon fee is known", () => {
    const mapped = mapWalmartOrder(sampleOrder, {
      teamId: "team",
      storeId: "store",
      storeCurrency: "CAD",
    });
    expect(mapped.transactionFees).toBeUndefined();
    expect(mapped.currency).toBe("USD"); // payload currency wins
  });

  it("maps cancelled and fully-refunded orders", () => {
    const cancelled: WalmartOrder = {
      purchaseOrderId: "1",
      orderLines: {
        orderLine: [
          {
            charges: { charge: [] },
            orderLineStatuses: { orderLineStatus: [{ status: "Cancelled" }] },
          },
        ],
      },
    };
    expect(mapWalmartStatus(cancelled, 0, 0)).toBe("cancelled");

    const refunded: WalmartOrder = {
      purchaseOrderId: "2",
      orderLines: {
        orderLine: [
          {
            charges: {
              charge: [
                { chargeType: "PRODUCT", chargeAmount: { amount: 50 } },
              ],
            },
            orderLineStatuses: { orderLineStatus: [{ status: "Delivered" }] },
            refund: {
              refundCharges: {
                refundCharge: [
                  { charge: { chargeAmount: { amount: 50 } } },
                ],
              },
            },
          },
        ],
      },
    };
    const money = walmartOrderMoney(refunded);
    expect(mapWalmartStatus(refunded, money.refundAmount, money.grossRevenue)).toBe(
      "refunded"
    );
    // Created (released, paid) is a completed sale, not pending.
    expect(
      mapWalmartStatus(
        {
          purchaseOrderId: "3",
          orderLines: {
            orderLine: [
              { orderLineStatuses: { orderLineStatus: [{ status: "Created" }] } },
            ],
          },
        },
        0,
        10
      )
    ).toBe("fulfilled");
  });
});

// ─── Recon commission fees ──────────────────────────────────────────────────

describe("recon fees", () => {
  it("recognises commission rows, not tax/product rows", () => {
    expect(isWalmartCommissionRow({ "Amount Type": "Commission on Product" })).toBe(true);
    expect(isWalmartCommissionRow({ "Amount Type": "Commission on Shipping" })).toBe(true);
    expect(isWalmartCommissionRow({ "Amount Type": "Product Price" })).toBe(false);
    expect(isWalmartCommissionRow({ "Amount Type": "Product Tax Withheld" })).toBe(false);
  });

  it("sums signed commission per purchase order; credits reduce the fee", () => {
    const { feesByPurchaseOrder, unlinkedRows } = parseReconFees([
      { "Purchase Order #": "PO-1", "Amount Type": "Product Price", Amount: "231.00" },
      { "Purchase Order #": "PO-1", "Amount Type": "Commission on Product", Amount: "-34.65" },
      { "Purchase Order #": "PO-1", "Amount Type": "Commission on Shipping", Amount: "-1.50" },
      // Refund commission credit comes back positive.
      { "Purchase Order #": "PO-1", "Amount Type": "Commission on Product", Amount: "10.00" },
      { "Purchase Order #": "PO-2", "Amount Type": "Commission on Product", Amount: "-5.25" },
      { "Amount Type": "Commission on Product", Amount: "-9.99" }, // no PO → unlinked
      { "Purchase Order #": "PO-3", "Amount Type": "Commission on Product", Amount: "junk" },
    ]);
    expect(feesByPurchaseOrder.get("PO-1")).toBe(26.15);
    expect(feesByPurchaseOrder.get("PO-2")).toBe(5.25);
    expect(feesByPurchaseOrder.has("PO-3")).toBe(false);
    expect(unlinkedRows).toBe(1);
  });

  it("parses available report dates defensively, newest first", () => {
    expect(parseReconReportDates(["2026-12-01", "20261215"])).toEqual([
      "20261215",
      "20261201",
    ]);
    expect(
      parseReconReportDates({ reportDates: [{ reportDate: "2026-11-20" }] })
    ).toEqual(["20261120"]);
    expect(parseReconReportDates(null)).toEqual([]);
    expect(parseReconReportDates({ unrelated: "hello" })).toEqual([]);
  });

  it("fetchWalmartReconFees is US-only and paginates reconFileJson by offset", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("availablereconfiles")) {
        return jsonResponse(["2026-12-20", "2020-01-01"]);
      }
      if (url.includes("offset=0")) {
        return jsonResponse({
          reportData: Array.from({ length: 1000 }, (_, i) =>
            i === 0
              ? {
                  "Purchase Order #": "PO-1",
                  "Amount Type": "Commission on Product",
                  Amount: "-20.00",
                }
              : { "Amount Type": "Product Price", Amount: "1.00" }
          ),
          nextOffset: 1000,
          totalRecords: 1000,
        });
      }
      return jsonResponse({
        reportData: [
          {
            "Purchase Order #": "PO-1",
            "Amount Type": "Commission on Shipping",
            Amount: "-2.00",
          },
        ],
        nextOffset: 1001,
        totalRecords: 1,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const fees = await fetchWalmartReconFees({
      accessToken: "t",
      market: "us",
      sellerId: "123",
      since: new Date("2026-12-01T00:00:00Z"),
    });
    expect(fees.get("PO-1")).toBe(22);
    // Only the in-window report date was downloaded.
    const urls = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(urls.some((u) => u.includes("reportDate=20261220"))).toBe(true);
    expect(urls.some((u) => u.includes("20200101"))).toBe(false);

    fetchMock.mockClear();
    const caFees = await fetchWalmartReconFees({
      accessToken: "t",
      market: "ca",
      sellerId: "123",
      since: new Date(),
    });
    expect(caFees.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
