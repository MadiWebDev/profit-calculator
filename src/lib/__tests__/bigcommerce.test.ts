/**
 * BigCommerce connector tests — auth URL, context/store-hash parse,
 * token exchange, order mapping (money contract + status ids),
 * pagination, 429/401 handling, webhook secret. All HTTP is
 * mocked; no live API calls.
 */
import "./setup-env";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import {
  BigCommerceApiError,
  bcMoney,
  bigCommerceFetch,
  bigCommerceGetJson,
  bigCommercePacingMs,
  buildBigCommerceAuthUrl,
  computeBigCommerceBackoffMs,
  deriveBigCommerceWebhookSecret,
  exchangeBigCommerceCode,
  isStoreHash,
  paginateBigCommerce,
  parseStoreHash,
  verifyBigCommerceWebhookSecret,
  type BigCommerceOrder,
} from "@/lib/bigcommerce";
import {
  catalogProductSet,
  mapBigCommerceOrder,
  mapBigCommerceStatus,
} from "@/lib/sync/bigcommerce";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

beforeEach(() => {
  process.env.BIGCOMMERCE_CLIENT_ID = "test-client-id";
  process.env.BIGCOMMERCE_CLIENT_SECRET = "test-client-secret";
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.BIGCOMMERCE_CLIENT_ID;
  delete process.env.BIGCOMMERCE_CLIENT_SECRET;
});

// ─── Auth URL + context ─────────────────────────────────────────────────────

describe("buildBigCommerceAuthUrl", () => {
  it("builds the authorize URL with read-only scopes, redirect and state", () => {
    const url = new URL(
      buildBigCommerceAuthUrl({
        clientId: "client123",
        redirectUri: "https://getprofitcalc.com/api/stores/bigcommerce/callback",
        state: "signed-state",
      })
    );
    expect(url.origin + url.pathname).toBe(
      "https://login.bigcommerce.com/oauth2/authorize"
    );
    expect(url.searchParams.get("client_id")).toBe("client123");
    expect(url.searchParams.get("scope")).toBe(
      "store_v2_orders_read_only store_v2_products_read_only store_v2_information_read_only"
    );
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://getprofitcalc.com/api/stores/bigcommerce/callback"
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("signed-state");
  });
});

describe("parseStoreHash", () => {
  it("extracts the hash from stores/{hash} contexts", () => {
    expect(parseStoreHash("stores/abc123XYZ")).toBe("abc123XYZ");
    expect(parseStoreHash(" stores/abc123 ")).toBe("abc123");
  });

  it("rejects malformed contexts (never interpolated into API URLs)", () => {
    expect(parseStoreHash(null)).toBeNull();
    expect(parseStoreHash(undefined)).toBeNull();
    expect(parseStoreHash("")).toBeNull();
    expect(parseStoreHash("abc123")).toBeNull();
    expect(parseStoreHash("stores/")).toBeNull();
    expect(parseStoreHash("stores/abc/def")).toBeNull();
    expect(parseStoreHash("stores/abc-123")).toBeNull();
    expect(parseStoreHash("../stores/abc")).toBeNull();
  });

  it("isStoreHash validates bare hashes", () => {
    expect(isStoreHash("abc123")).toBe(true);
    expect(isStoreHash("abc-123")).toBe(false);
    expect(isStoreHash("")).toBe(false);
    expect(isStoreHash(null)).toBe(false);
  });
});

// ─── Token exchange ─────────────────────────────────────────────────────────

