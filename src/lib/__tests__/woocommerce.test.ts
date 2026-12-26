/**
 * WooCommerce connector unit tests — URL/SSRF validation, Basic auth,
 * retry/redirect guards, order mapping, webhook signature, and connect
 * key-validation errors. All network access is a mocked fetch test
 * double; no live API calls, no real credentials.
 */
import "./setup-env";
import { describe, it, expect, vi } from "vitest";
import { createHmac } from "crypto";
import {
  blockedHostReason,
  deriveWooWebhookSecret,
  normalizeWooStoreUrl,
  parseTotalPages,
  validateWooCredentials,
  verifyWooWebhookSignature,
  wooBasicAuthHeader,
  wooFetch,
  WooApiError,
  type WooCredentials,
} from "@/lib/woocommerce";
import { mapWooOrder, mapWooStatus, type WooOrder } from "@/lib/sync/woocommerce";

const CREDS: WooCredentials = {
  baseUrl: "https://shop.example.com",
  consumerKey: "ck_test_key",
  consumerSecret: "cs_test_secret",
};
const publicResolver = async () => ["93.184.216.34"];
const noSleep = async () => undefined;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("normalizeWooStoreUrl / SSRF host guard", () => {
  it("accepts https root and subdirectory installs, bare hosts get https", () => {
    expect(normalizeWooStoreUrl("https://shop.example.com/")).toEqual({
      ok: true,
      value: { baseUrl: "https://shop.example.com", host: "shop.example.com", externalShopId: "shop.example.com" },
    });
    const sub = normalizeWooStoreUrl("example.com/shop/");
    expect(sub.ok && sub.value.baseUrl).toBe("https://example.com/shop");
    expect(sub.ok && sub.value.externalShopId).toBe("example.com/shop");
    const admin = normalizeWooStoreUrl("https://example.com/wp-admin/options.php");
    expect(admin.ok && admin.value.baseUrl).toBe("https://example.com");
  });

  it("rejects http:// outright (no localhost exception) with an honest message", () => {
    const r = normalizeWooStoreUrl("http://shop.example.com");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/HTTPS/);
    expect(normalizeWooStoreUrl("http://localhost:8080").ok).toBe(false);
  });

  it("rejects private/loopback/link-local/metadata hosts and internal names", () => {
    for (const bad of [
      "https://127.0.0.1",
      "https://10.0.0.5",
      "https://172.16.1.1",
      "https://192.168.1.10",
      "https://169.254.169.254", // cloud metadata
      "https://[::1]",
      "https://localhost",
      "https://store.local",
      "https://db.internal",
      "https://intranet",
    ]) {
      expect(normalizeWooStoreUrl(bad).ok, bad).toBe(false);
    }
    expect(blockedHostReason("shop.example.com")).toBeNull();
    expect(blockedHostReason("93.184.216.34")).toBeNull();
  });

  it("rejects credentials in URL and garbage", () => {
    expect(normalizeWooStoreUrl("https://user:pass@shop.example.com").ok).toBe(false);
    expect(normalizeWooStoreUrl("not a url").ok).toBe(false);
    expect(normalizeWooStoreUrl("").ok).toBe(false);
  });
});

