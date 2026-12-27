/**
 * Daraz / Lazada connector tests — signing vectors, region hosts,
 * auth URL, token exchange/refresh rotation, order + finance-fee
 * mapping, pagination, throttle/error handling. All HTTP is mocked;
 * no live API calls, no real credentials.
 */
import "./setup-env";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/db", () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock("@/models/Store", () => ({
  default: { findByIdAndUpdate: vi.fn(async () => ({})) },
}));

import {
  DARAZ_REGIONS,
  DarazApiError,
  buildDarazAuthUrl,
  buildSignedParams,
  computeDarazBackoffMs,
  darazApiCall,
  darazMoney,
  darazSellerIdFromTokens,
  exchangeDarazCode,
  getValidDarazToken,
  isDarazRegion,
  paginateDaraz,
  refreshDarazAccessToken,
  signDarazRequest,
  type DarazOrder,
  type DarazOrderItem,
} from "@/lib/daraz";
import {
  isDarazFeeRow,
  mapDarazOrder,
  mapDarazStatus,
  parseFinanceFees,
} from "@/lib/sync/daraz";
import { encrypt, safeDecrypt } from "@/lib/encryption";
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
  process.env.DARAZ_APP_KEY = "123456";
  process.env.DARAZ_APP_SECRET = "test-app-secret";
  vi.mocked(StoreModel.findByIdAndUpdate).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.DARAZ_APP_KEY;
  delete process.env.DARAZ_APP_SECRET;
});

// ─── Signing ────────────────────────────────────────────────────────────────

describe("signDarazRequest", () => {
  it("matches the documented algorithm on the docs' example params", () => {
    // Docs example: /test/api + bar2foo1foo_bar3foobar4, HMAC-SHA256,
    // uppercase hex. Vector computed independently of this module.
    expect(
      signDarazRequest(
        "/test/api",
        { foo: "1", bar: "2", foo_bar: "3", foobar: "4" },
        "test-app-secret"
      )
    ).toBe("5CE7D61A9B5E04B894EE6A47827794829F08302CFC6B19918DFD0633FF095E1A");
  });

  it("matches a fixed /orders/get vector incl. common params", () => {
    const signed = buildSignedParams(
      "/orders/get",
      { created_after: "2026-01-01T00:00:00+00:00", limit: "100", offset: "0" },
      { appKey: "123456", appSecret: "test-app-secret" },
      { accessToken: "tok123", timestampMs: 1767225600000 }
    );
    expect(signed.app_key).toBe("123456");
    expect(signed.sign_method).toBe("sha256");
    expect(signed.timestamp).toBe("1767225600000");
    expect(signed.sign).toBe(
      "F63825CFDC01F631F8F2F30E56B6E29065FB64D90FB8E16A9B69807FF3670FDE"
    );
  });

  it("excludes an existing sign param and is param-order independent", () => {
    const a = signDarazRequest("/orders/get", { b: "2", a: "1" }, "s");
    const b = signDarazRequest(
      "/orders/get",
      { sign: "STALE", a: "1", b: "2" },
      "s"
    );
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9A-F]{64}$/);
  });
});

// ─── Regions + auth URL ─────────────────────────────────────────────────────

