/**
 * AliExpress connector tests — IOP signing vector, auth URL, token
 * exchange/refresh, signed business calls (envelope unwrap,
 * error_response, 429 retry, big-id preservation), pagination,
 * money, Pacific dates, status/order/fee mapping. All HTTP is
 * mocked; no live API calls, no credentials.
 */
import "./setup-env";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Store persistence is mocked so refresh persistence can be asserted
// without a database; encryption itself is the real implementation.
vi.mock("@/lib/db", () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock("@/models/Store", () => ({
  default: { findByIdAndUpdate: vi.fn(async () => ({})) },
}));

import {
  AliExpressApiError,
  aliexpressCall,
  aliexpressMoneyToMajor,
  buildAliExpressAuthUrl,
  computeAliExpressBackoffMs,
  exchangeAliExpressCode,
  extractAliExpressOrders,
  getValidAliExpressToken,
  listAliExpressSellerOrders,
  paginateAliExpress,
  parseAliExpressJson,
  refreshAliExpressAccessToken,
  signAliExpressParams,
  type AliExpressOrder,
} from "@/lib/aliexpress";
import {
  extractAliExpressFees,
  formatAliExpressDate,
  mapAliExpressOrder,
  mapAliExpressStatus,
  mergeAliExpressOrder,
  parseAliExpressDate,
} from "@/lib/sync/aliexpress";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import StoreModel from "@/models/Store";

const money = (major: number, currency = "USD") => ({
  amount: major.toFixed(2),
  currency_code: currency,
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

beforeEach(() => {
  process.env.ALIEXPRESS_APP_KEY = "12345678";
  process.env.ALIEXPRESS_APP_SECRET = "test-app-secret";
  vi.mocked(StoreModel.findByIdAndUpdate).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ALIEXPRESS_APP_KEY;
  delete process.env.ALIEXPRESS_APP_SECRET;
});

// ─── Signing ────────────────────────────────────────────────────────────────

describe("signAliExpressParams (IOP HMAC-SHA256)", () => {
  it("matches the fixed token-create vector (api path prefix)", () => {
    // Message: /auth/token/create + app_key12345678 + codetest-code +
    // sign_methodsha256 + timestamp1735689600000, keyed "test-app-secret".
    expect(
      signAliExpressParams(
        {
          app_key: "12345678",
          code: "test-code",
          sign_method: "sha256",
          timestamp: "1735689600000",
        },
        "/auth/token/create",
        "test-app-secret"
      )
    ).toBe("6690ABAFF755FE407382EABAE52C57E7B3E13A82D03B3DDA47C96340F4F0EE15");
  });

  it("matches the fixed /sync vector (empty prefix, method is a signed param)", () => {
    expect(
      signAliExpressParams(
        {
          access_token: "token-abc",
          app_key: "12345678",
          create_date_end: "2026-01-31 23:59:59",
          create_date_start: "2026-01-01 00:00:00",
          current_page: "1",
          method: "aliexpress.trade.seller.orderlist.get",
          page_size: "50",
          sign_method: "sha256",
          timestamp: "1735689600000",
        },
        "",
        "test-app-secret"
      )
    ).toBe("03BEF39A0011E0B5261AD93C9FCDEBA8DA2A29D6687170E03D4AC994A5C192AE");
  });

  it("is order-independent and excludes sign + empty values", () => {
    const a = signAliExpressParams(
      { b: "2", a: "1", sign: "IGNORED", empty: "" },
      "",
      "s"
    );
    const b = signAliExpressParams({ a: "1", b: "2" }, "", "s");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9A-F]{64}$/); // uppercase hex
  });
});

// ─── Auth URL ───────────────────────────────────────────────────────────────

describe("buildAliExpressAuthUrl", () => {
  it("builds the IOP oversea authorize URL with state", () => {
    const url = new URL(
      buildAliExpressAuthUrl({
        appKey: "12345678",
        redirectUri: "https://getprofitcalc.com/api/stores/aliexpress/callback",
        state: "signed-state",
      })
    );
    expect(url.origin + url.pathname).toBe(
      "https://api-sg.aliexpress.com/oauth/authorize"
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("force_auth")).toBe("true");
    expect(url.searchParams.get("client_id")).toBe("12345678");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://getprofitcalc.com/api/stores/aliexpress/callback"
    );
    expect(url.searchParams.get("state")).toBe("signed-state");
  });
});

