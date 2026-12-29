/**
 * Mercado Libre order sync — server-side library (no HTTP hop).
 *
 * Update paths: polling sync via cron dispatch (src/lib/sync/dispatch.ts)
 * and the manual sync route, the OAuth callback's initial backfill, and
 * orders_v2 notifications (src/app/api/webhooks/mercadolibre/route.ts
 * re-fetches the order and upserts through mapMercadoLibreOrder here).
 * Polling remains the source of truth — notifications only accelerate it.
 *
 * Properties (mirrors the Etsy sync bookkeeping pattern):
 *  - Incremental: Store.lastSyncAt → order.date_last_updated window with
 *    a 1-day overlap (idempotent upserts absorb the re-scan; late fee /
 *    refund updates land). First run backfills order.date_created over
 *    the last 365 days.
 *  - The scan is chunked into ≤31-day windows, oldest first, each
 *    offset/limit paginated (limit 50, sort=date_asc), bounded by
 *    maxPages total (default 80 × 50 = 4,000 orders per run).
 *  - Watermark = sync start time. lastSyncAt advances to the watermark
 *    ONLY when the scan completed; a truncated (page-bounded) scan
 *    leaves lastSyncAt untouched so the next run re-scans instead of
 *    silently skipping unseen orders.
 *  - Idempotent upserts via upsertNormalizedOrder (partial-merge:
 *    undefined preserves; merchant costs 0-preserve).
 *  - Plan caps: enforced in-module via plan-guard (effective plan
 *    limit unless { orderCap } overrides); over-cap new orders are
 *    counted in result.overLimit, never deleted, and hold the watermark.
 *
 * Money contract (src/lib/profit-engine.ts): grossRevenue is
 * tax-exclusive, net of discounts, shipping charged included →
 * total_amount − coupon + shipping charged (− taxes when the reported
 * tax sits inside the paid amount; see mapMercadoLibreOrder).
 * discounts (coupon) and shippingRevenue are memos; taxes pass through.
 *
 * Fees: each order_item carries sale_fee — the marketplace fee for that
 * line. transactionFees = Σ sale_fee. The payment-level
 * marketplace_fee is the same fee seen from the payment side, so it is
 * used ONLY as a fallback when no order_item reports a sale_fee
 * (adding both would double-count). When neither is present,
 * transactionFees is left undefined so a previously recorded fee is
 * preserved (first insert defaults 0) — never estimated.
 *
 * Honest limits:
 *  - The seller's own shipping cost (e.g. Mercado Envíos free-shipping
 *    subsidy) is not reliably reported on the order payload, so
 *    shippingCost stays merchant-entered (0-preserve).
 *  - A coupon may be funded by Mercado Libre rather than the seller;
 *    the order payload does not distinguish, so the coupon is treated
 *    as a discount (buyer-paid basis). ML-funded coupons therefore
 *    understate seller revenue by the coupon amount.
 *  - Prices in most sites are tax-inclusive and order.taxes.amount is
 *    often 0/absent; when it is reported we reconcile against
 *    paid_amount to decide whether it sits inside or on top of the
 *    total. Unreported embedded tax cannot be split out.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { logger, toLogError } from "@/lib/logger";
import {
  MercadoLibreApiError,
  getValidMercadoLibreToken,
  mercadoLibreGetJson,
  type MercadoLibreOrder,
  type MercadoLibrePage,
  type MercadoLibrePayment,
} from "@/lib/mercadolibre";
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

const DEFAULT_MAX_PAGES = 80; // 80 × 50 = 4,000 orders per run max
const PAGE_SIZE = 50; // Mercado Libre orders/search limit cap
const BACKFILL_DAYS = 365;
const WINDOW_DAYS = 31;
/** Incremental overlap so late fee/refund updates are re-scanned. */
const OVERLAP_DAYS = 1;

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

// ─── Status mapping ─────────────────────────────────────────────────────────

/** Payment statuses that represent money actually captured. */
const CAPTURED_PAYMENT_STATUSES = new Set([
  "approved",
  "refunded",
  "partially_refunded",
  "charged_back",
]);

