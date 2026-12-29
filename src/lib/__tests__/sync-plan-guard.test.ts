/**
 * Wave B1 sync plan enforcement (DB-backed, fetch mocked):
 *  - Shopify: in-module cap resolution (no options passed → effective
 *    plan limit), existence-aware admission (updates + cancelled +
 *    old-month orders import at cap), cap-hit paused_plan + honest
 *    message + held watermark, upgrade re-run imports the waiting
 *    order and clears to idle with watermark advance.
 *  - eBay: orderCap override admission + paused_plan outcome.
 *  - Paused store: second store on Free returns pausedPlan result,
 *    imports nothing, marked paused_plan; csv_manual never paused.
 *  - planSyncOutcome / admitOrder units.
 */
import "./setup-env";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { setupTestDb, teardownTestDb, clearDb } from "./setup-db";
import TeamModel from "@/models/Team";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import SubscriptionModel from "@/models/Subscription";
import { encrypt } from "@/lib/encryption";
import { syncShopifyStore } from "@/lib/sync/shopify";
import { syncEbayStore } from "@/lib/sync/ebay";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  planSyncOutcome,
  PAUSED_STORE_SYNC_MESSAGE,
} from "@/lib/sync/plan-guard";
import { OrderCapTracker } from "@/lib/order-cap";

beforeAll(async () => {
  await setupTestDb();
}, 60000);
afterAll(async () => {
  await teardownTestDb();
});
beforeEach(async () => {
  await clearDb();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function makeTeam() {
  const ownerId = new mongoose.Types.ObjectId();
  return TeamModel.create({
    name: "Test Team",
    slug: `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ownerId,
    members: [{ userId: ownerId, role: "owner", status: "active", invitedAt: new Date() }],
    plan: "free",
    trialEndsAt: new Date(Date.now() - 86400000), // expired → Free limits
  });
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new ArrayBuffer(0),
  } as unknown as Response;
}

const now = new Date();
const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 15));

async function seedOrders(
  teamId: mongoose.Types.ObjectId,
  storeId: mongoose.Types.ObjectId,
  count: number,
  prefix: string
) {
  await OrderModel.insertMany(
    Array.from({ length: count }, (_, i) => ({
      teamId,
      storeId,
      externalId: `${prefix}-${i}`,
      orderDate: thisMonth,
      currency: "USD",
      status: "fulfilled",
    }))
  );
}

function shopifyOrder(id: number, createdAt: Date, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `#${id}`,
    created_at: createdAt.toISOString(),
    currency: "USD",
    total_price: "10.00",
    subtotal_price: "10.00",
    total_discounts: "0.00",
    total_tax: "0.00",
    financial_status: "paid",
    line_items: [],
    ...extra,
  };
}

describe("shopify sync plan cap (in-module resolution)", () => {
  it("caps at the Free limit with no options; updates/cancelled/old-month import; upgrade clears", async () => {
    const team = await makeTeam();
    const lastSyncAt = new Date(Date.now() - 86400000);
    const store = await StoreModel.create({
      teamId: team._id,
      name: "Shop",
      platform: "shopify",
      domain: "test-shop.myshopify.com",
      currency: "USD",
      accessToken: encrypt("shpat_test"),
      isActive: true,
      lastSyncAt,
    });
    // 49 non-cancelled this month (Free cap = 50), incl. update target id 1.
    await seedOrders(team._id, store._id, 48, "filler");
    await OrderModel.create({
      teamId: team._id, storeId: store._id, externalId: "1",
      orderDate: thisMonth, currency: "USD", status: "pending",
    });

    const orders = [
      shopifyOrder(1, thisMonth), // existing update — never consumes
      shopifyOrder(2, thisMonth), // new — 50th, imports
      shopifyOrder(3, thisMonth), // new — over cap, waits
      shopifyOrder(4, thisMonth, { cancelled_at: thisMonth.toISOString() }), // cancelled — imports, no consume
      shopifyOrder(5, new Date(Date.UTC(2020, 0, 15))), // old month — own month has room
    ];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("orders.json")) return jsonResponse({ orders });
      // GraphQL shop-info / variant-costs: empty-but-valid shapes.
      return jsonResponse({
        data: {
          shop: { name: "Shop", currencyCode: "USD", ianaTimezone: "UTC" },
          products: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      });
    }));

    const result = await syncShopifyStore(store._id.toString(), team._id.toString(), {});
    expect(result.synced).toBe(4);
    expect(result.overLimit).toBe(1);
    expect(await OrderModel.exists({ teamId: team._id, externalId: "3" })).toBeNull();
    expect(await OrderModel.exists({ teamId: team._id, externalId: "4" })).toBeTruthy();
    expect(await OrderModel.exists({ teamId: team._id, externalId: "5" })).toBeTruthy();

    const after = await StoreModel.findById(store._id).lean();
    expect(after?.syncStatus).toBe("paused_plan");
    expect(after?.syncError).toContain("1 orders waiting");
    // Watermark held: advancing would drop the waiting order forever.
    expect(after?.lastSyncAt?.getTime()).toBe(lastSyncAt.getTime());

    // Upgrade to Growth (1000/mo, 5 stores): waiting order imports,
    // status clears to idle, watermark advances.
    await SubscriptionModel.create({
      teamId: team._id, gateway: "paddle", externalId: "sub_test",
      customerId: "cus_test", plan: "growth", interval: "monthly",
      status: "active",
      currentPeriodStart: new Date(Date.now() - 86400000),
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
      priceId: "pri_test",
    });
    const result2 = await syncShopifyStore(store._id.toString(), team._id.toString(), {});
    expect(result2.overLimit).toBe(0);
    expect(await OrderModel.exists({ teamId: team._id, externalId: "3" })).toBeTruthy();
    const after2 = await StoreModel.findById(store._id).lean();
    expect(after2?.syncStatus).toBe("idle");
    expect(after2?.syncError).toBeNull();
    expect(after2?.lastSyncAt?.getTime()).toBeGreaterThan(lastSyncAt.getTime());
  });

  it("paused second store on Free imports nothing and is marked paused_plan", async () => {
    const team = await makeTeam();
    const first = await StoreModel.create({
      teamId: team._id, name: "First", platform: "shopify",
      domain: "first.myshopify.com", currency: "USD",
      accessToken: encrypt("shpat_test"), isActive: true,
      createdAt: new Date(Date.now() - 2000),
    });
    const second = await StoreModel.create({
      teamId: team._id, name: "Second", platform: "shopify",
      domain: "second.myshopify.com", currency: "USD",
      accessToken: encrypt("shpat_test"), isActive: true,
      createdAt: new Date(Date.now() - 1000),
    });
    expect(first._id).toBeTruthy();
    const fetchMock = vi.fn(async () => jsonResponse({ orders: [shopifyOrder(9, thisMonth)] }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncShopifyStore(second._id.toString(), team._id.toString(), {});
    expect(result.pausedPlan).toBe(true);
    expect(result.synced).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const after = await StoreModel.findById(second._id).lean();
    expect(after?.syncStatus).toBe("paused_plan");
    expect(after?.syncError).toBe(PAUSED_STORE_SYNC_MESSAGE);
    expect(await OrderModel.countDocuments({ teamId: team._id })).toBe(0);
  });
});

describe("ebay sync plan cap (orderCap override)", () => {
  it("admits up to the override, counts the rest, ends paused_plan with held watermark", async () => {
    const team = await makeTeam();
    const lastSyncAt = new Date(Date.now() - 86400000);
    const store = await StoreModel.create({
      teamId: team._id, name: "eBay", platform: "ebay", currency: "USD",
      accessToken: encrypt("ebay-token"),
      tokenExpiresAt: new Date(Date.now() + 3600000),
      isActive: true, lastSyncAt,
    });
    const ebayOrder = (id: string, extra: Record<string, unknown> = {}) => ({
      orderId: id,
      creationDate: thisMonth.toISOString(),
      orderPaymentStatus: "PAID",
      orderFulfillmentStatus: "FULFILLED",
      pricingSummary: { total: { value: "10.00", currency: "USD" } },
      lineItems: [],
      ...extra,
    });
    const orders = [
      ebayOrder("a"),
      ebayOrder("b"),
      ebayOrder("c", { cancelStatus: { cancelState: "CANCELED" } }),
    ];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/order")) return jsonResponse({ orders, total: orders.length });
      return jsonResponse({ transactions: [], total: 0 });
    }));

    const result = await syncEbayStore(store._id.toString(), team._id.toString(), {
      orderCap: 1,
    });
    // a imports (cap 1), b waits, c cancelled imports without consuming.
    expect(result.synced).toBe(2);
    expect(result.overLimit).toBe(1);
    expect(await OrderModel.exists({ teamId: team._id, externalId: "b" })).toBeNull();
    expect(await OrderModel.exists({ teamId: team._id, externalId: "c" })).toBeTruthy();
    const after = await StoreModel.findById(store._id).lean();
    expect(after?.syncStatus).toBe("paused_plan");
    expect(after?.syncError).toContain("1 orders waiting");
    expect(after?.lastSyncAt?.getTime()).toBe(lastSyncAt.getTime());
  });
});

