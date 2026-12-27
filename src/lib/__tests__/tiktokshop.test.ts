/**
 * TikTok Shop connector tests — request signing vector, authorize
 * URL shapes, token exchange/refresh rotation, signed fetch +
 * envelope errors, pagination, money parsing, order/fee mapping,
 * webhook signature. All HTTP is mocked; no live API calls.
 */
import "./setup-env";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "crypto";

// Store persistence is mocked so refresh-rotation can be asserted
// without a database; encryption itself is the real implementation.
vi.mock("@/lib/db", () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock("@/models/Store", () => ({
  default: {
    findByIdAndUpdate: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({})),
  },
}));

import {
  TikTokShopApiError,
  buildTikTokShopAuthUrl,
  exchangeTikTokShopCode,
  getTikTokShopAuthorizedShops,
  getValidTikTokShopToken,
  normalizeAuthorizedShop,
  paginateTikTokShop,
  parseTikTokMoney,
  refreshTikTokShopAccessToken,
  signTikTokShopRequest,
  tiktokShopCredentials,
  tiktokShopMissingEnvVars,
  tiktokShopRedirectUri,
  tiktokShopRequest,
  tokenExpiryToDate,
  verifyTikTokShopWebhookSignature,
  type TikTokShopOrder,
  type TikTokShopStatementTransaction,
} from "@/lib/tiktokshop";
import {
  mapTikTokShopOrder,
  mapTikTokShopStatus,
  parseStatementFees,
} from "@/lib/sync/tiktokshop";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import StoreModel from "@/models/Store";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function envelope(data: unknown, code = 0, message = "Success") {
  return { code, message, request_id: "req-1", data };
}

beforeEach(() => {
  process.env.TIKTOK_SHOP_APP_KEY = "test-app-key";
  process.env.TIKTOK_SHOP_APP_SECRET = "test-app-secret";
  delete process.env.TIKTOK_SHOP_SERVICE_ID;
  vi.mocked(StoreModel.findByIdAndUpdate).mockClear();
  vi.mocked(StoreModel.updateMany).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.TIKTOK_SHOP_APP_KEY;
  delete process.env.TIKTOK_SHOP_APP_SECRET;
  delete process.env.TIKTOK_SHOP_SERVICE_ID;
});

// ─── Credentials + authorize URL ────────────────────────────────────────────

describe("credentials", () => {
  it("reads app key/secret and optional service_id; missing vars are honest", () => {
    expect(tiktokShopCredentials({})).toBeNull();
    expect(tiktokShopMissingEnvVars({})).toEqual([
      "TIKTOK_SHOP_APP_KEY",
      "TIKTOK_SHOP_APP_SECRET",
    ]);
    expect(
      tiktokShopCredentials({
        TIKTOK_SHOP_APP_KEY: "k",
        TIKTOK_SHOP_APP_SECRET: "s",
      })
    ).toEqual({ appKey: "k", appSecret: "s" });
    expect(
      tiktokShopCredentials({
        TIKTOK_SHOP_APP_KEY: "k",
        TIKTOK_SHOP_APP_SECRET: "s",
        TIKTOK_SHOP_SERVICE_ID: "svc",
      })
    ).toEqual({ appKey: "k", appSecret: "s", serviceId: "svc" });
  });

  it("builds the custom-app app_key authorize URL without a service_id", () => {
    const url = new URL(buildTikTokShopAuthUrl({ state: "signed-state" }));
    expect(url.origin + url.pathname).toBe(
      "https://auth.tiktok-shops.com/oauth/authorize"
    );
    expect(url.searchParams.get("app_key")).toBe("test-app-key");
    expect(url.searchParams.get("state")).toBe("signed-state");
  });

  it("builds the service_id authorize URL, US host for US shops", () => {
    process.env.TIKTOK_SHOP_SERVICE_ID = "svc-123";
    const row = new URL(buildTikTokShopAuthUrl({ state: "st" }));
    expect(row.origin + row.pathname).toBe(
      "https://services.tiktokshop.com/open/authorize"
    );
    expect(row.searchParams.get("service_id")).toBe("svc-123");
    expect(row.searchParams.get("state")).toBe("st");
    const us = new URL(buildTikTokShopAuthUrl({ state: "st", region: "US" }));
    expect(us.origin + us.pathname).toBe(
      "https://services.us.tiktokshop.com/open/authorize"
    );
  });

  it("redirect URI is the registered callback path", () => {
    expect(tiktokShopRedirectUri("https://getprofitcalc.com/")).toBe(
      "https://getprofitcalc.com/api/stores/tiktokshop/callback"
    );
  });
});

