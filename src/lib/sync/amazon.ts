/**
 * Amazon SP-API order + fee sync.
 *
 * Two passes per run:
 *  1. Orders (Orders API): incremental via LastUpdatedAfter = lastSyncAt
 *     minus a 1-hour overlap (Amazon's LastUpdateDate can lag reality);
 *     first sync backfills 365 days of CreatedAfter (SP-API retains ~2
 *     years of orders; 365d bounds the first run, maxPages bounds it
 *     further). Per order, orderItems are fetched for line items/money —
 *     there is no catalogue sync in Phase 1, products derive from items.
 *  2. Fees (Finances API): referral/FBA/closing fees and refunds do NOT
 *     exist on the order payload. They post as financial events days
 *     later (shipment-based fees typically at shipment/settlement,
 *     refunds when processed), so every run re-reads a trailing 45-day
 *     PostedAfter window — matching the 45-day profit rollup window —
 *     and partial-upserts absolute transactionFees/refundAmount computed
 *     from that window. Honest limits: an event older than 45 days is
 *     never re-counted, so a refund landing >45 days after its shipment
 *     fee produces fee credits without the original fee (clamped at 0)
 *     and split refunds >45 days apart understate refundAmount. Fees for
 *     a just-placed order are simply absent until Amazon posts them —
 *     profit for recent orders is provisional until then.
 *
 * Money contract (see profit-engine.ts / order-upsert.ts): grossRevenue
 * tax-exclusive incl. shipping charged, net of discounts; discounts and
 * shippingRevenue are memos; taxes pass-through; marketplace fees land in
 * transactionFees. The order pass leaves transactionFees/refundAmount
 * undefined so a re-sync never wipes fees the finances pass already set.
 *
 * Watermark: lastSyncAt advances to the sync START time (not completion)
 * only when the orders pass was not truncated by maxPages — advancing
 * past unfetched pages would silently drop orders. A truncated run
 * re-reads the same window next time (upserts are idempotent).
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { logger, toLogError } from "@/lib/logger";
import {
  AmazonClient,
  fetchAllPages,
  getValidAmazonToken,
  isAmazonRegion,
  listAmazonFinancialEventsPage,
  listAmazonOrderItemsPage,
  listAmazonOrdersPage,
  sanitizeAmazonError,
  type AmazonFinancialEvents,
  type AmazonMoney,
  type AmazonOrder,
  type AmazonOrderItem,
} from "@/lib/amazon";
import {
  upsertNormalizedOrder,
  type NormalizedOrderInput,
} from "@/lib/sync/order-upsert";
import { mapOrderStatus, type OrderStatus, type StatusMap, type SyncOptions, type SyncResult } from "@/lib/sync/types";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  pausedStoreResult,
  planSyncOutcome,
  resolveOrderCapTracker,
} from "@/lib/sync/plan-guard";

const DEFAULT_MAX_PAGES = 40; // 40 × 100 = 4,000 orders (or fee events) per run
const BACKFILL_DAYS = 365;
const FEE_WINDOW_DAYS = 45;
const INCREMENTAL_OVERLAP_MS = 60 * 60 * 1000; // re-read 1h before watermark

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** SP-API Money Amount is a decimal string in major units. */
export function moneyAmount(money: AmazonMoney | undefined): number {
  const n = Number.parseFloat(money?.Amount ?? "");
  return Number.isFinite(n) ? n : 0;
}

// ─── Status mapping ──────────────────────────────────────────────────────────

export const AMAZON_STATUS_MAP: StatusMap = {
  Pending: "pending",
  PendingAvailability: "pending",
  Unshipped: "fulfilled",
  PartiallyShipped: "fulfilled",
  Shipped: "fulfilled",
  InvoiceUnconfirmed: "fulfilled",
  Canceled: "cancelled",
  Unfulfillable: "cancelled",
};

export function mapAmazonStatus(raw: string | null | undefined): OrderStatus {
  return mapOrderStatus(AMAZON_STATUS_MAP, raw, "pending");
}

// ─── Order mapping (pure) ────────────────────────────────────────────────────

