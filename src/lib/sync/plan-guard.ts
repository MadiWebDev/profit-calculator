/**
 * Plan enforcement shared by every store sync module (Wave B1).
 *
 * Three rules, applied identically by all 11 platform syncs so no
 * caller (initial OAuth sync, cron, webhook-triggered, manual route)
 * can bypass them by passing nothing:
 *
 *  1. Paused store: a store beyond the plan's store allowance
 *     (getStoreSyncAllowance) does not sync at all. It is marked
 *     syncStatus "paused_plan" with an honest message and the sync
 *     returns an empty result. csv_manual stores are never paused.
 *  2. Order cap: new non-cancelled orders are admitted through an
 *     OrderCapTracker keyed by each order's OWN orderDate month
 *     (see src/lib/order-cap.ts). The limit is options.orderCap when
 *     the caller provided one, otherwise the team's effective plan
 *     limit — resolved inside the module, never defaulted to
 *     unlimited. Updates to existing orders always apply and consume
 *     nothing; cancelled new orders import without consuming.
 *  3. Cap-hit honesty + watermark: when orders were skipped over the
 *     cap the store ends "paused_plan" with a waiting-orders message
 *     (not "idle"), and the watermark does NOT advance — advancing
 *     past skipped orders would drop them forever. This holds even
 *     when the skipped orders belong to an old month and the
 *     watermark is date-based: correctness over freshness. The
 *     re-scan is idempotent, and once the plan allows the orders
 *     (upgrade, or a month with room) they import and the watermark
 *     moves again. Fee passes are unaffected: they only merge into
 *     orders already held.
 */
import mongoose from "mongoose";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import {
  getEffectivePlan,
  getStoreSyncAllowance,
} from "@/lib/entitlements";
import { OrderCapTracker } from "@/lib/order-cap";
import type { OrderStatus, SyncOptions, SyncResult } from "@/lib/sync/types";

export const PAUSED_STORE_SYNC_MESSAGE =
  "Store paused by plan limit — upgrade or disconnect another store to resume syncing.";

export function planCapMessage(waiting: number): string {
  return `Plan order limit reached — ${waiting} orders waiting. Upgrade to import them.`;
}

/** Empty result for a paused-by-plan store (same shape as a real run). */
export function pausedStoreResult(
  storeId: string,
  incremental: boolean
): SyncResult {
  return {
    storeId,
    synced: 0,
    skipped: 0,
    overLimit: 0,
    pages: 0,
    incremental,
    pausedPlan: true,
  };
}

/**
 * If this store is paused by the team's plan allowance, mark it
 * paused_plan with the honest message and return true (caller returns
 * pausedStoreResult without importing). csv_manual is never paused.
 */
export async function pauseStoreIfPlanPaused(
  storeId: string,
  teamId: string,
  platform: string
): Promise<boolean> {
  if (platform === "csv_manual") return false;
  const { pausedStoreIds } = await getStoreSyncAllowance(teamId);
  if (!pausedStoreIds.has(storeId)) return false;
  await StoreModel.findByIdAndUpdate(storeId, {
    syncStatus: "paused_plan",
    syncError: PAUSED_STORE_SYNC_MESSAGE,
  });
  return true;
}

/**
 * Build the order-cap tracker for a sync run. Limit resolution:
 * options.orderCap when provided, else the effective plan's
 * ordersPerMonth — so initial/cron/webhook syncs that pass nothing
 * are still capped.
 */
export async function resolveOrderCapTracker(
  teamId: string,
  options: SyncOptions = {}
): Promise<OrderCapTracker> {
  const limit =
    options.orderCap ??
    (await getEffectivePlan(teamId)).limits.ordersPerMonth;
  return OrderCapTracker.forTeam(teamId, limit);
}

export interface AdmitOrderInput {
  teamId: string;
  storeId: string;
  externalId: string;
  orderDate: Date;
  status?: OrderStatus;
  /**
   * Pre-fetched set of externalIds already held for this store
   * (batch existence check). When provided, no per-order query runs;
   * newly admitted ids are added so a duplicate later in the same
   * page is treated as the update it will be.
   */
  existingIds?: Set<string>;
}

/**
 * Decide whether one incoming order may be upserted under the cap.
 * Existence is checked BEFORE the cap: updates always apply and
 * consume nothing. Cancelled orders never consume and always import.
 * A new non-cancelled order consumes one unit of its orderDate month
 * or is refused (counted in tracker.skipped).
 *
 * Note: cap is consumed at admission, before the upsert. If that
 * upsert then fails, this run's tracker stays one unit conservative
 * (the order counts as skipped-error); the next run re-seeds from
 * the DB, so nothing is permanently lost.
 */
export async function admitOrder(
  tracker: OrderCapTracker,
  input: AdmitOrderInput
): Promise<boolean> {
  if (input.status === "cancelled") return true;
  if (tracker.limit === -1) return true; // unlimited: no query, no consume

  let isExisting: boolean;
  if (input.existingIds) {
    isExisting = input.existingIds.has(input.externalId);
  } else {
    isExisting = !!(await OrderModel.exists({
      teamId: new mongoose.Types.ObjectId(input.teamId),
      storeId: new mongoose.Types.ObjectId(input.storeId),
      externalId: input.externalId,
    }));
  }
  const admitted = tracker.tryConsume(input.orderDate, isExisting);
  if (admitted && !isExisting) input.existingIds?.add(input.externalId);
  return admitted;
}

export interface PlanSyncOutcome {
  /** Orders refused over the cap this run (= SyncResult.overLimit). */
  overLimit: number;
  syncStatus: "idle" | "paused_plan";
  syncError: string | null;
  /** Whether lastSyncAt may advance (never past skipped/truncated). */
  advanceWatermark: boolean;
}

/**
 * Final store bookkeeping for a completed sync run. Cap-hit runs end
 * paused_plan with the waiting-orders message and hold the watermark;
 * clean runs end idle, clear the error (or keep a fee-degradation
 * note), and advance unless the scan was truncated. A truncation note
 * is preserved alongside the cap message when both apply.
 */
export function planSyncOutcome(
  tracker: OrderCapTracker,
  opts: { truncated?: boolean; note?: string | null } = {}
): PlanSyncOutcome {
  const overLimit = tracker.skipped;
  const note = opts.note ?? null;
  if (overLimit > 0) {
    return {
      overLimit,
      syncStatus: "paused_plan",
      syncError: note ? `${planCapMessage(overLimit)} ${note}` : planCapMessage(overLimit),
      advanceWatermark: false,
    };
  }
  return {
    overLimit,
    syncStatus: "idle",
    syncError: note,
    advanceWatermark: !opts.truncated,
  };
}
