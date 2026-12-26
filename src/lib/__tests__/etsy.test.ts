/**
 * Etsy connector tests — PKCE, auth URL, token exchange/refresh
 * rotation, Money conversion, receipt mapping, ledger fee parsing,
 * pagination, 429 handling. All HTTP is mocked; no live API calls.
 */
import "./setup-env";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "crypto";

// Store persistence is mocked so refresh-rotation can be asserted
// without a database; encryption itself is the real implementation.
vi.mock("@/lib/db", () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock("@/models/Store", () => ({
  default: { findByIdAndUpdate: vi.fn(async () => ({})) },
}));

import {
  EtsyApiError,
  buildEtsyAuthUrl,
  computeEtsyBackoffMs,
  etsyFetch,
  etsyPacingMs,
  exchangeEtsyCode,
  generatePkce,
  getValidEtsyToken,
  moneyToMajor,
  paginateEtsy,
  pkceChallenge,
  refreshEtsyAccessToken,
  type EtsyLedgerEntry,
  type EtsyReceipt,
} from "@/lib/etsy";
import {
  isEtsyFeeEntry,
  ledgerEntryReceiptId,
  mapEtsyReceipt,
  mapEtsyStatus,
  parseLedgerFees,
} from "@/lib/sync/etsy";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import StoreModel from "@/models/Store";

const money = (major: number, currency = "USD") => ({
  amount: Math.round(major * 100),
  divisor: 100,
  currency_code: currency,
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

beforeEach(() => {
  process.env.ETSY_CLIENT_ID = "test-keystring";
  process.env.ETSY_CLIENT_SECRET = "test-shared-secret";
  vi.mocked(StoreModel.findByIdAndUpdate).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ETSY_CLIENT_ID;
  delete process.env.ETSY_CLIENT_SECRET;
});

// ─── PKCE + auth URL ────────────────────────────────────────────────────────

describe("PKCE", () => {
  it("generates an RFC 7636 verifier (43–128 URL-safe chars) and S256 challenge", () => {
    const { verifier, challenge } = generatePkce();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[A-Za-z0-9\-._~]+$/);
    const expected = createHash("sha256").update(verifier).digest("base64url");
    expect(challenge).toBe(expected);
    expect(pkceChallenge(verifier)).toBe(challenge);
  });

  it("generates a fresh verifier each time", () => {
    expect(generatePkce().verifier).not.toBe(generatePkce().verifier);
  });
});

describe("buildEtsyAuthUrl", () => {
  it("builds the Etsy connect URL with scopes, state and S256 challenge", () => {
    const url = new URL(
      buildEtsyAuthUrl({
        clientId: "keystring123",
        redirectUri: "https://getprofitcalc.com/api/stores/etsy/callback",
        state: "signed-state",
        codeChallenge: "challenge-abc",
      })
    );
    expect(url.origin + url.pathname).toBe("https://www.etsy.com/oauth/connect");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://getprofitcalc.com/api/stores/etsy/callback"
    );
    expect(url.searchParams.get("scope")).toBe("shops_r transactions_r listings_r");
    expect(url.searchParams.get("client_id")).toBe("keystring123");
    expect(url.searchParams.get("state")).toBe("signed-state");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-abc");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

// ─── Token exchange / refresh ───────────────────────────────────────────────

describe("token endpoint", () => {
  it("exchanges a code with grant_type, client_id, redirect_uri and code_verifier", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        access_token: "access-1",
        refresh_token: "refresh-1",
        expires_in: 3600,
        token_type: "Bearer",
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await exchangeEtsyCode({
      code: "auth-code",
      codeVerifier: "verifier-xyz",
      redirectUri: "https://getprofitcalc.com/api/stores/etsy/callback",
    });
    expect(tokens).toEqual({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresIn: 3600,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openapi.etsy.com/v3/public/oauth/token");
    const body = new URLSearchParams(init.body as string);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("client_id")).toBe("test-keystring");
    expect(body.get("code")).toBe("auth-code");
    expect(body.get("code_verifier")).toBe("verifier-xyz");
    expect(body.get("redirect_uri")).toBe(
      "https://getprofitcalc.com/api/stores/etsy/callback"
    );
  });

  it("refreshes with the refresh_token grant and returns the rotated token", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 })
    );
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await refreshEtsyAccessToken("refresh-1");
    expect(tokens.refreshToken).toBe("refresh-2");
    const body = new URLSearchParams(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string
    );
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("refresh-1");
    expect(body.get("client_id")).toBe("test-keystring");
  });

  it("throws a typed EtsyApiError when the token endpoint refuses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: "invalid_grant", error_description: "code expired" }, 400)
      )
    );
    await expect(
      exchangeEtsyCode({ code: "x", codeVerifier: "y", redirectUri: "https://e/cb" })
    ).rejects.toMatchObject({ name: "EtsyApiError", status: 400, code: "TOKEN_EXCHANGE_FAILED" });
  });

  it("fails honestly when ETSY env vars are missing (no fake tokens)", async () => {
    delete process.env.ETSY_CLIENT_ID;
    delete process.env.ETSY_CLIENT_SECRET;
    await expect(refreshEtsyAccessToken("r")).rejects.toMatchObject({
      code: "NOT_CONFIGURED",
    });
  });
});