// ─── Signing ────────────────────────────────────────────────────────────────

describe("signTikTokShopRequest", () => {
  // Vector computed independently from the documented algorithm:
  // base = path + sorted(key+value) + body, wrapped in the secret,
  // HMAC-SHA256 keyed with the secret, lowercase hex.
  const params = {
    app_key: "test-app-key",
    timestamp: "1700000000",
    shop_cipher: "cipher-abc",
    page_size: "100",
    sort_field: "create_time",
    sort_order: "ASC",
  };
  const body = JSON.stringify({ create_time_ge: 1690000000 });

  it("matches the documented signing vector", () => {
    const sign = signTikTokShopRequest({
      appSecret: "test-app-secret",
      path: "/order/202309/orders/search",
      queryParams: params,
      body,
    });
    expect(sign).toBe(
      "3b8dd10600ad35d4ac378b834b678d76c627caef3e5fe245591a7bfb9771b66b"
    );
    // Cross-check the base string construction explicitly.
    const base =
      "/order/202309/orders/search" +
      "app_keytest-app-keypage_size100shop_ciphercipher-abc" +
      "sort_fieldcreate_timesort_orderASCtimestamp1700000000" +
      body;
    const expected = createHmac("sha256", "test-app-secret")
      .update(`test-app-secret${base}test-app-secret`)
      .digest("hex");
    expect(sign).toBe(expected);
  });

  it("excludes sign/access_token and is order-insensitive over params", () => {
    const a = signTikTokShopRequest({
      appSecret: "s",
      path: "/authorization/202309/shops",
      queryParams: { app_key: "k", timestamp: "1" },
    });
    const b = signTikTokShopRequest({
      appSecret: "s",
      path: "/authorization/202309/shops",
      queryParams: { timestamp: "1", app_key: "k", sign: "zzz", access_token: "tok" },
    });
    expect(a).toBe(b);
  });

  it("body bytes are part of the signature", () => {
    const withBody = signTikTokShopRequest({
      appSecret: "s",
      path: "/order/202309/orders/search",
      queryParams: { app_key: "k", timestamp: "1" },
      body: "{}",
    });
    const without = signTikTokShopRequest({
      appSecret: "s",
      path: "/order/202309/orders/search",
      queryParams: { app_key: "k", timestamp: "1" },
    });
    expect(withBody).not.toBe(without);
  });
});

// ─── Token endpoint ─────────────────────────────────────────────────────────

