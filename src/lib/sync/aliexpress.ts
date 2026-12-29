/**
 * AliExpress seller order sync — server-side library (no HTTP hop).
 *
 * No webhooks are wired for AliExpress, so this polling sync is the
 * update path: cron dispatch (src/lib/sync/dispatch.ts) and the
 * manual sync route pick it up via the one loader entry, and the
 * OAuth callback runs it once via after() for the initial backfill.
 *
 * Properties (mirrors the Etsy sync bookkeeping pattern):
 *  - Incremental with a look-back: the seller order list filters by
 *    creation date, so each run re-scans from
 *    min(lastSyncAt, watermark − 45 days) to catch status changes
 *    (shipped / cancelled / refunded / dispute) on recently created
 *    orders. First run backfills 365 days. Date ranges are chunked
 *    into 30-day windows; pages are bounded by maxPages
 *    (default 100 × 50 = 5,000 orders per run).
 *  - Watermark = sync start time. lastSyncAt advances to the
 *    watermark ONLY when the scan completed; a truncated
 *    (page-bounded) scan leaves lastSyncAt untouched so the next run
 *    re-scans instead of silently skipping unseen orders.
 *  - Idempotent upserts via upsertNormalizedOrder (partial-merge:
 *    undefined preserves; merchant costs 0-preserve).
 *  - Plan caps: enforced in-module via plan-guard (effective plan
 *    limit unless { orderCap } overrides); over-cap new orders are
 *    counted in result.overLimit, never deleted, and hold the watermark.
 *  - Order detail enrichment is best-effort with a circuit breaker:
 *    the first detail failure (e.g. the detail method's permission
 *    group is inactive) disables detail calls for the rest of the
 *    run and orders map from the list payload alone.
 *
 * Money contract (src/lib/profit-engine.ts): grossRevenue is
 * tax-exclusive, net of discounts, shipping charged included →
 * pay_amount − tax/vat when the paid amount is present, else
 * product + shipping − discounts. discounts and shippingRevenue are
 * memos; taxes pass through.
 *
 * Fees — honest limits: AliExpress commission (category %) and
 * platform/service fees are deducted at settlement and are NOT
 * reliably present on order payloads. We map commission_amount /
 * platform_fee / service_fee / transaction_fee (order-level, or the
 * sum of sub-order commission_amount) into transactionFees ONLY when
 * the payload actually carries them; otherwise transactionFees is
 * left undefined so a previously recorded fee is preserved (first
 * insert defaults 0). Fees are never estimated from category rates —
 * inventing a per-order fee would corrupt profit numbers. The
 * settlement-period finance API
 * (aliexpress.fund.merchant.period.settlefeeitemdetail.query) is the
 * documented late-fee source and is not wired yet; it needs its own
 * permission group on the approved app.
 *
 * Approval gate: until an approved AliExpress app (developer review
 * + app category + API permission groups) provides
 * ALIEXPRESS_APP_KEY / ALIEXPRESS_APP_SECRET, connecting reports an
 * honest not-configured state. See src/lib/aliexpress.ts header.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { logger, toLogError } from "@/lib/logger";
import {
  AliExpressApiError,
  aliexpressMoneyCurrency,
  aliexpressMoneyToMajor,
  childOrdersOf,
  getAliExpressSellerOrder,
  getValidAliExpressToken,
  hasAliExpressMoney,
  listAliExpressSellerOrders,
  type AliExpressMoney,
  type AliExpressOrder,
} from "@/lib/aliexpress";
import { upsertNormalizedOrder, type NormalizedOrderInput } from "@/lib/sync/order-upsert";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  pausedStoreResult,
  planSyncOutcome,
  resolveOrderCapTracker,
} from "@/lib/sync/plan-guard";
import { mapOrderStatus, type OrderStatus, type SyncOptions, type SyncResult } from "@/lib/sync/types";

export type { SyncOptions, SyncResult } from "@/lib/sync/types";

const DEFAULT_MAX_PAGES = 100; // 100 × 50 = 5,000 orders per run max
const PAGE_SIZE = 50; // seller order lists page up to 50
const BACKFILL_DAYS = 365;
/** Re-scan window on incremental runs, to catch late status changes. */
const LOOKBACK_DAYS = 45;
/** Date-range chunk per list query. */
const WINDOW_DAYS = 30;

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

