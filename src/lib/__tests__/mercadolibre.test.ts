/**
 * Mercado Libre connector tests — per-site auth URL, token
 * exchange/refresh rotation, order/fee/refund mapping, pagination,
 * 429 handling, registry wiring. All HTTP is mocked; no live calls.
 */
import "./setup-env";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Store persistence is mocked so refresh-rotation can be asserted
// without a database; encryption itself is the real implementation.
vi.mock("@/lib/db", () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock("@/models/Store", () => ({
  default: { findByIdAndUpdate: vi.fn(async () => ({})) },
}));

import {
  MercadoLibreApiError,
  buildMercadoLibreAuthUrl,
  computeMercadoLibreBackoffMs,
  exchangeMercadoLibreCode,
  findMercadoLibreSite,
  getValidMercadoLibreToken,
  isValidMercadoLibreSite,
  mercadoLibreCredentials,
  mercadoLibreFetch,
  mercadoLibreMissingEnvVars,
  mercadoLibreRedirectUri,
  paginateMercadoLibre,
  refreshMercadoLibreAccessToken,
  type MercadoLibreOrder,
} from "@/lib/mercadolibre";
import {
  mapMercadoLibreOrder,
  mapMercadoLibreStatus,
  orderRefundAmount,
  orderTransactionFees,
  scanWindows,
} from "@/lib/sync/mercadolibre";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { getPlatform, platformConfigured } from "@/lib/store-platforms";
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
  process.env.MERCADOLIBRE_CLIENT_ID = "1234567890123456";
  process.env.MERCADOLIBRE_CLIENT_SECRET = "test-secret";
  vi.mocked(StoreModel.findByIdAndUpdate).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.MERCADOLIBRE_CLIENT_ID;
  delete process.env.MERCADOLIBRE_CLIENT_SECRET;
});

// ─── Sites + auth URL ───────────────────────────────────────────────────────

describe("sites + authorization URL", () => {
  it("builds the consent URL on the site's country auth host", () => {
    const ar = buildMercadoLibreAuthUrl({
      siteId: "MLA",
      clientId: "1234567890123456",
      redirectUri: "https://getprofitcalc.com/api/stores/mercadolibre/callback",
      state: "signed-state",
    });
    const url = new URL(ar);
    expect(url.origin).toBe("https://auth.mercadolibre.com.ar");
    expect(url.pathname).toBe("/authorization");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("1234567890123456");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://getprofitcalc.com/api/stores/mercadolibre/callback"
    );
    expect(url.searchParams.get("state")).toBe("signed-state");

    // Brazil is mercadolivre (Portuguese spelling), Mexico .com.mx.
    expect(
      buildMercadoLibreAuthUrl({ siteId: "MLB", clientId: "1", redirectUri: "https://x/cb", state: "s" })
    ).toContain("https://auth.mercadolivre.com.br/authorization?");
    expect(
      buildMercadoLibreAuthUrl({ siteId: "MLM", clientId: "1", redirectUri: "https://x/cb", state: "s" })
    ).toContain("https://auth.mercadolibre.com.mx/authorization?");
    expect(
      buildMercadoLibreAuthUrl({ siteId: "MLC", clientId: "1", redirectUri: "https://x/cb", state: "s" })
    ).toContain("https://auth.mercadolibre.cl/authorization?");
  });

  it("rejects unknown sites and validates site ids case-insensitively", () => {
    expect(isValidMercadoLibreSite("MLA")).toBe(true);
    expect(isValidMercadoLibreSite("mlb")).toBe(true);
    expect(isValidMercadoLibreSite("XXX")).toBe(false);
    expect(isValidMercadoLibreSite(undefined)).toBe(false);
    expect(findMercadoLibreSite("MLM")?.currency).toBe("MXN");
    expect(() =>
      buildMercadoLibreAuthUrl({ siteId: "XXX", clientId: "1", redirectUri: "https://x/cb", state: "s" })
    ).toThrow(MercadoLibreApiError);
  });

  it("registry marketplaces match the supported sites", () => {
    const def = getPlatform("mercadolibre");
    expect(def.label).toBe("Mercado Libre");
    expect(def.connectPath).toBe("/api/stores/mercadolibre/auth");
    expect(def.callbackPath).toBe("/api/stores/mercadolibre/callback");
    expect(def.marketplaces?.map((m) => m.id)).toEqual([
      "MLA", "MLB", "MLM", "MLC", "MCO", "MLU",
      "MPE", "MLV", "MEC", "MCR", "MPA", "MRD",
    ]);
    expect(platformConfigured("mercadolibre", {})).toBe(false);
    expect(
      platformConfigured("mercadolibre", {
        MERCADOLIBRE_CLIENT_ID: "id",
        MERCADOLIBRE_CLIENT_SECRET: "secret",
      })
    ).toBe(true);
  });

  it("redirect URI joins the site url without double slashes", () => {
    expect(mercadoLibreRedirectUri("https://getprofitcalc.com/")).toBe(
      "https://getprofitcalc.com/api/stores/mercadolibre/callback"
    );
  });
});