// ─── Token endpoint ─────────────────────────────────────────────────────────

describe("token endpoint", () => {
  it("exchanges a code via signed /rest/auth/token/create", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        code: "0",
        access_token: "access-1",
        refresh_token: "refresh-1",
        expires_in: 31_536_000,
        refresh_expires_in: 63_072_000,
        account_id: "seller-42",
        user_id: "user-42",
        account: "shop@example.com",
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await exchangeAliExpressCode("auth-code", {
      nowFn: () => 1735689600000,
      sleepFn: async () => {},
    });
    expect(tokens).toEqual({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresIn: 31_536_000,
      refreshExpiresIn: 63_072_000,
      accountId: "seller-42",
      userId: "user-42",
      account: "shop@example.com",
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api-sg.aliexpress.com/rest/auth/token/create");
    const body = new URLSearchParams(init.body as string);
    expect(body.get("app_key")).toBe("12345678");
    expect(body.get("sign_method")).toBe("sha256");
    expect(body.get("timestamp")).toBe("1735689600000");
    expect(body.get("code")).toBe("auth-code");
    // Signature verifies against the exact params sent (secret not sent).
    const sent = Object.fromEntries(body.entries());
    expect(body.get("sign")).toBe(
      signAliExpressParams(sent, "/auth/token/create", "test-app-secret")
    );
    expect(init.body as string).not.toContain("test-app-secret");
  });

  it("refreshes via signed /rest/auth/token/refresh and returns the new refresh token", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        code: "0",
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 31_536_000,
        refresh_expires_in: 1000,
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await refreshAliExpressAccessToken("refresh-1", {
      sleepFn: async () => {},
    });
    expect(tokens.accessToken).toBe("access-2");
    expect(tokens.refreshToken).toBe("refresh-2");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api-sg.aliexpress.com/rest/auth/token/refresh");
    const body = new URLSearchParams(init.body as string);
    expect(body.get("refresh_token")).toBe("refresh-1");
    const sent = Object.fromEntries(body.entries());
    expect(body.get("sign")).toBe(
      signAliExpressParams(sent, "/auth/token/refresh", "test-app-secret")
    );
  });

  it("throws a typed error when the token endpoint refuses (code != 0)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ code: "InvalidCode", message: "code expired" })
      )
    );
    await expect(
      exchangeAliExpressCode("x", { sleepFn: async () => {} })
    ).rejects.toMatchObject({
      name: "AliExpressApiError",
      code: "TOKEN_EXCHANGE_FAILED",
      providerCode: "InvalidCode",
    });
  });

  it("fails honestly when ALIEXPRESS env vars are missing (no fake tokens)", async () => {
    delete process.env.ALIEXPRESS_APP_KEY;
    delete process.env.ALIEXPRESS_APP_SECRET;
    await expect(refreshAliExpressAccessToken("r")).rejects.toMatchObject({
      code: "NOT_CONFIGURED",
    });
  });
});

describe("getValidAliExpressToken", () => {
  const expiredStore = () =>
    ({
      _id: { toString: () => "store-1" },
      accessToken: encrypt("old-access"),
      refreshToken: encrypt("refresh-1"),
      tokenExpiresAt: new Date(Date.now() - 1000),
    }) as never;

  it("returns the stored token without a refresh when still valid", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const store = {
      _id: { toString: () => "store-1" },
      accessToken: encrypt("good-access"),
      refreshToken: encrypt("refresh-1"),
      tokenExpiresAt: new Date(Date.now() + 30 * 60_000),
    } as never;
    await expect(getValidAliExpressToken(store)).resolves.toBe("good-access");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes an expired token and persists the new refresh token first", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          code: "0",
          access_token: "access-2",
          refresh_token: "refresh-2",
          expires_in: 3600,
        })
      )
    );
    await expect(getValidAliExpressToken(expiredStore())).resolves.toBe("access-2");
    const update = vi.mocked(StoreModel.findByIdAndUpdate).mock.calls[0][1] as {
      accessToken: string;
      refreshToken: string;
      tokenExpiresAt: Date;
    };
    expect(safeDecrypt(update.accessToken)).toBe("access-2");
    expect(safeDecrypt(update.refreshToken)).toBe("refresh-2");
    expect(update.tokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("throws NO_REFRESH_TOKEN when expired with nothing to refresh with", async () => {
    const store = {
      _id: { toString: () => "store-1" },
      accessToken: encrypt("old-access"),
      refreshToken: null,
      tokenExpiresAt: new Date(Date.now() - 1000),
    } as never;
    await expect(getValidAliExpressToken(store)).rejects.toMatchObject({
      code: "NO_REFRESH_TOKEN",
    });
  });
});

