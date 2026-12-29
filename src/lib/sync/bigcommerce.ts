/**
 * BigCommerce order + catalogue sync — server-side library (no HTTP hop).
 *
 * Called from the OAuth callback via `after()` (initial sync), the
 * manual sync route and cron through src/lib/sync/dispatch.ts, and
 * per-order from the webhook receiver (ingestBigCommerceOrder).
 *
 * Properties (mirrors the WooCommerce sync bookkeeping pattern):
 *  - Incremental via v2 `min_date_modified` (1h overlap for clock
 *    skew; upserts are idempotent). First run backfills 365 days via
 *    `min_date_created`. Dates go out RFC 2822, as the v2 API
 *    documents; a 204 answer means "no orders in window".
 *  - Paginated page/limit=250, bounded by maxPages. The watermark
 *    (Store.lastSyncAt) is the run's start time and only advances
 *    when the whole window was fetched — a truncated or plan-capped
 *    run keeps the old watermark so nothing is silently skipped.
 *  - Line items come from GET /v2/orders/{id}/products per order
 *    (the list payload carries only a link). A per-order products
 *    failure upserts the order without line items (undefined
 *    preserves any stored ones) rather than losing the revenue;
 *    a 401 aborts the run as reconnect-required.
 *  - Orders write through upsertNormalizedOrder (partial-merge):
 *    money contract grossRevenue = total_ex_tax (tax-exclusive,
 *    shipping charged included, net of discounts),
 *    discounts/shippingRevenue are memos, taxes pass through.
 *  - Fees honesty: BigCommerce order payloads carry no gateway or
 *    platform fee, so transactionFees is left undefined — a
 *    merchant-entered fee survives re-sync, first insert defaults
 *    0. We never invent a gateway fee.
 *  - Catalogue: v3 catalog products upsert like WooCommerce —
 *    partial $set (name/sku/image/isActive) that never overwrites
 *    merchant defaultCogs/variantCogs. Variants are not synced.
 *
 * Credentials: semi-permanent access token =
 * safeDecrypt(Store.accessToken), store hash =
 * Store.externalShopId. There is no refresh token; a 401 marks the
 * store syncError reconnect-required (see src/lib/bigcommerce.ts).
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { safeDecrypt } from "@/lib/encryption";
import { logger, toLogError } from "@/lib/logger";
import {
  BigCommerceApiError,
  bcMoney,
  bigCommerceGetJson,
  getBigCommerceOrder,
  getBigCommerceOrderProducts,
  isStoreHash,
  type BigCommerceCatalogPage,
  type BigCommerceCatalogProduct,
  type BigCommerceOrder,
  type BigCommerceOrderProduct,
} from "@/lib/bigcommerce";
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

const DEFAULT_MAX_PAGES = 40; // 40 × 250 = 10,000 orders per run max
const PAGE_SIZE = 250;
const MAX_PRODUCT_PAGES = 20; // 20 × 250 = 5,000 products per run max
const BACKFILL_DAYS = 365;
const OVERLAP_MS = 60 * 60 * 1000; // min_date_modified overlap (clock skew)

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

// ─── Status mapping ─────────────────────────────────────────────────────────

/**
 * BigCommerce status_id → canonical status (docs: Order Statuses).
 *  - 0 Incomplete / 6 Declined / 5 Cancelled → cancelled: not sales,
 *    and "cancelled" is what rollups exclude from revenue. An
 *    incomplete order (reached payment, never completed) counting
 *    as revenue would corrupt profit numbers.
 *  - 1 Pending / 7 Awaiting Payment / 12 Manual Verification
 *    Required → pending (checkout done or not, money unconfirmed).
 *  - 4 Refunded → refunded; 14 Partially Refunded → fulfilled with
 *    refundAmount carrying the partial amount (full-refund override
 *    in mapBigCommerceOrder).
 *  - 2 Shipped / 3 Partially Shipped / 8 Awaiting Pickup /
 *    9 Awaiting Shipment / 10 Completed / 11 Awaiting Fulfillment /
 *    13 Disputed → fulfilled (paid sales; raw status is preserved
 *    in fulfillmentStatus).
 * Unknown ids fall back to pending, never fulfilled.
 */
export const BIGCOMMERCE_STATUS_MAP: Readonly<Record<number, OrderStatus>> = {
  0: "cancelled",
  1: "pending",
  2: "fulfilled",
  3: "fulfilled",
  4: "refunded",
  5: "cancelled",
  6: "cancelled",
  7: "pending",
  8: "fulfilled",
  9: "fulfilled",
  10: "fulfilled",
  11: "fulfilled",
  12: "pending",
  13: "fulfilled",
  14: "fulfilled",
};