// ─── Credentials ────────────────────────────────────────────────────────────

describe("credentials", () => {
  it("reads env, trims, and reports missing vars honestly", () => {
    expect(mercadoLibreCredentials({})).toBeNull();
    expect(mercadoLibreMissingEnvVars({})).toEqual([
      "MERCADOLIBRE_CLIENT_ID",
      "MERCADOLIBRE_CLIENT_SECRET",
    ]);
    expect(
      mercadoLibreCredentials({
        MERCADOLIBRE_CLIENT_ID: " id ",
        MERCADOLIBRE_CLIENT_SECRET: " secret ",
      })
    ).toEqual({ clientId: "id", clientSecret: "secret" });
    expect(
      mercadoLibreMissingEnvVars({ MERCADOLIBRE_CLIENT_ID: "  " })
    ).toEqual(["MERCADOLIBRE_CLIENT_ID", "MERCADOLIBRE_CLIENT_SECRET"]);
  });

  it("token calls fail NOT_CONFIGURED when env is missing", async () => {
    delete process.env.MERCADOLIBRE_CLIENT_ID;
    delete process.env.MERCADOLIBRE_CLIENT_SECRET;
    await expect(
      exchangeMercadoLibreCode({ code: "TG-1", redirectUri: "https://x/cb" })
    ).rejects.toMatchObject({ code: "NOT_CONFIGURED", status: 503 });
  });
});

// ─── Token exchange + refresh rotation ──────────────────────────────────────