// ─── Signed business calls ──────────────────────────────────────────────────

describe("aliexpressCall", () => {
  it("posts signed params to /sync and unwraps <method>_response", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        aliexpress_trade_seller_orderlist_get_response: {
          result: { total_count: 1, order_list: [{ order_id: "8001234567890123" }] },
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const payload = await aliexpressCall(
      "aliexpress.trade.seller.orderlist.get",
      "token-abc",
      { current_page: 1, page_size: 50 },
      { nowFn: () => 1735689600000, sleepFn: async () => {} }
    );
    expect(extractAliExpressOrders(payload).orders).toHaveLength(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api-sg.aliexpress.com/sync");
    const body = new URLSearchParams(init.body as string);
    expect(body.get("method")).toBe("aliexpress.trade.seller.orderlist.get");
    expect(body.get("access_token")).toBe("token-abc");
    expect(body.get("current_page")).toBe("1");
    const sent = Object.fromEntries(body.entries());
    expect(body.get("sign")).toBe(signAliExpressParams(sent, "", "test-app-secret"));
  });

  it("preserves long order ids exactly (beyond Number.MAX_SAFE_INTEGER)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            '{"aliexpress_trade_seller_orderlist_get_response":{"result":{"order_list":[{"order_id":8001234567890123456}]}}}',
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
      )
    );
    const { orders } = await listAliExpressSellerOrders(
      "token-abc",
      {
        page: 1,
        pageSize: 50,
        createStart: "2026-01-01 00:00:00",
        createEnd: "2026-01-31 23:59:59",
      },
      { sleepFn: async () => {} }
    );
    expect(orders[0].order_id).toBe("8001234567890123456");
    expect(parseAliExpressJson('{"a":1234567890123456,"b":1735689600000}')).toEqual({
      a: "1234567890123456",
      b: 1735689600000,
    });
  });

  it("maps InsufficientPermission error_response to PERMISSION_DENIED (approval gate)", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        error_response: {
          code: "InsufficientPermission",
          msg: "The app does not have permission to call this API",
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      aliexpressCall("aliexpress.trade.seller.orderlist.get", "t", {}, {
        sleepFn: async () => {},
      })
    ).rejects.toMatchObject({
      name: "AliExpressApiError",
      code: "PERMISSION_DENIED",
      providerCode: "InsufficientPermission",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1); // not retried
  });

  it("maps IllegalAccessToken to ILLEGAL_ACCESS_TOKEN", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error_response: { code: "IllegalAccessToken", msg: "expired" } })
      )
    );
    await expect(
      aliexpressCall("aliexpress.trade.seller.orderlist.get", "t", {}, {
        sleepFn: async () => {},
      })
    ).rejects.toMatchObject({ code: "ILLEGAL_ACCESS_TOKEN" });
  });

  it("retries a 429 honouring Retry-After, then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("slow down", { status: 429, headers: { "retry-after": "2" } })
      )
      .mockResolvedValueOnce(
        jsonResponse({ aliexpress_trade_seller_order_get_response: { result: {} } })
      );
    vi.stubGlobal("fetch", fetchMock);
    const sleeps: number[] = [];
    await aliexpressCall("aliexpress.trade.seller.order.get", "t", { order_id: "1" }, {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2000]);
  });

  it("retries a call-limit error_response, then gives up RATE_LIMITED", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          error_response: { code: "ApiCallLimit", msg: "call limit exceeded" },
        })
      )
    );
    await expect(
      aliexpressCall("aliexpress.trade.seller.order.get", "t", {}, {
        maxAttempts: 3,
        sleepFn: async () => {},
      })
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("computeAliExpressBackoffMs honours and caps Retry-After, else exponential", () => {
    expect(computeAliExpressBackoffMs(429, "5", 0)).toBe(5000);
    expect(computeAliExpressBackoffMs(429, "300", 0)).toBe(60_000);
    expect(computeAliExpressBackoffMs(500, null, 0)).toBe(1000);
    expect(computeAliExpressBackoffMs(500, null, 3)).toBe(8000);
    expect(computeAliExpressBackoffMs(500, null, 99)).toBe(30_000);
  });
});