export interface AmazonMapContext {
  teamId: string;
  storeId: string;
  storeCurrency: string;
  /**
   * Merchant COGS by lookup key (SellerSKU, ASIN, or variant id). Unknown
   * items honestly report 0 — the COGS editor/backfill can fill them, and
   * order-upsert treats incoming totalCogs 0 as "preserve merchant value".
   */
  cogsByKey?: Map<string, number>;
}

export function mapAmazonOrder(
  order: AmazonOrder,
  items: AmazonOrderItem[],
  ctx: AmazonMapContext
): NormalizedOrderInput {
  const sum = (pick: (item: AmazonOrderItem) => AmazonMoney | undefined) =>
    round2(items.reduce((total, item) => total + moneyAmount(pick(item)), 0));

  const itemPriceTotal = sum((i) => i.ItemPrice);
  const shippingPriceTotal = sum((i) => i.ShippingPrice);
  const taxes = round2(sum((i) => i.ItemTax) + sum((i) => i.ShippingTax));
  const discounts = round2(
    sum((i) => i.PromotionDiscount) + sum((i) => i.ShippingDiscount)
  );
  const shippingRevenue = Math.max(
    0,
    round2(shippingPriceTotal - sum((i) => i.ShippingDiscount))
  );

  // OrderTotal (tax-inclusive) is absent while Pending; then compute from
  // items: ItemPrice + ShippingPrice − discounts, already tax-exclusive.
  const orderTotal = moneyAmount(order.OrderTotal);
  const grossRevenue =
    order.OrderTotal && orderTotal !== 0
      ? round2(orderTotal - taxes)
      : round2(itemPriceTotal + shippingPriceTotal - discounts);

  const currency =
    order.OrderTotal?.CurrencyCode ??
    items.find((i) => i.ItemPrice?.CurrencyCode)?.ItemPrice?.CurrencyCode ??
    ctx.storeCurrency;

  const lineItems = items.map((item) => {
    const quantity = Math.max(1, item.QuantityOrdered ?? 1);
    const lineTotal = round2(
      moneyAmount(item.ItemPrice) - moneyAmount(item.PromotionDiscount)
    );
    const cogs =
      (item.SellerSKU ? ctx.cogsByKey?.get(item.SellerSKU) : undefined) ??
      (item.ASIN ? ctx.cogsByKey?.get(item.ASIN) : undefined) ??
      0;
    return {
      productId: item.ASIN,
      sku: item.SellerSKU,
      name: item.Title ?? item.SellerSKU ?? item.ASIN ?? "Amazon item",
      quantity,
      price: round2(moneyAmount(item.ItemPrice) / quantity),
      cogs,
      totalRevenue: lineTotal,
      totalCogs: round2(cogs * quantity),
    };
  });
  const totalCogs = round2(lineItems.reduce((t, li) => t + li.totalCogs, 0));

  const orderDate = new Date(order.PurchaseDate ?? order.LastUpdateDate ?? Date.now());

  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: order.AmazonOrderId,
    orderNumber: order.AmazonOrderId,
    orderDate: Number.isNaN(orderDate.getTime()) ? new Date() : orderDate,
    currency,
    status: mapAmazonStatus(order.OrderStatus),
    grossRevenue,
    discounts,
    shippingRevenue,
    taxes,
    totalCogs,
    // transactionFees / refundAmount intentionally omitted: they arrive
    // via the Finances pass, and undefined preserves stored values.
    lineItems,
    fulfillmentStatus: order.OrderStatus,
    source: order.SalesChannel ?? "Amazon",
    importedFrom: "api",
  };
}

// ─── Financial events parsing (pure) ─────────────────────────────────────────

export interface AmazonOrderFees {
  /** Absolute fees for the window; undefined = no fee components seen. */
  transactionFees?: number;
  /** Absolute refunds for the window; undefined = no refund events seen. */
  refundAmount?: number;
  currency?: string;
  firstPostedDate?: Date;
}

interface FeeAccumulator {
  /** Signed sum of fee components (shipment fees negative, credits positive). */
  feeSum: number;
  sawFees: boolean;
  /** Positive amount returned to the buyer (principal + shipping). */
  refundSum: number;
  sawRefund: boolean;
  currency?: string;
  firstPostedDate?: Date;
}