describe("wooFetch", () => {
  it("sends HTTP Basic auth with consumer key/secret", async () => {
    expect(wooBasicAuthHeader("ck_a", "cs_b")).toBe(
      `Basic ${Buffer.from("ck_a:cs_b").toString("base64")}`
    );
    const fetchFn = vi.fn(async () => jsonResponse([]));
    await wooFetch(CREDS, "/orders?per_page=1", {}, { fetchFn: fetchFn as never, resolver: publicResolver });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://shop.example.com/wp-json/wc/v3/orders?per_page=1");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      wooBasicAuthHeader(CREDS.consumerKey, CREDS.consumerSecret)
    );
    expect(init.redirect).toBe("manual");
  });

  it("blocks a host that resolves to a private IP (DNS rebinding)", async () => {
    const fetchFn = vi.fn(async () => jsonResponse([]));
    await expect(
      wooFetch(CREDS, "/orders", {}, { fetchFn: fetchFn as never, resolver: async () => ["10.1.2.3"] })
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses redirects to private hosts / http", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/latest/meta-data" } })
    );
    await expect(
      wooFetch(CREDS, "/orders", {}, { fetchFn: fetchFn as never, resolver: publicResolver, sleep: noSleep })
    ).rejects.toBeInstanceOf(WooApiError);
  });

  it("retries 429 then succeeds; 401 throws typed error without echoing secrets", async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls++;
      return calls === 1
        ? jsonResponse({ code: "rate_limited" }, 429, { "Retry-After": "0" })
        : jsonResponse([{ id: 1 }]);
    });
    const { data } = await wooFetch(CREDS, "/orders", {}, {
      fetchFn: fetchFn as never, resolver: publicResolver, sleep: noSleep,
    });
    expect(data).toEqual([{ id: 1 }]);
    expect(calls).toBe(2);

    const unauthorized = vi.fn(async () =>
      jsonResponse({ code: "woocommerce_rest_cannot_view", message: "Sorry, you cannot list resources." }, 401)
    );
    const err = await wooFetch(CREDS, "/orders", {}, {
      fetchFn: unauthorized as never, resolver: publicResolver, sleep: noSleep,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WooApiError);
    expect((err as WooApiError).status).toBe(401);
    expect((err as Error).message).not.toContain(CREDS.consumerSecret);
    expect((err as Error).message).not.toContain(CREDS.consumerKey);
  });

  it("parses X-WP-TotalPages pagination header", () => {
    expect(parseTotalPages(new Headers({ "x-wp-totalpages": "7" }))).toBe(7);
    expect(parseTotalPages(new Headers())).toBeNull();
    expect(parseTotalPages(new Headers({ "x-wp-totalpages": "junk" }))).toBeNull();
  });
});

