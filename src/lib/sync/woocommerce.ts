/**
 * WooCommerce order + catalogue sync — server-side library (no HTTP hop).
 *
 * Called from the connect route via `after()` (initial sync), the manual
 * sync route and cron through src/lib/sync/dispatch.ts.
 *
 * Properties:
 *  - Incremental via `modified_after` (with a 1h overlap for clock skew;
 *    upserts are idempotent). First run backfills 365 days via `after`.
 *  - Paginated with X-WP-TotalPages, bounded by maxPages. The watermark
 *    (Store.lastSyncAt) is the run's start time and only advances when
 *    the whole window was fetched — a truncated or plan-capped run keeps
 *    the old watermark so nothing is silently skipped.
 *  - Orders write through upsertNormalizedOrder (partial-merge): money
 *    contract grossRevenue = total − total_tax (tax-exclusive, shipping
 *    charged included, net of discounts), discounts/shippingRevenue are
 *    memos, taxes pass through, fee_lines → transactionFees.
 *  - Fees honesty: WooCommerce core does not report payment-gateway fees
 *    (Stripe/PayPal fees live in gateway plugins/meta we don't read), so
 *    transactionFees is exactly Σ fee_lines.total — often 0. We never
 *    invent a gateway fee.
 *  - Catalogue: Woo is the one platform where product sync is cheap, so
 *    each run also upserts products (name/sku/image) with a partial $set
 *    that never overwrites merchant defaultCogs/variantCogs. Variations
 *    are not synced (parent products only).
 *
 * Credentials: consumer key = safeDecrypt(Store.accessToken), consumer
 * secret = safeDecrypt(Store.refreshToken) — see src/lib/woocommerce.ts.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { safeDecrypt } from "@/lib/encryption";
import { logger, toLogError } from "@/lib/logger";
import {
  normalizeWooStoreUrl,
  parseTotalPages,
  wooFetch,
  WooApiError,
  type WooCredentials,
} from "@/lib/woocommerce";
import { upsertNormalizedOrder, type NormalizedOrderInput } from "@/lib/sync/order-upsert";
import { mapOrderStatus, type OrderStatus, type StatusMap, type SyncOptions, type SyncResult } from "@/lib/sync/types";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  pausedStoreResult,
  planSyncOutcome,
  resolveOrderCapTracker,
} from "@/lib/sync/plan-guard";

export type { SyncOptions, SyncResult } from "@/lib/sync/types";

const DEFAULT_MAX_PAGES = 40; // 40 × 100 = 4,000 orders per run max
const MAX_PRODUCT_PAGES = 20; // 20 × 100 = 2,000 products per run max
const BACKFILL_DAYS = 365;
const OVERLAP_MS = 60 * 60 * 1000; // modified_after overlap (clock skew)

// ─── WooCommerce shapes (partial) ────────────────────────────────────────────

export interface WooOrder {
  id: number;
  number?: string;
  status?: string;
  currency?: string;
  date_created?: string;
  date_created_gmt?: string;
  total?: string;
  total_tax?: string;
  discount_total?: string;
  shipping_total?: string;
  customer_id?: number;
  payment_method?: string;
  payment_method_title?: string;
  billing?: {
    first_name?: string; last_name?: string; email?: string; phone?: string;
    city?: string; postcode?: string; country?: string;
  };
  shipping?: {
    first_name?: string; last_name?: string;
    city?: string; postcode?: string; country?: string;
  };
  line_items?: Array<{
    product_id?: number;
    variation_id?: number;
    sku?: string;
    name?: string;
    quantity?: number;
    total?: string;
    subtotal?: string;
    price?: number | string;
  }>;
  fee_lines?: Array<{ total?: string }>;
  refunds?: Array<{ id?: number; total?: string }>;
}

export interface WooProduct {
  id: number;
  name?: string;
  sku?: string;
  status?: string;
  images?: Array<{ src?: string }>;
}

const WOO_STATUS_MAP: StatusMap = {
  completed: "fulfilled",
  processing: "fulfilled",
  pending: "pending",
  "on-hold": "pending",
  cancelled: "cancelled",
  failed: "cancelled",
  refunded: "refunded",
};

export function mapWooStatus(status: string | null | undefined): OrderStatus {
  return mapOrderStatus(WOO_STATUS_MAP, status, "pending");
}

const money = (v: string | number | undefined | null): number => {
  const n = typeof v === "number" ? v : parseFloat(v ?? "0");
  return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0;
};

export interface WooCogsMaps {
  bySku: Map<string, number>;
  byProductId: Map<string, number>;
}

/** Merchant COGS lookup maps for a store (sku + Woo product id → unit cost). */
export async function loadWooCogsMaps(storeId: string, teamId: string): Promise<WooCogsMaps> {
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

/** Map one WooCommerce order onto the normalized order contract. Pure. */
export function mapWooOrder(
  order: WooOrder,
  ctx: {
    teamId: string;
    storeId: string;
    storeCurrency?: string;
    cogs?: WooCogsMaps;
    importedFrom?: "api" | "webhook";
  }
): NormalizedOrderInput {
  const taxes = money(order.total_tax);
  const grossRevenue = money(money(order.total) - taxes);

  // fee_lines only — gateway fees are not in Woo core (see header).
  const transactionFees = money(
    (order.fee_lines ?? []).reduce((sum, f) => sum + money(f.total), 0)
  );
  // Refund totals arrive negative ("-10.00").
  const refundAmount = money(
    (order.refunds ?? []).reduce((sum, r) => sum + Math.abs(money(r.total)), 0)
  );

  const lineItems = (order.line_items ?? []).map((li) => {
    const quantity = li.quantity ?? 0;
    const sku = li.sku?.trim() || undefined;
    const productId = li.product_id ? String(li.product_id) : undefined;
    const cogs =
      (sku ? ctx.cogs?.bySku.get(sku.toLowerCase()) : undefined) ??
      (productId ? ctx.cogs?.byProductId.get(productId) : undefined) ??
      0;
    const totalRevenue = money(li.total);
    return {
      productId,
      variantId: li.variation_id ? String(li.variation_id) : undefined,
      sku,
      name: li.name ?? "Item",
      quantity,
      price: quantity > 0 ? money(totalRevenue / quantity) : money(li.price),
      cogs,
      totalRevenue,
      totalCogs: money(cogs * quantity),
    };
  });
  const totalCogs = money(lineItems.reduce((sum, li) => sum + li.totalCogs, 0));

  const dateRaw = order.date_created_gmt ?? order.date_created ?? "";
  const orderDate = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(dateRaw) ? dateRaw : `${dateRaw}Z`);

  const customerName =
    [order.billing?.first_name, order.billing?.last_name].filter(Boolean).join(" ").trim() ||
    [order.shipping?.first_name, order.shipping?.last_name].filter(Boolean).join(" ").trim() ||
    undefined;

  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: String(order.id),
    orderNumber: order.number ? String(order.number) : undefined,
    orderDate: Number.isNaN(orderDate.getTime()) ? new Date() : orderDate,
    currency: (order.currency || ctx.storeCurrency || "USD").toUpperCase(),
    status: mapWooStatus(order.status),
    grossRevenue,
    discounts: money(order.discount_total),
    shippingRevenue: money(order.shipping_total),
    totalCogs,
    transactionFees,
    taxes,
    refundAmount,
    lineItems,
    customerId: order.customer_id ? String(order.customer_id) : undefined,
    customerEmail: order.billing?.email || undefined,
    customerName,
    customerPhone: order.billing?.phone || undefined,
    shippingCity: order.shipping?.city || undefined,
    shippingPostalCode: order.shipping?.postcode || undefined,
    shippingCountry: order.shipping?.country || undefined,
    billingCity: order.billing?.city || undefined,
    billingPostalCode: order.billing?.postcode || undefined,
    paymentMethod: order.payment_method_title || order.payment_method || undefined,
    importedFrom: ctx.importedFrom ?? "api",
  };
}

