/**
 * Plan limits Wave B2 — connect paths, webhooks, manual/CSV orders.
 *
 * Route-level unit tests with mocked DB/entitlements (the real
 * OrderCapTracker runs against a mocked Order aggregate). Covers:
 *  - store OAuth auth pre-check (block at cap, exempt same-platform
 *    reconnect), ad auth platform exemption
 *  - fail-closed callbacks (store + ad), TikTok ad callback check,
 *    TikTok Shop new-shop count, eBay/Woo inactive-reconnect slot
 *  - generic POST /api/stores dedupe/reactivate/csv_manual exemption
 *  - manual order per-orderDate-month cap + csv_manual exemption
 *  - CSV partial import (dupes/cancelled exempt, future month charged)
 *  - PATCH orderDate month move at cap
 *  - webhook new-order gate (paused store / cap), updates always apply
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import mongoose from "mongoose";

const TEAM_ID = new mongoose.Types.ObjectId().toString();
const USER_ID = new mongoose.Types.ObjectId().toString();
const STORE_ID = new mongoose.Types.ObjectId().toString();

const h = vi.hoisted(() => ({
  session: null as unknown,
  authSession: null as unknown,
  parsedData: null as unknown,
  // entitlements
  checkEntitlement: vi.fn(),
  getEffectivePlan: vi.fn(),
  getStoreSyncAllowance: vi.fn(),
  // models
  storeExists: vi.fn(),
  storeFindOne: vi.fn(),
  storeFind: vi.fn(),
  storeCreate: vi.fn(),
  storeFindByIdAndUpdate: vi.fn(),
  adExists: vi.fn(),
  adFindOne: vi.fn(),
  orderExists: vi.fn(),
  orderFindOne: vi.fn(),
  orderCreate: vi.fn(),
  orderFindOneAndUpdate: vi.fn(),
  orderAggregate: vi.fn(),
  teamFindById: vi.fn(),
  // misc route deps
  verifyOAuthState: vi.fn(),
  issueOAuthNonce: vi.fn(async (..._a: unknown[]) => "nonce"),
  encodeOAuthState: vi.fn((..._a: unknown[]) => "state"),
  validateWooCredentials: vi.fn(),
  upsertNormalizedOrder: vi.fn(async (..._a: unknown[]) => ({ created: true })),
  upsertShopifyOrder: vi.fn(async (..._a: unknown[]) => undefined),
  mapWooOrder: vi.fn(),
  exchangeTikTokShopCode: vi.fn(),
  getTikTokShopAuthorizedShops: vi.fn(),
  exchangeEbayCode: vi.fn(),
  fetchEbayIdentity: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: vi.fn() };
});
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: vi.fn(), get: () => undefined, delete: vi.fn() }),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => h.authSession }));
vi.mock("@/lib/db", () => ({ connectDB: async () => undefined }));
vi.mock("@/lib/audit", () => ({ logAudit: async () => undefined }));
vi.mock("@/lib/encryption", () => ({
  encrypt: (v: string) => `enc:${v}`,
  safeDecrypt: (v: string) => v,
}));
vi.mock("@/lib/api-helpers", () => ({
  requireAuth: async () => ({ session: h.session }),
  checkSubscription: async () => null,
}));
vi.mock("@/lib/validation", async () => {
  const { NextResponse } = await import("next/server");
  return {
    parseBody: async () => ({ data: h.parsedData }),
    fail: (msg: string, status: number, code: string) =>
      NextResponse.json({ error: msg, code }, { status }),
    toObjectId: (id: string) => new mongoose.Types.ObjectId(id),
  };
});
vi.mock("@/lib/entitlements", async () => {
  const { NextResponse } = await import("next/server");
  class EntitlementError extends Error {
    details: Record<string, unknown>;
    constructor(details: Record<string, unknown>) {
      super(String(details.message));
      this.details = details;
    }
  }
  return {
    checkEntitlement: (...a: unknown[]) => h.checkEntitlement(...a),
    getEffectivePlan: (...a: unknown[]) => h.getEffectivePlan(...a),
    getStoreSyncAllowance: (...a: unknown[]) => h.getStoreSyncAllowance(...a),
    EntitlementError,
    entitlementResponse: (err: InstanceType<typeof EntitlementError>) => ({
      status: 402 as const,
      body: { ...err.details, error: err.details.message, code: "PLAN_LIMIT" },
    }),
    monthWindow: (date: Date = new Date()) => {
      const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
      const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
      const key = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
      return { start, end, key };
    },
    suggestUpgrade: () => "growth",
    __planLimitResponse: () =>
      NextResponse.json({ error: "limit", code: "PLAN_LIMIT" }, { status: 402 }),
  };
});
vi.mock("@/models/Store", () => ({
  default: {
    exists: (...a: unknown[]) => h.storeExists(...a),
    findOne: (...a: unknown[]) => h.storeFindOne(...a),
    find: (...a: unknown[]) => h.storeFind(...a),
    create: (...a: unknown[]) => h.storeCreate(...a),
    findByIdAndUpdate: (...a: unknown[]) => h.storeFindByIdAndUpdate(...a),
  },
}));
vi.mock("@/models/AdAccount", () => ({
  default: {
    exists: (...a: unknown[]) => h.adExists(...a),
    findOne: (...a: unknown[]) => h.adFindOne(...a),
    findOneAndUpdate: vi.fn(),
  },
}));
vi.mock("@/models/Order", () => ({
  default: {
    exists: (...a: unknown[]) => h.orderExists(...a),
    findOne: (...a: unknown[]) => h.orderFindOne(...a),
    create: (...a: unknown[]) => h.orderCreate(...a),
    findOneAndUpdate: (...a: unknown[]) => h.orderFindOneAndUpdate(...a),
    aggregate: (...a: unknown[]) => h.orderAggregate(...a),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
}));
vi.mock("@/models/Team", () => ({
  default: { findById: (...a: unknown[]) => h.teamFindById(...a) },
}));
vi.mock("@/models/User", () => ({ default: { findById: vi.fn() } }));
vi.mock("@/models/Product", () => ({
  default: { findOneAndUpdate: vi.fn(), deleteMany: vi.fn() },
}));
vi.mock("@/lib/oauth-state", () => ({
  verifyOAuthState: (...a: unknown[]) => h.verifyOAuthState(...a),
  issueOAuthNonce: (...a: unknown[]) => h.issueOAuthNonce(...a),
  encodeOAuthState: (...a: unknown[]) => h.encodeOAuthState(...a),
}));
vi.mock("@/lib/rate-limit", () => ({ withRateLimit: async () => null }));
vi.mock("@/lib/woocommerce", () => ({
  normalizeWooStoreUrl: () => ({
    ok: true,
    value: { baseUrl: "https://shop.example", host: "shop.example", externalShopId: "shop.example" },
  }),
  registerWooWebhooks: async () => [],
  validateWooCredentials: (...a: unknown[]) => h.validateWooCredentials(...a),
  deriveWooWebhookSecret: () => "secret",
  verifyWooWebhookSignature: () => true,
  WooApiError: class extends Error { status = 0; },
}));
vi.mock("@/lib/sync/woocommerce", () => ({
  syncWooCommerceStore: async () => undefined,
  loadWooCogsMaps: async () => undefined,
  mapWooOrder: (...a: unknown[]) => h.mapWooOrder(...a),
}));
vi.mock("@/lib/sync/order-upsert", () => ({
  upsertNormalizedOrder: (...a: unknown[]) => h.upsertNormalizedOrder(...a),
}));
vi.mock("@/lib/sync/shopify", () => ({
  upsertShopifyOrder: (...a: unknown[]) => h.upsertShopifyOrder(...a),
  applyShopifyRefund: async () => true,
  registerShopifyWebhooks: async () => undefined,
  syncShopifyStore: async () => undefined,
  mapShopifyStatus: (s: string) => (s === "voided" ? "cancelled" : "fulfilled"),
}));
vi.mock("@/lib/shopify-webhook", () => ({
  verifyShopifyHmac: () => true,
  recomputeProfitAfterRefund: () => ({}),
}));
vi.mock("@/lib/webhook-dedup", () => ({
  claimWebhookEvent: async () => "claimed",
  finishWebhookEvent: async () => undefined,
}));
vi.mock("@/lib/gdpr-export", () => ({ compileCustomerDataExport: async () => ({ orders: [] }) }));
vi.mock("@/lib/email", () => ({ sendGdprExportEmail: async () => undefined }));
vi.mock("@/lib/ebay", () => ({
  EbayApiError: class extends Error { status = 0; },
  ebayMarketplaceCurrency: () => "USD",
  exchangeEbayCode: (...a: unknown[]) => h.exchangeEbayCode(...a),
  fetchEbayIdentity: (...a: unknown[]) => h.fetchEbayIdentity(...a),
  isValidEbayMarketplace: () => true,
  missingEbayEnvVars: () => [],
  DEFAULT_EBAY_MARKETPLACE: "EBAY_US",
}));
vi.mock("@/lib/sync/ebay", () => ({ syncEbayStore: async () => undefined }));
vi.mock("@/lib/store-platforms", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, platformConfigured: () => true, missingEnvVars: () => [] };
});
vi.mock("@/lib/tiktokshop", () => ({
  TIKTOK_SHOP_NONCE_COOKIE: "tts_nonce",
  TikTokShopApiError: class extends Error { status = 0; },
  exchangeTikTokShopCode: (...a: unknown[]) => h.exchangeTikTokShopCode(...a),
  getTikTokShopAuthorizedShops: (...a: unknown[]) => h.getTikTokShopAuthorizedShops(...a),
  getValidTikTokShopToken: async () => "tok",
  getTikTokShopOrdersByIds: async () => [],
  tiktokShopCredentials: () => ({ appKey: "k" }),
  tiktokShopMissingEnvVars: () => [],
  buildTikTokShopAuthUrl: () => "https://example.com/auth",
  verifyTikTokShopWebhookSignature: () => true,
}));
vi.mock("@/lib/sync/tiktokshop", () => ({
  syncTikTokShopStore: async () => undefined,
  loadTikTokShopCogsMaps: async () => undefined,
  mapTikTokShopOrder: vi.fn(),
}));
vi.mock("@/lib/sync/tiktok-ads", () => ({ syncTikTokAdSpend: async () => undefined }));

import { NextResponse } from "next/server";

const planLimit = () => ({
  response: NextResponse.json({ error: "limit", code: "PLAN_LIMIT" }, { status: 402 }),
});
const allowed = (ordersPerMonth = 2) => ({
  effective: {
    plan: "starter",
    source: "subscription",
    limits: { ordersPerMonth, stores: 1, adPlatforms: 1 },
  },
});
const leanChain = (value: unknown) => ({
  select: () => ({ lean: async () => value }),
  lean: async () => value,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.session = { teamId: TEAM_ID, userId: USER_ID, displayCurrency: "USD" };
  h.authSession = { user: { id: USER_ID, teamId: TEAM_ID } };
  h.parsedData = null;
  h.checkEntitlement.mockResolvedValue(allowed());
  h.getEffectivePlan.mockResolvedValue(allowed().effective);
  h.getStoreSyncAllowance.mockResolvedValue({
    limit: 1,
    allowedStoreIds: new Set([STORE_ID]),
    pausedStoreIds: new Set<string>(),
  });
  h.storeExists.mockResolvedValue(null);
  h.adExists.mockResolvedValue(null);
  h.orderExists.mockResolvedValue(null);
  h.orderAggregate.mockResolvedValue([]);
  h.teamFindById.mockReturnValue(leanChain({ currency: "USD", ownerId: USER_ID }));
  process.env.SHOPIFY_CLIENT_ID = "cid";
  process.env.GOOGLE_ADS_CLIENT_ID = "gid";
  process.env.NEXT_PUBLIC_SITE_URL = "http://localhost:3000";
});

describe("store OAuth auth pre-check (shopify)", () => {
  it("blocks at cap with 402 before issuing an oauthUrl", async () => {
    h.checkEntitlement.mockResolvedValue(planLimit());
    const { POST } = await import("@/app/api/stores/shopify/auth/route");
    const res = await POST(
      new Request("http://x/api/stores/shopify/auth", {
        method: "POST",
        body: JSON.stringify({ shop: "demo.myshopify.com" }),
      })
    );
    expect(res.status).toBe(402);
    expect(h.checkEntitlement).toHaveBeenCalledWith(TEAM_ID, "stores.connect");
  });

  it("exempts a same-platform reconnect (active shopify store) at cap", async () => {
    h.storeExists.mockResolvedValue({ _id: STORE_ID });
    h.checkEntitlement.mockResolvedValue(planLimit());
    const { POST } = await import("@/app/api/stores/shopify/auth/route");
    const res = await POST(
      new Request("http://x/api/stores/shopify/auth", {
        method: "POST",
        body: JSON.stringify({ shop: "demo.myshopify.com" }),
      })
    );
    expect(res.status).toBe(200);
    expect((await res.json()).oauthUrl).toContain("demo.myshopify.com");
    expect(h.checkEntitlement).not.toHaveBeenCalled();
    expect(h.storeExists).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "shopify", isActive: true })
    );
  });
});

describe("ad auth platform exemption (google)", () => {
  it("token refresh of an active platform works at cap", async () => {
    h.adExists.mockResolvedValue({ _id: STORE_ID });
    h.checkEntitlement.mockResolvedValue(planLimit());
    const { POST } = await import("@/app/api/ad-accounts/google/auth/route");
    const res = await POST();
    expect(res.status).toBe(200);
    expect((await res.json()).oauthUrl).toContain("accounts.google.com");
    expect(h.checkEntitlement).not.toHaveBeenCalled();
  });

  it("new platform at cap is blocked", async () => {
    h.checkEntitlement.mockResolvedValue(planLimit());
    const { POST } = await import("@/app/api/ad-accounts/google/auth/route");
    const res = await POST();
    const json = await res.json();
    expect(json.oauthUrl).toBeNull();
    expect(h.checkEntitlement).toHaveBeenCalledWith(TEAM_ID, "adplatforms.connect", { count: 1 });
  });
});

describe("ad callbacks fail closed + tiktok check", () => {
  it("tiktok callback: new platform at cap redirects plan_limit, no token exchange", async () => {
    h.verifyOAuthState.mockResolvedValue({ teamId: TEAM_ID });
    h.adFindOne.mockReturnValue(leanChain(null));
    h.checkEntitlement.mockResolvedValue(planLimit());
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { GET } = await import("@/app/api/ad-accounts/tiktok/callback/route");
    const res = await GET(
      new Request("http://x/cb?auth_code=abc&state=s") as never
    );
    expect(res.headers.get("location")).toContain("error=plan_limit");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("tiktok callback: entitlement error fails closed to plan_limit", async () => {
    h.verifyOAuthState.mockResolvedValue({ teamId: TEAM_ID });
    h.adFindOne.mockReturnValue(leanChain(null));
    h.checkEntitlement.mockRejectedValue(new Error("db down"));
    const { GET } = await import("@/app/api/ad-accounts/tiktok/callback/route");
    const res = await GET(new Request("http://x/cb?auth_code=abc&state=s") as never);
    expect(res.headers.get("location")).toContain("error=plan_limit");
  });
});

describe("store callbacks fail closed / inactive slot / new-shop count", () => {
  it("ebay: existing query requires isActive; inactive reconnect at cap blocked", async () => {
    h.verifyOAuthState.mockResolvedValue({ teamId: TEAM_ID, marketplaceId: "EBAY_US" });
    h.exchangeEbayCode.mockResolvedValue({ accessToken: "t" });
    h.fetchEbayIdentity.mockResolvedValue({ userId: "seller1", username: "seller" });
    h.storeFindOne.mockReturnValue(leanChain(null)); // no ACTIVE row
    h.checkEntitlement.mockResolvedValue(planLimit());
    const { GET } = await import("@/app/api/stores/ebay/callback/route");
    const res = await GET(new Request("http://x/cb?code=c&state=s") as never);
    expect(res.headers.get("location")).toContain("error=plan_limit");
    expect(h.storeFindOne).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "ebay", isActive: true })
    );
  });

  it("ebay: entitlement error fails closed (no upsert)", async () => {
    h.verifyOAuthState.mockResolvedValue({ teamId: TEAM_ID, marketplaceId: "EBAY_US" });
    h.exchangeEbayCode.mockResolvedValue({ accessToken: "t" });
    h.fetchEbayIdentity.mockResolvedValue({ userId: "seller1", username: "seller" });
    h.storeFindOne.mockReturnValue(leanChain(null));
    h.checkEntitlement.mockRejectedValue(new Error("db down"));
    const { GET } = await import("@/app/api/stores/ebay/callback/route");
    const res = await GET(new Request("http://x/cb?code=c&state=s") as never);
    expect(res.headers.get("location")).toContain("error=plan_limit");
    expect(h.storeFindByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("tiktokshop: count = NEW shops only (3 authorized, 1 active -> count 2)", async () => {
    h.verifyOAuthState.mockResolvedValue({ teamId: TEAM_ID, platform: "tiktokshop" });
    h.exchangeTikTokShopCode.mockResolvedValue({ accessToken: "t" });
    h.getTikTokShopAuthorizedShops.mockResolvedValue([
      { shopId: "s1", name: "A", region: "US", cipher: "c" },
      { shopId: "s2", name: "B", region: "US", cipher: "c" },
      { shopId: "s3", name: "C", region: "US", cipher: "c" },
    ]);
    h.storeFind.mockReturnValue(leanChain([{ externalShopId: "s1" }]));
    h.checkEntitlement.mockResolvedValue(planLimit());
    const { GET } = await import("@/app/api/stores/tiktokshop/callback/route");
    const res = await GET(new Request("http://x/cb?code=c&state=s") as never);
    expect(res.headers.get("location")).toContain("error=plan_limit");
    expect(h.checkEntitlement).toHaveBeenCalledWith(TEAM_ID, "stores.connect", { count: 2 });
  });
});

describe("woo connect inactive reconnect consumes slot", () => {
  it("inactive row at cap -> 402 before key validation", async () => {
    h.parsedData = {
      storeUrl: "https://shop.example",
      consumerKey: "ck_x",
      consumerSecret: "cs_y",
    };
    h.storeFindOne.mockReturnValue(
      leanChain({ _id: STORE_ID, isActive: false, name: "Shop", metadata: {} })
    );
    h.checkEntitlement.mockResolvedValue(planLimit());
    const { POST } = await import("@/app/api/stores/woocommerce/connect/route");
    const res = await POST(new Request("http://x/connect", { method: "POST" }));
    expect(res.status).toBe(402);
    expect(h.validateWooCredentials).not.toHaveBeenCalled();
  });
});

describe("generic POST /api/stores dedupe", () => {
  it("active same platform+domain updates in place, no cap check, 200", async () => {
    h.parsedData = { platform: "shopify", name: "Demo", domain: "Demo.myshopify.com" };
    h.storeFind.mockReturnValue(
      leanChain([{ _id: STORE_ID, name: "Old", domain: "demo.myshopify.com", isActive: true }])
    );
    h.storeFindByIdAndUpdate.mockResolvedValue({
      _id: new mongoose.Types.ObjectId(STORE_ID),
      name: "Demo",
      platform: "shopify",
    });
    h.checkEntitlement.mockResolvedValue(planLimit());
    const { POST } = await import("@/app/api/stores/route");
    const res = await POST(new Request("http://x/stores", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(h.checkEntitlement).not.toHaveBeenCalled();
    expect(h.storeCreate).not.toHaveBeenCalled();
  });

  it("inactive csv_manual reactivates exempt; inactive shopify at cap 402", async () => {
    h.storeFind.mockReturnValue(
      leanChain([{ _id: STORE_ID, name: "CSV Import", isActive: false }])
    );
    h.storeFindByIdAndUpdate.mockResolvedValue({
      _id: new mongoose.Types.ObjectId(STORE_ID),
      name: "CSV Import",
      platform: "csv_manual",
    });
    h.checkEntitlement.mockResolvedValue(planLimit());
    h.parsedData = { platform: "csv_manual", name: "CSV Import" };
    const { POST } = await import("@/app/api/stores/route");
    let res = await POST(new Request("http://x/stores", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(h.checkEntitlement).not.toHaveBeenCalled();

    h.storeFind.mockReturnValue(
      leanChain([{ _id: STORE_ID, name: "Demo", domain: "demo.myshopify.com", isActive: false }])
    );
    h.parsedData = { platform: "shopify", name: "Demo", domain: "demo.myshopify.com" };
    res = await POST(new Request("http://x/stores", { method: "POST" }));
    expect(res.status).toBe(402);
  });
});

describe("manual order cap (per orderDate month)", () => {
  const orderBody = (over: Record<string, unknown> = {}) => ({
    orderDate: "2026-01-15T00:00:00.000Z",
    status: "fulfilled",
    grossRevenue: 100,
    discounts: 0, shippingRevenue: 0, shippingCost: 0, totalCogs: 0,
    transactionFees: 0, taxes: 0, refundAmount: 0, chargebackAmount: 0,
    adSpendAllocated: 0,
    currency: "USD",
    ...over,
  });

  it("month at cap -> honest 402 naming the month, even backdated", async () => {
    h.parsedData = orderBody();
    h.orderAggregate.mockResolvedValue([{ _id: { year: 2026, month: 1 }, count: 2 }]);
    const { POST } = await import("@/app/api/orders/route");
    const res = await POST(new Request("http://x/orders", { method: "POST" }));
    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json.error).toContain("2026-01");
    expect(json.used).toBe(2);
    expect(h.orderCreate).not.toHaveBeenCalled();
  });

  it("csv_manual store created exempt at store cap; inactive reactivated", async () => {
    h.parsedData = orderBody();
    h.orderAggregate.mockResolvedValue([]);
    h.storeFindOne.mockResolvedValue(null);
    h.storeCreate.mockResolvedValue({
      _id: new mongoose.Types.ObjectId(STORE_ID),
      currency: "USD",
      isActive: true,
    });
    h.orderCreate.mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      externalId: "manual-1",
      orderNumber: "manual-1",
      orderDate: new Date("2026-01-15"),
      status: "fulfilled",
      currency: "USD",
      grossRevenue: 100, netRevenue: 100, totalCogs: 0,
      netProfit: 100, profitMargin: 100, adSpendAllocated: 0, refundAmount: 0,
    });
    const { POST } = await import("@/app/api/orders/route");
    const res = await POST(new Request("http://x/orders", { method: "POST" }));
    expect(res.status).toBe(201);
    expect(h.storeCreate).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "csv_manual", isActive: true })
    );
    expect(h.checkEntitlement).not.toHaveBeenCalled();
  });
});

describe("CSV import partial", () => {
  it("imports rows that fit; dupes/cancelled exempt; future month charged", async () => {
    // Jan 2026 already has 1 of limit 2 -> one new Jan row fits.
    h.orderAggregate.mockResolvedValue([{ _id: { year: 2026, month: 1 }, count: 1 }]);
    h.checkEntitlement.mockResolvedValue(allowed(2));
    const storeDoc = {
      _id: new mongoose.Types.ObjectId(STORE_ID),
      currency: "USD",
      isActive: false,
      save: vi.fn(async () => undefined),
    };
    h.storeFindOne.mockResolvedValue(storeDoc);
    h.storeFindByIdAndUpdate.mockResolvedValue(storeDoc);
    h.orderFindOne.mockImplementation((q: { externalId: string }) =>
      leanChain(
        q.externalId === "dupe"
          ? { status: "fulfilled", orderDate: new Date("2026-01-12T00:00:00Z") }
          : null
      )
    );
    h.orderFindOneAndUpdate.mockResolvedValue({});
    const csv = [
      "order_id,order_date,gross_revenue,currency,status",
      "new1,2026-01-10,10,USD,fulfilled",   // fits (Jan 1->2)
      "new2,2026-01-11,10,USD,fulfilled",   // Jan at cap -> plan skipped
      "dupe,2026-01-12,10,USD,fulfilled",   // existing -> exempt
      "canc,2026-01-13,10,USD,cancelled",   // cancelled -> exempt
      "future,2027-05-01,10,USD,fulfilled", // future month has room
    ].join("\n");
    const form = new FormData();
    form.set("file", new File([csv], "orders.csv", { type: "text/csv" }));
    form.set("storeName", "CSV Import");
    const { POST } = await import("@/app/api/orders/import/route");
    const res = await POST(
      new Request("http://x/orders/import", { method: "POST", body: form })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.imported).toBe(4);
    expect(json.planLimitSkipped).toBe(1);
    expect(json.skipped).toBe(1);
    expect(json.message).toContain("monthly order limit");
    expect(storeDoc.isActive).toBe(true); // reactivated exempt
    expect(h.checkEntitlement).toHaveBeenCalledWith(TEAM_ID, "csv.import");
  });

  it("cancelled -> fulfilled re-import charges the cap (no bypass)", async () => {
    // Jan already at cap (1/1) from another order. 'flip' exists as
    // cancelled (never counted); re-importing it fulfilled must charge
    // Jan and be plan-skipped, while a same-month update of an already
    // counted order stays exempt.
    h.orderAggregate.mockResolvedValue([{ _id: { year: 2026, month: 1 }, count: 1 }]);
    h.checkEntitlement.mockResolvedValue(allowed(1));
    const storeDoc = {
      _id: new mongoose.Types.ObjectId(STORE_ID),
      currency: "USD",
      isActive: true,
      save: vi.fn(async () => undefined),
    };
    h.storeFindOne.mockResolvedValue(storeDoc);
    h.storeFindByIdAndUpdate.mockResolvedValue(storeDoc);
    h.orderFindOne.mockImplementation((q: { externalId: string }) =>
      leanChain(
        q.externalId === "flip"
          ? { status: "cancelled", orderDate: new Date("2026-01-05T00:00:00Z") }
          : q.externalId === "counted"
            ? { status: "fulfilled", orderDate: new Date("2026-01-06T00:00:00Z") }
            : null
      )
    );
    h.orderFindOneAndUpdate.mockResolvedValue({});
    const csv = [
      "order_id,order_date,gross_revenue,currency,status",
      "flip,2026-01-05,10,USD,fulfilled",
      "counted,2026-01-06,12,USD,fulfilled",
    ].join("\n");
    const form = new FormData();
    form.set("file", new File([csv], "orders.csv", { type: "text/csv" }));
    form.set("storeName", "CSV Import");
    const { POST } = await import("@/app/api/orders/import/route");
    const res = await POST(
      new Request("http://x/orders/import", { method: "POST", body: form })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.imported).toBe(1);
    expect(json.planLimitSkipped).toBe(1);
    // The flipped order was never upserted.
    const upsertedIds = h.orderFindOneAndUpdate.mock.calls.map(
      (c: unknown[]) => (c[0] as { externalId: string }).externalId
    );
    expect(upsertedIds).toEqual(["counted"]);
  });

  it("csv.import boolean gate blocks when feature off", async () => {
    h.checkEntitlement.mockResolvedValue(planLimit());
    const form = new FormData();
    form.set("file", new File(["order_id\n1"], "o.csv", { type: "text/csv" }));
    const { POST } = await import("@/app/api/orders/import/route");
    const res = await POST(
      new Request("http://x/orders/import", { method: "POST", body: form })
    );
    expect(res.status).toBe(402);
  });
});

describe("PATCH order month move", () => {
  const makeOrder = () => ({
    _id: new mongoose.Types.ObjectId(),
    orderNumber: "1",
    externalId: "e1",
    orderDate: new Date("2026-01-15T00:00:00Z"),
    status: "fulfilled",
    currency: "USD",
    grossRevenue: 10, discounts: 0, shippingRevenue: 0, shippingCost: 0,
    totalCogs: 0, transactionFees: 0, taxes: 0, refundAmount: 0,
    chargebackAmount: 0, adSpendAllocated: 0,
    netRevenue: 10, netProfit: 10, profitMargin: 100,
    set: vi.fn(function (this: Record<string, unknown>, k: string, v: unknown) {
      this[k] = v;
    }),
    save: vi.fn(async () => undefined),
  });

  it("moving into a month at cap -> 402, order untouched", async () => {
    const order = makeOrder();
    h.orderFindOne.mockResolvedValue(order);
    h.orderAggregate.mockResolvedValue([
      { _id: { year: 2026, month: 1 }, count: 1 },
      { _id: { year: 2026, month: 2 }, count: 2 },
    ]);
    const { PATCH } = await import("@/app/api/orders/[id]/route");
    const res = await PATCH(
      new Request("http://x/orders/1", {
        method: "PATCH",
        body: JSON.stringify({ orderDate: "2026-02-10T00:00:00Z" }),
      }),
      { params: Promise.resolve({ id: order._id.toString() }) }
    );
    expect(res.status).toBe(402);
    expect(order.save).not.toHaveBeenCalled();
  });

  it("same-month edit at cap still allowed", async () => {
    const order = makeOrder();
    h.orderFindOne.mockResolvedValue(order);
    h.orderAggregate.mockResolvedValue([{ _id: { year: 2026, month: 1 }, count: 2 }]);
    const { PATCH } = await import("@/app/api/orders/[id]/route");
    const res = await PATCH(
      new Request("http://x/orders/1", {
        method: "PATCH",
        body: JSON.stringify({ orderDate: "2026-01-20T00:00:00Z" }),
      }),
      { params: Promise.resolve({ id: order._id.toString() }) }
    );
    expect(res.status).toBe(200);
    expect(order.save).toHaveBeenCalled();
  });
});

describe("webhook new-order gate (woocommerce)", () => {
  const wooReq = () =>
    new Request(`http://x/webhooks/woocommerce?storeId=${STORE_ID}`, {
      method: "POST",
      headers: { "x-wc-webhook-topic": "order.created", "x-wc-webhook-signature": "s" },
      body: JSON.stringify({ id: 42 }),
    });
  const setupStore = () =>
    h.storeFindOne.mockReturnValue(
      leanChain({
        _id: new mongoose.Types.ObjectId(STORE_ID),
        teamId: new mongoose.Types.ObjectId(TEAM_ID),
        currency: "USD",
      })
    );

  it("paused-by-plan store: new order skipped, no upsert", async () => {
    setupStore();
    h.mapWooOrder.mockReturnValue({
      externalId: "42",
      orderDate: new Date("2026-01-10"),
      status: "fulfilled",
    });
    h.orderExists.mockResolvedValue(null);
    h.getStoreSyncAllowance.mockResolvedValue({
      limit: 1,
      allowedStoreIds: new Set<string>(),
      pausedStoreIds: new Set([STORE_ID]),
    });
    const { POST } = await import("@/app/api/webhooks/woocommerce/route");
    const res = await POST(wooReq());
    expect(res.status).toBe(200);
    expect((await res.json()).skipped).toBe("paused_plan");
    expect(h.upsertNormalizedOrder).not.toHaveBeenCalled();
  });

  it("existing order update always applies, even paused", async () => {
    setupStore();
    h.mapWooOrder.mockReturnValue({
      externalId: "42",
      orderDate: new Date("2026-01-10"),
      status: "fulfilled",
    });
    h.orderExists.mockResolvedValue({ _id: STORE_ID });
    h.getStoreSyncAllowance.mockResolvedValue({
      limit: 1,
      allowedStoreIds: new Set<string>(),
      pausedStoreIds: new Set([STORE_ID]),
    });
    const { POST } = await import("@/app/api/webhooks/woocommerce/route");
    const res = await POST(wooReq());
    expect(res.status).toBe(200);
    expect(h.upsertNormalizedOrder).toHaveBeenCalled();
  });

  it("new order in month at cap skipped; cancelled bypasses", async () => {
    setupStore();
    h.orderExists.mockResolvedValue(null);
    h.orderAggregate.mockResolvedValue([{ _id: { year: 2026, month: 1 }, count: 2 }]);
    h.mapWooOrder.mockReturnValue({
      externalId: "42",
      orderDate: new Date("2026-01-10"),
      status: "fulfilled",
    });
    const { POST } = await import("@/app/api/webhooks/woocommerce/route");
    let res = await POST(wooReq());
    expect((await res.json()).skipped).toBe("plan_limit");
    expect(h.upsertNormalizedOrder).not.toHaveBeenCalled();

    h.mapWooOrder.mockReturnValue({
      externalId: "43",
      orderDate: new Date("2026-01-10"),
      status: "cancelled",
    });
    res = await POST(wooReq());
    expect(res.status).toBe(200);
    expect(h.upsertNormalizedOrder).toHaveBeenCalled();
  });
});

describe("webhook new-order gate (shopify topic)", () => {
  it("paused store: orders-create skipped before upsert", async () => {
    h.storeFindOne.mockResolvedValue({
      _id: new mongoose.Types.ObjectId(STORE_ID),
      teamId: new mongoose.Types.ObjectId(TEAM_ID),
      currency: "USD",
    });
    h.orderExists.mockResolvedValue(null);
    h.getStoreSyncAllowance.mockResolvedValue({
      limit: 1,
      allowedStoreIds: new Set<string>(),
      pausedStoreIds: new Set([STORE_ID]),
    });
    const { POST } = await import("@/app/api/webhooks/shopify/[topic]/route");
    const res = await POST(
      new Request("http://x/webhooks/shopify/orders-create", {
        method: "POST",
        headers: {
          "x-shopify-hmac-sha256": "h",
          "x-shopify-shop-domain": "demo.myshopify.com",
        },
        body: JSON.stringify({
          id: 7,
          created_at: "2026-01-10T00:00:00Z",
          financial_status: "paid",
        }),
      }),
      { params: Promise.resolve({ topic: "orders-create" }) }
    );
    expect(res.status).toBe(200);
    expect(h.upsertShopifyOrder).not.toHaveBeenCalled();
  });
});
