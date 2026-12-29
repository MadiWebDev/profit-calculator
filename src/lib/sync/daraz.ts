/**
 * Daraz / Lazada order sync — server-side library (no HTTP hop).
 *
 * Polling sync (push notifications exist on the platform but are not
 * wired; cron dispatch + manual sync + the OAuth callback's initial
 * backfill drive this, mirroring the Etsy pattern):
 *  - Incremental: Store.lastSyncAt → update_after on /orders/get.
 *    First run backfills created_after = 365 days ago, bounded by
 *    maxPages (default 40 × 100 = 4,000 orders). /orders/get requires
 *    created_after or update_after; dates are ISO 8601 with offset.
 *  - Watermark = sync start time. lastSyncAt advances ONLY when the
 *    order scan completed; a truncated (page-bounded) scan leaves it
 *    untouched so the next run re-scans instead of skipping orders.
 *  - Line amounts come from /order/items/get per order (one row per
 *    unit). An items failure for one order falls back to order-level
 *    totals for that order (logged), never invented line data.
 *  - Idempotent upserts via upsertNormalizedOrder (partial-merge:
 *    undefined preserves; merchant costs 0-preserve).
 *  - Plan caps: enforced in-module via plan-guard (effective plan
 *    limit unless { orderCap } overrides); over-cap new orders are
 *    counted in result.overLimit, never deleted, and hold the watermark.
 *
 * Money contract (src/lib/profit-engine.ts): grossRevenue is
 * tax-exclusive, net of discounts, shipping charged included →
 * Σ item paid_price (item_price − voucher) + order shipping_fee
 * − Σ item tax_amount. discounts memo = seller-funded voucher +
 * seller shipping discount (platform-funded discounts are not the
 * seller's cost and stay out); shippingRevenue memo = shipping_fee;
 * taxes pass through. Without items: price − voucher_seller +
 * shipping_fee (order price is the item total; documented fallback).
 *
 * Fees — honest limits: order payloads carry NO platform fees.
 * Commission / payment / shipping-charged fees live in
 * /finance/transaction/details/get as signed rows (debits negative)
 * keyed by order_no. We sum ONLY recognised fee rows (by fee_type id
 * or fee name) into transactionFees = −Σ amount, so fee reversals
 * (credits) net against the original charge. Item-price credits,
 * customer-paid shipping credits and payouts are excluded — they are
 * revenue/settlement, not fees. The finance window is ≤180 days per
 * call (platform limit), chunked back to the backfill start; on
 * incremental runs it covers the last 180 days so late-posted fees
 * (posted at delivery) are caught. Fees are applied ONLY when the
 * finance scan completed untruncated — a partial window sum would
 * understate fees if it overwrote a fuller stored value. When no fee
 * row is known for an order, transactionFees stays undefined so a
 * previously recorded fee is preserved (first insert defaults 0).
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { logger, toLogError } from "@/lib/logger";
import {
  DarazApiError,
  darazApiCall,
  darazMoney,
  darazStoreRegion,
  getValidDarazToken,
  paginateDaraz,
  DARAZ_REGIONS,
  type DarazFinanceRow,
  type DarazOrder,
  type DarazOrderItem,
  type DarazRegion,
} from "@/lib/daraz";
import { upsertNormalizedOrder, type NormalizedOrderInput } from "@/lib/sync/order-upsert";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  pausedStoreResult,
  planSyncOutcome,
  resolveOrderCapTracker,
} from "@/lib/sync/plan-guard";
import type { OrderStatus, SyncOptions, SyncResult } from "@/lib/sync/types";

export type { SyncOptions, SyncResult } from "@/lib/sync/types";

const DEFAULT_MAX_PAGES = 40; // 40 × 100 = 4,000 orders per run max
const PAGE_SIZE = 100; // /orders/get limit ceiling
const FINANCE_PAGE_SIZE = 500; // finance limit ceiling
const BACKFILL_DAYS = 365;
/** Finance look-back on incremental runs (platform window ceiling). */
const FEE_LOOKBACK_DAYS = 180;

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/** ISO 8601 with offset, as /orders/get requires (YYYY-MM-DDTHH:mm:ss±HH:MM). */
export function darazIsoDate(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

/** YYYY-MM-DD for finance start_time/end_time. */
export function darazFinanceDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// ─── Status mapping ─────────────────────────────────────────────────────────

/**
 * Daraz/Lazada order-item statuses → canonical status.
 *  - canceled → cancelled; returned → refunded
 *  - unpaid / pending → pending (not yet a completed sale)
 *  - everything in fulfilment (packed, ready_to_ship, shipped,
 *    delivered, topack/toship/shipping…) → fulfilled; the raw status
 *    is carried in fulfillmentStatus.
 * Order-level: `statuses` may mix item statuses — cancelled only
 * when every item is canceled, refunded only when every non-canceled
 * item is returned.
 */
export const DARAZ_STATUS_MAP: Readonly<Record<string, OrderStatus>> = {
  unpaid: "pending",
  pending: "pending",
  canceled: "cancelled",
  cancelled: "cancelled",
  returned: "refunded",
  refunded: "refunded",
  packed: "fulfilled",
  topack: "fulfilled",
  ready_to_ship: "fulfilled",
  toship: "fulfilled",
  shipped: "fulfilled",
  shipping: "fulfilled",
  delivered: "fulfilled",
  failed: "pending",
  failed_delivery: "pending",
  lost: "pending",
  lost_by_3pl: "pending",
  damaged_by_3pl: "pending",
  shipped_back: "pending",
  shipped_back_success: "refunded",
  shipped_back_failed: "pending",
  package_scrapped: "cancelled",
};

export function mapDarazStatus(statuses: string[]): OrderStatus {
  const mapped = statuses
    .map((s) => DARAZ_STATUS_MAP[s.trim().toLowerCase()])
    .filter((s): s is OrderStatus => !!s);
  if (mapped.length === 0) return "fulfilled";
  if (mapped.every((s) => s === "cancelled")) return "cancelled";
  const live = mapped.filter((s) => s !== "cancelled");
  if (live.length > 0 && live.every((s) => s === "refunded")) return "refunded";
  if (live.every((s) => s === "pending")) return "pending";
  return "fulfilled";
}

// ─── Finance fee parsing ────────────────────────────────────────────────────

/**
 * fee_type ids that are per-order platform fees (Lazada transaction
 * type table): 16 commission, 3 payment fee, 7 shipping fee charged
 * by Lazada, 28 automatic shipping fee, 67 adjustments shipping fee
 * (credit), 15 reversal commission, 143 reversal shipping fee,
 * 127 pickup fee. Revenue credits (13 item price, 8 shipping paid by
 * customer) and settlement rows are deliberately absent.
 */
export const DARAZ_FEE_TYPE_IDS: ReadonlySet<string> = new Set([
  "16",
  "3",
  "7",
  "28",
  "67",
  "15",
  "143",
  "127",
]);

const FEE_NAME_PATTERNS: readonly RegExp[] = [
  /commission/i,
  /payment fee/i,
  /shipping fee \(charged/i,
  /automatic shipping/i,
  /adjustments? shipping/i,
  /reversal (commission|shipping)/i,
  /pickup fee/i,
  /selling fee/i,
];

const NON_FEE_PATTERNS: readonly RegExp[] = [
  /item price/i,
  /paid by customer/i,
  /payout/i,
  /deposit/i,
  /subsidy/i,
  /voucher/i,
];

export function isDarazFeeRow(row: DarazFinanceRow): boolean {
  if (row.fee_type !== undefined && DARAZ_FEE_TYPE_IDS.has(String(row.fee_type))) {
    return true;
  }
  const haystack = `${row.transaction_type ?? ""} ${row.fee_name ?? ""}`;
  if (NON_FEE_PATTERNS.some((p) => p.test(haystack))) return false;
  return FEE_NAME_PATTERNS.some((p) => p.test(haystack));
}

export interface FinanceFeeResult {
  /** orderId → total fees (major units, positive; reversals netted). */
  feesByOrder: Map<string, number>;
  /** Fee rows with no order reference (not allocated). */
  unlinkedFeeRows: number;
}

/**
 * Parse finance transaction rows into per-order fees. Amounts are
 * signed major units (fee debits negative, reversal credits
 * positive) → transactionFees = −Σ amount, floored at 0. Rows
 * without an order_no are counted, never allocated or estimated.
 */
export function parseFinanceFees(rows: DarazFinanceRow[]): FinanceFeeResult {
  const signedByOrder = new Map<string, number>();
  let unlinkedFeeRows = 0;

  for (const row of rows) {
    if (!isDarazFeeRow(row)) continue;
    const amount =
      typeof row.amount === "number"
        ? row.amount
        : Number.parseFloat(row.amount ?? "");
    if (!Number.isFinite(amount) || amount === 0) continue;
    const orderId =
      row.order_no !== undefined && String(row.order_no).trim() !== ""
        ? String(row.order_no).trim()
        : null;
    if (!orderId) {
      unlinkedFeeRows++;
      continue;
    }
    signedByOrder.set(orderId, round2((signedByOrder.get(orderId) ?? 0) + amount));
  }

  const feesByOrder = new Map<string, number>();
  for (const [orderId, signed] of signedByOrder) {
    feesByOrder.set(orderId, Math.max(0, round2(-signed)));
  }
  return { feesByOrder, unlinkedFeeRows };
}

// ─── Order → normalized order ───────────────────────────────────────────────

export interface MapDarazOrderContext {
  teamId: string;
  storeId: string;
  storeCurrency: string;
  /** Finance fees for this order; undefined = unknown (preserve). */
  transactionFees?: number;
  /** COGS per unit by seller SKU (merchant-entered). */
  cogsBySku?: Map<string, number>;
}

export function mapDarazOrder(
  order: DarazOrder,
  items: DarazOrderItem[] | null,
  ctx: MapDarazOrderContext
): NormalizedOrderInput {
  const orderId = String(order.order_id ?? order.order_number ?? "");
  const shippingFee = darazMoney(order.shipping_fee);
  const discounts = round2(
    darazMoney(order.voucher_seller) +
      darazMoney(order.shipping_fee_discount_seller)
  );

  let grossRevenue: number;
  let taxes = 0;
  let refundAmount = 0;
  const lineItems: NormalizedOrderInput["lineItems"] = [];

  if (items && items.length > 0) {
    let paidTotal = 0;
    for (const item of items) {
      const paid = darazMoney(item.paid_price);
      const itemPrice = darazMoney(item.item_price);
      paidTotal = round2(paidTotal + paid);
      taxes = round2(taxes + darazMoney(item.tax_amount));
      const status = item.status?.trim().toLowerCase();
      if (status === "returned" || status === "refunded") {
        refundAmount = round2(refundAmount + paid);
      }
      const sku = item.seller_sku ?? item.sku ?? item.shop_sku ?? undefined;
      // COGS: merchant-entered by seller SKU; else 0 (0-preserves any
      // merchant-entered totalCogs on re-sync).
      const cogs = (sku ? ctx.cogsBySku?.get(sku) : undefined) ?? 0;
      lineItems.push({
        productId: item.order_item_id ? String(item.order_item_id) : undefined,
        sku,
        name: item.name ?? "Daraz item",
        quantity: 1, // Daraz returns one row per unit
        price: itemPrice,
        cogs,
        totalRevenue: paid,
        totalCogs: cogs,
      });
    }
    grossRevenue = round2(paidTotal + shippingFee - taxes);
  } else {
    // Order-level fallback: price is the item total, voucher_seller
    // is the seller-funded discount already owed by the seller.
    grossRevenue = round2(
      darazMoney(order.price) - darazMoney(order.voucher_seller) + shippingFee
    );
  }

  const itemStatuses = (items ?? [])
    .map((i) => i.status ?? "")
    .filter(Boolean);
  const statuses =
    itemStatuses.length > 0 ? itemStatuses : (order.statuses ?? []);
  const status = mapDarazStatus(statuses);
  if (status === "refunded" && refundAmount === 0) {
    refundAmount = Math.max(0, grossRevenue);
  }

  const totalCogs = round2(
    (lineItems ?? []).reduce((sum, li) => sum + li.totalCogs, 0)
  );
  const shipping = order.address_shipping;
  const billing = order.address_billing;
  const customerName =
    [order.customer_first_name, order.customer_last_name]
      .filter(Boolean)
      .join(" ") ||
    [shipping?.first_name, shipping?.last_name].filter(Boolean).join(" ") ||
    undefined;
  const tracking = (items ?? []).find((i) => i.tracking_code);

  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: orderId,
    orderNumber: order.order_number ? String(order.order_number) : orderId,
    orderDate: order.created_at ? new Date(order.created_at) : new Date(),
    currency:
      items?.find((i) => i.currency)?.currency?.toUpperCase() ||
      ctx.storeCurrency,
    status,
    grossRevenue,
    discounts,
    shippingRevenue: shippingFee,
    totalCogs,
    // Undefined when no finance fee is known — preserves any
    // previously recorded fee instead of wiping it to 0.
    transactionFees: ctx.transactionFees,
    taxes,
    refundAmount,
    lineItems: lineItems.length > 0 ? lineItems : undefined,
    customerName,
    customerPhone: shipping?.phone ?? undefined,
    shippingCity: shipping?.city ?? undefined,
    shippingPostalCode: shipping?.post_code ?? undefined,
    shippingCountry: shipping?.country ?? undefined,
    billingCity: billing?.city ?? undefined,
    billingPostalCode: billing?.post_code ?? undefined,
    paymentMethod: order.payment_method ?? undefined,
    fulfillmentStatus: statuses[0]?.toLowerCase() ?? undefined,
    trackingNumber: tracking?.tracking_code ?? undefined,
    trackingCompany: tracking?.shipment_provider ?? undefined,
    source: "daraz",
    importedFrom: "api",
  };
}

// ─── Main sync ──────────────────────────────────────────────────────────────

interface DarazOrdersPage {
  count?: string | number;
  countTotal?: string | number;
  orders?: DarazOrder[];
}

async function fetchFinanceFees(
  region: DarazRegion,
  accessToken: string,
  windowStart: Date,
  windowEnd: Date,
  maxPages: number
): Promise<{ feesByOrder: Map<string, number>; complete: boolean }> {
  const rows: DarazFinanceRow[] = [];
  let complete = true;
  // Platform caps each finance window at 180 days — chunk backwards.
  let chunkEnd = windowEnd;
  while (chunkEnd.getTime() > windowStart.getTime()) {
    const chunkStart = new Date(
      Math.max(
        windowStart.getTime(),
        chunkEnd.getTime() - FEE_LOOKBACK_DAYS * 86_400_000
      )
    );
    const page = await paginateDaraz<DarazFinanceRow>(
      async (limit, offset) => {
        const data = await darazApiCall<DarazFinanceRow[]>(
          region,
          "/finance/transaction/details/get",
          {
            start_time: darazFinanceDate(chunkStart),
            end_time: darazFinanceDate(chunkEnd),
            limit: String(limit),
            offset: String(offset),
          },
          { accessToken }
        );
        return Array.isArray(data) ? data : [];
      },
      { pageSize: FINANCE_PAGE_SIZE, maxPages }
    );
    rows.push(...page.items);
    if (page.truncated) complete = false;
    chunkEnd = new Date(chunkStart.getTime() - 86_400_000);
  }
  const parsed = parseFinanceFees(rows);
  if (parsed.unlinkedFeeRows > 0) {
    logger.warn("daraz finance fee rows without order reference not allocated", {
      unlinkedFeeRows: parsed.unlinkedFeeRows,
    });
  }
  return { feesByOrder: parsed.feesByOrder, complete };
}

export async function syncDarazStore(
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
    platform: "daraz",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "daraz")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }
  const region = darazStoreRegion(store);
  if (!region) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "Daraz region missing — reconnect the store.",
    });
    throw new Error("Daraz region missing");
  }

  const watermark = new Date();
  const since = options.since ?? store.lastSyncAt ?? undefined;
  const incremental = !!since;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;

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
    const accessToken = await getValidDarazToken(store, region);

    // ── Finance fees (best-effort: a finance failure must not block
    //    order import; fees simply stay unknown this run) ──────────
    let feesByOrder = new Map<string, number>();
    let feesComplete = false;
    try {
      const feeWindowStart = incremental
        ? new Date(watermark.getTime() - FEE_LOOKBACK_DAYS * 86_400_000)
        : new Date(watermark.getTime() - BACKFILL_DAYS * 86_400_000);
      const finance = await fetchFinanceFees(
        region,
        accessToken,
        feeWindowStart,
        watermark,
        maxPages
      );
      feesByOrder = finance.feesByOrder;
      feesComplete = finance.complete;
      if (!feesComplete) {
        logger.warn(
          "daraz finance scan truncated; fees not applied this run",
          { storeId: result.storeId }
        );
        feesByOrder = new Map();
      }
    } catch (e) {
      logger.warn(
        "daraz finance fetch failed; syncing orders without fees this run",
        { storeId: result.storeId },
        toLogError(e)
      );
    }

    // ── COGS map from merchant-entered products ────────────────────
    const cogsBySku = new Map<string, number>();
    try {
      const products = await ProductModel.find({
        storeId: store._id,
        teamId: store.teamId,
      })
        .select("sku defaultCogs")
        .lean();
      for (const prod of products) {
        if (prod.sku && prod.defaultCogs) cogsBySku.set(prod.sku, prod.defaultCogs);
      }
    } catch (e) {
      logger.warn("daraz cogs map from DB failed (continuing with 0 COGS)", {}, toLogError(e));
    }

    const tracker = await resolveOrderCapTracker(teamId, options);

    // ── Orders ─────────────────────────────────────────────────────
    const seenOrderIds = new Set<string>();
    let truncated = false;
    let offset = 0;
    while (result.pages < maxPages) {
      const params: Record<string, string> = {
        limit: String(PAGE_SIZE),
        offset: String(offset),
        sort_by: "updated_at",
        sort_direction: "ASC",
      };
      if (since) {
        params.update_after = darazIsoDate(since);
      } else {
        params.created_after = darazIsoDate(
          new Date(watermark.getTime() - BACKFILL_DAYS * 86_400_000)
        );
      }
      const page = await darazApiCall<DarazOrdersPage>(
        region,
        "/orders/get",
        params,
        { accessToken }
      );
      result.pages++;
      const orders = page?.orders ?? [];

      for (const order of orders) {
        const orderId = String(order.order_id ?? order.order_number ?? "");
        if (!orderId) {
          result.skipped++;
          continue;
        }
        seenOrderIds.add(orderId);
        try {
          let items: DarazOrderItem[] | null = null;
          try {
            const data = await darazApiCall<DarazOrderItem[]>(
              region,
              "/order/items/get",
              { order_id: orderId },
              { accessToken }
            );
            items = Array.isArray(data) ? data : null;
          } catch (e) {
            logger.warn(
              "daraz order items fetch failed; using order-level totals",
              { orderId },
              toLogError(e)
            );
          }
          const mapped = mapDarazOrder(order, items, {
            teamId,
            storeId,
            storeCurrency: store.currency ?? DARAZ_REGIONS[region].currency,
            transactionFees: feesComplete
              ? feesByOrder.get(orderId)
              : undefined,
            cogsBySku,
          });
          if (!(await admitOrder(tracker, mapped))) continue;
          await upsertNormalizedOrder(mapped);
          result.synced++;
        } catch (e) {
          result.skipped++;
          logger.warn("daraz order upsert failed", { orderId }, toLogError(e));
        }
      }

      await StoreModel.findByIdAndUpdate(storeId, {
        syncPages: result.pages,
        syncSyncedCount: result.synced,
      }).catch(() => undefined);

      if (orders.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
      if (result.pages >= maxPages) truncated = true;
    }

    // ── Late-fee pass: finance fees for orders not in this run's
    //    scan (fees post at delivery, after the order synced).
    //    Partial-merge upsert touches transactionFees only. ─────────
    if (feesComplete) {
      for (const [orderId, fees] of feesByOrder) {
        if (seenOrderIds.has(orderId)) continue;
        try {
          const existing = await OrderModel.findOne({
            teamId: store.teamId,
            storeId: store._id,
            externalId: orderId,
          })
            .select("orderDate currency transactionFees")
            .lean();
          if (!existing || existing.transactionFees === fees) continue;
          await upsertNormalizedOrder({
            teamId,
            storeId,
            externalId: orderId,
            orderDate: existing.orderDate,
            currency: existing.currency,
            transactionFees: fees,
          });
          result.synced++;
        } catch (e) {
          logger.warn("daraz late-fee update failed", { orderId }, toLogError(e));
        }
      }
    }

    const totalOrders = await OrderModel.countDocuments({
      teamId: store.teamId,
      storeId: store._id,
    });
    const outcome = planSyncOutcome(tracker, { truncated });
    result.overLimit = outcome.overLimit;
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: outcome.syncStatus,
      // No watermark advance on truncation or cap-skip: unseen/
      // waiting orders must be re-scanned, not skipped forever.
      ...(outcome.advanceWatermark ? { lastSyncAt: watermark } : {}),
      ordersCount: totalOrders,
      syncPages: result.pages,
      syncSyncedCount: result.synced,
      syncError: outcome.syncError,
    });
    if (truncated) {
      logger.warn("daraz sync truncated at maxPages; watermark not advanced", {
        storeId: result.storeId,
        pages: result.pages,
        maxPages,
      });
    }

    logger.info("daraz sync complete", {
      storeId: result.storeId,
      region,
      synced: result.synced,
      skipped: result.skipped,
      overLimit: result.overLimit,
      pages: result.pages,
      incremental,
      truncated,
    });
    return result;
  } catch (err) {
    const message =
      err instanceof DarazApiError
        ? `Daraz API error ${err.status || err.code}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("daraz sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