// ─── Dates (US Pacific wall time) ───────────────────────────────────────────

const PACIFIC = "America/Los_Angeles";

/** Offset (ms) of America/Los_Angeles at a UTC instant, via Intl. */
function pacificOffsetMs(utcMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(utcMs));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second")
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Parse an AliExpress order timestamp. The API returns
 * "yyyy-MM-dd HH:mm:ss" in US Pacific Time; epoch seconds/ms and ISO
 * strings are also accepted defensively. Returns null when unparseable.
 */
export function parseAliExpressDate(
  value: string | number | null | undefined
): Date | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // Epoch seconds vs milliseconds by magnitude.
    return new Date(value < 1e12 ? value * 1000 : value);
  }
  // Space-separated wall time only; ISO strings (T…Z / offsets) fall
  // through to Date parsing below.
  const m = value.match(
    /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
  );
  if (m) {
    const wallAsUtc = Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6])
    );
    // Two-pass offset resolution handles DST transitions.
    let utc = wallAsUtc - pacificOffsetMs(wallAsUtc);
    utc = wallAsUtc - pacificOffsetMs(utc);
    return new Date(utc);
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Format a Date as "yyyy-MM-dd HH:mm:ss" in US Pacific (list filter format). */
export function formatAliExpressDate(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: PACIFIC,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

// ─── Status mapping ─────────────────────────────────────────────────────────

/**
 * AliExpress order_status → canonical status.
 *  - PLACE_ORDER_SUCCESS / PAYMENT_PROCESSING / RISK_CONTROL /
 *    WAIT_SELLER_EXAMINE_MONEY: not yet a completed sale → pending
 *  - WAIT_SELLER_SEND_GOODS / SELLER_PART_SEND_GOODS /
 *    WAIT_BUYER_ACCEPT_GOODS / FINISH / ARCHIVE: paid sale → fulfilled
 *    (shipped-vs-not is carried in fulfillmentStatus; FINISH/ARCHIVE
 *    cover completed AND closed orders — end_reason disambiguates)
 *  - IN_CANCEL / in_issue / frozen: paid but contested → fulfilled
 *    until AliExpress actually cancels/refunds (then status/end_reason
 *    or refund_amount flips it)
 */
export const ALIEXPRESS_STATUS_MAP: Readonly<Record<string, OrderStatus>> = {
  PLACE_ORDER_SUCCESS: "pending",
  PAYMENT_PROCESSING: "pending",
  RISK_CONTROL: "pending",
  WAIT_SELLER_EXAMINE_MONEY: "pending",
  WAIT_SELLER_SEND_GOODS: "fulfilled",
  SELLER_PART_SEND_GOODS: "fulfilled",
  WAIT_BUYER_ACCEPT_GOODS: "fulfilled",
  IN_CANCEL: "fulfilled",
  in_issue: "fulfilled",
  IN_ISSUE: "fulfilled",
  frozen_status: "fulfilled",
  in_frozen: "fulfilled",
  FINISH: "fulfilled",
  ARCHIVE: "fulfilled",
  CANCELLED: "cancelled",
  CANCELED: "cancelled",
  REFUNDED: "refunded",
};

/** End-reason strings across sub-orders / extend_map (FINISH disambiguation). */
function endReasonsOf(order: AliExpressOrder): string[] {
  const reasons: string[] = [];
  const collect = (v: unknown) => {
    if (typeof v === "string" && v) reasons.push(v);
  };
  collect(order.extend_map?.endReason);
  collect(order.extend_map?.end_reason);
  for (const child of childOrdersOf(order)) {
    collect(child.end_reason);
    collect(child.extend_map?.endReason);
    collect(child.extend_map?.end_reason);
  }
  return reasons;
}

export function mapAliExpressStatus(
  order: AliExpressOrder,
  refundAmount: number,
  paidAmount: number
): OrderStatus {
  const reasons = endReasonsOf(order).join(" ").toLowerCase();
  if (/cancel/.test(reasons)) return "cancelled";
  if (/refund/.test(reasons) && refundAmount > 0 && paidAmount > 0 && refundAmount >= paidAmount) {
    return "refunded";
  }
  if (refundAmount > 0 && paidAmount > 0 && refundAmount >= paidAmount) {
    return "refunded";
  }
  return mapOrderStatus(ALIEXPRESS_STATUS_MAP, order.order_status, "fulfilled");
}

// ─── Fee extraction ─────────────────────────────────────────────────────────

type MoneyLike = AliExpressMoney | string | number | null | undefined;

const FEE_FIELDS = [
  "commission_amount",
  "platform_fee",
  "service_fee",
  "transaction_fee",
] as const;

/**
 * Platform fees actually present on the payload, or undefined when
 * none are (unknown — preserve, never estimate from category rates).
 * Order-level fee fields win; sub-order commission_amount is summed
 * only when no order-level fee field is present (avoids double count).
 */
export function extractAliExpressFees(order: AliExpressOrder): number | undefined {
  let total = 0;
  let found = false;
  for (const field of FEE_FIELDS) {
    const value = order[field] as MoneyLike;
    if (hasAliExpressMoney(value)) {
      total = round2(total + Math.abs(aliexpressMoneyToMajor(value)));
      found = true;
    }
  }
  if (found) return total;

  let childTotal = 0;
  let childFound = false;
  for (const child of childOrdersOf(order)) {
    if (hasAliExpressMoney(child.commission_amount)) {
      childTotal = round2(
        childTotal + Math.abs(aliexpressMoneyToMajor(child.commission_amount))
      );
      childFound = true;
    }
  }
  return childFound ? childTotal : undefined;
}

// ─── Order → normalized order ───────────────────────────────────────────────

export interface MapAliExpressOrderContext {
  teamId: string;
  storeId: string;
  storeCurrency: string;
  /** COGS per unit by SKU and/or product id (merchant-entered). */
  cogsBySku?: Map<string, number>;
  cogsByProductId?: Map<string, number>;
}

export function mapAliExpressOrder(
  order: AliExpressOrder,
  ctx: MapAliExpressOrderContext
): NormalizedOrderInput {
  const payAmount = hasAliExpressMoney(order.pay_amount)
    ? aliexpressMoneyToMajor(order.pay_amount)
    : hasAliExpressMoney(order.order_amount)
      ? aliexpressMoneyToMajor(order.order_amount)
      : undefined;
  const productAmount = hasAliExpressMoney(order.init_oder_amount)
    ? aliexpressMoneyToMajor(order.init_oder_amount)
    : hasAliExpressMoney(order.init_order_amount)
      ? aliexpressMoneyToMajor(order.init_order_amount)
      : hasAliExpressMoney(order.product_amount)
        ? aliexpressMoneyToMajor(order.product_amount)
        : undefined;

  const children = childOrdersOf(order);
  const childShipping = children.reduce(
    (sum, c) => sum + aliexpressMoneyToMajor(c.shipping_amount),
    0
  );
  const shippingRevenue = hasAliExpressMoney(order.shipping_amount)
    ? aliexpressMoneyToMajor(order.shipping_amount)
    : hasAliExpressMoney(order.logistics_amount)
      ? aliexpressMoneyToMajor(order.logistics_amount)
      : round2(childShipping);

  const taxes = round2(
    aliexpressMoneyToMajor(order.tax_amount) +
      aliexpressMoneyToMajor(order.vat_amount)
  );
  const discounts = round2(
    aliexpressMoneyToMajor(order.discount_amount) +
      aliexpressMoneyToMajor(order.coupon_amount)
  );
  const refundAmount = aliexpressMoneyToMajor(order.refund_amount);

  // Tax-exclusive, discount-net, shipping-included (money contract).
  // pay_amount is what the buyer actually paid (already net of
  // discounts, shipping included); without it, reconstruct from
  // product + shipping − discounts.
  const grossRevenue =
    payAmount !== undefined
      ? round2(payAmount - taxes)
      : round2((productAmount ?? 0) + shippingRevenue - discounts);

  const currency =
    aliexpressMoneyCurrency(order.pay_amount) ??
    aliexpressMoneyCurrency(order.order_amount) ??
    aliexpressMoneyCurrency(order.init_oder_amount) ??
    aliexpressMoneyCurrency(order.product_amount) ??
    ctx.storeCurrency;

  const lineItems = children.map((child) => {
    const quantity =
      typeof child.product_count === "number" && child.product_count > 0
        ? child.product_count
        : typeof child.quantity === "number" && child.quantity > 0
          ? child.quantity
          : 1;
    const price = hasAliExpressMoney(child.product_price)
      ? aliexpressMoneyToMajor(child.product_price)
      : hasAliExpressMoney(child.unit_price)
        ? aliexpressMoneyToMajor(child.unit_price)
        : aliexpressMoneyToMajor(child.sale_price);
    const productId =
      child.product_id !== undefined ? String(child.product_id) : undefined;
    const sku = child.sku_code ?? (child.sku_id !== undefined ? String(child.sku_id) : undefined);
    // COGS: merchant-entered by SKU first, then by product id; else 0
    // (0-preserves any merchant-entered totalCogs on re-sync).
    const cogs =
      (sku ? ctx.cogsBySku?.get(sku) : undefined) ??
      (productId ? ctx.cogsByProductId?.get(productId) : undefined) ??
      0;
    return {
      productId,
      sku,
      name: child.product_name ?? child.title ?? "AliExpress item",
      quantity,
      price,
      cogs,
      totalRevenue: round2(price * quantity),
      totalCogs: round2(cogs * quantity),
    };
  });
  const totalCogs = round2(lineItems.reduce((sum, li) => sum + li.totalCogs, 0));

  const orderId = String(order.order_id);
  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: orderId,
    orderNumber: orderId,
    orderDate: parseAliExpressDate(order.gmt_create) ?? new Date(),
    currency,
    status: mapAliExpressStatus(order, refundAmount, payAmount ?? grossRevenue),
    grossRevenue,
    discounts,
    shippingRevenue,
    totalCogs,
    // Undefined when no fee field is present — preserves any
    // previously recorded fee instead of wiping it to 0.
    transactionFees: extractAliExpressFees(order),
    taxes,
    refundAmount,
    lineItems,
    customerId: order.buyer_login_id ?? undefined,
    customerEmail: order.buyer_email ?? undefined,
    customerName: order.buyer_name ?? order.receipt_address?.contact_person ?? undefined,
    shippingCity: order.receipt_address?.city ?? undefined,
    shippingPostalCode: order.receipt_address?.zip ?? undefined,
    shippingCountry: order.receipt_address?.country ?? undefined,
    fulfillmentStatus: order.logistics_status ?? order.order_status ?? undefined,
    source: "aliexpress",
    importedFrom: "api",
  };
}