describe("token endpoint", () => {
  it("exchanges a code form-encoded with client_secret", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = new URLSearchParams(String(init.body));
      expect(body.get("grant_type")).toBe("authorization_code");
      expect(body.get("client_id")).toBe("1234567890123456");
      expect(body.get("client_secret")).toBe("test-secret");
      expect(body.get("code")).toBe("TG-abc");
      expect(body.get("redirect_uri")).toBe("https://x/cb");
      return jsonResponse({
        access_token: "APP_USR-access",
        refresh_token: "TG-refresh-1",
        expires_in: 21600,
        user_id: 987654,
        scope: "offline_access read",
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await exchangeMercadoLibreCode({
      code: "TG-abc",
      redirectUri: "https://x/cb",
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://api.mercadolibre.com/oauth/token"
    );
    expect(tokens).toMatchObject({
      accessToken: "APP_USR-access",
      refreshToken: "TG-refresh-1",
      expiresIn: 21600,
      userId: 987654,
    });
  });

  it("refresh sends grant_type=refresh_token and returns the rotated token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = new URLSearchParams(String(init.body));
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("refresh_token")).toBe("TG-old");
        return jsonResponse({
          access_token: "APP_USR-new",
          refresh_token: "TG-new",
          expires_in: 21600,
        });
      })
    );
    const tokens = await refreshMercadoLibreAccessToken("TG-old");
    expect(tokens.accessToken).toBe("APP_USR-new");
    expect(tokens.refreshToken).toBe("TG-new");
  });

  it("surfaces provider errors as typed errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          { error: "invalid_grant", error_description: "code expired" },
          400
        )
      )
    );
    await expect(
      exchangeMercadoLibreCode({ code: "TG-x", redirectUri: "https://x/cb" })
    ).rejects.toMatchObject({ code: "TOKEN_EXCHANGE_FAILED", status: 400 });
  });

  it("getValidMercadoLibreToken persists the rotated refresh token before use", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          access_token: "APP_USR-fresh",
          refresh_token: "TG-rotated",
          expires_in: 21600,
        })
      )
    );
    const store = {
      _id: { toString: () => "store-1" },
      accessToken: encrypt("APP_USR-stale"),
      refreshToken: encrypt("TG-spent-once-used"),
      tokenExpiresAt: new Date(Date.now() - 1000),
    } as never;

    const token = await getValidMercadoLibreToken(store);
    expect(token).toBe("APP_USR-fresh");
    expect(StoreModel.findByIdAndUpdate).toHaveBeenCalledTimes(1);
    const update = vi.mocked(StoreModel.findByIdAndUpdate).mock.calls[0][1] as {
      accessToken: string;
      refreshToken: string;
      tokenExpiresAt: Date;
    };
    expect(safeDecrypt(update.accessToken)).toBe("APP_USR-fresh");
    expect(safeDecrypt(update.refreshToken)).toBe("TG-rotated");
    expect(update.tokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("getValidMercadoLibreToken returns the stored token while valid, and errors without a refresh token", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const valid = {
      _id: { toString: () => "store-1" },
      accessToken: encrypt("APP_USR-valid"),
      refreshToken: encrypt("TG-1"),
      tokenExpiresAt: new Date(Date.now() + 3_600_000),
    } as never;
    await expect(getValidMercadoLibreToken(valid)).resolves.toBe("APP_USR-valid");
    expect(fetchMock).not.toHaveBeenCalled();

    const stranded = {
      _id: { toString: () => "store-1" },
      accessToken: encrypt("APP_USR-stale"),
      refreshToken: null,
      tokenExpiresAt: new Date(Date.now() - 1000),
    } as never;
    await expect(getValidMercadoLibreToken(stranded)).rejects.toMatchObject({
      code: "NO_REFRESH_TOKEN",
    });
  });
});

// ─── Authenticated fetch: backoff, 429, path safety ─────────────────────────