export function capturedPayments(order: MercadoLibreOrder): MercadoLibrePayment[] {
  return (order.payments ?? []).filter((p) =>
    CAPTURED_PAYMENT_STATUSES.has((p.status ?? "").toLowerCase())
  );
}

/** Refunded total across payments (explicit refunded amount, else full). */
export function orderRefundAmount(order: MercadoLibreOrder): number {
  let total = 0;
  for (const p of order.payments ?? []) {
    const status = (p.status ?? "").toLowerCase();
    if (typeof p.transaction_amount_refunded === "number") {
      total += num(p.transaction_amount_refunded);
    } else if (status === "refunded") {
      total += num(p.transaction_amount);
    }
    // partially_refunded without transaction_amount_refunded: the
    // refunded portion is not reported — count 0 rather than guess;
    // the next sync/webhook re-reads the payment.
  }
  return round2(total);
}

/** Charged-back total across payments. */
export function orderChargebackAmount(order: MercadoLibreOrder): number {
  let total = 0;
  for (const p of order.payments ?? []) {
    if ((p.status ?? "").toLowerCase() === "charged_back") {
      total += num(p.transaction_amount);
    }
  }
  return round2(total);
}

/**
 * Mercado Libre order → canonical status.
 *  - cancelled / invalid → cancelled
 *  - fully refunded (refund ≥ amount paid) → refunded
 *  - paid / confirmed / partially_paid / partially_refunded → fulfilled
 *    (a partial refund rides in refundAmount; the sale still happened)
 *  - payment_required / payment_in_process → pending
 */
export function mapMercadoLibreStatus(
  order: MercadoLibreOrder,
  refundAmount: number
): OrderStatus {
  const raw = (order.status ?? "").toLowerCase();
  if (raw === "cancelled" || raw === "invalid") return "cancelled";
  const paid = num(order.paid_amount);
  if (refundAmount > 0 && paid > 0 && refundAmount >= paid) return "refunded";
  if (raw === "payment_required" || raw === "payment_in_process") {
    return "pending";
  }
  if (
    raw === "paid" ||
    raw === "confirmed" ||
    raw === "partially_paid" ||
    raw === "partially_refunded"
  ) {
    return "fulfilled";
  }
  // Unknown status: captured payment means a completed sale.
  return capturedPayments(order).length > 0 ? "fulfilled" : "pending";
}

// ─── Fee mapping ────────────────────────────────────────────────────────────

/**
 * Marketplace fees for an order, or undefined when the payload reports
 * none (preserve any previously recorded fee). Σ order_items.sale_fee
 * is authoritative; Σ payments.marketplace_fee is the fallback — the
 * two describe the same fee and must never be added together.
 */
export function orderTransactionFees(order: MercadoLibreOrder): number | undefined {
  const items = order.order_items ?? [];
  if (items.some((li) => typeof li.sale_fee === "number")) {
    return round2(items.reduce((sum, li) => sum + num(li.sale_fee), 0));
  }
  const payments = capturedPayments(order);
  if (payments.some((p) => typeof p.marketplace_fee === "number")) {
    return round2(payments.reduce((sum, p) => sum + num(p.marketplace_fee), 0));
  }
  return undefined;
}

// ─── Order → normalized order ───────────────────────────────────────────────

export interface MapMercadoLibreOrderContext {
  teamId: string;
  storeId: string;
  storeCurrency: string;
  /** COGS per unit by SKU and/or item id (merchant-entered). */
  cogsBySku?: Map<string, number>;
  cogsByItemId?: Map<string, number>;
}