/** Merge a detail payload over a list payload (detail fields win when present). */
export function mergeAliExpressOrder(
  listOrder: AliExpressOrder,
  detail: AliExpressOrder | null
): AliExpressOrder {
  if (!detail) return listOrder;
  const merged: AliExpressOrder = { ...listOrder };
  for (const [key, value] of Object.entries(detail)) {
    if (value !== undefined && value !== null && value !== "") {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

// ─── Main sync ──────────────────────────────────────────────────────────────

export async function syncAliExpressStore(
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
    platform: "aliexpress",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "aliexpress")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }

  // Watermark captured before any fetching: orders created after
  // this instant are picked up by the next incremental run.
  const watermark = new Date();
  const since = options.since ?? store.lastSyncAt ?? undefined;
  const incremental = !!since;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;

  // Creation-date filtering means status changes on older orders are
  // only seen by re-scanning a look-back window (see header).
  const scanStart = since
    ? new Date(
        Math.min(
          since.getTime(),
          watermark.getTime() - LOOKBACK_DAYS * 86_400_000
        )
      )
    : new Date(watermark.getTime() - BACKFILL_DAYS * 86_400_000);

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
    const accessToken = await getValidAliExpressToken(store);

    // ── COGS maps from merchant-entered products ───────────────────
    const cogsBySku = new Map<string, number>();
    const cogsByProductId = new Map<string, number>();
    try {
      const products = await ProductModel.find({
        storeId: store._id,
        teamId: store.teamId,
      })
        .select("sku externalId defaultCogs variantCogs")
        .lean();
      for (const prod of products) {
        if (prod.sku && prod.defaultCogs) cogsBySku.set(prod.sku, prod.defaultCogs);
        if (prod.externalId && prod.defaultCogs) {
          cogsByProductId.set(prod.externalId, prod.defaultCogs);
        }
        for (const v of prod.variantCogs ?? []) {
          if (v.variantId && v.cogs) cogsByProductId.set(v.variantId, v.cogs);
        }
      }
    } catch (e) {
      logger.warn("aliexpress cogs map from DB failed (continuing with 0 COGS)", {}, toLogError(e));
    }

    const tracker = await resolveOrderCapTracker(teamId, options);

    // ── Orders, window by window ───────────────────────────────────
    let truncated = false;
    let detailEnabled = true;
    const seenOrderIds = new Set<string>();

    outer: for (
      let windowStart = scanStart.getTime();
      windowStart < watermark.getTime();
      windowStart += WINDOW_DAYS * 86_400_000
    ) {
      const windowEnd = Math.min(
        windowStart + WINDOW_DAYS * 86_400_000,
        watermark.getTime()
      );
      let page = 1;
      while (result.pages < maxPages) {
        const { orders, total } = await listAliExpressSellerOrders(accessToken, {
          page,
          pageSize: PAGE_SIZE,
          createStart: formatAliExpressDate(new Date(windowStart)),
          createEnd: formatAliExpressDate(new Date(windowEnd)),
        });
        result.pages++;

        for (const listOrder of orders) {
          if (listOrder.order_id === undefined) {
            result.skipped++;
            continue;
          }
          const orderId = String(listOrder.order_id);
          if (seenOrderIds.has(orderId)) continue; // window-boundary overlap
          seenOrderIds.add(orderId);

          try {
            let order = listOrder;
            if (detailEnabled) {
              try {
                const detail = await getAliExpressSellerOrder(accessToken, orderId);
                order = mergeAliExpressOrder(listOrder, detail);
              } catch (e) {
                // Circuit breaker: one detail failure (permission
                // group inactive, method unavailable…) disables
                // detail enrichment for the rest of the run instead
                // of burning quota per order. List payload still maps.
                detailEnabled = false;
                logger.warn(
                  "aliexpress order detail failed; continuing with list payloads this run",
                  { storeId: result.storeId },
                  toLogError(e)
                );
              }
            }
            const mapped = mapAliExpressOrder(order, {
              teamId,
              storeId,
              storeCurrency: store.currency ?? "USD",
              cogsBySku,
              cogsByProductId,
            });
            if (!(await admitOrder(tracker, mapped))) continue;
            await upsertNormalizedOrder(mapped);
            result.synced++;
          } catch (e) {
            result.skipped++;
            logger.warn("aliexpress order upsert failed", { orderId }, toLogError(e));
          }
        }

        await StoreModel.findByIdAndUpdate(storeId, {
          syncPages: result.pages,
          syncSyncedCount: result.synced,
        }).catch(() => undefined);

        if (orders.length < PAGE_SIZE) break;
        if (total !== undefined && page * PAGE_SIZE >= total) break;
        page++;
        if (result.pages >= maxPages) {
          truncated = true;
          break outer;
        }
      }
      if (result.pages >= maxPages && windowEnd < watermark.getTime()) {
        truncated = true;
        break;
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
      logger.warn("aliexpress sync truncated at maxPages; watermark not advanced", {
        storeId: result.storeId,
        pages: result.pages,
        maxPages,
      });
    }

    logger.info("aliexpress sync complete", {
      storeId: result.storeId,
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
      err instanceof AliExpressApiError
        ? `AliExpress API error ${err.providerCode ?? err.status ?? err.code}: ${err.message}`.slice(0, 200)
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("aliexpress sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
