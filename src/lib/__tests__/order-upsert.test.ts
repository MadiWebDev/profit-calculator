/**
 * Normalized order upsert partial-merge (Phase 1 foundation).
 * Marketplace fees/refunds land days after the order: a late update that
 * only knows transactionFees must preserve revenue + merchant-entered
 * shippingCost / adSpendAllocated / totalCogs, and profit must recompute
 * from the merged picture. Order model is mocked — no DB.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import mongoose from "mongoose";

const findOne = vi.fn();
const findOneAndUpdate = vi.fn();

vi.mock("@/models/Order", () => ({
  default: {
    findOne: (...args: unknown[]) => findOne(...args),
    findOneAndUpdate: (...args: unknown[]) => findOneAndUpdate(...args),
  },
}));

import { upsertNormalizedOrder } from "@/lib/sync/order-upsert";

const teamId = new mongoose.Types.ObjectId().toString();
const storeId = new mongoose.Types.ObjectId().toString();
const base = {
  teamId,
  storeId,
  externalId: "111-2222222-3333333",
  orderDate: new Date("2026-12-01T00:00:00Z"),
  currency: "USD",
};

function mockExisting(doc: Record<string, number> | null) {
  findOne.mockReturnValue({
    select: () => ({ lean: async () => doc }),
  });
  findOneAndUpdate.mockResolvedValue({});
}

function lastSet(): Record<string, unknown> {
  const call = findOneAndUpdate.mock.calls.at(-1) as [
    unknown,
    { $set: Record<string, unknown> },
    unknown,
  ];
  return call[1].$set;
}

beforeEach(() => {
  findOne.mockReset();
  findOneAndUpdate.mockReset();
});

describe("upsertNormalizedOrder", () => {
  it("creates a new order with profit from the money contract", async () => {
    mockExisting(null);
    const r = await upsertNormalizedOrder({
      ...base,
      grossRevenue: 110, // tax-exclusive, incl. shipping charged
      discounts: 10, // memo — must not subtract again
      shippingRevenue: 10, // memo — already inside grossRevenue
      taxes: 8.8, // pass-through
      totalCogs: 40,
      transactionFees: 16.5,
      status: "fulfilled",
      importedFrom: "api",
    });
    expect(r.created).toBe(true);
    expect(r.netRevenue).toBe(110);
    expect(r.netProfit).toBe(53.5);
    const set = lastSet();
    expect(set.externalId).toBe(base.externalId);
    expect(set.netProfit).toBe(53.5);
    expect(set.shippingCost).toBe(0);
    // upsert key is the canonical unique triple
    const key = findOneAndUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(String(key.teamId)).toBe(teamId);
    expect(String(key.storeId)).toBe(storeId);
    expect(findOneAndUpdate.mock.calls[0][2]).toEqual({ upsert: true });
  });

  it("late fee update preserves merchant fields and recomputes profit", async () => {
    mockExisting({
      grossRevenue: 110,
      discounts: 10,
      shippingRevenue: 10,
      shippingCost: 12, // merchant-entered
      totalCogs: 40, // merchant-entered
      transactionFees: 0, // fee not known at order time
      taxes: 8.8,
      refundAmount: 0,
      chargebackAmount: 0,
      adSpendAllocated: 5, // allocated by ad sync
      otherCosts: 0,
    });
    // Finances API lands 10 days later: only the fee is known.
    const r = await upsertNormalizedOrder({ ...base, transactionFees: 16.5 });
    expect(r.created).toBe(false);
    const set = lastSet();
    expect(set.grossRevenue).toBe(110);
    expect(set.shippingCost).toBe(12);
    expect(set.totalCogs).toBe(40);
    expect(set.adSpendAllocated).toBe(5);
    expect(set.transactionFees).toBe(16.5);
    expect(r.netProfit).toBe(110 - 40 - 12 - 16.5 - 5);
    // descriptive fields not provided are not blanked
    expect("customerEmail" in set).toBe(false);
    expect("lineItems" in set).toBe(false);
    expect("status" in set).toBe(false);
  });

  it("incoming 0 never clobbers merchant costs, but explicit 0 clears other money", async () => {
    mockExisting({
      grossRevenue: 100,
      discounts: 0,
      shippingRevenue: 0,
      shippingCost: 9,
      totalCogs: 30,
      transactionFees: 15,
      taxes: 0,
      refundAmount: 20,
      chargebackAmount: 0,
      adSpendAllocated: 4,
      otherCosts: 0,
    });
    // Re-sync from a platform that reports unknown costs as 0; refund reversed.
    const r = await upsertNormalizedOrder({
      ...base,
      grossRevenue: 100,
      shippingCost: 0,
      totalCogs: 0,
      adSpendAllocated: 0,
      refundAmount: 0,
    });
    const set = lastSet();
    expect(set.shippingCost).toBe(9);
    expect(set.totalCogs).toBe(30);
    expect(set.adSpendAllocated).toBe(4);
    expect(set.refundAmount).toBe(0);
    expect(set.transactionFees).toBe(15); // undefined preserved
    expect(r.netRevenue).toBe(100);
    expect(r.netProfit).toBe(100 - 30 - 9 - 15 - 4);
  });

  it("rounds money to 2dp major units", async () => {
    mockExisting(null);
    await upsertNormalizedOrder({ ...base, grossRevenue: 10.005, transactionFees: 1.234 });
    const set = lastSet();
    expect(set.grossRevenue).toBe(10.01);
    expect(set.transactionFees).toBe(1.23);
  });
});