/**
 * Reduce Shipment/Refund financial events to per-order fees + refunds.
 *
 * Counted as fees: every ItemFeeList / ShipmentFeeList component
 * (Commission/referral, FBAPerUnitFulfillmentFee, ClosingFee,
 * ShippingChargeback, …) net of refund fee adjustments. Charge components
 * are NOT fees: Principal/ShippingCharge are revenue already in
 * grossRevenue, Tax/ShippingTax are pass-through, promotions already net
 * into grossRevenue via discounts. Refund principal + shipping-charge
 * adjustments (negative = returned to buyer) become refundAmount; tax
 * adjustments are excluded because grossRevenue is tax-exclusive.
 */
export function parseAmazonFinancialEvents(
  events: AmazonFinancialEvents
): Map<string, AmazonOrderFees> {
  const byOrder = new Map<string, FeeAccumulator>();
  const acc = (orderId: string, postedDate?: string): FeeAccumulator => {
    let entry = byOrder.get(orderId);
    if (!entry) {
      entry = { feeSum: 0, sawFees: false, refundSum: 0, sawRefund: false };
      byOrder.set(orderId, entry);
    }
    if (postedDate) {
      const d = new Date(postedDate);
      if (!Number.isNaN(d.getTime()) && (!entry.firstPostedDate || d < entry.firstPostedDate)) {
        entry.firstPostedDate = d;
      }
    }
    return entry;
  };

  for (const event of events.ShipmentEventList ?? []) {
    if (!event.AmazonOrderId) continue;
    const entry = acc(event.AmazonOrderId, event.PostedDate);
    for (const fee of event.ShipmentFeeList ?? []) {
      entry.feeSum += moneyAmount(fee.FeeAmount);
      entry.sawFees = true;
      entry.currency ??= fee.FeeAmount?.CurrencyCode;
    }
    for (const item of event.ShipmentItemList ?? []) {
      for (const fee of item.ItemFeeList ?? []) {
        entry.feeSum += moneyAmount(fee.FeeAmount);
        entry.sawFees = true;
        entry.currency ??= fee.FeeAmount?.CurrencyCode;
      }
    }
  }

  for (const event of events.RefundEventList ?? []) {
    if (!event.AmazonOrderId) continue;
    const entry = acc(event.AmazonOrderId, event.PostedDate);
    entry.sawRefund = true;
    for (const fee of event.ShipmentFeeAdjustmentList ?? []) {
      entry.feeSum += moneyAmount(fee.FeeAmount);
      entry.sawFees = true;
      entry.currency ??= fee.FeeAmount?.CurrencyCode;
    }
    for (const item of event.ShipmentItemAdjustmentList ?? []) {
      for (const fee of item.ItemFeeAdjustmentList ?? []) {
        entry.feeSum += moneyAmount(fee.FeeAmount);
        entry.sawFees = true;
        entry.currency ??= fee.FeeAmount?.CurrencyCode;
      }
      for (const charge of item.ItemChargeAdjustmentList ?? []) {
        if (charge.ChargeType === "Principal" || charge.ChargeType === "ShippingCharge") {
          entry.refundSum += -moneyAmount(charge.ChargeAmount);
          entry.currency ??= charge.ChargeAmount?.CurrencyCode;
        }
      }
    }
  }

  const out = new Map<string, AmazonOrderFees>();
  for (const [orderId, entry] of byOrder) {
    out.set(orderId, {
      // Fee credits without the original fee (window edge) clamp at 0 —
      // a negative fee would inflate profit.
      transactionFees: entry.sawFees ? Math.max(0, round2(-entry.feeSum)) : undefined,
      refundAmount: entry.sawRefund ? Math.max(0, round2(entry.refundSum)) : undefined,
      currency: entry.currency,
      firstPostedDate: entry.firstPostedDate,
    });
  }
  return out;
}

// ─── COGS lookup ─────────────────────────────────────────────────────────────