// ─── Pagination + extraction ────────────────────────────────────────────────

describe("paginateAliExpress", () => {
  it("walks 1-based pages until a short page", async () => {
    const pagesSeen: number[] = [];
    const result = await paginateAliExpress<number>(
      async (page, pageSize) => {
        pagesSeen.push(page);
        const all = Array.from({ length: 120 }, (_, i) => i);
        return { items: all.slice((page - 1) * pageSize, page * pageSize), total: 120 };
      },
      { pageSize: 50, maxPages: 40 }
    );
    expect(pagesSeen).toEqual([1, 2, 3]);
    expect(result.items).toHaveLength(120);
    expect(result.truncated).toBe(false);
  });

  it("stops at total and reports truncation at maxPages", async () => {
    const atTotal = await paginateAliExpress<number>(
      async () => ({ items: Array.from({ length: 50 }, (_, i) => i), total: 50 }),
      { pageSize: 50, maxPages: 40 }
    );
    expect(atTotal.pages).toBe(1);
    expect(atTotal.truncated).toBe(false);

    const truncated = await paginateAliExpress<number>(
      async (page, pageSize) => ({
        items: Array.from({ length: pageSize }, (_, i) => (page - 1) * pageSize + i),
      }),
      { pageSize: 50, maxPages: 2 }
    );
    expect(truncated.items).toHaveLength(100);
    expect(truncated.truncated).toBe(true);
  });
});

describe("extractAliExpressOrders", () => {
  it("tolerates wrapper variations and totals", () => {
    expect(
      extractAliExpressOrders({
        result: { total_count: "2", order_list: [{ order_id: 1 }, { order_id: 2 }] },
      })
    ).toEqual({ orders: [{ order_id: 1 }, { order_id: 2 }], total: 2 });
    expect(
      extractAliExpressOrders({
        result: { order_list: { aeop_order_info: [{ order_id: 3 }] } },
      }).orders
    ).toEqual([{ order_id: 3 }]);
    expect(extractAliExpressOrders({ result: {} }).orders).toEqual([]);
  });
});

// ─── Money + dates ──────────────────────────────────────────────────────────

describe("aliexpressMoneyToMajor", () => {
  it("converts decimal-string amounts to major units at 2dp", () => {
    expect(aliexpressMoneyToMajor({ amount: "12.34", currency_code: "USD" })).toBe(12.34);
    expect(aliexpressMoneyToMajor("0.10")).toBe(0.1);
    expect(aliexpressMoneyToMajor(7)).toBe(7);
  });

  it("returns 0 for missing/invalid money (never invents)", () => {
    expect(aliexpressMoneyToMajor(undefined)).toBe(0);
    expect(aliexpressMoneyToMajor(null)).toBe(0);
    expect(aliexpressMoneyToMajor({})).toBe(0);
    expect(aliexpressMoneyToMajor({ amount: "not-a-number" })).toBe(0);
  });
});