export function mapBigCommerceStatus(
  order: Pick<BigCommerceOrder, "status_id" | "is_deleted">,
  refundAmount = 0,
  totalIncTax = 0
): OrderStatus {
  if (order.is_deleted) return "cancelled";
  const mapped =
    order.status_id !== undefined
      ? BIGCOMMERCE_STATUS_MAP[order.status_id] ?? "pending"
      : "pending";
  if (
    mapped === "fulfilled" &&
    refundAmount > 0 &&
    totalIncTax > 0 &&
    refundAmount >= totalIncTax
  ) {
    return "refunded";
  }
  return mapped;
}

// ─── COGS maps ──────────────────────────────────────────────────────────────

export interface BigCommerceCogsMaps {
  bySku: Map<string, number>;
  byProductId: Map<string, number>;
}

/** Merchant COGS lookup maps for a store (sku + BigCommerce product id → unit cost). */
export async function loadBigCommerceCogsMaps(
  storeId: string,
  teamId: string
): Promise<BigCommerceCogsMaps> {
  const bySku = new Map<string, number>();
  const byProductId = new Map<string, number>();
  const products = await ProductModel.find({
    storeId: new mongoose.Types.ObjectId(storeId),
    teamId: new mongoose.Types.ObjectId(teamId),
  })
    .select("sku externalId defaultCogs")
    .lean();
  for (const prod of products) {
    const cogs = prod.defaultCogs ?? 0;
    if (prod.sku) bySku.set(prod.sku.trim().toLowerCase(), cogs);
    if (prod.externalId) byProductId.set(String(prod.externalId), cogs);
  }
  return { bySku, byProductId };
}

// ─── Order → normalized order ───────────────────────────────────────────────

/**
 * Map one BigCommerce order (+ its products, when fetched) onto the
 * normalized order contract. Pure. `products === undefined` means
 * "not fetched/failed": lineItems and totalCogs stay undefined so
 * partial-merge preserves whatever is stored.
 */
export function mapBigCommerceOrder(
  order: BigCommerceOrder,
  products: BigCommerceOrderProduct[] | undefined,
  ctx: {
    teamId: string;
    storeId: string;
    storeCurrency?: string;
    cogs?: BigCommerceCogsMaps;
    importedFrom?: "api" | "webhook";
  }
): NormalizedOrderInput {
  const taxes = bcMoney(order.total_tax);
  const discounts =
    bcMoney(order.discount_amount) > 0
      ? bcMoney(order.discount_amount)
      : bcMoney(order.coupon_discount);
  const shippingRevenue = bcMoney(order.shipping_cost_ex_tax);
  // total_ex_tax is authoritative (incl. shipping/handling/wrapping,
  // net of discounts, store-credit/gift-certificate effects as
  // BigCommerce computed them). Fall back to the component sum only
  // when it is absent.
  const grossRevenue =
    order.total_ex_tax !== undefined && order.total_ex_tax !== null && order.total_ex_tax !== ""
      ? bcMoney(order.total_ex_tax)
      : round2(
          bcMoney(order.subtotal_ex_tax) +
            shippingRevenue +
            bcMoney(order.handling_cost_ex_tax) +
            bcMoney(order.wrapping_cost_ex_tax) -
            discounts
        );
  const refundAmount = bcMoney(order.refunded_amount);
  const totalIncTax = bcMoney(order.total_inc_tax);

  const lineItems = products?.map((li) => {
    const quantity =
      typeof li.quantity === "number" && li.quantity > 0 ? li.quantity : 1;
    const sku = li.sku?.trim() || undefined;
    const productId = li.product_id ? String(li.product_id) : undefined;
    const cogs =
      (sku ? ctx.cogs?.bySku.get(sku.toLowerCase()) : undefined) ??
      (productId ? ctx.cogs?.byProductId.get(productId) : undefined) ??
      0;
    const totalRevenue = bcMoney(li.total_ex_tax);
    return {
      productId,
      sku,
      name: li.name ?? "Item",
      quantity,
      price: quantity > 0 ? round2(totalRevenue / quantity) : bcMoney(li.price_ex_tax),
      cogs,
      totalRevenue,
      totalCogs: round2(cogs * quantity),
    };
  });
  const totalCogs = lineItems
    ? round2(lineItems.reduce((sum, li) => sum + li.totalCogs, 0))
    : undefined;

  const orderDate = order.date_created ? new Date(order.date_created) : new Date();
  const billing = order.billing_address;
  const customerName =
    [billing?.first_name, billing?.last_name].filter(Boolean).join(" ").trim() ||
    undefined;

  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: String(order.id),
    orderNumber: String(order.id),
    orderDate: Number.isNaN(orderDate.getTime()) ? new Date() : orderDate,
    currency: (
      order.currency_code ||
      order.default_currency_code ||
      ctx.storeCurrency ||
      "USD"
    ).toUpperCase(),
    status: mapBigCommerceStatus(order, refundAmount, totalIncTax),
    grossRevenue,
    discounts,
    shippingRevenue,
    totalCogs,
    // No fee in the payload — undefined preserves merchant-entered
    // fees instead of wiping them to 0 (see header).
    transactionFees: undefined,
    taxes,
    refundAmount,
    lineItems,
    customerId: order.customer_id ? String(order.customer_id) : undefined,
    customerEmail: billing?.email || undefined,
    customerName,
    customerPhone: billing?.phone || undefined,
    // v2 order payloads carry billing_address inline; shipping
    // addresses are a sub-resource we do not fetch per order, so
    // shipping geo stays unset rather than copying billing into it.
    billingCity: billing?.city || undefined,
    billingPostalCode: billing?.zip || undefined,
    browserIp: order.ip_address || undefined,
    paymentMethod: order.payment_method || undefined,
    fulfillmentStatus: order.status || undefined,
    source: "bigcommerce",
    importedFrom: ctx.importedFrom ?? "api",
  };
}

