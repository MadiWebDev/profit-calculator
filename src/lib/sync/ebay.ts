/**
 * eBay order + fee sync (Phase 1 store connector).
 *
 * Orders: Fulfillment API. Incremental runs filter on
 * lastmodifieddate from Store.lastSyncAt; the first run backfills
 * creationdate over the trailing 365 days (bounded — eBay retains
 * orders ~2 years, and an unbounded first pull helps nobody). The
 * watermark is captured BEFORE fetching and stored as lastSyncAt, so
 * orders modified mid-sync are re-fetched next run (upserts are
 * idempotent on {teamId, storeId, externalId}).
 *
 * Fees: Finances API over a trailing 45-day window every run (fees and
 * refund fee-returns land after the order), aggregated per order and
 * partial-merged via upsertNormalizedOrder — transactionFees only, so
 * revenue/COGS/merchant costs are never touched. If the finances scope
 * is denied (403 — it is opt-in for some eBay accounts) or the call
 * fails, orders still succeed: fees stay undefined (preserved) and the
 * degradation is logged + noted in Store.syncError. Never invented.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { logger, toLogError } from "@/lib/logger";
import {
  EbayApiError,
  aggregateEbayFees,
  ebayOrderPages,
  ebayTransactionPages,
  getValidEbayToken,
  mapEbayOrder,
  DEFAULT_EBAY_MARKETPLACE,
  type EbayTransaction,
} from "@/lib/ebay";
import { upsertNormalizedOrder } from "@/lib/sync/order-upsert";
import type { SyncOptions, SyncResult } from "@/lib/sync/types";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  pausedStoreResult,
  planSyncOutcome,
  resolveOrderCapTracker,
} from "@/lib/sync/plan-guard";

const DEFAULT_MAX_PAGES = 50; // 50 × 200 = 10k orders per run max
const BACKFILL_DAYS = 365;
const FEE_WINDOW_DAYS = 45;

const iso = (d: Date) => d.toISOString();

export async function syncEbayStore(
  storeId: string,
  teamId: string,
  options: SyncOptions = {}
): Promise<SyncResult> {
  await connectDB();
  if (
    !mongoose.Types.ObjectId.isValid(storeId) ||
    !mongoose.Types.ObjectId.isValid(teamId)
  ) {
    throw new Error("Invalid storeId or teamId");
  }

  const store = await StoreModel.findOne({
    _id: storeId,
    teamId,
    platform: "ebay",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "ebay")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }

  const marketplaceId = store.marketplaceId ?? DEFAULT_EBAY_MARKETPLACE;
  const watermark = new Date(); // captured before fetching, see header
  const since = options.since ?? store.lastSyncAt ?? undefined;
  const incremental = !!since;

  await StoreModel.findByIdAndUpdate(storeId, {
    syncStatus: "syncing",
    syncError: null,
    syncStartedAt: watermark,
    syncPages: 0,
    syncSyncedCount: 0,
  });

  const result: SyncResult = {
    storeId: store._id.toString(),
    synced: 0,
    skipped: 0,
    overLimit: 0,
    pages: 0,
    incremental,
  };

  try {
    const accessToken = await getValidEbayToken(store);

    // COGS by SKU from merchant-entered product costs; unknown SKU = 0,
    // which the upsert treats as "preserve merchant value".
    const cogsBySku = new Map<string, number>();
    try {
      const products = await ProductModel.find({
        storeId: store._id,
        teamId: store.teamId,
      })
        .select("sku defaultCogs variantCogs")
        .lean();
      for (const prod of products) {
        if (prod.sku && prod.defaultCogs) cogsBySku.set(prod.sku, prod.defaultCogs);
        for (const v of prod.variantCogs ?? []) {
          if (v.variantId && v.cogs && !cogsBySku.has(v.variantId)) {
            cogsBySku.set(v.variantId, v.cogs);
          }
        }
      }
    } catch (e) {
      logger.warn("ebay cogs map from DB failed (continuing with 0 COGS)", {}, toLogError(e));
    }

    const tracker = await resolveOrderCapTracker(teamId, options);

    const filter = incremental
      ? `lastmodifieddate:[${iso(since!)}..]`
      : `creationdate:[${iso(new Date(watermark.getTime() - BACKFILL_DAYS * 86_400_000))}..]`;

    for await (const page of ebayOrderPages(accessToken, marketplaceId, filter, {
      limit: 200,
      maxPages: options.maxPages ?? DEFAULT_MAX_PAGES,
    })) {
      result.pages++;
      for (const order of page.orders) {
        try {
          const mapped = mapEbayOrder(order, cogsBySku, store.currency ?? "USD");
          if (!(await admitOrder(tracker, { teamId, storeId, ...mapped }))) {
            continue;
          }
          await upsertNormalizedOrder({
            teamId,
            storeId,
            ...mapped,
            orderNumber: order.orderId,
            importedFrom: "api",
            // transactionFees deliberately undefined: Finances partial
            // merge below owns fees; undefined preserves stored fees.
          });
          result.synced++;
        } catch (e) {
          result.skipped++;
          logger.warn("ebay order upsert failed", { orderId: order.orderId }, toLogError(e));
        }
      }
      await StoreModel.findByIdAndUpdate(storeId, {
        syncPages: result.pages,
        syncSyncedCount: result.synced,
      }).catch(() => undefined);
    }

    // ── Fees: trailing 45-day Finances window, partial merge ──────────
    let feeNote: string | null = null;
    try {
      const feeSince = new Date(watermark.getTime() - FEE_WINDOW_DAYS * 86_400_000);
      const transactions: EbayTransaction[] = [];
      for await (const page of ebayTransactionPages(
        accessToken,
        marketplaceId,
        `transactionDate:[${iso(feeSince)}..${iso(watermark)}]`,
        { limit: 1000 }
      )) {
        transactions.push(...page.transactions);
      }
      const feesByOrder = aggregateEbayFees(transactions);
      if (feesByOrder.size > 0) {
        // Only merge into orders we already hold — a fee event for an
        // order outside our window must not create a zero-revenue stub.
        const existing = await OrderModel.find({
          teamId: store.teamId,
          storeId: store._id,
          externalId: { $in: [...feesByOrder.keys()] },
        })
          .select("externalId orderDate currency refundAmount")
          .lean();
        for (const doc of existing) {
          const fees = feesByOrder.get(doc.externalId);
          if (!fees) continue;
          await upsertNormalizedOrder({
            teamId,
            storeId,
            externalId: doc.externalId,
            orderDate: doc.orderDate,
            currency: doc.currency,
            transactionFees: fees.transactionFees,
            // Refunds only ever move up from the Finances view; the
            // Fulfillment paymentSummary figure stays authoritative
            // when it is larger.
            ...(fees.refundAmount !== undefined &&
            fees.refundAmount > (doc.refundAmount ?? 0)
              ? { refundAmount: fees.refundAmount }
              : {}),
          });
        }
      }
    } catch (e) {
      // Honest degradation: orders synced; fees preserved as-is and the
      // trailing window retries next run. A 403 usually means the
      // sell.finances scope was not granted for this account.
      feeNote =
        e instanceof EbayApiError && e.status === 403
          ? "eBay fees unavailable: Finances API access denied (403) — orders synced, fees not updated. Reconnect and grant the finances scope."
          : "eBay fees unavailable this run — orders synced, fees not updated; will retry next sync.";
      logger.warn("ebay finances sync degraded (orders still synced)", { storeId }, toLogError(e));
    }

    const totalOrders = await OrderModel.countDocuments({
      teamId: store.teamId,
      storeId: store._id,
    });
    const outcome = planSyncOutcome(tracker, {
      truncated: result.pages >= (options.maxPages ?? DEFAULT_MAX_PAGES),
      note: feeNote,
    });
    result.overLimit = outcome.overLimit;
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: outcome.syncStatus,
      ...(outcome.advanceWatermark ? { lastSyncAt: watermark } : {}),
      ordersCount: totalOrders,
      syncPages: result.pages,
      syncSyncedCount: result.synced,
      syncError: outcome.syncError,
    });

    logger.info("ebay sync complete", {
      storeId: result.storeId,
      synced: result.synced,
      skipped: result.skipped,
      overLimit: result.overLimit,
      pages: result.pages,
      incremental,
      feesDegraded: feeNote !== null,
    });
    return result;
  } catch (err) {
    const message =
      err instanceof EbayApiError
        ? `eBay API error ${err.status}: ${err.message.slice(0, 160)}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("ebay sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