describe("mercadoLibreFetch", () => {
  it("computes backoff honouring Retry-After, capped", () => {
    expect(computeMercadoLibreBackoffMs(429, "5", 0)).toBe(5000);
    expect(computeMercadoLibreBackoffMs(429, "600", 0)).toBe(60_000);
    expect(computeMercadoLibreBackoffMs(500, null, 0)).toBe(1000);
    expect(computeMercadoLibreBackoffMs(500, null, 2)).toBe(4000);
    expect(computeMercadoLibreBackoffMs(500, null, 10)).toBe(30_000);
  });

  it("retries 429 then succeeds, sending Bearer auth to api.mercadolibre.com", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls++;
        expect(url).toBe("https://api.mercadolibre.com/users/me");
        expect((init.headers as Record<string, string>).Authorization).toBe(
          "Bearer APP_USR-x"
        );
        if (calls === 1) {
          return jsonResponse({ message: "too many" }, 429, {
            "Retry-After": "2",
          });
        }
        return jsonResponse({ id: 1 });
      })
    );
    const res = await mercadoLibreFetch("/users/me", "APP_USR-x", {}, {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2000]);
  });

  it("throws RATE_LIMITED when 429 retries are exhausted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "slow down" }, 429))
    );
    await expect(
      mercadoLibreFetch("/orders/search", "t", {}, {
        maxAttempts: 2,
        sleepFn: async () => undefined,
      })
    ).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });
  });

  it("throws API_ERROR on non-retryable failures without retrying", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ message: "not found" }, 404)
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(mercadoLibreFetch("/orders/1", "t")).rejects.toMatchObject({
      code: "API_ERROR",
      status: 404,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses absolute URLs so a token can never leave api.mercadolibre.com", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      mercadoLibreFetch("https://evil.example/orders/1", "t")
    ).rejects.toBeInstanceOf(MercadoLibreApiError);
    await expect(
      mercadoLibreFetch("//evil.example/orders/1", "t")
    ).rejects.toBeInstanceOf(MercadoLibreApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── Pagination ─────────────────────────────────────────────────────────────

describe("paginateMercadoLibre", () => {
  it("walks offset/limit pages until a short page", async () => {
    const offsets: number[] = [];
    const result = await paginateMercadoLibre(
      async (limit, offset) => {
        offsets.push(offset);
        expect(limit).toBe(50);
        const count = offset === 0 ? 50 : offset === 50 ? 50 : 7;
        return {
          results: Array.from({ length: count }, (_, i) => offset + i),
          paging: { total: 107, offset, limit },
        };
      },
      { pageSize: 50, maxPages: 10 }
    );
    expect(offsets).toEqual([0, 50, 100]);
    expect(result.items).toHaveLength(107);
    expect(result.pages).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it("stops at paging.total and reports truncation at maxPages", async () => {
    const exact = await paginateMercadoLibre(
      async (limit, offset) => ({
        results: Array.from({ length: 50 }, (_, i) => offset + i),
        paging: { total: 100, offset, limit },
      }),
      { pageSize: 50, maxPages: 10 }
    );
    expect(exact.items).toHaveLength(100);
    expect(exact.truncated).toBe(false);

    const cut = await paginateMercadoLibre(
      async (limit, offset) => ({
        results: Array.from({ length: 50 }, (_, i) => offset + i),
        paging: { total: 5000, offset, limit },
      }),
      { pageSize: 50, maxPages: 2 }
    );
    expect(cut.items).toHaveLength(100);
    expect(cut.truncated).toBe(true);
  });

  it("caps pageSize at the API limit of 50", async () => {
    await paginateMercadoLibre(
      async (limit) => {
        expect(limit).toBe(50);
        return { results: [] };
      },
      { pageSize: 200 }
    );
  });
});

// ─── Order mapping ──────────────────────────────────────────────────────────

const ctx = {
  teamId: "team-1",
  storeId: "store-1",
  storeCurrency: "ARS",
};

function baseOrder(overrides: Partial<MercadoLibreOrder> = {}): MercadoLibreOrder {
  return {
    id: 2000001234567890,
    status: "paid",
    date_created: "2026-12-01T10:00:00.000-03:00",
    total_amount: 1000,
    paid_amount: 1050,
    currency_id: "ARS",
    coupon: { id: null, amount: 0 },
    shipping_cost: 50,
    taxes: { amount: 0 },
    order_items: [
      {
        item: { id: "MLA123", title: "Widget", seller_custom_field: "SKU-1" },
        quantity: 2,
        unit_price: 500,
        sale_fee: 130,
      },
    ],
    payments: [
      {
        id: 111,
        status: "approved",
        payment_method_id: "visa",
        transaction_amount: 1050,
        shipping_cost: 50,
        marketplace_fee: 130,
      },
    ],
    buyer: { id: 555, nickname: "BUYER1" },
    seller: { id: 987654 },
    shipping: { id: 999, status: "shipped" },
    ...overrides,
  };
}

describe("mapMercadoLibreOrder", () => {
  it("maps a paid order: gross incl. shipping, sale_fee → transactionFees", () => {
    const mapped = mapMercadoLibreOrder(baseOrder(), ctx);
    expect(mapped.externalId).toBe("2000001234567890");
    expect(mapped.status).toBe("fulfilled");
    expect(mapped.grossRevenue).toBe(1050); // 1000 items + 50 shipping
    expect(mapped.shippingRevenue).toBe(50);
    expect(mapped.discounts).toBe(0);
    expect(mapped.taxes).toBe(0);
    expect(mapped.transactionFees).toBe(130); // sale_fee, NOT + marketplace_fee
    expect(mapped.refundAmount).toBe(0);
    expect(mapped.currency).toBe("ARS");
    expect(mapped.customerId).toBe("555");
    expect(mapped.paymentMethod).toBe("visa");
    expect(mapped.fulfillmentStatus).toBe("shipped");
    expect(mapped.lineItems?.[0]).toMatchObject({
      productId: "MLA123",
      sku: "SKU-1",
      quantity: 2,
      price: 500,
      totalRevenue: 1000,
    });
  });

  it("coupon is a discount memo already netted from grossRevenue", () => {
    const mapped = mapMercadoLibreOrder(
      baseOrder({ coupon: { id: 42, amount: 100 }, paid_amount: 950 }),
      ctx
    );
    expect(mapped.discounts).toBe(100);
    expect(mapped.grossRevenue).toBe(950); // 1000 − 100 + 50
  });

  it("sums sale_fee across lines; falls back to marketplace_fee; undefined when unreported", () => {
    const multi = baseOrder({
      order_items: [
        { item: { id: "MLA1", title: "A" }, quantity: 1, unit_price: 600, sale_fee: 78.5 },
        { item: { id: "MLA2", title: "B" }, quantity: 1, unit_price: 400, sale_fee: 51.5 },
      ],
    });
    expect(orderTransactionFees(multi)).toBe(130);

    const noSaleFee = baseOrder({
      order_items: [
        { item: { id: "MLA1", title: "A" }, quantity: 2, unit_price: 500 },
      ],
    });
    expect(orderTransactionFees(noSaleFee)).toBe(130); // payment marketplace_fee

    const noFees = baseOrder({
      order_items: [
        { item: { id: "MLA1", title: "A" }, quantity: 2, unit_price: 500 },
      ],
      payments: [{ id: 1, status: "approved", transaction_amount: 1050 }],
    });
    expect(orderTransactionFees(noFees)).toBeUndefined();
    expect(mapMercadoLibreOrder(noFees, ctx).transactionFees).toBeUndefined();
  });

  it("tax inside the paid amount comes out of gross; tax on top does not", () => {
    // Tax-inclusive: paid = items + shipping, taxes reported inside.
    const inside = mapMercadoLibreOrder(
      baseOrder({ taxes: { amount: 173.55 }, paid_amount: 1050 }),
      ctx
    );
    expect(inside.taxes).toBe(173.55);
    expect(inside.grossRevenue).toBe(876.45);

    // Tax on top: paid = items + shipping + taxes.
    const onTop = mapMercadoLibreOrder(
      baseOrder({ taxes: { amount: 210 }, paid_amount: 1260 }),
      ctx
    );
    expect(onTop.taxes).toBe(210);
    expect(onTop.grossRevenue).toBe(1050);
  });

  it("partial refund rides in refundAmount; full refund maps to refunded", () => {
    const partial = baseOrder({
      status: "partially_refunded",
      payments: [
        {
          id: 111,
          status: "partially_refunded",
          transaction_amount: 1050,
          transaction_amount_refunded: 300,
          marketplace_fee: 130,
        },
      ],
    });
    expect(orderRefundAmount(partial)).toBe(300);
    const mappedPartial = mapMercadoLibreOrder(partial, ctx);
    expect(mappedPartial.refundAmount).toBe(300);
    expect(mappedPartial.status).toBe("fulfilled");

    const full = baseOrder({
      status: "paid",
      payments: [
        {
          id: 111,
          status: "refunded",
          transaction_amount: 1050,
          transaction_amount_refunded: 1050,
        },
      ],
    });
    expect(mapMercadoLibreOrder(full, ctx).status).toBe("refunded");

    // Refunded payment without the explicit refunded amount: full amount.
    const implicit = baseOrder({
      payments: [{ id: 1, status: "refunded", transaction_amount: 1050 }],
    });
    expect(orderRefundAmount(implicit)).toBe(1050);
  });

  it("chargebacks map to chargebackAmount, not refunds", () => {
    const mapped = mapMercadoLibreOrder(
      baseOrder({
        payments: [
          { id: 1, status: "charged_back", transaction_amount: 1050 },
        ],
      }),
      ctx
    );
    expect(mapped.chargebackAmount).toBe(1050);
    expect(mapped.refundAmount).toBe(0);
  });

  it("status mapping covers the Mercado Libre lifecycle", () => {
    const withStatus = (status: string) => baseOrder({ status, payments: [] });
    expect(mapMercadoLibreStatus(withStatus("cancelled"), 0)).toBe("cancelled");
    expect(mapMercadoLibreStatus(withStatus("invalid"), 0)).toBe("cancelled");
    expect(mapMercadoLibreStatus(withStatus("payment_required"), 0)).toBe("pending");
    expect(mapMercadoLibreStatus(withStatus("payment_in_process"), 0)).toBe("pending");
    expect(mapMercadoLibreStatus(withStatus("confirmed"), 0)).toBe("fulfilled");
    expect(mapMercadoLibreStatus(withStatus("partially_paid"), 0)).toBe("fulfilled");
    expect(mapMercadoLibreStatus(withStatus("partially_refunded"), 10)).toBe("fulfilled");
  });

  it("COGS resolves by SKU then item id, else 0 (merchant-preserve)", () => {
    const mapped = mapMercadoLibreOrder(baseOrder(), {
      ...ctx,
      cogsBySku: new Map([["SKU-1", 200]]),
    });
    expect(mapped.totalCogs).toBe(400);
    const byItem = mapMercadoLibreOrder(baseOrder(), {
      ...ctx,
      cogsByItemId: new Map([["MLA123", 150]]),
    });
    expect(byItem.totalCogs).toBe(300);
    expect(mapMercadoLibreOrder(baseOrder(), ctx).totalCogs).toBe(0);
  });

  it("falls back to computed items total and store currency when fields are absent", () => {
    const sparse = baseOrder({
      total_amount: undefined,
      currency_id: undefined,
      shipping_cost: undefined,
      payments: [],
      coupon: null,
      taxes: null,
    });
    const mapped = mapMercadoLibreOrder(sparse, ctx);
    expect(mapped.grossRevenue).toBe(1000);
    expect(mapped.currency).toBe("ARS");
    expect(mapped.shippingRevenue).toBe(0);
  });
});

// ─── Scan windows ───────────────────────────────────────────────────────────

describe("scanWindows", () => {
  it("chunks a 365-day backfill into ≤31-day windows, oldest first", () => {
    const end = new Date("2026-12-27T00:00:00Z");
    const start = new Date(end.getTime() - 365 * 86_400_000);
    const windows = scanWindows(start, end);
    expect(windows.length).toBe(12);
    expect(windows[0].from).toEqual(start);
    expect(windows[windows.length - 1].to).toEqual(end);
    for (let i = 0; i < windows.length; i++) {
      const span = windows[i].to.getTime() - windows[i].from.getTime();
      expect(span).toBeLessThanOrEqual(31 * 86_400_000);
      if (i > 0) expect(windows[i].from).toEqual(windows[i - 1].to);
    }
  });

  it("single window for a short incremental range", () => {
    const windows = scanWindows(
      new Date("2026-12-26T00:00:00Z"),
      new Date("2026-12-27T00:00:00Z")
    );
    expect(windows).toHaveLength(1);
  });
});