// ─── Catalogue sync ─────────────────────────────────────────────────────────

/** Partial $set for one catalogue product — never merchant COGS. Pure. */
export function catalogProductSet(
  product: BigCommerceCatalogProduct,
  storeCurrency?: string
): Record<string, unknown> {
  const set: Record<string, unknown> = {
    name: product.name?.trim() || `Product ${product.id}`,
    isActive: product.is_visible !== false,
  };
  if (product.sku?.trim()) set.sku = product.sku.trim();
  const image =
    product.images?.find((i) => i.is_thumbnail) ?? product.images?.[0];
  const imageUrl = image?.url_standard || image?.url_thumbnail;
  if (imageUrl) set.imageUrl = imageUrl;
  if (storeCurrency) set.currency = storeCurrency;
  return set;
}

/**
 * Upsert the product catalogue (partial $set: name/sku/image/currency/
 * isActive only — merchant defaultCogs/variantCogs are never touched).
 * Best-effort: a catalogue failure must not fail the order sync.
 */
export async function syncBigCommerceProducts(
  storeHash: string,
  accessToken: string,
  storeId: string,
  teamId: string,
  storeCurrency?: string
): Promise<number> {
  let synced = 0;
  for (let page = 1; page <= MAX_PRODUCT_PAGES; page++) {
    const body = await bigCommerceGetJson<BigCommerceCatalogPage>(
      storeHash,
      accessToken,
      `/v3/catalog/products?limit=${PAGE_SIZE}&page=${page}&include=images`
    );
    const products = body?.data ?? [];
    for (const product of products) {
      await ProductModel.findOneAndUpdate(
        {
          teamId: new mongoose.Types.ObjectId(teamId),
          storeId: new mongoose.Types.ObjectId(storeId),
          externalId: String(product.id),
        },
        {
          $set: catalogProductSet(product, storeCurrency),
          $setOnInsert: {
            teamId: new mongoose.Types.ObjectId(teamId),
            storeId: new mongoose.Types.ObjectId(storeId),
            externalId: String(product.id),
            defaultCogs: 0,
            variantCogs: [],
          },
        },
        { upsert: true }
      );
      synced++;
    }
    const totalPages = body?.meta?.pagination?.total_pages;
    if (products.length < PAGE_SIZE) break;
    if (totalPages !== undefined && page >= totalPages) break;
  }
  return synced;
}

// ─── Single-order ingest (webhook path) ─────────────────────────────────────

/**
 * Fetch + upsert one order by id for an already-loaded store.
 * Throws on hard failure (webhook route answers 500 so BigCommerce
 * retries); a missing order (deleted between event and fetch)
 * resolves quietly.
 */
export async function ingestBigCommerceOrder(opts: {
  storeId: string;
  teamId: string;
  storeHash: string;
  accessToken: string;
  orderId: string | number;
  storeCurrency?: string;
}): Promise<void> {
  const order = await getBigCommerceOrder(
    opts.storeHash,
    opts.accessToken,
    opts.orderId
  );
  if (!order) {
    logger.warn("bigcommerce webhook order not found (deleted?)", {
      storeId: opts.storeId,
      orderId: String(opts.orderId),
    });
    return;
  }
  let products: BigCommerceOrderProduct[] | undefined;
  try {
    products = await getBigCommerceOrderProducts(
      opts.storeHash,
      opts.accessToken,
      order.id
    );
  } catch (e) {
    if (e instanceof BigCommerceApiError && e.code === "RECONNECT_REQUIRED") throw e;
    logger.warn(
      "bigcommerce order products fetch failed; upserting without line items",
      { orderId: order.id },
      toLogError(e)
    );
  }
  const cogs = await loadBigCommerceCogsMaps(opts.storeId, opts.teamId).catch(
    () => undefined
  );
  await upsertNormalizedOrder(
    mapBigCommerceOrder(order, products, {
      teamId: opts.teamId,
      storeId: opts.storeId,
      storeCurrency: opts.storeCurrency,
      cogs,
      importedFrom: "webhook",
    })
  );
}