describe("AliExpress Pacific dates", () => {
  it("parses yyyy-MM-dd HH:mm:ss as US Pacific (PST and PDT)", () => {
    // Winter: PST = UTC-8.
    expect(parseAliExpressDate("2026-01-15 12:00:00")?.toISOString()).toBe(
      "2026-01-15T20:00:00.000Z"
    );
    // Summer: PDT = UTC-7.
    expect(parseAliExpressDate("2026-07-15 12:00:00")?.toISOString()).toBe(
      "2026-07-15T19:00:00.000Z"
    );
  });

  it("round-trips through formatAliExpressDate and accepts epoch/ISO", () => {
    const d = new Date("2026-07-15T19:00:00.000Z");
    expect(formatAliExpressDate(d)).toBe("2026-07-15 12:00:00");
    expect(parseAliExpressDate(1735689600)?.toISOString()).toBe(
      "2025-01-01T00:00:00.000Z"
    );
    expect(parseAliExpressDate("2026-01-15T20:00:00.000Z")?.toISOString()).toBe(
      "2026-01-15T20:00:00.000Z"
    );
    expect(parseAliExpressDate("garbage")).toBeNull();
    expect(parseAliExpressDate(undefined)).toBeNull();
  });
});

// ─── Order mapping ──────────────────────────────────────────────────────────

const baseOrder = (over: Partial<AliExpressOrder> = {}): AliExpressOrder => ({
  order_id: "8001234567890123456",
  order_status: "WAIT_BUYER_ACCEPT_GOODS",
  logistics_status: "SELLER_SEND_GOODS",
  gmt_create: "2026-01-15 12:00:00",
  // 50 product - 5 discount + 6 shipping + 8.40 tax = 59.40 paid
  pay_amount: money(59.4),
  init_oder_amount: money(50),
  shipping_amount: money(6),
  tax_amount: money(8.4),
  discount_amount: money(5),
  buyer_login_id: "buyer-1",
  receipt_address: { contact_person: "Test Buyer", city: "Austin", zip: "73301", country: "US" },
  child_order_list: {
    aeop_child_order_info: [
      {
        id: "9001",
        product_id: "1005001234567890",
        sku_code: "SKU-1",
        product_name: "Widget",
        product_count: 2,
        product_price: money(25),
      },
    ],
  },
  ...over,
});

const ctx = { teamId: "team-1", storeId: "store-1", storeCurrency: "USD" };

describe("mapAliExpressOrder", () => {
  it("maps money per contract: gross tax-exclusive incl shipping, memos, taxes pass-through", () => {
    const order = mapAliExpressOrder(baseOrder(), ctx);
    expect(order.externalId).toBe("8001234567890123456");
    expect(order.grossRevenue).toBe(51); // 59.40 paid - 8.40 tax
    expect(order.discounts).toBe(5);
    expect(order.shippingRevenue).toBe(6);
    expect(order.taxes).toBe(8.4);
    expect(order.currency).toBe("USD");
    expect(order.status).toBe("fulfilled");
    expect(order.fulfillmentStatus).toBe("SELLER_SEND_GOODS");
    expect(order.orderDate.toISOString()).toBe("2026-01-15T20:00:00.000Z");
    expect(order.lineItems).toEqual([
      {
        productId: "1005001234567890",
        sku: "SKU-1",
        name: "Widget",
        quantity: 2,
        price: 25,
        cogs: 0,
        totalRevenue: 50,
        totalCogs: 0,
      },
    ]);
  });

  it("reconstructs gross from product + shipping - discounts when pay_amount is absent", () => {
    const order = mapAliExpressOrder(
      baseOrder({ pay_amount: undefined, tax_amount: undefined }),
      ctx
    );
    expect(order.grossRevenue).toBe(51); // 50 + 6 - 5
    expect(order.taxes).toBe(0);
  });

  it("leaves transactionFees undefined when no fee field is present (preserve, never estimate)", () => {
    expect(mapAliExpressOrder(baseOrder(), ctx).transactionFees).toBeUndefined();
    expect(extractAliExpressFees(baseOrder())).toBeUndefined();
  });

  it("maps commission + platform/service fees when present", () => {
    const order = mapAliExpressOrder(
      baseOrder({
        commission_amount: money(3.57),
        service_fee: money(0.51),
        transaction_fee: money(1.19),
      }),
      ctx
    );
    expect(order.transactionFees).toBe(5.27);
  });

  it("sums sub-order commission only when no order-level fee exists (no double count)", () => {
    const childOnly = baseOrder({
      child_order_list: [
        { product_id: "1", product_count: 1, commission_amount: money(1.5) },
        { product_id: "2", product_count: 1, commission_amount: money(2.25) },
      ],
    });
    expect(extractAliExpressFees(childOnly)).toBe(3.75);

    const both = baseOrder({
      commission_amount: money(10),
      child_order_list: [
        { product_id: "1", product_count: 1, commission_amount: money(1.5) },
      ],
    });
    expect(extractAliExpressFees(both)).toBe(10);
  });

  it("resolves COGS by SKU, then product id, else 0", () => {
    const bySku = mapAliExpressOrder(baseOrder(), {
      ...ctx,
      cogsBySku: new Map([["SKU-1", 7]]),
      cogsByProductId: new Map([["1005001234567890", 9]]),
    });
    expect(bySku.lineItems?.[0].cogs).toBe(7);
    expect(bySku.totalCogs).toBe(14);

    const byProduct = mapAliExpressOrder(baseOrder(), {
      ...ctx,
      cogsByProductId: new Map([["1005001234567890", 9]]),
    });
    expect(byProduct.totalCogs).toBe(18);
  });

  it("takes currency from the amount objects", () => {
    const order = mapAliExpressOrder(
      baseOrder({ pay_amount: money(59.4, "EUR") }),
      ctx
    );
    expect(order.currency).toBe("EUR");
  });
});