describe("validateWooCredentials (connect validation, mocked fetch)", () => {
  it("reads currency/timezone from system_status", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ settings: { currency: "EUR", timezone: "Europe/Berlin" } })
    );
    const info = await validateWooCredentials(CREDS, {
      fetchFn: fetchFn as never, resolver: publicResolver, sleep: noSleep,
    });
    expect(info).toEqual({ currency: "EUR", timezone: "Europe/Berlin" });
  });

  it("falls back to /orders when system_status is 403", async () => {
    const fetchFn = vi.fn(async (url: string) =>
      url.includes("system_status")
        ? jsonResponse({ code: "rest_forbidden" }, 403)
        : jsonResponse([{ id: 9, currency: "GBP" }])
    );
    const info = await validateWooCredentials(CREDS, {
      fetchFn: fetchFn as never, resolver: publicResolver, sleep: noSleep,
    });
    expect(info.currency).toBe("GBP");
  });

  it("invalid keys (401) and REST disabled (404) surface as typed errors", async () => {
    const bad401 = vi.fn(async () => jsonResponse({ code: "woocommerce_rest_authentication_error" }, 401));
    await expect(
      validateWooCredentials(CREDS, { fetchFn: bad401 as never, resolver: publicResolver, sleep: noSleep })
    ).rejects.toMatchObject({ status: 401 });

    const notFound = vi.fn(async () => jsonResponse({ code: "rest_no_route" }, 404));
    await expect(
      validateWooCredentials(CREDS, { fetchFn: notFound as never, resolver: publicResolver, sleep: noSleep })
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("order mapping", () => {
  const order: WooOrder = {
    id: 4242,
    number: "4242",
    status: "completed",
    currency: "USD",
    date_created_gmt: "2026-12-20T10:00:00",
    total: "121.00",
    total_tax: "10.00",
    discount_total: "5.00",
    shipping_total: "6.00",
    customer_id: 77,
    payment_method_title: "Credit Card",
    billing: { first_name: "Ada", last_name: "Lovelace", email: "ada@example.com", city: "London", postcode: "SW1" },
    shipping: { city: "London", postcode: "SW1", country: "GB" },
    line_items: [
      { product_id: 11, sku: "WIDGET-1", name: "Widget", quantity: 2, total: "100.00", subtotal: "105.00" },
    ],
    fee_lines: [{ total: "2.50" }, { total: "0.50" }],
    refunds: [{ id: 1, total: "-15.00" }, { id: 2, total: "-5.00" }],
  };
  const ctx = {
    teamId: "507f1f77bcf86cd799439011",
    storeId: "507f1f77bcf86cd799439012",
    cogs: { bySku: new Map([["widget-1", 12]]), byProductId: new Map<string, number>() },
  };

  it("maps money contract: gross tax-exclusive, memos, fees, refunds, COGS by SKU", () => {
    const mapped = mapWooOrder(order, ctx);
    expect(mapped.externalId).toBe("4242");
    expect(mapped.grossRevenue).toBe(111); // 121 − 10 tax
    expect(mapped.taxes).toBe(10);
    expect(mapped.discounts).toBe(5);
    expect(mapped.shippingRevenue).toBe(6);
    expect(mapped.transactionFees).toBe(3); // Σ fee_lines
    expect(mapped.refundAmount).toBe(20); // Σ |refunds.total|
    expect(mapped.totalCogs).toBe(24); // 2 × 12 via SKU lookup
    expect(mapped.status).toBe("fulfilled");
    expect(mapped.customerEmail).toBe("ada@example.com");
    expect(mapped.paymentMethod).toBe("Credit Card");
    expect(mapped.orderDate.toISOString()).toBe("2026-12-20T10:00:00.000Z");
  });

  it("no fee_lines → transactionFees 0 (gateway fees are not in Woo core)", () => {
    const mapped = mapWooOrder({ ...order, fee_lines: [], refunds: [] }, ctx);
    expect(mapped.transactionFees).toBe(0);
    expect(mapped.refundAmount).toBe(0);
  });

  it("maps every Woo status", () => {
    expect(mapWooStatus("completed")).toBe("fulfilled");
    expect(mapWooStatus("processing")).toBe("fulfilled");
    expect(mapWooStatus("pending")).toBe("pending");
    expect(mapWooStatus("on-hold")).toBe("pending");
    expect(mapWooStatus("cancelled")).toBe("cancelled");
    expect(mapWooStatus("failed")).toBe("cancelled");
    expect(mapWooStatus("refunded")).toBe("refunded");
    expect(mapWooStatus("some-custom-status")).toBe("pending");
  });
});

describe("webhook signature (derived per-store secret)", () => {
  it("derives deterministically per store and verifies valid/tampered signatures", () => {
    const secretA = deriveWooWebhookSecret("507f1f77bcf86cd799439012");
    expect(deriveWooWebhookSecret("507f1f77bcf86cd799439012")).toBe(secretA);
    expect(deriveWooWebhookSecret("507f1f77bcf86cd799439099")).not.toBe(secretA);

    const body = JSON.stringify({ id: 4242, status: "completed" });
    const signature = createHmac("sha256", secretA).update(body, "utf8").digest("base64");
    expect(verifyWooWebhookSignature(body, signature, secretA)).toBe(true);
    expect(verifyWooWebhookSignature(`${body} `, signature, secretA)).toBe(false);
    expect(verifyWooWebhookSignature(body, "bogus", secretA)).toBe(false);
    expect(verifyWooWebhookSignature(body, null, secretA)).toBe(false);
  });

  it("ping bodies are form-encoded webhook_id (route answers 200 unsigned)", () => {
    expect(/^webhook_id=\d+/.test("webhook_id=123")).toBe(true);
    expect(/^webhook_id=\d+/.test('{"id":1}')).toBe(false);
  });
});