// ─── Main sync ──────────────────────────────────────────────────────────────

export async function syncBigCommerceStore(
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
    platform: "bigcommerce",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "bigcommerce")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }

  const accessToken = safeDecrypt(store.accessToken);
  const storeHash = store.externalShopId;
  if (!accessToken || !isStoreHash(storeHash)) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "BigCommerce token or store hash missing — reconnect the store.",
    });
    throw new Error("BigCommerce credentials missing or corrupt");
  }

  const watermarkStart = new Date();
  const since = options.since ?? store.lastSyncAt ?? undefined;
  const incremental = !!since;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;

  await StoreModel.findByIdAndUpdate(storeId, {
    syncStatus: "syncing",
    syncError: null,
    syncStartedAt: watermarkStart,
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
    // Catalogue first so COGS maps include fresh products; non-fatal
    // (except reconnect-required, which dooms orders too).
    try {
      await syncBigCommerceProducts(
        storeHash,
        accessToken,
        storeId,
        teamId,
        store.currency ?? undefined
      );
    } catch (e) {
      if (e instanceof BigCommerceApiError && e.code === "RECONNECT_REQUIRED") throw e;
      logger.warn("bigcommerce catalogue sync failed (continuing with orders)", { storeId }, toLogError(e));
    }
    const cogs = await loadBigCommerceCogsMaps(storeId, teamId).catch(() => ({
      bySku: new Map<string, number>(),
      byProductId: new Map<string, number>(),
    }));

    const tracker = await resolveOrderCapTracker(teamId, options);

    const windowParams = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (since) {
      windowParams.set(
        "min_date_modified",
        new Date(since.getTime() - OVERLAP_MS).toUTCString()
      );
    } else {
      windowParams.set(
        "min_date_created",
        new Date(watermarkStart.getTime() - BACKFILL_DAYS * 24 * 60 * 60 * 1000).toUTCString()
      );
    }

    let truncated = false;
    for (let page = 1; page <= maxPages; page++) {
      const params = new URLSearchParams(windowParams);
      params.set("page", String(page));
      const data = await bigCommerceGetJson<BigCommerceOrder[]>(
        storeHash,
        accessToken,
        `/v2/orders?${params.toString()}`
      );
      result.pages++;
      const orders = Array.isArray(data) ? data : []; // 204 → null → []

      for (const order of orders) {
        try {
          let products: BigCommerceOrderProduct[] | undefined;
          try {
            products = await getBigCommerceOrderProducts(
              storeHash,
              accessToken,
              order.id
            );
          } catch (e) {
            if (e instanceof BigCommerceApiError && e.code === "RECONNECT_REQUIRED") throw e;
            logger.warn(
              "bigcommerce order products fetch failed; upserting without line items",
              { orderId: order.id },
              toLogError(e)
            );
          }
          const mapped = mapBigCommerceOrder(order, products, {
            teamId,
            storeId,
            storeCurrency: store.currency ?? undefined,
            cogs,
          });
          if (!(await admitOrder(tracker, mapped))) continue;
          await upsertNormalizedOrder(mapped);
          result.synced++;
        } catch (e) {
          if (e instanceof BigCommerceApiError && e.code === "RECONNECT_REQUIRED") throw e;
          result.skipped++;
          logger.warn(
            "bigcommerce order upsert failed",
            { orderId: order.id },
            toLogError(e)
          );
        }
      }

      await StoreModel.findByIdAndUpdate(storeId, {
        syncPages: result.pages,
        syncSyncedCount: result.synced,
      }).catch(() => undefined);

      if (orders.length < PAGE_SIZE) break;
      if (page === maxPages) truncated = true;
    }

    const totalOrders = await OrderModel.countDocuments({
      teamId: store.teamId,
      storeId: store._id,
    });
    // Watermark = run start, advanced only on a complete window: a
    // truncated/capped run re-scans the same window next time instead of
    // silently skipping the orders it never reached.
    const outcome = planSyncOutcome(tracker, { truncated });
    result.overLimit = outcome.overLimit;
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: outcome.syncStatus,
      ...(outcome.advanceWatermark ? { lastSyncAt: watermarkStart } : {}),
      ordersCount: totalOrders,
      syncPages: result.pages,
      syncSyncedCount: result.synced,
      syncError: outcome.syncError,
    });

    logger.info("bigcommerce sync complete", {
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
      err instanceof BigCommerceApiError
        ? err.code === "RECONNECT_REQUIRED"
          ? "BigCommerce rejected the access token — reconnect the store."
          : `BigCommerce API error ${err.status || err.code}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("bigcommerce sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
