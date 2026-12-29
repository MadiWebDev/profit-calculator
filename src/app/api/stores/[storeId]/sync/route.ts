import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { after } from "next/server";
import { requireAuth } from "@/lib/api-helpers";
import { objectIdString } from "@/lib/validation";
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
import { getStoreSyncer } from "@/lib/sync/dispatch";
import { logger, toLogError } from "@/lib/logger";

/**
 * POST /api/stores/[storeId]/sync
 *
 * Triggered by the "Sync now" button in the dashboard Settings → Stores tab
 * and the Overview page's global sync button.
 *
 * Requires a user session with the write:data permission. The store is
 * verified to belong to the caller's team, then the platform-specific sync
 * library runs via after() — no unauthenticated internal HTTP hop.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ storeId: string }> }
) {
  const authed = await requireAuth(req, {
    rateLimitKey: "store-sync",
    permission: "write:data",
  });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  const { storeId } = await params;
  const idCheck = objectIdString("storeId").safeParse(storeId);
  if (!idCheck.success) {
    return NextResponse.json(
      { error: "Invalid storeId", code: "BAD_REQUEST" },
      { status: 400 }
    );
  }

  await connectDB();

  const store = await StoreModel.findOne({
    _id: idCheck.data,
    teamId: session.teamId,
    isActive: true,
  }).select("platform").lean();

  if (!store) {
    return NextResponse.json(
      { error: "Store not found", code: "STORE_NOT_FOUND" },
      { status: 404 }
    );
  }

  const syncer = await getStoreSyncer(store.platform);
  if (!syncer) {
    return NextResponse.json(
      { error: `Sync not supported for platform: ${store.platform}`, code: "UNSUPPORTED" },
      { status: 400 }
    );
  }

  const teamId = session.teamId;
  const sid = idCheck.data;
  const platform = store.platform;

  // Paused-by-plan store: honest 402 instead of queueing a sync that
  // would import nothing. csv_manual is never in the paused set.
  const allowance = await getStoreSyncAllowance(teamId);
  if (allowance.pausedStoreIds.has(sid)) {
    await StoreModel.findByIdAndUpdate(sid, {
      syncStatus: "paused_plan",
      syncError: PAUSED_STORE_SYNC_MESSAGE,
    });
    const usage = await getUsage(teamId);
    const effective = await getEffectivePlan(teamId);
    const r = entitlementResponse(
      new EntitlementError({
        code: "PLAN_LIMIT",
        action: "stores.connect",
        limit: allowance.limit,
        used: usage.stores,
        // Need-based: smallest plan whose store limit covers every
        // connected store, which is what un-pauses this one.
        upgradeTo: suggestUpgrade("stores", usage.stores),
        message: PAUSED_STORE_SYNC_MESSAGE,
        plan: effective.plan,
        planSource: effective.source,
      })
    );
    return NextResponse.json(r.body, { status: r.status });
  }

  // No orders gate here: the sync module's OrderCapTracker enforces
  // the per-orderDate-month cap. Even when current-month usage is
  // already over the limit the sync still runs — updates to existing
  // orders and orders in months with room import normally; only new
  // orders in full months wait (result.overLimit / paused_plan).
  const [effective, usage] = await Promise.all([
    getEffectivePlan(teamId),
    getUsage(teamId),
  ]);
  const ordersLimit = effective.limits.ordersPerMonth;

  after(async () => {
    try {
      await syncer(sid, teamId, {});
    } catch (e) {
      logger.error("store sync dispatch failed", toLogError(e), { storeId: sid, platform });
    }
  });

  return NextResponse.json(
    {
      queued: true,
      platform,
      orders: {
        used: usage.ordersThisMonth,
        limit: ordersLimit,
        overLimit:
          ordersLimit !== -1 && usage.ordersThisMonth >= ordersLimit,
      },
    },
    { status: 202 }
  );
}