// ─── Catalogue sync ──────────────────────────────────────────────────────────

/**
 * Upsert the product catalogue (partial $set: name/sku/image/currency/
 * isActive only — merchant defaultCogs/variantCogs are never touched).
 * Best-effort: a catalogue failure must not fail the order sync.
 */
export async function syncWooProducts(
  creds: WooCredentials,
  storeId: string,
  teamId: string,
  storeCurrency?: string
): Promise<number> {
  let synced = 0;
  for (let page = 1; page <= MAX_PRODUCT_PAGES; page++) {
    const { data, headers } = await wooFetch<WooProduct[]>(
      creds,
      `/products?per_page=100&page=${page}&status=any&orderby=id&order=asc`
    );
    const products = Array.isArray(data) ? data : [];
    for (const product of products) {
      const set: Record<string, unknown> = {
        name: product.name?.trim() || `Product ${product.id}`,
        isActive: product.status === "publish",
      };
      if (product.sku?.trim()) set.sku = product.sku.trim();
      if (product.images?.[0]?.src) set.imageUrl = product.images[0].src;
      if (storeCurrency) set.currency = storeCurrency;
      await ProductModel.findOneAndUpdate(
        {
          teamId: new mongoose.Types.ObjectId(teamId),
          storeId: new mongoose.Types.ObjectId(storeId),
          externalId: String(product.id),
        },
        {
          $set: set,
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
    const totalPages = parseTotalPages(headers);
    if (products.length < 100 || (totalPages !== null && page >= totalPages)) break;
  }
  return synced;
}

// ─── Main sync ───────────────────────────────────────────────────────────────

export async function syncWooCommerceStore(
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
    platform: "woocommerce",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "woocommerce")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }

  // Consumer key → accessToken, consumer secret → refreshToken (encrypted).
  const consumerKey = safeDecrypt(store.accessToken);
  const consumerSecret = safeDecrypt(store.refreshToken);
  const metadata = (store.metadata ?? {}) as Record<string, unknown>;
  const rawBase =
    (typeof metadata.siteUrl === "string" && metadata.siteUrl) ||
    (store.domain ? `https://${store.domain}` : "");
  const normalized = normalizeWooStoreUrl(rawBase);
  if (!consumerKey || !consumerSecret || !normalized.ok) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "WooCommerce keys missing or store URL invalid — reconnect the store.",
    });
    throw new Error("WooCommerce credentials missing or corrupt");
  }
  const creds: WooCredentials = {
    baseUrl: normalized.value.baseUrl,
    consumerKey,
    consumerSecret,
  };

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
    // Catalogue first so COGS maps include fresh products; non-fatal.
    try {
      await syncWooProducts(creds, storeId, teamId, store.currency ?? undefined);
    } catch (e) {
      logger.warn("woocommerce catalogue sync failed (continuing with orders)", { storeId }, toLogError(e));
    }
    const cogs = await loadWooCogsMaps(storeId, teamId).catch(() => ({
      bySku: new Map<string, number>(),
      byProductId: new Map<string, number>(),
    }));

    const tracker = await resolveOrderCapTracker(teamId, options);

    const windowParams = new URLSearchParams({
      per_page: "100",
      status: "any",
      orderby: "date",
      order: "asc",
    });
    if (since) {
      windowParams.set(
        "modified_after",
        new Date(since.getTime() - OVERLAP_MS).toISOString()
      );
    } else {
      windowParams.set(
        "after",
        new Date(watermarkStart.getTime() - BACKFILL_DAYS * 24 * 60 * 60 * 1000).toISOString()
      );
    }

    let truncated = false;
    for (let page = 1; page <= maxPages; page++) {
      const params = new URLSearchParams(windowParams);
      params.set("page", String(page));
      const { data, headers } = await wooFetch<WooOrder[]>(creds, `/orders?${params.toString()}`);
      result.pages++;
      const orders = Array.isArray(data) ? data : [];

      for (const order of orders) {
        try {
          const mapped = mapWooOrder(order, {
            teamId,
            storeId,
            storeCurrency: store.currency ?? undefined,
            cogs,
          });
          if (!(await admitOrder(tracker, mapped))) continue;
          await upsertNormalizedOrder(mapped);
          result.synced++;
        } catch (e) {
          result.skipped++;
          logger.warn("woocommerce order upsert failed", { orderId: order.id }, toLogError(e));
        }
      }

      await StoreModel.findByIdAndUpdate(storeId, {
        syncPages: result.pages,
        syncSyncedCount: result.synced,
      }).catch(() => undefined);

      const totalPages = parseTotalPages(headers);
      const hasMore =
        orders.length === 100 && (totalPages === null || page < totalPages);
      if (!hasMore) break;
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

    logger.info("woocommerce sync complete", {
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
      err instanceof WooApiError
        ? err.status === 401 || err.status === 403
          ? "WooCommerce rejected the API keys — reconnect the store with fresh keys."
          : `WooCommerce API error ${err.status || "unreachable"}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("woocommerce sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