export function mapMercadoLibreOrder(
  order: MercadoLibreOrder,
  ctx: MapMercadoLibreOrderContext
): NormalizedOrderInput {
  const items = order.order_items ?? [];
  const payments = capturedPayments(order);

  const itemsTotal =
    typeof order.total_amount === "number"
      ? round2(order.total_amount)
      : round2(
          items.reduce(
            (sum, li) => sum + num(li.unit_price) * (num(li.quantity) || 1),
            0
          )
        );
  const discounts = round2(num(order.coupon?.amount));
  const shippingRevenue =
    typeof order.shipping_cost === "number"
      ? round2(order.shipping_cost)
      : round2(payments.reduce((sum, p) => sum + num(p.shipping_cost), 0));
  const taxes =
    typeof order.taxes?.amount === "number"
      ? round2(order.taxes.amount)
      : round2(payments.reduce((sum, p) => sum + num(p.taxes_amount), 0));

  // Tax reconciliation: if paid_amount ≈ items − coupon + shipping +
  // taxes, the tax was charged ON TOP and is not inside grossRevenue.
  // Otherwise a reported tax sits INSIDE the (tax-inclusive) total and
  // comes out to reach the tax-exclusive contract. Unpaid orders
  // (paid_amount 0/absent) take the inside branch.
  const paid = num(order.paid_amount);
  const beforeTax = round2(itemsTotal - discounts + shippingRevenue);
  const taxOnTop =
    taxes > 0 && paid > 0 && Math.abs(paid - round2(beforeTax + taxes)) <= 0.01;
  const grossRevenue = round2(beforeTax - (taxOnTop ? 0 : taxes));

  const refundAmount = orderRefundAmount(order);
  const chargebackAmount = orderChargebackAmount(order);
  const currency = order.currency_id?.toUpperCase() || ctx.storeCurrency;

  const lineItems = items.map((li) => {
    const quantity =
      typeof li.quantity === "number" && li.quantity > 0 ? li.quantity : 1;
    const price = round2(num(li.unit_price));
    const itemId = li.item?.id ?? undefined;
    const sku = li.item?.seller_sku ?? li.item?.seller_custom_field ?? undefined;
    // COGS: merchant-entered by SKU first, then by item id; else 0
    // (0-preserves any merchant-entered totalCogs on re-sync).
    const cogs =
      (sku ? ctx.cogsBySku?.get(sku) : undefined) ??
      (itemId ? ctx.cogsByItemId?.get(itemId) : undefined) ??
      0;
    return {
      productId: itemId,
      sku: sku ?? undefined,
      name: li.item?.title ?? "Mercado Libre item",
      quantity,
      price,
      cogs,
      totalRevenue: round2(price * quantity),
      totalCogs: round2(cogs * quantity),
    };
  });
  const totalCogs = round2(
    lineItems.reduce((sum, li) => sum + li.totalCogs, 0)
  );

  const address = order.shipping?.receiver_address;
  const firstPayment = payments[0];

  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: String(order.id),
    orderNumber: String(order.id),
    orderDate: order.date_created ? new Date(order.date_created) : new Date(),
    currency,
    status: mapMercadoLibreStatus(order, refundAmount),
    grossRevenue,
    discounts,
    shippingRevenue,
    totalCogs,
    // Undefined when no fee is reported — preserves any previously
    // recorded fee instead of wiping it to 0.
    transactionFees: orderTransactionFees(order),
    taxes,
    refundAmount,
    chargebackAmount,
    lineItems,
    customerId: order.buyer?.id ? String(order.buyer.id) : undefined,
    customerEmail: order.buyer?.email ?? undefined,
    customerName: order.buyer?.nickname ?? undefined,
    shippingCity: address?.city?.name ?? undefined,
    shippingPostalCode: address?.zip_code ?? undefined,
    shippingCountry: address?.country?.id ?? undefined,
    paymentMethod: firstPayment?.payment_method_id ?? undefined,
    fulfillmentStatus: order.shipping?.status ?? undefined,
    source: "mercadolibre",
    importedFrom: "api",
  };
}

// ─── Scan windows ───────────────────────────────────────────────────────────

export interface ScanWindow {
  from: Date;
  to: Date;
}

