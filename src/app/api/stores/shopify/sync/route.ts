import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth } from "@/lib/api-helpers";
import { parseBody, fail, objectIdString, toObjectId } from "@/lib/validation";
import {
  EntitlementError,
  entitlementResponse,
  getEffectivePlan,
  getStoreSyncAllowance,
  getUsage,
  suggestUpgrade,
} from "@/lib/entitlements";
import { PAUSED_STORE_SYNC_MESSAGE } from "@/lib/sync/plan-guard";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { syncShopifyStore } from "@/lib/sync/shopify";
import { logger, toLogError } from "@/lib/logger";
import { logAudit } from "@/lib/audit";
import mongoose from "mongoose";

const SyncBodySchema = z
  .object({
    storeId: objectIdString("storeId"),
    // `since` allows a manual backfill window; ISO datetime, capped to the past
    since: z.iso.datetime().optional(),
  })
  .strict();

/**
 * POST /api/stores/shopify/sync
 *
 * Manual refresh of a Shopify store. Requires a user session; the store must
 * belong to the caller's team. Any client-supplied teamId is ignored — the
 * team always comes from the session. Body is Zod-validated.
 */
export async function POST(req: Request) {
  const authed = await requireAuth(req, { rateLimitKey: "shopify-sync" });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  const parsed = await parseBody(req, SyncBodySchema);
  if ("response" in parsed) return parsed.response;
  const { storeId, since } = parsed.data;

  await connectDB();

  // Authorize: the store must belong to the caller's team
  const store = await StoreModel.findOne({
    _id: toObjectId(storeId),
    teamId: toObjectId(session.teamId),
    platform: "shopify",
    isActive: true,
  }).lean();
  if (!store) {
    return fail("Store not found", 404, "STORE_NOT_FOUND");
  }

  // Paused-by-plan store: honest 402 instead of a sync that imports
  // nothing.
  const allowance = await getStoreSyncAllowance(session.teamId);
  if (allowance.pausedStoreIds.has(storeId)) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "paused_plan",
      syncError: PAUSED_STORE_SYNC_MESSAGE,
    });
    const [usage, effective] = await Promise.all([
      getUsage(session.teamId),
      getEffectivePlan(session.teamId),
    ]);
    const r = entitlementResponse(
      new EntitlementError({
        code: "PLAN_LIMIT",
        action: "stores.connect",
        limit: allowance.limit,
        used: usage.stores,
        upgradeTo: suggestUpgrade("stores", usage.stores),
        message: PAUSED_STORE_SYNC_MESSAGE,
        plan: effective.plan,
        planSource: effective.source,
      })
    );
    return NextResponse.json(r.body, { status: r.status });
  }

  // No orders gate: the module's OrderCapTracker enforces the cap per
  // orderDate month; over-limit current-month usage still syncs
  // updates and months with room, flagging overLimit orders.
  try {
    const result = await syncShopifyStore(storeId, session.teamId, {
      since: since ? new Date(since) : undefined,
    });

    try {
      await logAudit({
        teamId: new mongoose.Types.ObjectId(session.teamId),
        userId: new mongoose.Types.ObjectId(session.userId),
        action: "store.synced",
        description: `Manual Shopify sync: ${result.synced} orders`,
        resourceType: "Store",
        resourceId: storeId,
      });
    } catch (e) {
      logger.warn("audit log failed (non-fatal)", {}, toLogError(e));
    }

    const [usage, effective] = await Promise.all([
      getUsage(session.teamId),
      getEffectivePlan(session.teamId),
    ]);
    const ordersLimit = effective.limits.ordersPerMonth;
    return NextResponse.json({
      synced: result.synced,
      skipped: result.skipped,
      overLimit: result.overLimit,
      pages: result.pages,
      incremental: result.incremental,
      pausedPlan: result.pausedPlan ?? false,
      orders: {
        used: usage.ordersThisMonth,
        limit: ordersLimit,
        overLimit:
          ordersLimit !== -1 && usage.ordersThisMonth >= ordersLimit,
      },
    });
  } catch (e) {
    logger.error("manual shopify sync failed", toLogError(e), { storeId });
    return fail("Sync failed", 500, "SYNC_FAILED");
  }
}
