import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { setupTestDb, teardownTestDb, clearDb } from "./setup-db";
import {
  getEffectivePlan,
  assertCan,
  getUsage,
  suggestUpgrade,
  monthWindow,
  entitlementResponse,
  getStoreSyncAllowance,
  getAdSyncAllowance,
  isStorePausedByPlan,
  EntitlementError,
  type EntitlementAction,
} from "@/lib/entitlements";
import { PLAN_LIMITS, type PlanId } from "@/lib/plans";
import TeamModel from "@/models/Team";
import SubscriptionModel from "@/models/Subscription";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";

beforeAll(async () => {
  await setupTestDb();
}, 60000);
afterAll(async () => {
  await teardownTestDb();
});
beforeEach(async () => {
  await clearDb();
});

async function makeTeam(overrides: Record<string, unknown> = {}) {
  const ownerId = new mongoose.Types.ObjectId();
  return TeamModel.create({
    name: "Test Team",
    slug: `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ownerId,
    members: [{ userId: ownerId, role: "owner", status: "active", invitedAt: new Date() }],
    plan: "free",
    trialEndsAt: new Date(Date.now() - 86400000), // expired by default
    ...overrides,
  });
}

async function makeSub(teamId: mongoose.Types.ObjectId, overrides: Record<string, unknown> = {}) {
  return SubscriptionModel.create({
    teamId,
    gateway: "paddle",
    externalId: `sub_${Math.random().toString(36).slice(2, 10)}`,
    customerId: "cus_test",
    plan: "growth",
    interval: "monthly",
    status: "active",
    currentPeriodStart: new Date(Date.now() - 86400000),
    currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
    priceId: "pri_test",
    ...overrides,
  });
}

/**
 * Put a team on `plan`. "free" means no subscription (the real free state).
 */
async function withPlan(teamId: mongoose.Types.ObjectId, plan: PlanId, status = "active") {
  if (plan === "free") return null;
  return makeSub(teamId, { plan, status });
}

describe("getEffectivePlan", () => {
  it("active subscription → subscription plan", async () => {
    const team = await makeTeam();
    await makeSub(team._id, { plan: "pro", status: "active" });
    const eff = await getEffectivePlan(team._id.toString());
    expect(eff.plan).toBe("pro");
    expect(eff.source).toBe("subscription");
  });

  it("trialing subscription → subscription plan", async () => {
    const team = await makeTeam();
    await makeSub(team._id, { plan: "starter", status: "trialing" });
    expect((await getEffectivePlan(team._id.toString())).plan).toBe("starter");
  });

  it("past_due within 7-day grace → plan (grace)", async () => {
    const team = await makeTeam();
    await makeSub(team._id, { plan: "growth", status: "past_due" }); // updatedAt = now
    const eff = await getEffectivePlan(team._id.toString());
    expect(eff.plan).toBe("growth");
    expect(eff.source).toBe("grace");
  });

  it("past_due beyond grace → free", async () => {
    const team = await makeTeam();
    const sub = await makeSub(team._id, { plan: "growth", status: "past_due" });
    // Simulate the status change 8 days ago (timestamps:false so Mongoose
    // doesn't overwrite updatedAt with "now")
    await SubscriptionModel.findByIdAndUpdate(
      sub._id,
      { $set: { updatedAt: new Date(Date.now() - 8 * 86400000) } },
      { timestamps: false }
    );
    const eff = await getEffectivePlan(team._id.toString());
    expect(eff.plan).toBe("free");
  });

  it("cancelled immediately (future period end, not scheduled) → free NOW", async () => {
    // The production leak: immediate cancel left currentPeriodEnd in
    // the future and Starter limits kept applying until that date.
    const team = await makeTeam();
    await makeSub(team._id, {
      plan: "starter",
      status: "cancelled",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
    });
    const eff = await getEffectivePlan(team._id.toString());
    expect(eff.plan).toBe("free");
    expect(eff.source).toBe("free");
  });

  it("cancelled with scheduled future end → plan until that date", async () => {
    const team = await makeTeam();
    await makeSub(team._id, {
      plan: "pro",
      status: "cancelled",
      cancelAtPeriodEnd: true,
      currentPeriodEnd: new Date(Date.now() + 5 * 86400000),
    });
    expect((await getEffectivePlan(team._id.toString())).plan).toBe("pro");
  });

  it("active with scheduled cancel in future → plan; date passed → free", async () => {
    const team = await makeTeam();
    await makeSub(team._id, {
      plan: "growth",
      status: "active",
      cancelAtPeriodEnd: true,
      currentPeriodEnd: new Date(Date.now() + 5 * 86400000),
    });
    expect((await getEffectivePlan(team._id.toString())).plan).toBe("growth");

    const team2 = await makeTeam();
    await makeSub(team2._id, {
      plan: "growth",
      status: "active",
      cancelAtPeriodEnd: true,
      currentPeriodEnd: new Date(Date.now() - 86400000),
    });
    expect((await getEffectivePlan(team2._id.toString())).plan).toBe("free");
  });

  it("cancelled with past period end → free", async () => {
    const team = await makeTeam();
    await makeSub(team._id, {
      plan: "pro",
      status: "cancelled",
      currentPeriodEnd: new Date(Date.now() - 86400000),
    });
    expect((await getEffectivePlan(team._id.toString())).plan).toBe("free");
  });

  it("paused → free", async () => {
    const team = await makeTeam();
    await makeSub(team._id, { plan: "pro", status: "paused" });
    expect((await getEffectivePlan(team._id.toString())).plan).toBe("free");
  });

  it("no subscription + active trial → growth limits", async () => {
    const team = await makeTeam({ trialEndsAt: new Date(Date.now() + 3 * 86400000) });
    const eff = await getEffectivePlan(team._id.toString());
    expect(eff.plan).toBe("growth");
    expect(eff.source).toBe("trial");
  });

  it("no subscription + active trial → reports the trial window for display", async () => {
    const team = await makeTeam({ trialEndsAt: new Date(Date.now() + 3 * 86400000) });
    const eff = await getEffectivePlan(team._id.toString());
    // Display code labels the trial honestly: the plan is Free, only
    // the limits are growth-level — so it needs the window, not just
    // the plan name.
    expect(eff.trialEndsAt).toBeDefined();
    expect(new Date(eff.trialEndsAt as string).getTime()).toBeGreaterThan(Date.now());
    expect(eff.daysLeft).toBe(3);
  });

  it("no subscription + expired trial → free", async () => {
    const team = await makeTeam({ trialEndsAt: new Date(Date.now() - 86400000) });
    const eff = await getEffectivePlan(team._id.toString());
    expect(eff.plan).toBe("free");
  });
});

describe("assertCan — plan × limit matrix", () => {
  const plans: PlanId[] = ["free", "starter", "growth", "pro"];

  // Numeric limits to matrix-test: action → plan-limit key → baseline usage
  // (team.invite baselines at 1 because the owner is already a member)
  const matrix: Array<{ action: EntitlementAction; key: keyof typeof PLAN_LIMITS.free; baseline: number }> = [
    { action: "stores.connect", key: "stores", baseline: 0 },
    { action: "adplatforms.connect", key: "adPlatforms", baseline: 0 },
    { action: "team.invite", key: "teamMembers", baseline: 1 },
  ];

  for (const { action, key, baseline } of matrix) {
    for (const plan of plans) {
      const limit = PLAN_LIMITS[plan][key] as number;
      if (limit === -1) {
        it(`${action} @ ${plan}: unlimited (-1) always allows`, async () => {
          const team = await makeTeam();
          await withPlan(team._id, plan);
          // Even a huge count passes when unlimited
          const eff = await assertCan(team._id.toString(), action, { count: 10_000 });
          expect(eff.plan).toBe(plan);
        });
        continue;
      }

      it(`${action} @ ${plan}: allows below limit, blocks at/above limit`, async () => {
        // --- below limit (limit-1 total) → allowed — only when reachable
        if (limit - 1 >= baseline) {
          const team = await makeTeam();
          await withPlan(team._id, plan);
          await seedUsage(team._id, action, limit - 1 - baseline);
          await assertCan(team._id.toString(), action, { count: 1 }); // should not throw
          await clearDb();
        }

        // --- at limit → blocked
        {
          const team = await makeTeam();
          await withPlan(team._id, plan);
          await seedUsage(team._id, action, limit - baseline);
          try {
            await assertCan(team._id.toString(), action, { count: 1 });
            expect.unreachable("should have thrown EntitlementError");
          } catch (e) {
            const err = e as EntitlementError;
            expect(err.details.code).toBe("PLAN_LIMIT");
            expect(err.details.limit).toBe(limit);
            expect(err.details.used).toBe(limit);
          }
          await clearDb();
        }

        // --- above limit → blocked
        {
          const team = await makeTeam();
          await withPlan(team._id, plan);
          await seedUsage(team._id, action, limit + 1 - baseline);
          await expect(assertCan(team._id.toString(), action, { count: 1 })).rejects.toThrow(EntitlementError);
          await clearDb();
        }
      });
    }
  }

  it("orders.import: blocks when monthly orders would exceed the cap", async () => {
    const team = await makeTeam();
    await makeSub(team._id, { plan: "starter", status: "active" }); // 100 orders/mo
    await seedOrders(team._id, 100);
    await expect(assertCan(team._id.toString(), "orders.import", { count: 1 })).rejects.toThrow(EntitlementError);
    // But 99 + 1 fits
    await clearDb();
    const team2 = await makeTeam();
    await withPlan(team2._id, "starter");
    await seedOrders(team2._id, 99);
    await assertCan(team2._id.toString(), "orders.import", { count: 1 });
  });

  it("ai.insights: boolean gate — free blocked, growth allowed", async () => {
    const freeTeam = await makeTeam();
    await withPlan(freeTeam._id, "free");
    await expect(assertCan(freeTeam._id.toString(), "ai.insights")).rejects.toThrow(EntitlementError);

    await clearDb();
    const growthTeam = await makeTeam();
    await withPlan(growthTeam._id, "growth");
    await assertCan(growthTeam._id.toString(), "ai.insights");
  });

  it("api.access: boolean gate — growth blocked, pro allowed", async () => {
    const growthTeam = await makeTeam();
    await withPlan(growthTeam._id, "growth");
    await expect(assertCan(growthTeam._id.toString(), "api.access")).rejects.toThrow(EntitlementError);

    await clearDb();
    const proTeam = await makeTeam();
    await withPlan(proTeam._id, "pro");
    await assertCan(proTeam._id.toString(), "api.access");
  });

  it("upgradeTo suggests the next plan with a higher limit", async () => {
    const team = await makeTeam();
    await withPlan(team._id, "free"); // free: 1 store
    await seedUsage(team._id, "stores.connect", 1);
    try {
      await assertCan(team._id.toString(), "stores.connect");
      expect.unreachable();
    } catch (e) {
      expect((e as EntitlementError).details.upgradeTo).toBe("starter"); // starter covers 2 stores
    }
  });
});

describe("getUsage", () => {
  it("counts monthly orders, stores, platforms and active members", async () => {
    const team = await makeTeam();
    await seedOrders(team._id, 3);
    await StoreModel.create({ teamId: team._id, name: "S1", platform: "shopify", isActive: true });
    await StoreModel.create({ teamId: team._id, name: "S2", platform: "csv_manual", isActive: false });

    const usage = await getUsage(team._id.toString());
    expect(usage.ordersThisMonth).toBe(3);
    // csv_manual stores are exempt: only S1 counts (seedOrders' store
    // and S2 are csv_manual; S2 is also inactive).
    expect(usage.stores).toBe(1);
    expect(usage.teamMembers).toBe(1);
  });
});

describe("boolean gates — plan × action matrix", () => {
  const plans: PlanId[] = ["free", "starter", "growth", "pro"];
  const gates: Array<{ action: EntitlementAction; key: "aiInsights" | "apiAccess" | "pdfReports" | "csvImport" | "slackAlerts"; firstPlan: PlanId }> = [
    { action: "ai.insights", key: "aiInsights", firstPlan: "growth" },
    { action: "api.access", key: "apiAccess", firstPlan: "pro" },
    { action: "pdf.reports", key: "pdfReports", firstPlan: "growth" },
    { action: "csv.import", key: "csvImport", firstPlan: "free" },
    { action: "alerts.slack", key: "slackAlerts", firstPlan: "growth" },
  ];

  for (const { action, key, firstPlan } of gates) {
    for (const plan of plans) {
      const allowed = PLAN_LIMITS[plan][key];
      it(`${action} @ ${plan}: ${allowed ? "allowed" : `blocked, upgradeTo=${firstPlan}`}`, async () => {
        const team = await makeTeam();
        await withPlan(team._id, plan);
        if (allowed) {
          await assertCan(team._id.toString(), action);
        } else {
          try {
            await assertCan(team._id.toString(), action);
            expect.unreachable("should have thrown EntitlementError");
          } catch (e) {
            const err = e as EntitlementError;
            expect(err.details.upgradeTo).toBe(firstPlan);
            expect(err.details.plan).toBe(plan);
            expect(err.details.planSource).toBe(plan === "free" ? "free" : "subscription");
          }
        }
      });
    }
  }
});

describe("suggestUpgrade — need-based", () => {
  it("numeric: smallest plan covering the need, skipping tiers", () => {
    expect(suggestUpgrade("stores", 1)).toBe("free");
    expect(suggestUpgrade("stores", 2)).toBe("starter"); // starter covers 2
    expect(suggestUpgrade("stores", 3)).toBe("growth"); // growth covers 5
    expect(suggestUpgrade("stores", 5)).toBe("growth");
    expect(suggestUpgrade("stores", 6)).toBe("pro");
    expect(suggestUpgrade("ordersPerMonth", 50)).toBe("free");
    expect(suggestUpgrade("ordersPerMonth", 51)).toBe("starter");
    expect(suggestUpgrade("ordersPerMonth", 500)).toBe("growth");
    expect(suggestUpgrade("ordersPerMonth", 1001)).toBe("pro");
    expect(suggestUpgrade("adPlatforms", 1)).toBe("starter"); // free = 0
    expect(suggestUpgrade("teamMembers", 2)).toBe("growth");
    expect(suggestUpgrade("teamMembers", 6)).toBe("pro");
    expect(suggestUpgrade("teamMembers", 7)).toBeNull(); // no plan covers it
  });

  it("boolean: first plan where the feature is on", () => {
    expect(suggestUpgrade("aiInsights", 1)).toBe("growth");
    expect(suggestUpgrade("apiAccess", 1)).toBe("pro");
    expect(suggestUpgrade("pdfReports", 1)).toBe("growth");
    expect(suggestUpgrade("slackAlerts", 1)).toBe("growth");
    expect(suggestUpgrade("csvImport", 1)).toBe("free");
  });

  it("assertCan passes used+count as the need (bulk skips tiers)", async () => {
    const team = await makeTeam(); // free: 1 store, 50 orders
    await seedUsage(team._id, "stores.connect", 1);
    // 1 used + 2 more = need 3 stores → Growth (covers 5)
    await expect(assertCan(team._id.toString(), "stores.connect", { count: 2 }))
      .rejects.toMatchObject({ details: { upgradeTo: "growth" } });
    // 1 used + 5 more = need 6 stores → only Pro
    await expect(assertCan(team._id.toString(), "stores.connect", { count: 5 }))
      .rejects.toMatchObject({ details: { upgradeTo: "pro" } });
    // Bulk order import of 500 on Free → Growth (Starter caps at 100)
    await expect(assertCan(team._id.toString(), "orders.import", { count: 500 }))
      .rejects.toMatchObject({ details: { upgradeTo: "growth" } });
    await expect(assertCan(team._id.toString(), "orders.import", { count: 5000 }))
      .rejects.toMatchObject({ details: { upgradeTo: "pro" } });
  });

  it("need beyond every plan → upgradeTo null", async () => {
    const team = await makeTeam();
    await withPlan(team._id, "growth"); // 2 members, owner already 1
    await expect(assertCan(team._id.toString(), "team.invite", { count: 6 }))
      .rejects.toMatchObject({ details: { upgradeTo: null } });
  });
});

describe("getUsage — Wave A units", () => {
  it("orders: only non-cancelled orders in the current UTC month", async () => {
    const team = await makeTeam();
    const store = await StoreModel.create({ teamId: team._id, name: "S", platform: "csv_manual", isActive: true });
    const { start, end } = monthWindow();
    const mk = (externalId: string, orderDate: Date, status: string) => ({
      teamId: team._id, storeId: store._id, externalId, orderDate,
      currency: "USD", grossRevenue: 10, status,
    });
    await OrderModel.insertMany([
      mk("in-1", start, "fulfilled"),                       // first instant of month
      mk("in-2", new Date(end.getTime() - 1), "pending"),   // last instant of month
      mk("cancelled", new Date(), "cancelled"),             // excluded: cancelled
      mk("prev-month", new Date(start.getTime() - 1), "fulfilled"), // excluded
      mk("next-month", end, "fulfilled"),                   // excluded: [start, end)
      mk("refunded", new Date(), "refunded"),               // counts (not cancelled)
    ]);
    expect((await getUsage(team._id.toString())).ordersThisMonth).toBe(3);
  });

  it("stores: csv_manual exempt from usage and from blocking connect", async () => {
    const team = await makeTeam(); // free: 1 store
    for (let i = 0; i < 3; i++) {
      await StoreModel.create({ teamId: team._id, name: `CSV${i}`, platform: "csv_manual", isActive: true });
    }
    expect((await getUsage(team._id.toString())).stores).toBe(0);
    await assertCan(team._id.toString(), "stores.connect"); // first real store fits
    await StoreModel.create({ teamId: team._id, name: "Shop", platform: "shopify", isActive: true });
    expect((await getUsage(team._id.toString())).stores).toBe(1);
    await expect(assertCan(team._id.toString(), "stores.connect")).rejects.toThrow(EntitlementError);
  });

  it("adPlatforms: distinct platforms among active accounts", async () => {
    const team = await makeTeam();
    await withPlan(team._id, "growth"); // 3 ad platforms
    const { default: AdAccountModel } = await import("@/models/AdAccount");
    const store = await StoreModel.create({ teamId: team._id, name: "S", platform: "shopify", isActive: true });
    for (const [platform, accountId, isActive] of [
      ["meta", "act_1", true],
      ["meta", "act_2", true],   // second Meta account — same platform
      ["google", "act_3", true],
      ["tiktok", "act_4", false], // inactive — not counted
    ] as const) {
      await AdAccountModel.create({ teamId: team._id, storeId: store._id, platform, accountId, accessToken: "enc", isActive });
    }
    expect((await getUsage(team._id.toString())).adPlatforms).toBe(2);
    await assertCan(team._id.toString(), "adplatforms.connect", { count: 1 }); // 2+1 fits
    await expect(assertCan(team._id.toString(), "adplatforms.connect", { count: 2 }))
      .rejects.toMatchObject({ details: { upgradeTo: "pro" } });
  });

  it("teamMembers: active + pending-unexpired invites reserve seats", async () => {
    const team = await makeTeam();
    await withPlan(team._id, "growth"); // owner + 1
    const doc = await TeamModel.findById(team._id);
    doc!.members.push(
      { userId: new mongoose.Types.ObjectId(), role: "member", status: "pending", invitedAt: new Date(), inviteExpires: new Date(Date.now() + 86400000) } as never,
      { userId: new mongoose.Types.ObjectId(), role: "member", status: "pending", invitedAt: new Date(), inviteExpires: new Date(Date.now() - 86400000) } as never, // expired — no seat
    );
    await doc!.save();
    expect((await getUsage(team._id.toString())).teamMembers).toBe(2);
    await expect(assertCan(team._id.toString(), "team.invite"))
      .rejects.toMatchObject({ details: { upgradeTo: "pro" } });

    // Expired-only pending invite frees the seat.
    await clearDb();
    const team2 = await makeTeam();
    await withPlan(team2._id, "growth");
    const doc2 = await TeamModel.findById(team2._id);
    doc2!.members.push(
      { userId: new mongoose.Types.ObjectId(), role: "member", status: "pending", invitedAt: new Date(), inviteExpires: new Date(Date.now() - 86400000) } as never,
    );
    await doc2!.save();
    expect((await getUsage(team2._id.toString())).teamMembers).toBe(1);
    await assertCan(team2._id.toString(), "team.invite");

    // Pending invite with no expiry still counts.
    const doc3 = await TeamModel.findById(team2._id);
    doc3!.members.push(
      { userId: new mongoose.Types.ObjectId(), role: "member", status: "pending", invitedAt: new Date() } as never,
    );
    await doc3!.save();
    expect((await getUsage(team2._id.toString())).teamMembers).toBe(2);
  });

  it("invalid teamId: zero usage, free plan, no CastError", async () => {
    expect(await getUsage("not-an-object-id")).toEqual({
      ordersThisMonth: 0, stores: 0, adPlatforms: 0, teamMembers: 0, aiInsightsThisMonth: 0,
    });
    const eff = await getEffectivePlan("not-an-object-id");
    expect(eff.plan).toBe("free");
    expect(eff.source).toBe("free");
  });
});

describe("monthWindow", () => {
  it("UTC [start, end) window with YYYY-MM key, incl. year rollover", () => {
    const jan = monthWindow(new Date("2026-01-15T23:59:59Z"));
    expect(jan.start.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(jan.end.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(jan.key).toBe("2026-01");
    const dec = monthWindow(new Date("2026-12-31T00:00:00Z"));
    expect(dec.end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(dec.key).toBe("2026-12");
  });
});

describe("entitlementResponse + trial context", () => {
  it("402 body carries billing upgradeUrl and planSource", async () => {
    const team = await makeTeam({ trialEndsAt: new Date(Date.now() + 3 * 86400000) });
    await seedUsage(team._id, "stores.connect", 5); // trial = growth limits (5)
    try {
      await assertCan(team._id.toString(), "stores.connect");
      expect.unreachable();
    } catch (e) {
      const err = e as EntitlementError;
      expect(err.details.plan).toBe("growth");
      expect(err.details.planSource).toBe("trial");
      expect(err.details.upgradeTo).toBe("pro"); // need 6 stores
      const r = entitlementResponse(err);
      expect(r.status).toBe(402);
      expect(r.body.upgradeUrl).toBe("/dashboard/settings?tab=billing");
      expect(r.body.planSource).toBe("trial");
    }
  });
});

describe("downgrade allowance", () => {
  async function makeStore(teamId: mongoose.Types.ObjectId, name: string, platform: string, createdAt: Date, isActive = true) {
    const store = await StoreModel.create({ teamId, name, platform, isActive });
    await StoreModel.findByIdAndUpdate(store._id, { $set: { createdAt } }, { timestamps: false });
    return store;
  }

  it("stores: first N oldest keep syncing, excess paused, csv_manual always allowed", async () => {
    const team = await makeTeam(); // free: 1 store
    const t = Date.now();
    const s1 = await makeStore(team._id, "oldest", "shopify", new Date(t - 3000));
    const s2 = await makeStore(team._id, "middle", "woocommerce", new Date(t - 2000));
    const s3 = await makeStore(team._id, "newest", "shopify", new Date(t - 1000));
    const csv = await makeStore(team._id, "manual", "csv_manual", new Date(t - 4000));
    const inactive = await makeStore(team._id, "off", "shopify", new Date(t - 5000), false);

    const allowance = await getStoreSyncAllowance(team._id.toString());
    expect(allowance.limit).toBe(1);
    expect(allowance.allowedStoreIds).toEqual(new Set([s1._id.toString(), csv._id.toString()]));
    expect(allowance.pausedStoreIds).toEqual(new Set([s2._id.toString(), s3._id.toString()]));
    expect(allowance.allowedStoreIds.has(inactive._id.toString())).toBe(false);
    expect(allowance.pausedStoreIds.has(inactive._id.toString())).toBe(false);

    expect(await isStorePausedByPlan(team._id.toString(), s2._id.toString())).toBe(true);
    expect(await isStorePausedByPlan(team._id.toString(), s1._id.toString())).toBe(false);
    expect(await isStorePausedByPlan(team._id.toString(), csv._id.toString())).toBe(false);
  });

  it("stores: unlimited plan pauses nothing", async () => {
    const team = await makeTeam();
    await withPlan(team._id, "pro");
    const t = Date.now();
    for (let i = 0; i < 4; i++) {
      await makeStore(team._id, `S${i}`, "shopify", new Date(t - i * 1000));
    }
    const allowance = await getStoreSyncAllowance(team._id.toString());
    expect(allowance.limit).toBe(-1);
    expect(allowance.allowedStoreIds.size).toBe(4);
    expect(allowance.pausedStoreIds.size).toBe(0);
  });

  it("ad platforms: first N distinct platforms by earliest account keep syncing", async () => {
    const team = await makeTeam();
    await withPlan(team._id, "starter"); // 1 ad platform
    const { default: AdAccountModel } = await import("@/models/AdAccount");
    const store = await StoreModel.create({ teamId: team._id, name: "S", platform: "shopify", isActive: true });
    const t = Date.now();
    const mk = async (platform: string, accountId: string, createdAt: Date) => {
      const acc = await AdAccountModel.create({ teamId: team._id, storeId: store._id, platform, accountId, accessToken: "enc", isActive: true });
      await AdAccountModel.findByIdAndUpdate(acc._id, { $set: { createdAt } }, { timestamps: false });
    };
    await mk("google", "g1", new Date(t - 2000)); // earliest platform
    await mk("meta", "m1", new Date(t - 1000));
    await mk("meta", "m2", new Date(t - 500));    // same platform, later

    const allowance = await getAdSyncAllowance(team._id.toString());
    expect(allowance.limit).toBe(1);
    expect(allowance.allowedPlatforms).toEqual(new Set(["google"]));
    expect(allowance.pausedPlatforms).toEqual(new Set(["meta"]));
  });

  it("ad platforms: free plan pauses every platform (limit 0)", async () => {
    const team = await makeTeam(); // free: 0 ad platforms
    const { default: AdAccountModel } = await import("@/models/AdAccount");
    const store = await StoreModel.create({ teamId: team._id, name: "S", platform: "shopify", isActive: true });
    await AdAccountModel.create({ teamId: team._id, storeId: store._id, platform: "meta", accountId: "m1", accessToken: "enc", isActive: true });
    const allowance = await getAdSyncAllowance(team._id.toString());
    expect(allowance.allowedPlatforms.size).toBe(0);
    expect(allowance.pausedPlatforms).toEqual(new Set(["meta"]));
  });
});

// ─── helpers ────────────────────────────────────────────────────────────────

async function seedUsage(teamId: mongoose.Types.ObjectId, action: EntitlementAction, n: number) {
  if (action === "stores.connect") {
    for (let i = 0; i < n; i++) {
      await StoreModel.create({ teamId, name: `S${i}`, platform: "shopify", isActive: true });
    }
  } else if (action === "adplatforms.connect") {
    const { default: AdAccountModel } = await import("@/models/AdAccount");
    const store = await StoreModel.create({ teamId, name: "AdStore", platform: "shopify", isActive: true });
    // Ad limit unit = distinct platforms, so seed distinct platforms.
    const platforms = ["meta", "google", "tiktok", "pinterest", "snapchat"];
    for (let i = 0; i < n; i++) {
      await AdAccountModel.create({ teamId, storeId: store._id, platform: platforms[i % platforms.length], accountId: `act_${i}`, accessToken: "enc", isActive: true });
    }
  } else if (action === "team.invite") {
    const team = await TeamModel.findById(teamId);
    if (team) {
      // team starts with 1 active member (the owner); add n more
      for (let i = 0; i < n; i++) {
        team.members.push({
          userId: new mongoose.Types.ObjectId(),
          role: "member",
          status: "active",
          invitedAt: new Date(),
        } as never);
      }
      await team.save();
    }
  }
}

async function seedOrders(teamId: mongoose.Types.ObjectId, n: number) {
  const store = await StoreModel.create({ teamId, name: "S", platform: "csv_manual", isActive: true });
  const docs = [];
  for (let i = 0; i < n; i++) {
    docs.push({
      teamId,
      storeId: store._id,
      externalId: `ord-${i}`,
      orderDate: new Date(),
      currency: "USD",
      grossRevenue: 10,
    });
  }
  await OrderModel.insertMany(docs);
}