describe("getValidEtsyToken rotation", () => {
  const baseStore = () =>
    ({
      _id: { toString: () => "store-1" },
      accessToken: encrypt("old-access"),
      refreshToken: encrypt("refresh-1"),
      tokenExpiresAt: new Date(Date.now() - 1000), // expired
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
    await expect(getValidEtsyToken(store)).resolves.toBe("good-access");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes an expired token and persists the ROTATED refresh token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 })
      )
    );
    await expect(getValidEtsyToken(baseStore())).resolves.toBe("access-2");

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
    await expect(getValidEtsyToken(store)).rejects.toMatchObject({
      code: "NO_REFRESH_TOKEN",
    });
  });
});

// ─── Authenticated fetch: headers, 429, pacing ──────────────────────────────

describe("etsyFetch", () => {
  it("sends Bearer + x-api-key keystring:shared_secret", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await etsyFetch("/users/me", "token-abc", {}, { sleepFn: async () => {} });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openapi.etsy.com/v3/application/users/me");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer token-abc");
    expect(headers["x-api-key"]).toBe("test-keystring:test-shared-secret");
  });

  it("retries a 429 honouring Retry-After, then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const sleeps: number[] = [];
    const res = await etsyFetch("/users/me", "t", {}, {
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
      etsyFetch("/users/me", "t", {}, { maxAttempts: 3, sleepFn: async () => {} })
    ).rejects.toMatchObject({ name: "EtsyApiError", status: 429, code: "RATE_LIMITED" });
  });

  it("does not retry a 401", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      etsyFetch("/users/me", "t", {}, { sleepFn: async () => {} })
    ).rejects.toBeInstanceOf(EtsyApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("backoff + pacing helpers", () => {
  it("computeEtsyBackoffMs honours and caps Retry-After, else exponential", () => {
    expect(computeEtsyBackoffMs(429, "5", 0)).toBe(5000);
    expect(computeEtsyBackoffMs(429, "300", 0)).toBe(60_000);
    expect(computeEtsyBackoffMs(500, null, 0)).toBe(1000);
    expect(computeEtsyBackoffMs(500, null, 3)).toBe(8000);
    expect(computeEtsyBackoffMs(500, null, 99)).toBe(30_000);
  });

  it("etsyPacingMs waits only when the per-second budget is exhausted", () => {
    expect(etsyPacingMs(new Headers({ "x-remaining-this-second": "0" }))).toBe(1000);
    expect(etsyPacingMs(new Headers({ "x-remaining-this-second": "4" }))).toBe(0);
    expect(etsyPacingMs(new Headers())).toBe(0);
  });
});

// ─── Pagination ─────────────────────────────────────────────────────────────

describe("paginateEtsy", () => {
  it("walks offset pages until a short page", async () => {
    const offsets: number[] = [];
    const result = await paginateEtsy<number>(
      async (limit, offset) => {
        offsets.push(offset);
        const all = Array.from({ length: 250 }, (_, i) => i);
        return { results: all.slice(offset, offset + limit), count: 250 };
      },
      { pageSize: 100, maxPages: 40 }
    );
    expect(offsets).toEqual([0, 100, 200]);
    expect(result.items).toHaveLength(250);
    expect(result.pages).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it("reports truncation when maxPages cuts a full result set", async () => {
    const result = await paginateEtsy<number>(
      async (limit, offset) => ({
        results: Array.from({ length: limit }, (_, i) => offset + i),
      }),
      { pageSize: 100, maxPages: 2 }
    );
    expect(result.items).toHaveLength(200);
    expect(result.truncated).toBe(true);
  });
});

// ─── Money ──────────────────────────────────────────────────────────────────

describe("moneyToMajor", () => {
  it("converts amount/divisor to major units at 2dp", () => {
    expect(moneyToMajor({ amount: 1234, divisor: 100, currency_code: "USD" })).toBe(12.34);
    expect(moneyToMajor({ amount: 500, divisor: 1, currency_code: "JPY" })).toBe(500);
    expect(moneyToMajor({ amount: 0, divisor: 100 })).toBe(0);
  });

  it("returns 0 for missing/invalid money (never invents)", () => {
    expect(moneyToMajor(undefined)).toBe(0);
    expect(moneyToMajor(null)).toBe(0);
    expect(moneyToMajor({})).toBe(0);
    expect(moneyToMajor({ amount: Number.NaN, divisor: 100 })).toBe(0);
  });
});

// ─── Receipt mapping ────────────────────────────────────────────────────────

const baseReceipt = (over: Partial<EtsyReceipt> = {}): EtsyReceipt => ({
  receipt_id: 987654321,
  create_timestamp: 1_760_000_000,
  grandtotal: money(59.4), // 50 item - 5 discount + 6 shipping + 8.4 tax
  subtotal: money(50),
  total_shipping_cost: money(6),
  total_tax_cost: money(8.4),
  total_vat_cost: money(0),
  discount_amt: money(5),
  is_paid: true,
  is_shipped: true,
  buyer_user_id: 111,
  buyer_email: "buyer@example.com",
  name: "Test Buyer",
  city: "Austin",
  zip: "73301",
  country_iso: "US",
  payment_method: "cc",
  transactions: [
    { listing_id: 555, sku: "SKU-1", title: "Handmade Mug", quantity: 2, price: money(25) },
  ],
  ...over,
});

const ctx = {
  teamId: "team-1",
  storeId: "store-1",
  storeCurrency: "USD",
};

describe("mapEtsyReceipt", () => {
  it("maps money per contract: gross tax-exclusive incl shipping, memos, taxes pass-through", () => {
    const order = mapEtsyReceipt(baseReceipt(), { ...ctx, transactionFees: 4.12 });
    expect(order.externalId).toBe("987654321");
    expect(order.grossRevenue).toBe(51); // 59.40 - 8.40 tax
    expect(order.discounts).toBe(5);
    expect(order.shippingRevenue).toBe(6);
    expect(order.taxes).toBe(8.4);
    expect(order.transactionFees).toBe(4.12);
    expect(order.currency).toBe("USD");
    expect(order.status).toBe("fulfilled");
    expect(order.fulfillmentStatus).toBe("shipped");
    expect(order.orderDate).toEqual(new Date(1_760_000_000_000));
    expect(order.lineItems).toEqual([
      {
        productId: "555",
        sku: "SKU-1",
        name: "Handmade Mug",
        quantity: 2,
        price: 25,
        cogs: 0,
        totalRevenue: 50,
        totalCogs: 0,
      },
    ]);
  });

  it("adds VAT into taxes and takes currency from the receipt", () => {
    const order = mapEtsyReceipt(
      baseReceipt({
        grandtotal: money(119, "EUR"),
        total_tax_cost: money(0, "EUR"),
        total_vat_cost: money(19, "EUR"),
      }),
      ctx
    );
    expect(order.taxes).toBe(19);
    expect(order.grossRevenue).toBe(100);
    expect(order.currency).toBe("EUR");
  });

  it("leaves transactionFees undefined when no linked fee is known (preserve, never invent)", () => {
    expect(mapEtsyReceipt(baseReceipt(), ctx).transactionFees).toBeUndefined();
  });

  it("resolves COGS by SKU, then listing id, else 0", () => {
    const bySku = mapEtsyReceipt(baseReceipt(), {
      ...ctx,
      cogsBySku: new Map([["SKU-1", 7]]),
      cogsByListingId: new Map([["555", 9]]),
    });
    expect(bySku.lineItems?.[0].cogs).toBe(7);
    expect(bySku.totalCogs).toBe(14);

    const byListing = mapEtsyReceipt(baseReceipt(), {
      ...ctx,
      cogsByListingId: new Map([["555", 9]]),
    });
    expect(byListing.totalCogs).toBe(18);
  });

  it("maps statuses: paid unshipped fulfilled, unpaid pending, canceled, refunded", () => {
    expect(mapEtsyReceipt(baseReceipt({ is_shipped: false }), ctx).status).toBe("fulfilled");
    expect(mapEtsyReceipt(baseReceipt({ is_shipped: false }), ctx).fulfillmentStatus).toBe("unshipped");
    expect(mapEtsyReceipt(baseReceipt({ is_paid: false, is_shipped: false }), ctx).status).toBe("pending");
    expect(mapEtsyReceipt(baseReceipt({ status: "canceled" }), ctx).status).toBe("cancelled");
    expect(mapEtsyReceipt(baseReceipt({ is_canceled: true }), ctx).status).toBe("cancelled");

    const refunded = mapEtsyReceipt(
      baseReceipt({ refunds: [{ amount: money(59.4) }] }),
      ctx
    );
    expect(refunded.refundAmount).toBe(59.4);
    expect(refunded.status).toBe("refunded");

    const partial = mapEtsyReceipt(
      baseReceipt({ refunds: [{ amount: money(10) }, { refund_amount: 5 }] }),
      ctx
    );
    expect(partial.refundAmount).toBe(15);
    expect(partial.status).toBe("fulfilled");
  });

  it("mapEtsyStatus is defensive over missing fields", () => {
    expect(mapEtsyStatus({ receipt_id: 1 }, 0, 0)).toBe("pending");
    expect(mapEtsyStatus({ receipt_id: 1, is_paid: true }, 0, 10)).toBe("fulfilled");
  });
});

// ─── Ledger fee parsing ─────────────────────────────────────────────────────

describe("parseLedgerFees", () => {
  const entry = (over: Partial<EtsyLedgerEntry>): EtsyLedgerEntry => ({
    entry_id: 1,
    amount: -325, // -$3.25 in minor units
    currency: "USD",
    description: "Transaction fee",
    ledger_type: "TRANSACTION",
    ...over,
  });

  it("links fees by explicit receipt reference and sums per receipt", () => {
    const { feesByReceipt, unlinkedFeeEntries } = parseLedgerFees([
      entry({ receipt_id: 987654321, amount: -325 }),
      entry({
        description: "Payment processing fee",
        ledger_type: "PAYMENT_PROCESSING_FEE",
        receipt_id: 987654321,
        amount: -187,
      }),
      entry({
        description: "Regulatory operating fee for order #987654321",
        ledger_type: "REGULATORY_FEE",
        amount: -42,
      }),
    ]);
    expect(feesByReceipt.get("987654321")).toBe(5.54);
    expect(unlinkedFeeEntries).toBe(0);
  });

  it("counts unlinked fees instead of allocating them", () => {
    const { feesByReceipt, unlinkedFeeEntries, unlinkedFeeTotal } = parseLedgerFees([
      entry({ description: "Transaction fee", amount: -325 }),
    ]);
    expect(feesByReceipt.size).toBe(0);
    expect(unlinkedFeeEntries).toBe(1);
    expect(unlinkedFeeTotal).toBe(3.25);
  });

  it("excludes listing/renewal/shipping-label/ads/refund/gross entries", () => {
    const entries: EtsyLedgerEntry[] = [
      entry({ description: "Listing fee", ledger_type: "LISTING", amount: -20, receipt_id: 1 }),
      entry({ description: "Renewal fee", ledger_type: "RENEW_SOLD_AUTO", amount: -20, receipt_id: 1 }),
      entry({ description: "Shipping label", ledger_type: "SHIPPING_LABEL", amount: -500, receipt_id: 1 }),
      entry({ description: "Etsy Ads", ledger_type: "ETSY_ADS", amount: -100, receipt_id: 1 }),
      entry({ description: "Refund gross", ledger_type: "REFUND_GROSS", amount: -5940, receipt_id: 1 }),
      entry({ description: "Payment gross", ledger_type: "PAYMENT_GROSS", amount: 5940, receipt_id: 1 }),
    ];
    const { feesByReceipt, unlinkedFeeEntries } = parseLedgerFees(entries);
    expect(feesByReceipt.size).toBe(0);
    expect(unlinkedFeeEntries).toBe(0);
    for (const e of entries) expect(isEtsyFeeEntry(e)).toBe(false);
  });

  it("ledgerEntryReceiptId reads fields before description, never guesses", () => {
    expect(ledgerEntryReceiptId(entry({ reference_id: "12345678" }))).toBe("12345678");
    expect(ledgerEntryReceiptId(entry({ order_id: 12345678 }))).toBe("12345678");
    expect(
      ledgerEntryReceiptId(entry({ description: "Transaction fee: receipt 12345678" }))
    ).toBe("12345678");
    expect(ledgerEntryReceiptId(entry({ description: "Transaction fee" }))).toBeNull();
  });
});