describe("regions", () => {
  it("Daraz ventures authorize + call on the venture host (MM = shop.com.mm)", () => {
    expect(DARAZ_REGIONS.PK.apiBase).toBe("https://api.daraz.pk/rest");
    expect(DARAZ_REGIONS.PK.authorizeUrl).toBe(
      "https://api.daraz.pk/oauth/authorize"
    );
    expect(DARAZ_REGIONS.BD.apiBase).toBe("https://api.daraz.com.bd/rest");
    expect(DARAZ_REGIONS.LK.apiBase).toBe("https://api.daraz.lk/rest");
    expect(DARAZ_REGIONS.NP.apiBase).toBe("https://api.daraz.com.np/rest");
    expect(DARAZ_REGIONS.MM.apiBase).toBe("https://api.shop.com.mm/rest");
    expect(DARAZ_REGIONS.MM.authorizeUrl).toBe(
      "https://api.shop.com.mm/oauth/authorize"
    );
    expect(DARAZ_REGIONS.PK.currency).toBe("PKR");
  });

  it("Lazada SEA: per-country REST, central auth.lazada.com authorize/token", () => {
    expect(DARAZ_REGIONS.SG.apiBase).toBe("https://api.lazada.sg/rest");
    expect(DARAZ_REGIONS.MY.apiBase).toBe("https://api.lazada.com.my/rest");
    expect(DARAZ_REGIONS.TH.apiBase).toBe("https://api.lazada.co.th/rest");
    expect(DARAZ_REGIONS.VN.apiBase).toBe("https://api.lazada.vn/rest");
    expect(DARAZ_REGIONS.PH.apiBase).toBe("https://api.lazada.com.ph/rest");
    expect(DARAZ_REGIONS.ID.apiBase).toBe("https://api.lazada.co.id/rest");
    for (const code of ["SG", "MY", "TH", "VN", "PH", "ID"] as const) {
      expect(DARAZ_REGIONS[code].authorizeUrl).toBe(
        "https://auth.lazada.com/oauth/authorize"
      );
      expect(DARAZ_REGIONS[code].tokenBase).toBe("https://auth.lazada.com/rest");
    }
  });

  it("isDarazRegion narrows only known codes", () => {
    expect(isDarazRegion("PK")).toBe(true);
    expect(isDarazRegion("pk")).toBe(false);
    expect(isDarazRegion("US")).toBe(false);
    expect(isDarazRegion(undefined)).toBe(false);
  });

  it("builds authorize URLs with force_auth + state (country pinned for Lazada)", () => {
    const pk = new URL(
      buildDarazAuthUrl({
        region: "PK",
        appKey: "123456",
        redirectUri: "https://getprofitcalc.com/api/stores/daraz/callback",
        state: "state-1",
      })
    );
    expect(pk.origin + pk.pathname).toBe("https://api.daraz.pk/oauth/authorize");
    expect(pk.searchParams.get("response_type")).toBe("code");
    expect(pk.searchParams.get("force_auth")).toBe("true");
    expect(pk.searchParams.get("client_id")).toBe("123456");
    expect(pk.searchParams.get("state")).toBe("state-1");
    expect(pk.searchParams.get("country")).toBeNull();

    const sg = new URL(
      buildDarazAuthUrl({
        region: "SG",
        appKey: "123456",
        redirectUri: "https://getprofitcalc.com/api/stores/daraz/callback",
        state: "state-2",
      })
    );
    expect(sg.origin).toBe("https://auth.lazada.com");
    expect(sg.searchParams.get("country")).toBe("sg");
  });
});

// ─── Token exchange / refresh ───────────────────────────────────────────────