describe("token endpoint", () => {
  it("exchanges a code with grant_type=authorized_code and parses epoch expiries", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        envelope({
          access_token: "access-1",
          access_token_expire_in: 1700604800,
          refresh_token: "refresh-1",
          refresh_token_expire_in: 1702592000,
          open_id: "open-1",
          seller_name: "Seller One",
          seller_base_region: "US",
          granted_scopes: ["seller.order.info"],
        })
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await exchangeTikTokShopCode("auth-code");
    expect(tokens.accessToken).toBe("access-1");
    expect(tokens.refreshToken).toBe("refresh-1");
    expect(tokens.accessTokenExpiresAt).toEqual(new Date(1700604800 * 1000));
    expect(tokens.openId).toBe("open-1");

    const url = new URL((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(url.origin + url.pathname).toBe(
      "https://auth.tiktok-shops.com/api/v2/token/get"
    );
    expect(url.searchParams.get("app_key")).toBe("test-app-key");
    expect(url.searchParams.get("auth_code")).toBe("auth-code");
    expect(url.searchParams.get("grant_type")).toBe("authorized_code");
  });

  it("refreshes with grant_type=refresh_token and returns the rotated token", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        envelope({ access_token: "access-2", refresh_token: "refresh-2" })
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await refreshTikTokShopAccessToken("refresh-1");
    expect(tokens.refreshToken).toBe("refresh-2");
    const url = new URL((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe("/api/v2/token/refresh");
    expect(url.searchParams.get("refresh_token")).toBe("refresh-1");
    expect(url.searchParams.get("grant_type")).toBe("refresh_token");
  });

  it("envelope code != 0 is a typed failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(envelope(null, 36004004, "auth_code expired")))
    );
    await expect(exchangeTikTokShopCode("stale")).rejects.toMatchObject({
      name: "TikTokShopApiError",
      code: "TOKEN_EXCHANGE_FAILED",
      apiCode: 36004004,
    });
  });

  it("tokenExpiryToDate treats epoch seconds as absolute, small values as duration", () => {
    expect(tokenExpiryToDate(1700604800)).toEqual(new Date(1700604800 * 1000));
    expect(tokenExpiryToDate(604800, 1_700_000_000_000)).toEqual(
      new Date(1_700_000_000_000 + 604800 * 1000)
    );
    expect(tokenExpiryToDate(undefined)).toBeUndefined();
    expect(tokenExpiryToDate(0)).toBeUndefined();
  });
});

describe("getValidTikTokShopToken", () => {
  function fakeStore(overrides: Record<string, unknown> = {}) {
    return {
      _id: { toString: () => "store-1" },
      teamId: "team-1",
      accessToken: encrypt("access-old"),
      refreshToken: encrypt("refresh-old"),
      tokenExpiresAt: new Date(Date.now() - 1000), // expired
      metadata: { openId: "open-1", shopCipher: "cipher-abc" },
      ...overrides,
    } as never;
  }

  it("returns the stored token when still valid (no HTTP)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const token = await getValidTikTokShopToken(
      fakeStore({ tokenExpiresAt: new Date(Date.now() + 3_600_000) })
    );
    expect(token).toBe("access-old");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes, persists the rotated pair first, and updates sibling shops", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          envelope({
            access_token: "access-new",
            access_token_expire_in: 1893456000,
            refresh_token: "refresh-new",
          })
        )
      )
    );
    const token = await getValidTikTokShopToken(fakeStore());
    expect(token).toBe("access-new");

    const update = vi.mocked(StoreModel.findByIdAndUpdate).mock.calls[0][1] as {
      accessToken: string;
      refreshToken: string;
      tokenExpiresAt: Date;
    };
    expect(safeDecrypt(update.accessToken)).toBe("access-new");
    expect(safeDecrypt(update.refreshToken)).toBe("refresh-new");
    expect(update.tokenExpiresAt).toEqual(new Date(1893456000 * 1000));

    // Sibling stores of the same authorization get the rotated pair too.
    expect(StoreModel.updateMany).toHaveBeenCalledTimes(1);
    const [filter] = vi.mocked(StoreModel.updateMany).mock.calls[0] as unknown as [
      Record<string, unknown>,
    ];
    expect(filter.platform).toBe("tiktokshop");
    expect(filter["metadata.openId"]).toBe("open-1");
  });

  it("expired with no refresh token → NO_REFRESH_TOKEN", async () => {
    await expect(
      getValidTikTokShopToken(fakeStore({ refreshToken: null }))
    ).rejects.toMatchObject({ code: "NO_REFRESH_TOKEN" });
  });
});

// ─── Signed fetch ───────────────────────────────────────────────────────────

