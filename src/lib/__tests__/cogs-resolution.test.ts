/**
 * COGS resolution + backfill.
 * Precedence, currency awareness (convert or skip, never 1:1 foreign),
 * prompt per-product backfill recomputing netProfit, and Shopify order
 * upsert picking up defaultCogs / landed-cost rules.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { setupTestDb, teardownTestDb, clearDb } from "./setup-db";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import CogsRuleModel from "@/models/CogsRule";
import {
  applyCogsRuleSave,
  backfillMissingCogsForStore,
  backfillProductCogs,
  buildCogsResolver,
  landedCostTotal,
  loadCogsResolver,
} from "@/lib/cogs";
import { upsertShopifyOrder, type ShopifyOrder } from "@/lib/sync/shopify";

const teamId = new mongoose.Types.ObjectId().toString();
const storeId = new mongoose.Types.ObjectId().toString();
const teamOid = new mongoose.Types.ObjectId(teamId);
const storeOid = new mongoose.Types.ObjectId(storeId);

describe("buildCogsResolver precedence + currency", () => {
  const resolver = buildCogsResolver({
    rules: [
      { productId: "p1", variantId: "v1", cogs: 11, currency: "USD" },
      { productId: "p1", cogs: 9, currency: "USD" },
      { productId: "p2", sku: "SKU2", cogs: 7, currency: "EUR" },
    ],
    products: [
      {
        externalId: "p1", sku: "SKU1", defaultCogs: 5, currency: "USD",
        variantCogs: [{ variantId: "v1", cogs: 10 }, { variantId: "v2", cogs: 12 }],
      },
    ],
    shopifyVariantCosts: new Map([["v3", 3]]),
    shopCurrency: "USD",
    rates: { USD: 1, EUR: 0.5 }, // 1 USD = 0.5 EUR in this table
  });

  it("variant rule > variant COGS > product rule > default > GraphQL", () => {
    expect(resolver.resolve({ productId: "p1", variantId: "v1" }, "USD")).toBe(11);
    expect(resolver.resolve({ productId: "p1", variantId: "v2" }, "USD")).toBe(12);
    expect(resolver.resolve({ productId: "p1", variantId: "v9" }, "USD")).toBe(9);
    expect(resolver.resolve({ productId: "p9", variantId: "v3" }, "USD")).toBe(3);
    expect(resolver.resolve({ productId: "p9", variantId: "v9" }, "USD")).toBe(0);
  });

  it("converts foreign-currency COGS; skips it when rates are unavailable", () => {
    // EUR 7 at USD:EUR = 1:0.5 -> USD 14.
    expect(resolver.resolve({ sku: "sku2" }, "USD")).toBe(14);
    const noRates = buildCogsResolver({
      rules: [{ productId: "p2", sku: "SKU2", cogs: 7, currency: "EUR" }],
      products: [],
      rates: null,
    });
    expect(noRates.resolve({ sku: "SKU2" }, "USD")).toBe(0); // never 1:1
    expect(noRates.resolve({ sku: "SKU2" }, "EUR")).toBe(7);
  });

  it("landed cost total sums the breakdown", () => {
    expect(
      landedCostTotal({
        supplierCost: 10, shippingToWarehouse: 2, importDuties: 1,
        packagingCost: 0.5, prepCost: 0.25, otherLandedCost: 0.25,
      }),
    ).toBe(14);
  });
});

describe("COGS backfill (DB)", () => {
  beforeAll(async () => {
    await setupTestDb();
  }, 60000);
  afterAll(async () => {
    await teardownTestDb();
  });
  beforeEach(async () => {
    await clearDb();
  });

  async function seedOrder(externalId: string, currency = "USD") {
    return OrderModel.create({
      teamId: teamOid, storeId: storeOid, externalId,
      orderDate: new Date("2026-06-01T00:00:00Z"), currency,
      grossRevenue: 100, discounts: 0, netRevenue: 100, totalCogs: 0,
      shippingCost: 5, shippingRevenue: 0, transactionFees: 3, taxes: 0,
      refundAmount: 0, chargebackAmount: 0, adSpendAllocated: 10,
      packagingCost: 2, netProfit: 80, profitMargin: 80, status: "fulfilled",
      lineItems: [
        {
          productId: "p1", variantId: "v1", sku: "SKU1", name: "Widget",
          quantity: 2, price: 50, cogs: 0, totalRevenue: 100, totalCogs: 0,
        },
      ],
    });
  }

  it("prompt backfill recomputes line COGS, totalCogs and netProfit", async () => {
    await seedOrder("o1");
    const res = await backfillProductCogs({
      teamId, storeId, productId: "p1", variantId: "v1", sku: "SKU1",
      cogs: 14, currency: "USD", rates: null,
    });
    expect(res.ordersUpdated).toBe(1);
    const o = await OrderModel.findOne({ externalId: "o1" }).lean();
    expect(o?.lineItems[0].cogs).toBe(14);
    expect(o?.lineItems[0].totalCogs).toBe(28);
    expect(o?.totalCogs).toBe(28);
    // 100 - 28 - 5 - 3 - 10 - packaging 2 = 52
    expect(o?.netProfit).toBe(52);
    expect(o?.profitMargin).toBe(52);
  });

  it("backfill skips orders whose currency cannot be converted", async () => {
    await seedOrder("o2", "PKR");
    const res = await backfillProductCogs({
      teamId, storeId, productId: "p1", cogs: 14, currency: "USD", rates: null,
    });
    expect(res.ordersUpdated).toBe(0);
    expect(res.ordersSkippedCurrency).toBe(1);
    const o = await OrderModel.findOne({ externalId: "o2" }).lean();
    expect(o?.totalCogs).toBe(0);
  });

  it("missing-COGS backfill uses variant rule over defaultCogs", async () => {
    await seedOrder("o3");
    await ProductModel.create({
      teamId: teamOid, storeId: storeOid, externalId: "p1", name: "Widget",
      sku: "SKU1", defaultCogs: 5, currency: "USD",
      variantCogs: [{ variantId: "v1", variantTitle: "Red", cogs: 10 }],
    });
    await CogsRuleModel.create({
      teamId: teamOid, storeId: storeOid, productId: "p1", variantId: "v1",
      productName: "Widget", sku: "SKU1", cogs: 14, supplierCost: 10,
      shippingToWarehouse: 2, importDuties: 1, packagingCost: 1,
      currency: "USD", applyToNewOrders: true,
    });
    const resolver = await loadCogsResolver({ teamId, storeId, rates: null });
    const res = await backfillMissingCogsForStore({ teamId, storeId, resolver });
    expect(res.ordersUpdated).toBe(1);
    const o = await OrderModel.findOne({ externalId: "o3" }).lean();
    expect(o?.lineItems[0].cogs).toBe(14);
    expect(o?.netProfit).toBe(52);
  });

  it("applyCogsRuleSave mirrors into Product and backfills orders", async () => {
    await seedOrder("o4");
    await ProductModel.create({
      teamId: teamOid, storeId: storeOid, externalId: "p1", name: "Widget",
      sku: "SKU1", defaultCogs: 5, currency: "USD", variantCogs: [],
    });
    const res = await applyCogsRuleSave({
      teamId, storeId, productId: "p1", variantId: "v1", variantTitle: "Red",
      sku: "SKU1", cogs: 14, currency: "USD",
    });
    expect(res.ordersUpdated).toBe(1);
    const prod = await ProductModel.findOne({ externalId: "p1" }).lean();
    expect(prod?.variantCogs).toEqual([
      expect.objectContaining({ variantId: "v1", variantTitle: "Red", cogs: 14 }),
    ]);
    const o = await OrderModel.findOne({ externalId: "o4" }).lean();
    expect(o?.totalCogs).toBe(28);
    expect(o?.netProfit).toBe(52);
  });

  it("Shopify order upsert applies defaultCogs, then landed rule wins", async () => {
    await ProductModel.create({
      teamId: teamOid, storeId: storeOid, externalId: "11", name: "Widget",
      sku: "SKU1", defaultCogs: 6, currency: "USD", variantCogs: [],
    });
    const order: ShopifyOrder = {
      id: 777, name: "#1002", created_at: "2026-06-01T10:00:00Z",
      currency: "USD", total_price: "100.00", subtotal_price: "100.00",
      total_discounts: "0.00", total_tax: "0.00", financial_status: "paid",
      refunds: [],
      line_items: [
        { product_id: 11, variant_id: 22, sku: "SKU1", title: "Widget", quantity: 2, price: "50.00" },
      ],
    };
    await upsertShopifyOrder(order, storeId, teamId, "USD");
    let o = await OrderModel.findOne({ externalId: "777" }).lean();
    expect(o?.lineItems[0].cogs).toBe(6); // defaultCogs, previously ignored
    expect(o?.lineItems[0].variantId).toBe("22");
    expect(o?.totalCogs).toBe(12);
    expect(o?.netProfit).toBe(88);

    await CogsRuleModel.create({
      teamId: teamOid, storeId: storeOid, productId: "11", variantId: "22",
      productName: "Widget", sku: "SKU1", cogs: 14, supplierCost: 10,
      shippingToWarehouse: 4, currency: "USD", applyToNewOrders: true,
    });
    await upsertShopifyOrder(order, storeId, teamId, "USD");
    o = await OrderModel.findOne({ externalId: "777" }).lean();
    expect(o?.lineItems[0].cogs).toBe(14);
    expect(o?.totalCogs).toBe(28);
    expect(o?.netProfit).toBe(72);
  });
});