describe("token endpoints", () => {
  it("exchanges a code via signed POST to the venture gateway", async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.daraz.pk/rest/auth/token/create");
      const body = new URLSearchParams(String(init.body));
      expect(body.get("code")).toBe("code-abc");
      expect(body.get("app_key")).toBe("123456");
      expect(body.get("sign_method")).toBe("sha256");
      expect(body.get("sign")).toMatch(/^[0-9A-F]{64}$/);
      return jsonResponse({
        access_token: "access-1",
        refresh_token: "refresh-1",
        expires_in: 2592000,
        refresh_expires_in: 15552000,
        account: "seller@example.com",
        country: "pk",
        country_user_info: [
          { country: "pk", user_id: "111", seller_id: "222" },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await exchangeDarazCode("PK", "code-abc");
    expect(tokens.accessToken).toBe("access-1");
    expect(tokens.refreshToken).toBe("refresh-1");
    expect(tokens.expiresIn).toBe(2592000);
    expect(darazSellerIdFromTokens(tokens, "PK")).toBe("222");
  });

  it("accepts data-wrapped Lazada token responses via the central host", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe("https://auth.lazada.com/rest/auth/token/refresh");
      return jsonResponse({
        code: "0",
        data: {
          access_token: "access-2",
          refresh_token: "refresh-2",
          expires_in: "2592000",
          country_user_info_list: [{ country: "sg", seller_id: "333" }],
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await refreshDarazAccessToken("SG", "refresh-1");
    expect(tokens.accessToken).toBe("access-2");
    expect(tokens.refreshToken).toBe("refresh-2");
    expect(tokens.expiresIn).toBe(2592000);
    expect(darazSellerIdFromTokens(tokens, "SG")).toBe("333");
  });

  it("throws a typed error when the provider refuses the code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ code: "InvalidCode", message: "code expired" }, 400)
      )
    );
    await expect(exchangeDarazCode("PK", "stale")).rejects.toMatchObject({
      name: "DarazApiError",
      code: "TOKEN_EXCHANGE_FAILED",
      providerCode: "InvalidCode",
    });
  });

  it("getValidDarazToken refreshes near expiry and persists rotation first", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          access_token: "access-new",
          refresh_token: "refresh-new",
          expires_in: 2592000,
        })
      )
    );
    const store = {
      _id: "507f1f77bcf86cd799439011",
      accessToken: encrypt("access-old"),
      refreshToken: encrypt("refresh-old"),
      tokenExpiresAt: new Date(Date.now() + 60_000), // inside 12h window
    } as never;

    const token = await getValidDarazToken(store, "PK");
    expect(token).toBe("access-new");
    const update = vi.mocked(StoreModel.findByIdAndUpdate).mock.calls[0][1] as {
      accessToken: string;
      refreshToken: string;
    };
    expect(safeDecrypt(update.accessToken)).toBe("access-new");
    expect(safeDecrypt(update.refreshToken)).toBe("refresh-new");
  });

  it("getValidDarazToken returns the stored token when comfortably valid", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const store = {
      _id: "507f1f77bcf86cd799439011",
      accessToken: encrypt("access-live"),
      refreshToken: encrypt("refresh-live"),
      tokenExpiresAt: new Date(Date.now() + 20 * 86_400_000),
    } as never;
    expect(await getValidDarazToken(store, "PK")).toBe("access-live");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── Signed API call: envelope, throttle, errors ────────────────────────────

describe("darazApiCall", () => {
  it("signs GET params and unwraps the data envelope", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe("https://api.daraz.pk/rest/orders/get");
      expect(u.searchParams.get("access_token")).toBe("tok");
      expect(u.searchParams.get("sign")).toMatch(/^[0-9A-F]{64}$/);
      return jsonResponse({ code: "0", data: { orders: [] }, request_id: "r1" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const data = await darazApiCall<{ orders: unknown[] }>(
      "PK",
      "/orders/get",
      { created_after: "2026-01-01T00:00:00+00:00" },
      { accessToken: "tok" }
    );
    expect(data.orders).toEqual([]);
  });

  it("retries throttle envelope codes (E901) with backoff, then succeeds", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return calls < 3
          ? jsonResponse({ code: "E901", message: "throttled" })
          : jsonResponse({ code: "0", data: { ok: true } });
      })
    );
    const sleeps: number[] = [];
    const data = await darazApiCall<{ ok: boolean }>(
      "PK",
      "/seller/get",
      {},
      { accessToken: "tok", sleepFn: async (ms) => void sleeps.push(ms) }
    );
    expect(data.ok).toBe(true);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("does not retry non-retryable provider errors", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ code: "InvalidAccessToken", message: "bad token" }, 401)
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      darazApiCall("PK", "/seller/get", {}, { accessToken: "tok" })
    ).rejects.toMatchObject({
      name: "DarazApiError",
      status: 401,
      providerCode: "InvalidAccessToken",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws NOT_CONFIGURED without app credentials", async () => {
    delete process.env.DARAZ_APP_KEY;
    await expect(darazApiCall("PK", "/seller/get", {})).rejects.toBeInstanceOf(
      DarazApiError
    );
    await expect(darazApiCall("PK", "/seller/get", {})).rejects.toMatchObject({
      code: "NOT_CONFIGURED",
    });
  });

  it("computeDarazBackoffMs honours Retry-After, caps exponential", () => {
    expect(computeDarazBackoffMs(429, "5", 0)).toBe(5000);
    expect(computeDarazBackoffMs(429, "600", 0)).toBe(60_000);
    expect(computeDarazBackoffMs(500, null, 0)).toBe(1000);
    expect(computeDarazBackoffMs(500, null, 10)).toBe(30_000);
  });
});