describe("tiktokShopRequest", () => {
  it("signs the request, sends x-tts-access-token, returns envelope data", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(envelope({ shops: [{ id: "1", name: "S", region: "US", cipher: "c1" }] }))
    );
    vi.stubGlobal("fetch", fetchMock);

    const shops = await getTikTokShopAuthorizedShops("access-1", {
      nowSeconds: () => 1700000000,
    });
    expect(shops).toEqual([
      { shopId: "1", name: "S", region: "US", cipher: "c1" },
    ]);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://open-api.tiktokglobalshop.com/authorization/202309/shops"
    );
    expect(parsed.searchParams.get("app_key")).toBe("test-app-key");
    expect(parsed.searchParams.get("timestamp")).toBe("1700000000");
    expect(parsed.searchParams.get("access_token")).toBeNull();
    const expectedSign = signTikTokShopRequest({
      appSecret: "test-app-secret",
      path: "/authorization/202309/shops",
      queryParams: { app_key: "test-app-key", timestamp: "1700000000" },
    });
    expect(parsed.searchParams.get("sign")).toBe(expectedSign);
    expect((init.headers as Record<string, string>)["x-tts-access-token"]).toBe(
      "access-1"
    );
  });

  it("retries 429 with backoff, then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 429, { "retry-after": "2" }))
      .mockResolvedValueOnce(jsonResponse(envelope({ ok: true })));
    vi.stubGlobal("fetch", fetchMock);
    const sleepFn = vi.fn(async () => undefined);

    const data = await tiktokShopRequest<{ ok: boolean }>(
      "/authorization/202309/shops",
      { accessToken: "t" },
      { sleepFn }
    );
    expect(data.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepFn).toHaveBeenCalledWith(2000);
  });

  it("envelope error is not retried and carries the api code", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(envelope(null, 105002, "access token expired"))
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      tiktokShopRequest("/order/202309/orders/search", {
        accessToken: "t",
        shopCipher: "c",
        body: {},
      })
    ).rejects.toMatchObject({ code: "API_ERROR", apiCode: 105002 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("not configured → NOT_CONFIGURED before any HTTP", async () => {
    delete process.env.TIKTOK_SHOP_APP_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      tiktokShopRequest("/authorization/202309/shops", { accessToken: "t" })
    ).rejects.toBeInstanceOf(TikTokShopApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── Pagination ─────────────────────────────────────────────────────────────

describe("paginateTikTokShop", () => {
  it("follows next_page_token until exhausted", async () => {
    const pages = [
      { items: [1, 2], nextPageToken: "p2" },
      { items: [3], nextPageToken: "p3" },
      { items: [4] },
    ];
    let i = 0;
    const result = await paginateTikTokShop(async () => pages[i++]);
    expect(result).toEqual({ items: [1, 2, 3, 4], pages: 3, truncated: false });
  });

  it("reports truncated when maxPages cuts a still-paginated set", async () => {
    const result = await paginateTikTokShop(
      async () => ({ items: [1], nextPageToken: "more" }),
      { maxPages: 2 }
    );
    expect(result.pages).toBe(2);
    expect(result.truncated).toBe(true);
  });
});

// ─── Money + shop normalization ─────────────────────────────────────────────

describe("parseTikTokMoney / normalizeAuthorizedShop", () => {
  it("parses decimal strings to major units at 2dp", () => {
    expect(parseTikTokMoney("12.34")).toBe(12.34);
    expect(parseTikTokMoney("-3.755")).toBe(-3.75);
    expect(parseTikTokMoney("0")).toBe(0);
    expect(parseTikTokMoney(7.1)).toBe(7.1);
    expect(parseTikTokMoney(undefined)).toBe(0);
    expect(parseTikTokMoney("not-a-number")).toBe(0);
  });

  it("normalizes id/name/cipher aliases and rejects incomplete shops", () => {
    expect(
      normalizeAuthorizedShop({ shop_id: "9", shop_name: "Nine", shop_cipher: "c9", region: "GB" })
    ).toEqual({ shopId: "9", name: "Nine", region: "GB", cipher: "c9" });
    expect(normalizeAuthorizedShop({ id: "9" })).toBeNull();
  });
});

// ─── Order mapping ──────────────────────────────────────────────────────────

const baseOrder: TikTokShopOrder = {
  id: "5762118845201",
  status: "AWAITING_SHIPMENT",
  create_time: 1700000000,
  user_id: "buyer-1",
  buyer_email: "buyer@example.com",
  payment: {
    currency: "USD",
    original_total_product_price: "100.00",
    seller_discount: "10.00",
    platform_discount: "5.00",
    sub_total: "85.00",
    original_shipping_fee: "6.00",
    shipping_fee_seller_discount: "1.00",
    shipping_fee: "5.00",
    tax: "7.20",
    retail_delivery_fee: "0.28",
    total_amount: "97.48",
  },
  line_items: [
    {
      id: "li-1",
      sku_id: "sku-1",
      product_id: "prod-1",
      product_name: "Widget",
      sku_name: "Black",
      seller_sku: "WID-BLK",
      sale_price: "42.50",
      display_status: "AWAITING_SHIPMENT",
    },
    {
      id: "li-2",
      sku_id: "sku-1",
      product_id: "prod-1",
      product_name: "Widget",
      sku_name: "Black",
      seller_sku: "WID-BLK",
      sale_price: "42.50",
      display_status: "AWAITING_SHIPMENT",
    },
  ],
  recipient_address: {
    name: "Jane Buyer",
    phone_number: "+1-555",
    region_code: "US",
    postal_code: "90210",
    district_info: [
      { address_name: "United States", address_level: "L0" },
      { address_name: "California", address_level: "L1" },
      { address_name: "Beverly Hills", address_level: "L2" },
    ],
  },
  payment_method_name: "Credit card",
  shipping_provider: "TikTok Shipping",
  tracking_number: "TRK1",
};

describe("mapTikTokShopOrder", () => {
  it("maps money per contract: gross tax-exclusive incl. shipping, memos, pass-through tax", () => {
    const mapped = mapTikTokShopOrder(baseOrder, {
      teamId: "team",
      storeId: "store",
      cogsBySku: new Map([["WID-BLK", 12]]),
    });
    // total 97.48 − tax 7.20 − retail delivery fee 0.28 = 90.00
    // (= sub_total 85 + shipping_fee 5)
    expect(mapped.grossRevenue).toBe(90);
    expect(mapped.discounts).toBe(15); // seller 10 + platform 5 (memo)
    expect(mapped.shippingRevenue).toBe(5); // memo
    expect(mapped.taxes).toBe(7.48); // tax + retail delivery fee pass-through
    expect(mapped.currency).toBe("USD");
    expect(mapped.status).toBe("fulfilled");
    expect(mapped.externalId).toBe("5762118845201");
    expect(mapped.orderDate).toEqual(new Date(1700000000 * 1000));
    // Two per-unit line items aggregate to quantity 2 with merchant COGS.
    expect(mapped.lineItems).toHaveLength(1);
    expect(mapped.lineItems?.[0]).toMatchObject({
      sku: "WID-BLK",
      quantity: 2,
      price: 42.5,
      cogs: 12,
      totalRevenue: 85,
      totalCogs: 24,
    });
    expect(mapped.totalCogs).toBe(24);
    expect(mapped.shippingCity).toBe("Beverly Hills");
    expect(mapped.shippingCountry).toBe("US");
    // Unknown fees/refund stay undefined so partial-merge preserves.
    expect(mapped.transactionFees).toBeUndefined();
    expect(mapped.refundAmount).toBeUndefined();
  });

  it("falls back to sub_total + shipping_fee when total_amount is absent", () => {
    const order = {
      ...baseOrder,
      payment: { ...baseOrder.payment, total_amount: undefined },
    };
    const mapped = mapTikTokShopOrder(order, { teamId: "t", storeId: "s" });
    expect(mapped.grossRevenue).toBe(90);
  });

  it("excludes cancelled lines of a partially-cancelled order", () => {
    const order: TikTokShopOrder = {
      ...baseOrder,
      line_items: [
        { ...baseOrder.line_items![0] },
        { ...baseOrder.line_items![1], display_status: "CANCELLED" },
      ],
    };
    const mapped = mapTikTokShopOrder(order, { teamId: "t", storeId: "s" });
    expect(mapped.lineItems?.[0].quantity).toBe(1);
  });

  it("status mapping covers the documented enum", () => {
    const at = (status: string) => mapTikTokShopStatus({ id: "1", status });
    expect(at("UNPAID")).toBe("pending");
    expect(at("ON_HOLD")).toBe("pending");
    expect(at("AWAITING_SHIPMENT")).toBe("fulfilled");
    expect(at("PARTIALLY_SHIPPING")).toBe("fulfilled");
    expect(at("AWAITING_COLLECTION")).toBe("fulfilled");
    expect(at("IN_TRANSIT")).toBe("fulfilled");
    expect(at("DELIVERED")).toBe("fulfilled");
    expect(at("COMPLETED")).toBe("fulfilled");
    expect(at("CANCELLED")).toBe("cancelled");
    expect(at("SOMETHING_NEW")).toBe("fulfilled");
  });
});

// ─── Statement fee parsing ──────────────────────────────────────────────────

describe("parseStatementFees", () => {
  it("aggregates signed fee_tax_amount per order incl. linked adjustments", () => {
    const txs: TikTokShopStatementTransaction[] = [
      {
        type: "ORDER",
        order_id: "o1",
        revenue_amount: "90.00",
        shipping_cost_amount: "-5.00",
        fee_tax_amount: "-9.75",
        fee_tax_breakdown: {
          fee: { platform_commission_amount: "-6.00", referral_fee_amount: "-3.75" },
        },
      },
      {
        type: "PLATFORM_COMMISSION_ADJUSTMENT",
        adjustment_order_id: "o1",
        fee_tax_amount: "-0.25",
      },
      {
        type: "ORDER",
        order_id: "o2",
        fee_tax_amount: "-4.00",
        supplementary_component: { customer_refund_amount: "20.00" },
      },
      // Reserve + unlinked adjustment: not per-order fees.
      { type: "RESERVE", order_id: "o1", fee_tax_amount: "-100.00" },
      { type: "PLATFORM_PENALTY", fee_tax_amount: "-50.00" },
    ];
    const fees = parseStatementFees(txs);
    expect(fees.get("o1")).toEqual({ transactionFees: 10, refundAmount: undefined });
    expect(fees.get("o2")).toEqual({ transactionFees: 4, refundAmount: 20 });
    expect(fees.size).toBe(2);
  });

  it("net credit floors at 0, never a negative fee", () => {
    const fees = parseStatementFees([
      { type: "ORDER", order_id: "o1", fee_tax_amount: "2.50" },
    ]);
    expect(fees.get("o1")?.transactionFees).toBe(0);
  });
});

// ─── Webhook signature ──────────────────────────────────────────────────────

describe("verifyTikTokShopWebhookSignature", () => {
  const rawBody =
    '{"type":1,"tts_notification_id":"n-1","shop_id":"shop-1","timestamp":1700000000,"data":{"order_id":"order-1","order_status":"AWAITING_SHIPMENT"}}';
  // HMAC-SHA256(key="test-app-secret", "test-app-key" + rawBody), hex.
  const signature =
    "d215dd96eddecfca8ffa288e1a4521d6d703f17c3bd0a6b38403779bdbba6a5d";

  it("accepts the documented Authorization-header signature", () => {
    expect(verifyTikTokShopWebhookSignature(rawBody, signature)).toBe(true);
  });

  it("rejects tampered body, wrong secret and missing header", () => {
    expect(verifyTikTokShopWebhookSignature(rawBody + " ", signature)).toBe(false);
    expect(verifyTikTokShopWebhookSignature(rawBody, "0".repeat(64))).toBe(false);
    expect(verifyTikTokShopWebhookSignature(rawBody, null)).toBe(false);
    expect(verifyTikTokShopWebhookSignature(rawBody, undefined)).toBe(false);
  });
});