describe("plan-guard units", () => {
  it("planSyncOutcome: cap-hit holds watermark even when not truncated; clean advances", () => {
    const capped = new OrderCapTracker(1, new Map([[thisMonth.toISOString().slice(0, 7), 1]]));
    expect(capped.tryConsume(thisMonth, false)).toBe(false);
    const o = planSyncOutcome(capped, { truncated: false });
    expect(o).toMatchObject({ overLimit: 1, syncStatus: "paused_plan", advanceWatermark: false });
    expect(o.syncError).toContain("1 orders waiting");

    const clean = new OrderCapTracker(10);
    expect(planSyncOutcome(clean, {})).toMatchObject({
      overLimit: 0, syncStatus: "idle", syncError: null, advanceWatermark: true,
    });
    expect(planSyncOutcome(clean, { truncated: true }).advanceWatermark).toBe(false);
    expect(planSyncOutcome(clean, { note: "fees degraded" }).syncError).toBe("fees degraded");
  });

  it("admitOrder: existing and cancelled bypass a full month; csv_manual never paused", async () => {
    const team = await makeTeam();
    const store = await StoreModel.create({
      teamId: team._id, name: "Manual", platform: "csv_manual",
      currency: "USD", isActive: true,
    });
    await OrderModel.create({
      teamId: team._id, storeId: store._id, externalId: "x",
      orderDate: thisMonth, currency: "USD", status: "fulfilled",
    });
    const tracker = await OrderCapTracker.forTeam(team._id.toString(), 1);
    const base = { teamId: team._id.toString(), storeId: store._id.toString(), orderDate: thisMonth };
    expect(await admitOrder(tracker, { ...base, externalId: "x", status: "fulfilled" })).toBe(true);
    expect(await admitOrder(tracker, { ...base, externalId: "y", status: "cancelled" })).toBe(true);
    expect(await admitOrder(tracker, { ...base, externalId: "z", status: "fulfilled" })).toBe(false);
    expect(tracker.skipped).toBe(1);
    expect(
      await pauseStoreIfPlanPaused(store._id.toString(), team._id.toString(), "csv_manual")
    ).toBe(false);
  });
});