// ─── Pagination ─────────────────────────────────────────────────────────────

describe("paginateDaraz", () => {
  it("walks offset pages until a short page", async () => {
    const offsets: number[] = [];
    const result = await paginateDaraz(
      async (limit, offset) => {
        offsets.push(offset);
        return Array.from({ length: offset === 0 ? limit : 3 }, (_, i) => i);
      },
      { pageSize: 100, maxPages: 40 }
    );
    expect(offsets).toEqual([0, 100]);
    expect(result.items).toHaveLength(103);
    expect(result.pages).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it("reports truncation at the page bound", async () => {
    const result = await paginateDaraz(async (limit) =>
      Array.from({ length: limit }, (_, i) => i),
      { pageSize: 10, maxPages: 2 }
    );
    expect(result.pages).toBe(2);
    expect(result.truncated).toBe(true);
  });
});

// ─── Order mapping ──────────────────────────────────────────────────────────

const baseOrder: DarazOrder = {
  order_id: "491253082180001",
  order_number: "491253082180001",
  created_at: "2026-12-01T10:00:00+05:00",
  price: "2000.00",
  shipping_fee: "150.00",
  voucher_seller: "100.00",
  voucher_platform: "50.00",
  shipping_fee_discount_seller: "0.00",
  payment_method: "COD",
  statuses: ["delivered"],
  customer_first_name: "Ayesha",
  customer_last_name: "Khan",
  address_shipping: {
    city: "Lahore",
    post_code: "54000",
    country: "Pakistan",
    phone: "0300-0000000",
  },
};

const baseItems: DarazOrderItem[] = [
  {
    order_item_id: "1",
    name: "Widget",
    seller_sku: "WID-1",
    item_price: "1000.00",
    paid_price: "950.00",
    voucher_seller: "50.00",
    tax_amount: "0.00",
    currency: "PKR",
    status: "delivered",
  },
  {
    order_item_id: "2",
    name: "Widget",
    seller_sku: "WID-1",
    item_price: "1000.00",
    paid_price: "950.00",
    voucher_seller: "50.00",
    tax_amount: "0.00",
    currency: "PKR",
    status: "delivered",
  },
];

const ctx = {
  teamId: "507f1f77bcf86cd799439011",
  storeId: "507f1f77bcf86cd799439012",
  storeCurrency: "PKR",
};

describe("mapDarazOrder", () => {
  it("gross = Σ paid_price + shipping charged − tax; memos seller-funded only", () => {
    const mapped = mapDarazOrder(baseOrder, baseItems, {
      ...ctx,
      transactionFees: 190,
      cogsBySku: new Map([["WID-1", 400]]),
    });
    expect(mapped.externalId).toBe("491253082180001");
    expect(mapped.grossRevenue).toBe(2050); // 950+950+150
    expect(mapped.discounts).toBe(100); // voucher_seller only, not platform
    expect(mapped.shippingRevenue).toBe(150);
    expect(mapped.taxes).toBe(0);
    expect(mapped.transactionFees).toBe(190);
    expect(mapped.totalCogs).toBe(800);
    expect(mapped.status).toBe("fulfilled");
    expect(mapped.currency).toBe("PKR");
    expect(mapped.lineItems).toHaveLength(2);
    expect(mapped.customerName).toBe("Ayesha Khan");
    expect(mapped.shippingCity).toBe("Lahore");
  });

  it("leaves transactionFees undefined when unknown (partial-merge preserve)", () => {
    const mapped = mapDarazOrder(baseOrder, baseItems, ctx);
    expect(mapped.transactionFees).toBeUndefined();
  });

  it("falls back to order-level totals without items", () => {
    const mapped = mapDarazOrder(baseOrder, null, ctx);
    expect(mapped.grossRevenue).toBe(2050); // 2000 − 100 + 150
    expect(mapped.lineItems).toBeUndefined();
  });

  it("returned items become refundAmount; all-returned → refunded", () => {
    const items = baseItems.map((i) => ({ ...i, status: "returned" }));
    const mapped = mapDarazOrder(
      { ...baseOrder, statuses: ["returned"] },
      items,
      ctx
    );
    expect(mapped.status).toBe("refunded");
    expect(mapped.refundAmount).toBe(1900);
  });

  it("darazMoney parses major-unit strings, invalid → 0", () => {
    expect(darazMoney("106.00")).toBe(106);
    expect(darazMoney("-0.62")).toBe(-0.62);
    expect(darazMoney(undefined)).toBe(0);
    expect(darazMoney("null")).toBe(0);
  });
});

describe("mapDarazStatus", () => {
  it("maps the documented status set", () => {
    expect(mapDarazStatus(["unpaid"])).toBe("pending");
    expect(mapDarazStatus(["pending"])).toBe("pending");
    expect(mapDarazStatus(["canceled"])).toBe("cancelled");
    expect(mapDarazStatus(["returned"])).toBe("refunded");
    expect(mapDarazStatus(["ready_to_ship"])).toBe("fulfilled");
    expect(mapDarazStatus(["shipped"])).toBe("fulfilled");
    expect(mapDarazStatus(["delivered"])).toBe("fulfilled");
  });

  it("mixed items: cancelled only when all canceled", () => {
    expect(mapDarazStatus(["canceled", "delivered"])).toBe("fulfilled");
    expect(mapDarazStatus(["canceled", "canceled"])).toBe("cancelled");
    expect(mapDarazStatus(["canceled", "returned"])).toBe("refunded");
    expect(mapDarazStatus([])).toBe("fulfilled");
  });
});

// ─── Finance fees ───────────────────────────────────────────────────────────

describe("parseFinanceFees", () => {
  it("sums commission/payment/shipping debits per order, reversals netted", () => {
    const { feesByOrder, unlinkedFeeRows } = parseFinanceFees([
      { order_no: "1001", fee_type: "16", transaction_type: "Commission", amount: "-190.00" },
      { order_no: "1001", fee_type: "3", transaction_type: "Payment Fee", amount: "-38.00" },
      { order_no: "1001", fee_type: "7", transaction_type: "Shipping Fee (Charged by Lazada)", amount: "-150.00" },
      { order_no: "1001", fee_type: "15", transaction_type: "Reversal Commission", amount: "20.00" },
      // Revenue credits are not fees:
      { order_no: "1001", fee_type: "13", transaction_type: "Item Price Credit", amount: "1900.00" },
      { order_no: "1001", fee_type: "8", transaction_type: "Shipping Fee (Paid By Customer)", amount: "150.00" },
      { order_no: "1002", fee_type: "16", amount: "-50.00" },
      { fee_type: "16", amount: "-9.00" }, // no order ref → unlinked
    ]);
    expect(feesByOrder.get("1001")).toBe(358); // 190+38+150−20
    expect(feesByOrder.get("1002")).toBe(50);
    expect(unlinkedFeeRows).toBe(1);
  });

  it("recognises fee rows by name when fee_type is absent, excludes credits", () => {
    expect(isDarazFeeRow({ transaction_type: "Commissions", amount: "-1" })).toBe(true);
    expect(isDarazFeeRow({ fee_name: "Payment Fee", amount: "-1" })).toBe(true);
    expect(
      isDarazFeeRow({ transaction_type: "Item Price Credit", amount: "10" })
    ).toBe(false);
    expect(
      isDarazFeeRow({
        transaction_type: "Shipping Fee (Paid By Customer)",
        amount: "10",
      })
    ).toBe(false);
  });

  it("floors net fees at 0 when reversals exceed charges in-window", () => {
    const { feesByOrder } = parseFinanceFees([
      { order_no: "1003", fee_type: "15", amount: "30.00" },
    ]);
    expect(feesByOrder.get("1003")).toBe(0);
  });
});
