import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { OrderCapTracker } from "@/lib/order-cap";
import { setupTestDb, teardownTestDb, clearDb } from "./setup-db";
import TeamModel from "@/models/Team";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";

const JAN = new Date("2026-01-15T12:00:00Z");
const FEB = new Date("2026-02-15T12:00:00Z");

describe("OrderCapTracker — pure logic", () => {
  it("admits new orders up to the limit for their own month, then refuses", () => {
    const tracker = new OrderCapTracker(2);
    expect(tracker.tryConsume(JAN, false)).toBe(true);
    expect(tracker.tryConsume(JAN, false)).toBe(true);
    expect(tracker.tryConsume(JAN, false)).toBe(false);
    expect(tracker.skipped).toBe(1);
    expect(tracker.accepted).toBe(2);
    expect(tracker.countFor(JAN)).toBe(2);
    expect(tracker.countFor("2026-01")).toBe(2);
    expect(tracker.remainingFor(JAN)).toBe(0);
  });

  it("months are independent — backfill gets each month's allowance", () => {
    const tracker = new OrderCapTracker(1, new Map([["2026-01", 1]]));
    expect(tracker.tryConsume(JAN, false)).toBe(false); // Jan already at cap
    expect(tracker.tryConsume(FEB, false)).toBe(true); // Feb has its own cap
    expect(tracker.tryConsume(FEB, false)).toBe(false);
    expect(tracker.skipped).toBe(2);
  });

  it("month boundary is UTC: last instant of Jan vs first of Feb", () => {
    const tracker = new OrderCapTracker(1);
    expect(tracker.tryConsume(new Date("2026-01-31T23:59:59.999Z"), false)).toBe(true);
    expect(tracker.tryConsume(new Date("2026-02-01T00:00:00.000Z"), false)).toBe(true);
    expect(tracker.countFor("2026-01")).toBe(1);
    expect(tracker.countFor("2026-02")).toBe(1);
  });

  it("existing-order updates always allowed and consume nothing", () => {
    const tracker = new OrderCapTracker(1, new Map([["2026-01", 5]])); // over cap
    expect(tracker.tryConsume(JAN, true)).toBe(true);
    expect(tracker.countFor(JAN)).toBe(5);
    expect(tracker.accepted).toBe(0);
    expect(tracker.skipped).toBe(0);
  });

  it("unlimited (-1) admits everything and still tracks counts", () => {
    const tracker = new OrderCapTracker(-1, new Map([["2026-01", 10_000]]));
    for (let i = 0; i < 100; i++) expect(tracker.tryConsume(JAN, false)).toBe(true);
    expect(tracker.skipped).toBe(0);
    expect(tracker.countFor(JAN)).toBe(10_100);
    expect(tracker.remainingFor(JAN)).toBe(Infinity);
  });

  it("limit 0 refuses every new order but allows updates", () => {
    const tracker = new OrderCapTracker(0);
    expect(tracker.tryConsume(JAN, false)).toBe(false);
    expect(tracker.tryConsume(FEB, false)).toBe(false);
    expect(tracker.tryConsume(JAN, true)).toBe(true);
    expect(tracker.skipped).toBe(2);
    expect(tracker.remainingFor(JAN)).toBe(0);
  });

  it("release frees a slot in that month only, floored at 0", () => {
    const tracker = new OrderCapTracker(1, new Map([["2026-01", 1]]));
    expect(tracker.tryConsume(JAN, false)).toBe(false);
    tracker.release(JAN); // counted order cancelled / moved away
    expect(tracker.tryConsume(JAN, false)).toBe(true);
    tracker.release(FEB);
    tracker.release(FEB);
    expect(tracker.countFor(FEB)).toBe(0);
    tracker.release(new Date("not a date")); // no throw
  });

  it("seeded counts are copied, not mutated", () => {
    const seed = new Map([["2026-01", 1]]);
    const tracker = new OrderCapTracker(5, seed);
    tracker.tryConsume(JAN, false);
    expect(seed.get("2026-01")).toBe(1);
    expect(tracker.countFor(JAN)).toBe(2);
  });

  it("new order with unparseable orderDate is refused, not a bypass", () => {
    const tracker = new OrderCapTracker(10);
    expect(tracker.tryConsume(new Date("not a date"), false)).toBe(false);
    expect(tracker.skipped).toBe(1);
    // …but an update to an existing order is still allowed.
    expect(tracker.tryConsume(new Date("not a date"), true)).toBe(true);
  });
});

describe("OrderCapTracker.forTeam — DB load", () => {
  beforeAll(async () => {
    await setupTestDb();
  }, 60000);
  afterAll(async () => {
    await teardownTestDb();
  });
  beforeEach(async () => {
    await clearDb();
  });

  async function seedTeamWithOrders() {
    const ownerId = new mongoose.Types.ObjectId();
    const team = await TeamModel.create({
      name: "Cap Team",
      slug: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ownerId,
      members: [{ userId: ownerId, role: "owner", status: "active", invitedAt: new Date() }],
      plan: "free",
    });
    const store = await StoreModel.create({
      teamId: team._id, name: "S", platform: "csv_manual", isActive: true,
    });
    const mk = (externalId: string, orderDate: string, status: string) => ({
      teamId: team._id, storeId: store._id, externalId,
      orderDate: new Date(orderDate), currency: "USD", grossRevenue: 10, status,
    });
    await OrderModel.insertMany([
      mk("jan-1", "2026-01-05T00:00:00Z", "fulfilled"),
      mk("jan-2", "2026-01-20T00:00:00Z", "pending"),
      mk("jan-cancelled", "2026-01-21T00:00:00Z", "cancelled"), // never counts
      mk("feb-1", "2026-02-02T00:00:00Z", "refunded"), // counts (not cancelled)
      mk("dec-1", "2025-12-31T23:59:59Z", "fulfilled"),
    ]);
    return team;
  }

  it("loads per-month non-cancelled counts (cancelled excluded at load)", async () => {
    const team = await seedTeamWithOrders();
    const tracker = await OrderCapTracker.forTeam(team._id.toString(), 2);
    expect(tracker.countFor("2026-01")).toBe(2);
    expect(tracker.countFor("2026-02")).toBe(1);
    expect(tracker.countFor("2025-12")).toBe(1);
    expect(tracker.countFor("2026-03")).toBe(0);
    // Jan is at cap, Feb has room.
    expect(tracker.tryConsume(JAN, false)).toBe(false);
    expect(tracker.tryConsume(FEB, false)).toBe(true);
    expect(tracker.skipped).toBe(1);
  });

  it("only counts the given team's orders", async () => {
    const team = await seedTeamWithOrders();
    const other = await seedTeamWithOrders();
    const tracker = await OrderCapTracker.forTeam(other._id.toString(), 100);
    expect(tracker.countFor("2026-01")).toBe(2); // not 4
    expect(team._id.toString()).not.toBe(other._id.toString());
  });

  it("malformed teamId loads zero counts instead of throwing", async () => {
    const tracker = await OrderCapTracker.forTeam("not-an-object-id", 1);
    expect(tracker.countFor(JAN)).toBe(0);
    expect(tracker.tryConsume(JAN, false)).toBe(true);
  });
});
