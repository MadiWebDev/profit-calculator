/**
 * Shopify re-sync partial-merge + refund idempotency (DB-backed).
 *
 * - Re-sync must not wipe merchant-entered shippingCost /
 *   transactionFees / adSpendAllocated / chargebacks / COGS.
 * - refunds/create (applyShopifyRefund) is idempotent per refund id and
 *   cannot double-count against an orders/updated absolute total.
 * - A partial refund keeps the order status; a full refund marks it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { setupTestDb, teardownTestDb, clearDb } from "./setup-db";
import OrderModel from "@/models/Order";
import {
  applyShopifyRefund,
  upsertShopifyOrder,
  type ShopifyOrder,
} from "@/lib/sync/shopify";

const teamId = new mongoose.Types.ObjectId().toString();
const storeId = new mongoose.Types.ObjectId().toString();

function shopifyOrder(overrides: Partial<ShopifyOrder> = {}): ShopifyOrder {
  return {
    id: 555,
    name: "#1001",
    created_at: "2026-06-01T10:00:00Z",
    currency: "USD",
    total_price: "110.00",
    subtotal_price: "100.00",
    total_discounts: "0.00",
    total_tax: "10.00",
    financial_status: "paid",
    refunds: [],
    line_items: [
      { product_id: 11, variant_id: 22, sku: "SKU1", title: "Widget", quantity: 2, price: "50.00" },
    ],
    ...overrides,
  };
}

async function stored() {
  return OrderModel.findOne({ externalId: "555" }).lean();
}

describe("shopify re-sync + refunds", () => {
  beforeAll(async () => {
    await setupTestDb();
  }, 60000);
  afterAll(async () => {
    await teardownTestDb();
  });
  beforeEach(async () => {
    await clearDb();
  });

  it("re-sync preserves merchant-entered costs and COGS", async () => {
    await upsertShopifyOrder(shopifyOrder(), storeId, teamId, "USD", new Map([["22", 15]]));
    let o = await stored();
    expect(o?.totalCogs).toBe(30);
    expect(o?.netProfit).toBe(70); // gross 100 - cogs 30

    // Merchant edits costs the Shopify payload does not carry.
    await OrderModel.updateOne(
      { externalId: "555" },
      {
        $set: {
          shippingCost: 8, transactionFees: 3.2, adSpendAllocated: 12,
          chargebackAmount: 0, packagingCost: 2, otherCosts: 1,
        },
      },
    );

    // Re-sync with no COGS source at all: nothing merchant-owned resets.
    await upsertShopifyOrder(shopifyOrder(), storeId, teamId, "USD");
    o = await stored();
    expect(o?.shippingCost).toBe(8);
    expect(o?.transactionFees).toBe(3.2);
    expect(o?.adSpendAllocated).toBe(12);
    expect(o?.totalCogs).toBe(30);
    expect(o?.lineItems[0].cogs).toBe(15);
    // 100 - 30 - 8 - 3.2 - 12 - (packaging 2 + other 1) = 43.8
    expect(o?.netProfit).toBeCloseTo(43.8, 2);
  });

  it("orders/updated absolute refund + refunds/create same id counts once", async () => {
    const withRefund = shopifyOrder({
      financial_status: "partially_refunded",
      refunds: [{ id: 99, transactions: [{ id: 1, amount: "30.00" }] }],
    });
    await upsertShopifyOrder(withRefund, storeId, teamId, "USD");
    await upsertShopifyOrder(withRefund, storeId, teamId, "USD");
    let o = await stored();
    expect(o?.refundAmount).toBe(30);
    expect(o?.appliedRefundIds).toContain("99");
    expect(o?.status).toBe("fulfilled"); // partial refund

    // The refunds/create delivery for the same refund must not add again.
    const applied = await applyShopifyRefund({
      teamId, storeId, orderExternalId: "555", refundId: "99", amount: 30,
    });
    expect(applied).toBe(false);
    o = await stored();
    expect(o?.refundAmount).toBe(30);
  });

  it("refunds/create first, then stale orders/updated does not lose or double it", async () => {
    await upsertShopifyOrder(shopifyOrder(), storeId, teamId, "USD");
    const applied = await applyShopifyRefund({
      teamId, storeId, orderExternalId: "555", refundId: "77", amount: 25,
    });
    expect(applied).toBe(true);
    // Redelivery of the same refund: no-op.
    expect(
      await applyShopifyRefund({
        teamId, storeId, orderExternalId: "555", refundId: "77", amount: 25,
      }),
    ).toBe(false);
    let o = await stored();
    expect(o?.refundAmount).toBe(25);
    expect(o?.status).toBe("fulfilled"); // partial: status untouched
    expect(o?.netRevenue).toBe(75);

    // Stale orders/updated whose payload has no refunds yet.
    await upsertShopifyOrder(shopifyOrder(), storeId, teamId, "USD");
    o = await stored();
    expect(o?.refundAmount).toBe(25);
    expect(o?.appliedRefundIds).toContain("77");

    // Fresh orders/updated listing the refund: same absolute total.
    await upsertShopifyOrder(
      shopifyOrder({
        financial_status: "partially_refunded",
        refunds: [{ id: 77, transactions: [{ amount: "25.00" }] }],
      }),
      storeId, teamId, "USD",
    );
    o = await stored();
    expect(o?.refundAmount).toBe(25);
  });

  it("full refund marks refunded; profit includes extended costs", async () => {
    await upsertShopifyOrder(shopifyOrder(), storeId, teamId, "USD", new Map([["22", 10]]));
    await OrderModel.updateOne(
      { externalId: "555" },
      { $set: { shippingCost: 5, packagingCost: 2 } },
    );
    const applied = await applyShopifyRefund({
      teamId, storeId, orderExternalId: "555", refundId: "88", amount: 110,
    });
    expect(applied).toBe(true);
    const o = await stored();
    expect(o?.status).toBe("refunded");
    // netRevenue 100-110=-10; profit -10 - cogs20 - ship5 - packaging2 = -37
    expect(o?.netProfit).toBe(-37);
  });
});