async function loadCogsByKey(
  storeId: mongoose.Types.ObjectId,
  teamId: mongoose.Types.ObjectId
): Promise<Map<string, number>> {
  const cogsByKey = new Map<string, number>();
  try {
    const products = await ProductModel.find({ storeId, teamId })
      .select("externalId sku defaultCogs variantCogs")
      .lean();
    // Lowest precedence first so variant-level COGS wins: product default
    // by ASIN (externalId), then by SKU, then per-variant entries (whose
    // variantId may hold a SKU or ASIN for Amazon products).
    for (const prod of products) {
      if (prod.externalId && prod.defaultCogs > 0) cogsByKey.set(prod.externalId, prod.defaultCogs);
    }
    for (const prod of products) {
      if (prod.sku && prod.defaultCogs > 0) cogsByKey.set(prod.sku, prod.defaultCogs);
    }
    for (const prod of products) {
      for (const variant of prod.variantCogs ?? []) {
        if (variant.variantId && variant.cogs > 0) cogsByKey.set(variant.variantId, variant.cogs);
      }
    }
  } catch (e) {
    logger.warn("amazon cogs map from DB failed (continuing with 0 COGS)", {}, toLogError(e));
  }
  return cogsByKey;
}

// ─── Main sync ───────────────────────────────────────────────────────────────