/** Split [start, end] into ≤WINDOW_DAYS windows, oldest first. */
export function scanWindows(start: Date, end: Date): ScanWindow[] {
  const windows: ScanWindow[] = [];
  let cursor = start.getTime();
  const endMs = end.getTime();
  while (cursor < endMs) {
    const next = Math.min(cursor + WINDOW_DAYS * 86_400_000, endMs);
    windows.push({ from: new Date(cursor), to: new Date(next) });
    cursor = next;
  }
  if (windows.length === 0) windows.push({ from: start, to: end });
  return windows;
}

// ─── Main sync ──────────────────────────────────────────────────────────────

export async function syncMercadoLibreStore(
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
    platform: "mercadolibre",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "mercadolibre")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }
  if (!store.externalShopId) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "Mercado Libre seller id missing — reconnect the store.",
    });
    throw new Error("Mercado Libre seller id missing");
  }
  const sellerId = store.externalShopId;

  // Watermark captured before any fetching: orders updated after this
  // instant are picked up by the next incremental run.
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
    const accessToken = await getValidMercadoLibreToken(store);

    // ── COGS maps from merchant-entered products ───────────────────
    const cogsBySku = new Map<string, number>();
    const cogsByItemId = new Map<string, number>();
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
          cogsByItemId.set(prod.externalId, prod.defaultCogs);
        }
        for (const v of prod.variantCogs ?? []) {
          if (v.variantId && v.cogs) cogsByItemId.set(v.variantId, v.cogs);
        }
      }
    } catch (e) {
      logger.warn("mercadolibre cogs map from DB failed (continuing with 0 COGS)", {}, toLogError(e));
    }

    const tracker = await resolveOrderCapTracker(teamId, options);

    // ── Orders ─────────────────────────────────────────────────────
    // Backfill scans date_created; incremental scans date_last_updated
    // (with overlap) so status/fee/refund changes on older orders land.
    const scanStart = incremental
      ? new Date(since.getTime() - OVERLAP_DAYS * 86_400_000)
      : new Date(watermark.getTime() - BACKFILL_DAYS * 86_400_000);
    const dateField = incremental ? "order.date_last_updated" : "order.date_created";
    let truncated = false;

    outer: for (const window of scanWindows(scanStart, watermark)) {
      let offset = 0;
      while (result.pages < maxPages) {
        const params = new URLSearchParams({
          seller: sellerId,
          sort: "date_asc",
          limit: String(PAGE_SIZE),
          offset: String(offset),
          [`${dateField}.from`]: window.from.toISOString(),
          [`${dateField}.to`]: window.to.toISOString(),
        });
        const page = await mercadoLibreGetJson<MercadoLibrePage<MercadoLibreOrder>>(
          `/orders/search?${params}`,
          accessToken
        );
        result.pages++;
        const orders = page.results ?? [];

        for (const order of orders) {
          try {
            const mapped = mapMercadoLibreOrder(order, {
              teamId,
              storeId,
              storeCurrency: store.currency ?? "USD",
              cogsBySku,
              cogsByItemId,
            });
            if (!(await admitOrder(tracker, mapped))) continue;
            await upsertNormalizedOrder(mapped);
            result.synced++;
          } catch (e) {
            result.skipped++;
            logger.warn(
              "mercadolibre order upsert failed",
              { orderId: order.id },
              toLogError(e)
            );
          }
        }

        await StoreModel.findByIdAndUpdate(storeId, {
          syncPages: result.pages,
          syncSyncedCount: result.synced,
        }).catch(() => undefined);

        const total = page.paging?.total;
        if (orders.length < PAGE_SIZE) break;
        if (typeof total === "number" && offset + orders.length >= total) break;
        offset += PAGE_SIZE;
        if (result.pages >= maxPages) {
          truncated = true;
          break outer;
        }
      }
      if (result.pages >= maxPages) {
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
      logger.warn("mercadolibre sync truncated at maxPages; watermark not advanced", {
        storeId: result.storeId,
        pages: result.pages,
        maxPages,
      });
    }

    logger.info("mercadolibre sync complete", {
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
      err instanceof MercadoLibreApiError
        ? `Mercado Libre API error ${err.status || err.code}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("mercadolibre sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