describe("exchangeBigCommerceCode", () => {
  it("posts JSON with code/scope/context and parses token + store hash", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        access_token: "token-abc",
        scope: "store_v2_orders_read_only",
        context: "stores/hashXYZ9",
        account_uuid: "uuid-1",
        user: { id: 7, username: "owner", email: "o@example.com" },
        owner: { id: 7 },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await exchangeBigCommerceCode({
      code: "auth-code",
      redirectUri: "https://getprofitcalc.com/api/stores/bigcommerce/callback",
      scope: "store_v2_orders_read_only store_v2_products_read_only store_v2_information_read_only",
      context: "stores/hashXYZ9",
    });
    expect(result.accessToken).toBe("token-abc");
    expect(result.storeHash).toBe("hashXYZ9");
    expect(result.context).toBe("stores/hashXYZ9");
    expect(result.accountUuid).toBe("uuid-1");
    expect(result.userId).toBe(7);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://login.bigcommerce.com/oauth2/token");
    const body = JSON.parse(init.body as string) as Record<string, string>;
    expect(body.client_id).toBe("test-client-id");
    expect(body.client_secret).toBe("test-client-secret");
    expect(body.code).toBe("auth-code");
    expect(body.context).toBe("stores/hashXYZ9");
    expect(body.grant_type).toBe("authorization_code");
    expect(body.redirect_uri).toBe(
      "https://getprofitcalc.com/api/stores/bigcommerce/callback"
    );
  });

  it("falls back to requested scopes and response context when callback omits them", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ access_token: "t", context: "stores/h1" })
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await exchangeBigCommerceCode({
      code: "c",
      redirectUri: "https://getprofitcalc.com/api/stores/bigcommerce/callback",
    });
    expect(result.storeHash).toBe("h1");
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string
    ) as Record<string, string>;
    expect(body.scope).toContain("store_v2_orders_read_only");
    expect(body.context).toBeUndefined();
  });

  it("throws a typed error when the token endpoint refuses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: "invalid_grant", error_description: "code expired" }, 400)
      )
    );
    await expect(
      exchangeBigCommerceCode({ code: "x", redirectUri: "https://e/cb" })
    ).rejects.toMatchObject({
      name: "BigCommerceApiError",
      status: 400,
      code: "TOKEN_EXCHANGE_FAILED",
    });
  });

  it("throws INVALID_CONTEXT when no usable context comes back", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ access_token: "t", context: "nope" }))
    );
    await expect(
      exchangeBigCommerceCode({ code: "x", redirectUri: "https://e/cb" })
    ).rejects.toMatchObject({ code: "INVALID_CONTEXT" });
  });

  it("fails honestly when BIGCOMMERCE env vars are missing (no fake tokens)", async () => {
    delete process.env.BIGCOMMERCE_CLIENT_ID;
    delete process.env.BIGCOMMERCE_CLIENT_SECRET;
    await expect(
      exchangeBigCommerceCode({ code: "x", redirectUri: "https://e/cb" })
    ).rejects.toMatchObject({ code: "NOT_CONFIGURED", status: 503 });
  });
});

// ─── Authenticated fetch ────────────────────────────────────────────────────

describe("bigCommerceFetch", () => {
  it("sends X-Auth-Token (and X-Auth-Client) to the store-scoped URL", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await bigCommerceFetch("hash1", "token-abc", "/v2/orders?page=1&limit=250", {}, {
      sleepFn: async () => {},
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://api.bigcommerce.com/stores/hash1/v2/orders?page=1&limit=250"
    );
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Auth-Token"]).toBe("token-abc");
    expect(headers["X-Auth-Client"]).toBe("test-client-id");
  });

  it("rejects a malformed store hash before any request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      bigCommerceFetch("../evil", "t", "/v2/orders")
    ).rejects.toMatchObject({ code: "INVALID_CONTEXT" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries a 429 honouring Retry-After, then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const sleeps: number[] = [];
    const res = await bigCommerceFetch("hash1", "t", "/v2/store", {}, {
      sleepFn: async (ms) => { sleeps.push(ms); },
    });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2000]);
  });

  it("gives up after maxAttempts of 429 with a RATE_LIMITED error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("slow down", { status: 429, headers: { "retry-after": "0" } }))
    );
    await expect(
      bigCommerceFetch("hash1", "t", "/v2/store", {}, { maxAttempts: 3, sleepFn: async () => {} })
    ).rejects.toMatchObject({ name: "BigCommerceApiError", status: 429, code: "RATE_LIMITED" });
  });

  it("types a 401 as RECONNECT_REQUIRED and does not retry it", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ title: "Unauthorized" }, 401));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      bigCommerceFetch("hash1", "t", "/v2/store", {}, { sleepFn: async () => {} })
    ).rejects.toMatchObject({ status: 401, code: "RECONNECT_REQUIRED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bigCommerceGetJson resolves 204 (empty v2 list) to null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    await expect(
      bigCommerceGetJson("hash1", "t", "/v2/orders", { sleepFn: async () => {} })
    ).resolves.toBeNull();
  });
});

describe("backoff + pacing helpers", () => {
  it("computeBigCommerceBackoffMs honours and caps Retry-After, else exponential", () => {
    expect(computeBigCommerceBackoffMs(429, "5", 0)).toBe(5000);
    expect(computeBigCommerceBackoffMs(429, "300", 0)).toBe(60_000);
    expect(computeBigCommerceBackoffMs(500, null, 0)).toBe(1000);
    expect(computeBigCommerceBackoffMs(500, null, 3)).toBe(8000);
    expect(computeBigCommerceBackoffMs(500, null, 99)).toBe(30_000);
  });

  it("bigCommercePacingMs waits only when the rate-limit budget is spent", () => {
    expect(
      bigCommercePacingMs(
        new Headers({
          "x-rate-limit-requests-left": "0",
          "x-rate-limit-time-reset-ms": "4500",
        })
      )
    ).toBe(4500);
    expect(
      bigCommercePacingMs(new Headers({ "x-rate-limit-requests-left": "0" }))
    ).toBe(1000);
    expect(
      bigCommercePacingMs(new Headers({ "x-rate-limit-requests-left": "12" }))
    ).toBe(0);
    expect(bigCommercePacingMs(new Headers())).toBe(0);
  });
});