describe("mapAliExpressStatus", () => {
  const statusOf = (over: Partial<AliExpressOrder>, refund = 0, paid = 59.4) =>
    mapAliExpressStatus(baseOrder(over), refund, paid);

  it("maps the twelve seller statuses", () => {
    expect(statusOf({ order_status: "PLACE_ORDER_SUCCESS" })).toBe("pending");
    expect(statusOf({ order_status: "PAYMENT_PROCESSING" })).toBe("pending");
    expect(statusOf({ order_status: "RISK_CONTROL" })).toBe("pending");
    expect(statusOf({ order_status: "WAIT_SELLER_EXAMINE_MONEY" })).toBe("pending");
    expect(statusOf({ order_status: "WAIT_SELLER_SEND_GOODS" })).toBe("fulfilled");
    expect(statusOf({ order_status: "SELLER_PART_SEND_GOODS" })).toBe("fulfilled");
    expect(statusOf({ order_status: "WAIT_BUYER_ACCEPT_GOODS" })).toBe("fulfilled");
    expect(statusOf({ order_status: "IN_CANCEL" })).toBe("fulfilled");
    expect(statusOf({ order_status: "in_issue" })).toBe("fulfilled");
    expect(statusOf({ order_status: "FINISH" })).toBe("fulfilled");
    expect(statusOf({ order_status: "ARCHIVE" })).toBe("fulfilled");
    expect(statusOf({ order_status: "frozen_status" })).toBe("fulfilled");
  });

  it("uses end_reason + refund amount to disambiguate closed orders", () => {
    expect(
      statusOf({
        order_status: "FINISH",
        child_order_list: [{ product_id: "1", end_reason: "buyer_cancel_order" }],
      })
    ).toBe("cancelled");
    expect(statusOf({ order_status: "FINISH" }, 59.4)).toBe("refunded");
    expect(statusOf({ order_status: "FINISH" }, 10)).toBe("fulfilled"); // partial
  });
});

describe("mergeAliExpressOrder", () => {
  it("detail fields win when present, list fields survive otherwise", () => {
    const merged = mergeAliExpressOrder(baseOrder(), {
      order_id: "8001234567890123456",
      commission_amount: money(3.57),
      pay_amount: undefined,
    });
    expect(merged.commission_amount).toEqual(money(3.57));
    expect(merged.pay_amount).toEqual(money(59.4));
    expect(mergeAliExpressOrder(baseOrder(), null).order_status).toBe(
      "WAIT_BUYER_ACCEPT_GOODS"
    );
  });
});

describe("AliExpressApiError", () => {
  it("carries status, code and provider code", () => {
    const err = new AliExpressApiError("boom", 403, "PERMISSION_DENIED", "InsufficientPermission");
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(403);
    expect(err.code).toBe("PERMISSION_DENIED");
    expect(err.providerCode).toBe("InsufficientPermission");
  });
});