export async function syncAmazonStore(
  storeId: string,
  teamId: string,
  options: SyncOptions = {}
): Promise<SyncResult> {
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(storeId) || !mongoose.Types.ObjectId.isValid(teamId)) {
    throw new Error("Invalid storeId or teamId");
  }

  const store = await StoreModel.findOne({
    _id: storeId,
    teamId,
    platform: "amazon",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "amazon")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }
  if (!isAmazonRegion(store.region) || !store.marketplaceId) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "Amazon store is missing its region/marketplace — reconnect the store.",
    });
    throw new Error("Amazon store missing region/marketplace");
  }
  const region = store.region;
  const marketplaceId = store.marketplaceId;

  const syncStart = new Date();
  const since = options.since ?? store.lastSyncAt ?? undefined;
  const incremental = !!since;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;

  await StoreModel.findByIdAndUpdate(storeId, {
    syncStatus: "syncing",
    syncError: null,
    syncStartedAt: syncStart,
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
    const accessToken = await getValidAmazonToken(store);
    const client = new AmazonClient(region, accessToken);
    const cogsByKey = await loadCogsByKey(store._id, store.teamId);

    const tracker = await resolveOrderCapTracker(teamId, options);

    // ── Pass 1: orders ──────────────────────────────────────────────────
    const windowParams = incremental
      ? {
          lastUpdatedAfter: new Date(
            (since as Date).getTime() - INCREMENTAL_OVERLAP_MS
          ).toISOString(),
        }
      : {
          createdAfter: new Date(
            syncStart.getTime() - BACKFILL_DAYS * 24 * 60 * 60 * 1000
          ).toISOString(),
        };

    const ordersRun = await fetchAllPages<AmazonOrder>(
      async (nextToken) => {
        const page = await listAmazonOrdersPage(client, {
          marketplaceId,
          ...windowParams,
          nextToken,
        });
        return {
          items: page.payload?.Orders ?? [],
          nextToken: page.payload?.NextToken,
        };
      },
      maxPages,
      async (page, orders) => {
        result.pages = page;
        for (const order of orders) {
          try {
            // Admit before the per-order items fetch: identity, date
            // and status are exact from the list payload (same fields
            // mapAmazonOrder uses). Updates/cancelled always import.
            const admitDate = new Date(
              order.PurchaseDate ?? order.LastUpdateDate ?? Date.now()
            );
            const admitted = await admitOrder(tracker, {
              teamId,
              storeId,
              externalId: order.AmazonOrderId,
              orderDate: Number.isNaN(admitDate.getTime()) ? new Date() : admitDate,
              status: mapAmazonStatus(order.OrderStatus),
            });
            if (!admitted) continue;
            const itemsRun = await fetchAllPages<AmazonOrderItem>(
              async (nextToken) => {
                const itemsPage = await listAmazonOrderItemsPage(
                  client,
                  order.AmazonOrderId,
                  nextToken
                );
                return {
                  items: itemsPage.payload?.OrderItems ?? [],
                  nextToken: itemsPage.payload?.NextToken,
                };
              },
              5
            );
            await upsertNormalizedOrder(
              mapAmazonOrder(order, itemsRun.items, {
                teamId,
                storeId: store._id.toString(),
                storeCurrency: store.currency ?? "USD",
                cogsByKey,
              })
            );
            result.synced++;
          } catch (e) {
            // Per-order isolation: one bad order never sinks the run.
            result.skipped++;
            logger.warn(
              "amazon order upsert failed",
              { orderId: order.AmazonOrderId },
              toLogError(e)
            );
          }
        }
        await StoreModel.findByIdAndUpdate(storeId, {
          syncPages: result.pages,
          syncSyncedCount: result.synced,
        }).catch(() => undefined);
      }
    );

    // ── Pass 2: fees + refunds (trailing 45 days) ───────────────────────
    // PostedBefore must be ≥2 minutes before request time per SP-API;
    // events in the last 2 minutes land in the next run's window.
    const postedAfter = new Date(
      syncStart.getTime() - FEE_WINDOW_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();
    const postedBefore = new Date(syncStart.getTime() - 2 * 60 * 1000).toISOString();
    const mergedEvents: Required<Pick<AmazonFinancialEvents, "ShipmentEventList" | "RefundEventList">> = {
      ShipmentEventList: [],
      RefundEventList: [],
    };
    const feesRun = await fetchAllPages<AmazonFinancialEvents>(
      async (nextToken) => {
        const page = await listAmazonFinancialEventsPage(client, {
          postedAfter,
          postedBefore,
          nextToken,
        });
        const events = page.payload?.FinancialEvents ?? {};
        return { items: [events], nextToken: page.payload?.NextToken };
      },
      maxPages
    );
    for (const events of feesRun.items) {
      mergedEvents.ShipmentEventList.push(...(events.ShipmentEventList ?? []));
      mergedEvents.RefundEventList.push(...(events.RefundEventList ?? []));
    }

    let feeOrdersUpdated = 0;
    if (feesRun.truncated) {
      // Absolute fees computed from a partial window would overwrite
      // correct stored fees with understated ones — skip, don't guess.
      logger.warn("amazon fee window truncated by maxPages; fee pass skipped", {
        storeId: result.storeId,
        pages: feesRun.pages,
      });
    } else {
      const feesByOrder = parseAmazonFinancialEvents(mergedEvents);
      for (const [amazonOrderId, fees] of feesByOrder) {
        if (fees.transactionFees === undefined && fees.refundAmount === undefined) continue;
        try {
          // Only merge into orders we actually imported — a fee stub with
          // zero revenue would pollute profit. Identity (orderDate,
          // currency) comes from the stored order so the partial upsert
          // cannot move it.
          const existing = await OrderModel.findOne({
            teamId: store.teamId,
            storeId: store._id,
            externalId: amazonOrderId,
          })
            .select("orderDate currency")
            .lean();
          if (!existing) continue;
          await upsertNormalizedOrder({
            teamId,
            storeId: store._id.toString(),
            externalId: amazonOrderId,
            orderDate: existing.orderDate,
            currency: existing.currency,
            transactionFees: fees.transactionFees,
            refundAmount: fees.refundAmount,
          });
          feeOrdersUpdated++;
        } catch (e) {
          result.skipped++;
          logger.warn("amazon fee upsert failed", { orderId: amazonOrderId }, toLogError(e));
        }
      }
    }

    const totalOrders = await OrderModel.countDocuments({
      teamId: store.teamId,
      storeId: store._id,
    });
    const outcome = planSyncOutcome(tracker, {
      truncated: ordersRun.truncated,
      note: ordersRun.truncated
        ? `Amazon backfill truncated at ${maxPages} pages — older orders not yet imported; next sync continues the same window.`
        : null,
    });
    result.overLimit = outcome.overLimit;
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: outcome.syncStatus,
      // Watermark = sync start; never advance past a truncated or
      // cap-skipped orders pass or orders would be skipped forever.
      ...(outcome.advanceWatermark ? { lastSyncAt: syncStart } : {}),
      ordersCount: totalOrders,
      syncPages: result.pages,
      syncSyncedCount: result.synced,
      syncError: outcome.syncError,
    });

    logger.info("amazon sync complete", {
      storeId: result.storeId,
      synced: result.synced,
      skipped: result.skipped,
      overLimit: result.overLimit,
      pages: result.pages,
      incremental,
      truncated: ordersRun.truncated,
      feeOrdersUpdated,
      feePages: feesRun.pages,
    });
    return result;
  } catch (err) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: sanitizeAmazonError(err),
    });
    logger.error("amazon sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