// ─── Pagination ─────────────────────────────────────────────────────────────

describe("paginateBigCommerce", () => {
  it("walks page/limit pages until a short page", async () => {
    const pagesSeen: number[] = [];
    const result = await paginateBigCommerce<number>(
      async (page, limit) => {
        pagesSeen.push(page);
        const all = Array.from({ length: 600 }, (_, i) => i);
        return all.slice((page - 1) * limit, page * limit);
      },
      { pageSize: 250, maxPages: 40 }
    );
    expect(pagesSeen).toEqual([1, 2, 3]);
    expect(result.items).toHaveLength(600);
    expect(result.pages).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it("reports truncation when maxPages cuts a full result set", async () => {
    const result = await paginateBigCommerce<number>(
      async (page, limit) => Array.from({ length: limit }, (_, i) => (page - 1) * limit + i),
      { pageSize: 250, maxPages: 2 }
    );
    expect(result.items).toHaveLength(500);
    expect(result.truncated).toBe(true);
  });

  it("handles an empty first page (204 window)", async () => {
    const result = await paginateBigCommerce<number>(async () => []);
    expect(result.items).toEqual([]);
    expect(result.pages).toBe(1);
    expect(result.truncated).toBe(false);
  });
});

// ─── Money + order mapping ──────────────────────────────────────────────────

describe("bcMoney", () => {
  it("parses decimal strings to major units at 2dp", () => {
    expect(bcMoney("62.6793")).toBe(62.68);
    expect(bcMoney("0.0000")).toBe(0);
    expect(bcMoney(12.345)).toBe(12.35);
    expect(bcMoney(undefined)).toBe(0);
    expect(bcMoney("not-a-number")).toBe(0);
  });
});

const baseOrder = (): BigCommerceOrder => ({
  id: 218,
  customer_id: 11,
  date_created: "Tue, 05 Mar 2019 21:40:11 +0000",
  status_id: 11,
  status: "Awaiting Fulfillment",
  subtotal_ex_tax: "62.6793",
  shipping_cost_ex_tax: "11.0900",
  total_ex_tax: "68.7693",
  total_inc_tax: "74.0793",
  total_tax: "5.3100",
  discount_amount: "5.0000",
  coupon_discount: "5.0",
  refunded_amount: "0.0000",
  currency_code: "USD",
  payment_method: "Credit Card",
  billing_address: {
    first_name: "Ada",
    last_name: "Lovelace",
    city: "London",
    zip: "SW1A",
    country_iso2: "GB",
    email: "ada@example.com",
    phone: "555-1",
  },
});

describe("mapBigCommerceOrder", () => {
  it("maps the money contract: total_ex_tax gross, memos, tax pass-through, no invented fee", () => {
    const mapped = mapBigCommerceOrder(
      baseOrder(),
      [
        {
          product_id: 77,
          sku: "SKU-1",
          name: "Widget",
          quantity: 2,
          price_ex_tax: "31.3397",
          total_ex_tax: "62.6793",
        },
      ],
      {
        teamId: "team",
        storeId: "store",
        storeCurrency: "USD",
        cogs: {
          bySku: new Map([["sku-1", 10]]),
          byProductId: new Map(),
        },
      }
    );
    expect(mapped.externalId).toBe("218");
    expect(mapped.grossRevenue).toBe(68.77);
    expect(mapped.discounts).toBe(5);
    expect(mapped.shippingRevenue).toBe(11.09);
    expect(mapped.taxes).toBe(5.31);
    expect(mapped.refundAmount).toBe(0);
    // No fee in the payload: undefined preserves merchant-entered fees.
    expect(mapped.transactionFees).toBeUndefined();
    expect(mapped.status).toBe("fulfilled");
    expect(mapped.fulfillmentStatus).toBe("Awaiting Fulfillment");
    expect(mapped.currency).toBe("USD");
    expect(mapped.orderDate.toISOString()).toBe("2019-03-05T21:40:11.000Z");
    expect(mapped.customerEmail).toBe("ada@example.com");
    expect(mapped.customerName).toBe("Ada Lovelace");
    expect(mapped.lineItems).toHaveLength(1);
    expect(mapped.lineItems?.[0]).toMatchObject({
      productId: "77",
      sku: "SKU-1",
      quantity: 2,
      cogs: 10,
      totalCogs: 20,
    });
    expect(mapped.totalCogs).toBe(20);
    expect(mapped.importedFrom).toBe("api");
  });

  it("falls back to the component sum when total_ex_tax is absent", () => {
    const order = baseOrder();
    delete order.total_ex_tax;
    order.handling_cost_ex_tax = "2.0000";
    const mapped = mapBigCommerceOrder(order, [], {
      teamId: "t",
      storeId: "s",
    });
    // 62.68 + 11.09 shipping + 2 handling − 5 discount
    expect(mapped.grossRevenue).toBe(70.77);
  });

  it("leaves lineItems/totalCogs undefined when products were not fetched", () => {
    const mapped = mapBigCommerceOrder(baseOrder(), undefined, {
      teamId: "t",
      storeId: "s",
    });
    expect(mapped.lineItems).toBeUndefined();
    expect(mapped.totalCogs).toBeUndefined();
  });

  it("uses coupon_discount as the memo only when discount_amount is zero", () => {
    const order = baseOrder();
    order.discount_amount = "0.0000";
    order.coupon_discount = "3.50";
    expect(
      mapBigCommerceOrder(order, [], { teamId: "t", storeId: "s" }).discounts
    ).toBe(3.5);
  });
});

describe("mapBigCommerceStatus", () => {
  it("maps every documented status_id", () => {
    const cases: Array<[number, string]> = [
      [0, "cancelled"], // Incomplete — not a sale
      [1, "pending"],
      [2, "fulfilled"],
      [3, "fulfilled"],
      [4, "refunded"],
      [5, "cancelled"],
      [6, "cancelled"], // Declined
      [7, "pending"], // Awaiting Payment
      [8, "fulfilled"],
      [9, "fulfilled"],
      [10, "fulfilled"],
      [11, "fulfilled"],
      [12, "pending"], // Manual Verification Required
      [13, "fulfilled"], // Disputed
      [14, "fulfilled"], // Partially Refunded
    ];
    for (const [statusId, expected] of cases) {
      expect(mapBigCommerceStatus({ status_id: statusId })).toBe(expected);
    }
  });

  it("unknown/missing status falls back to pending, deleted to cancelled", () => {
    expect(mapBigCommerceStatus({ status_id: 99 })).toBe("pending");
    expect(mapBigCommerceStatus({})).toBe("pending");
    expect(mapBigCommerceStatus({ status_id: 10, is_deleted: true })).toBe("cancelled");
  });

  it("a full refund overrides fulfilled to refunded, partial does not", () => {
    expect(mapBigCommerceStatus({ status_id: 14 }, 74.08, 74.08)).toBe("refunded");
    expect(mapBigCommerceStatus({ status_id: 14 }, 10, 74.08)).toBe("fulfilled");
  });
});

// ─── Catalogue + webhook secret ─────────────────────────────────────────────

describe("catalogProductSet", () => {
  it("sets name/sku/image/isActive and never touches merchant COGS", () => {
    const set = catalogProductSet(
      {
        id: 5,
        name: "Widget",
        sku: " W-1 ",
        is_visible: true,
        images: [
          { url_standard: "https://img/standard.jpg", is_thumbnail: false },
          { url_standard: "https://img/thumb.jpg", is_thumbnail: true },
        ],
      },
      "USD"
    );
    expect(set).toEqual({
      name: "Widget",
      isActive: true,
      sku: "W-1",
      imageUrl: "https://img/thumb.jpg",
      currency: "USD",
    });
    expect(set).not.toHaveProperty("defaultCogs");
    expect(set).not.toHaveProperty("variantCogs");
  });

  it("hidden products sync inactive", () => {
    expect(catalogProductSet({ id: 6, is_visible: false }).isActive).toBe(false);
  });
});

describe("webhook secret", () => {
  it("derives per-store and verifies constant-time", () => {
    const secret = deriveBigCommerceWebhookSecret("store-123");
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveBigCommerceWebhookSecret("store-456")).not.toBe(secret);
    expect(verifyBigCommerceWebhookSecret(secret, "store-123")).toBe(true);
    expect(verifyBigCommerceWebhookSecret(secret, "store-456")).toBe(false);
    expect(verifyBigCommerceWebhookSecret("wrong", "store-123")).toBe(false);
    expect(verifyBigCommerceWebhookSecret(null, "store-123")).toBe(false);
  });
});

describe("BigCommerceApiError", () => {
  it("carries status + code", () => {
    const e = new BigCommerceApiError("boom", 503, "NOT_CONFIGURED");
    expect(e.name).toBe("BigCommerceApiError");
    expect(e.status).toBe(503);
    expect(e.code).toBe("NOT_CONFIGURED");
  });
});
