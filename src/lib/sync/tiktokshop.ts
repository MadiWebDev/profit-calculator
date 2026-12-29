/**
 * TikTok Shop order sync — server-side library (no HTTP hop).
 *
 * Update paths: this polling sync (cron dispatch + manual sync route
 * via src/lib/sync/dispatch.ts, initial backfill from the OAuth
 * callback) and the ORDER_STATUS_CHANGE webhook
 * (src/app/api/webhooks/tiktokshop/route.ts), which re-fetches the
 * single order and upserts it through the same mapper.
 *
 * Properties (mirrors the Etsy/Amazon sync bookkeeping pattern):
 *  - Incremental: Store.lastSyncAt → update_time_ge on orders/search.
 *    First run backfills create_time_ge = 365 days ago, bounded by
 *    maxPages (default 40 × 100 = 4,000 orders).
 *  - Watermark = sync start time. lastSyncAt advances to the
 *    watermark ONLY when the order scan completed; a truncated
 *    (page-bounded) scan leaves lastSyncAt untouched so the next run
 *    re-scans instead of silently skipping unseen orders. (TikTok
 *    notes update_time may exceed the search range while data
 *    refreshes mid-search — the watermark + idempotent upsert makes
 *    that harmless.)
 *  - Idempotent upserts via upsertNormalizedOrder (partial-merge:
 *    undefined preserves; merchant costs 0-preserve).
 *  - Plan caps: enforced in-module via plan-guard (effective plan
 *    limit unless { orderCap } overrides); over-cap new orders are
 *    counted in result.overLimit, never deleted, and hold the watermark.
 *
 * Money contract (src/lib/profit-engine.ts): grossRevenue is
 * tax-exclusive, net of discounts, shipping charged included →
 * total_amount − tax − retail_delivery_fee (the documented identity
 * total_amount = sub_total + shipping_fee + tax + retail_delivery_fee;
 * the retail delivery fee is a buyer-paid pass-through, counted in
 * taxes). discounts (seller + platform product discounts) and
 * shippingRevenue (buyer-paid shipping_fee) are memos; buyer-paid
 * tax passes through. Fallback when total_amount is absent:
 * sub_total + shipping_fee. Honest limits: in markets where prices
 * are tax-inclusive and payment.tax is absent (parts of SEA), the
 * embedded tax cannot be separated and stays in grossRevenue;
 * platform-funded discounts the platform later reimburses the seller
 * are not added back (gross is what the buyer paid); buyer service
 * fees in a few markets (ID/TH) may sit inside total_amount.
 *
 * Fees — honest limits: order payloads carry NO seller fee fields.
 * Platform commission / referral / transaction / affiliate fees are
 * deducted at settlement and reported per order in Finance statement
 * transactions (fee_tax_amount, signed: charges negative). We fetch
 * statements for the window (backfill 365d; incremental: 45-day
 * lookback from the watermark, like Etsy's ledger window), aggregate
 * fee_tax_amount per order_id (ORDER transactions plus adjustments
 * linked via adjustment_order_id), and partial-merge the absolute
 * total into transactionFees. fee_tax_amount also bundles
 * fee-related taxes the platform deducts (VAT on fees, import duty
 * on cross-border orders) — it is the real settled deduction, so it
 * is reported whole rather than split by guessing. Net settled
 * shipping cost (shipping_cost_amount) is NOT written to
 * shippingCost: that field is merchant-owned and a platform net
 * figure would clobber merchant-entered costs. Refunds come from
 * supplementary_component.customer_refund_amount when present.
 * Aggregation is window-scoped: a fee adjustment settling more than
 * the lookback after the order's main settlement transaction can
 * replace rather than add to the recorded total (same documented
 * limit as the Amazon finances pass). When no settled fee is known,
 * transactionFees/refundAmount stay undefined so previously recorded
 * values are preserved (first insert defaults 0) — fees are never
 * estimated from a rate card.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { logger, toLogError } from "@/lib/logger";
import {
  TikTokShopApiError,
  getTikTokShopAuthorizedShops,
  getTikTokShopStatementTransactionsPage,
  getValidTikTokShopToken,
  listTikTokShopStatementsPage,
  paginateTikTokShop,
  parseTikTokMoney,
  searchTikTokShopOrdersPage,
  type TikTokShopOrder,
  type TikTokShopStatementTransaction,
} from "@/lib/tiktokshop";
import { upsertNormalizedOrder, type NormalizedOrderInput } from "@/lib/sync/order-upsert";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  pausedStoreResult,
  planSyncOutcome,
  resolveOrderCapTracker,
} from "@/lib/sync/plan-guard";
import {
  mapOrderStatus,
  type OrderStatus,
  type StatusMap,
  type SyncOptions,
  type SyncResult,
} from "@/lib/sync/types";

export type { SyncOptions, SyncResult } from "@/lib/sync/types";

const DEFAULT_MAX_PAGES = 40; // 40 × 100 = 4,000 orders per run max
const PAGE_SIZE = 100;
const BACKFILL_DAYS = 365;
/** Statement look-back on incremental runs, to catch late settlements. */
const FEE_LOOKBACK_DAYS = 45;
/** Fee-scan page budget (statements are daily; backfill spans a year). */
const MAX_FEE_PAGES = 400;

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

// ─── Status mapping ─────────────────────────────────────────────────────────

/**
 * TikTok Shop order status → canonical status. Paid/fulfilling/
 * delivered orders are completed sales in enum terms (shipped-vs-not
 * is carried in fulfillmentStatus); there is no refunded order
 * status — refunds arrive via settlement (refundAmount) and returns.
 */
export const TIKTOK_SHOP_STATUS_MAP: StatusMap = {
  UNPAID: "pending",
  ON_HOLD: "pending",
  AWAITING_SHIPMENT: "fulfilled",
  PARTIALLY_SHIPPING: "fulfilled",
  AWAITING_COLLECTION: "fulfilled",
  IN_TRANSIT: "fulfilled",
  DELIVERED: "fulfilled",
  COMPLETED: "fulfilled",
  CANCELLED: "cancelled",
};

export function mapTikTokShopStatus(order: TikTokShopOrder): OrderStatus {
  return mapOrderStatus(TIKTOK_SHOP_STATUS_MAP, order.status, "fulfilled");
}

// ─── Statement fee parsing ──────────────────────────────────────────────────

export interface TikTokShopOrderFees {
  /** Absolute settled platform fees+fee-taxes for the order. */
  transactionFees: number;
  /** Buyer refund reported at settlement; undefined = unknown. */
  refundAmount?: number;
}

/**
 * Aggregate statement transactions into per-order fees. ORDER
 * transactions link via order_id; adjustments (CHARGE_BACK,
 * PLATFORM_PENALTY, commission adjustments, …) link via
 * adjustment_order_id when present. RESERVE rows and unlinked
 * adjustments are not per-order fees and are skipped — never
 * allocated by guessing. fee_tax_amount is signed (charges
 * negative, credits positive); the recorded fee is the absolute
 * net, floored at 0 (a net credit is not a negative fee).
 */
export function parseStatementFees(
  transactions: TikTokShopStatementTransaction[]
): Map<string, TikTokShopOrderFees> {
  const feeSumByOrder = new Map<string, number>();
  const refundByOrder = new Map<string, number>();

  for (const tx of transactions) {
    const orderId =
      tx.type === "ORDER"
        ? tx.order_id
        : tx.type === "RESERVE"
          ? undefined
          : (tx.adjustment_order_id ?? tx.order_id);
    if (!orderId) continue;

    if (tx.fee_tax_amount !== undefined) {
      feeSumByOrder.set(
        orderId,
        round2((feeSumByOrder.get(orderId) ?? 0) + parseTikTokMoney(tx.fee_tax_amount))
      );
    }
    const refund = tx.supplementary_component?.customer_refund_amount;
    if (refund !== undefined) {
      const amount = Math.abs(parseTikTokMoney(refund));
      if (amount > 0) {
        refundByOrder.set(
          orderId,
          round2((refundByOrder.get(orderId) ?? 0) + amount)
        );
      }
    }
  }

  const result = new Map<string, TikTokShopOrderFees>();
  for (const orderId of new Set([...feeSumByOrder.keys(), ...refundByOrder.keys()])) {
    const feeSum = feeSumByOrder.get(orderId);
    result.set(orderId, {
      transactionFees:
        feeSum === undefined ? 0 : Math.max(0, round2(-feeSum)),
      refundAmount: refundByOrder.get(orderId),
    });
  }
  return result;
}

// ─── Order → normalized order ───────────────────────────────────────────────

export interface MapTikTokShopOrderContext {
  teamId: string;
  storeId: string;
  storeCurrency?: string;
  /** Settled fees for this order; undefined = unknown (preserve). */
  transactionFees?: number;
  /** Settled refund for this order; undefined = unknown (preserve). */
  refundAmount?: number;
  /** COGS per unit by seller_sku and/or sku_id/product_id (merchant-entered). */
  cogsBySku?: Map<string, number>;
  cogsByExternalId?: Map<string, number>;
  importedFrom?: "api" | "webhook";
}

export function mapTikTokShopOrder(
  order: TikTokShopOrder,
  ctx: MapTikTokShopOrderContext
): NormalizedOrderInput {
  const payment = order.payment ?? {};
  const subTotal = parseTikTokMoney(payment.sub_total);
  const shippingRevenue = parseTikTokMoney(payment.shipping_fee);
  const tax = parseTikTokMoney(payment.tax);
  const retailDeliveryFee = parseTikTokMoney(payment.retail_delivery_fee);
  const totalAmount =
    payment.total_amount !== undefined
      ? parseTikTokMoney(payment.total_amount)
      : undefined;
  // Tax-exclusive, discount-net, shipping-included (money contract).
  const grossRevenue =
    totalAmount !== undefined
      ? round2(totalAmount - tax - retailDeliveryFee)
      : round2(subTotal + shippingRevenue);
  const discounts = round2(
    parseTikTokMoney(payment.seller_discount) +
      parseTikTokMoney(payment.platform_discount)
  );
  const currency =
    payment.currency?.toUpperCase() || ctx.storeCurrency || "USD";

  // Each line_items entry is ONE unit (no quantity field); aggregate
  // identical SKUs so quantity/COGS read naturally. Cancelled lines
  // of a partially-cancelled order are excluded (payment totals
  // already exclude them); if every line is cancelled, keep them for
  // the record of a cancelled order.
  const rawItems = order.line_items ?? [];
  const activeItems = rawItems.filter(
    (li) => li.display_status !== "CANCELLED"
  );
  const itemsToMap = activeItems.length > 0 ? activeItems : rawItems;

  interface Agg {
    productId?: string;
    sku?: string;
    name: string;
    quantity: number;
    price: number;
    cogs: number;
  }
  const byKey = new Map<string, Agg>();
  for (const li of itemsToMap) {
    const price = parseTikTokMoney(li.sale_price);
    const key = `${li.sku_id ?? li.product_id ?? li.seller_sku ?? li.product_name ?? "item"}|${price}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.quantity++;
      continue;
    }
    const cogs =
      (li.seller_sku ? ctx.cogsBySku?.get(li.seller_sku) : undefined) ??
      (li.sku_id ? ctx.cogsByExternalId?.get(li.sku_id) : undefined) ??
      (li.product_id ? ctx.cogsByExternalId?.get(li.product_id) : undefined) ??
      0;
    byKey.set(key, {
      productId: li.product_id ?? li.sku_id,
      sku: li.seller_sku ?? undefined,
      name: li.sku_name
        ? `${li.product_name ?? "TikTok Shop item"} — ${li.sku_name}`
        : (li.product_name ?? "TikTok Shop item"),
      quantity: 1,
      price,
      cogs,
    });
  }
  const lineItems = [...byKey.values()].map((li) => ({
    productId: li.productId,
    sku: li.sku,
    name: li.name,
    quantity: li.quantity,
    price: li.price,
    cogs: li.cogs,
    totalRevenue: round2(li.price * li.quantity),
    totalCogs: round2(li.cogs * li.quantity),
  }));
  const totalCogs = round2(
    lineItems.reduce((sum, li) => sum + li.totalCogs, 0)
  );

  const address = order.recipient_address;
  // district_info runs country → … → city; the last entry is the most
  // specific (city/district). post_town covers the UK.
  const city =
    address?.post_town ??
    address?.district_info?.[address.district_info.length - 1]?.address_name;

  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: String(order.id),
    orderNumber: String(order.id),
    orderDate: order.create_time
      ? new Date(order.create_time * 1000)
      : new Date(),
    currency,
    status: mapTikTokShopStatus(order),
    grossRevenue,
    discounts,
    shippingRevenue,
    totalCogs,
    // Undefined when no settled fee/refund is known — preserves any
    // previously recorded values instead of wiping them to 0.
    transactionFees: ctx.transactionFees,
    taxes: round2(tax + retailDeliveryFee),
    refundAmount: ctx.refundAmount,
    lineItems,
    customerId: order.user_id ? String(order.user_id) : undefined,
    customerEmail: order.buyer_email ?? undefined,
    customerName: address?.name ?? undefined,
    customerPhone: address?.phone_number ?? undefined,
    shippingCity: city ?? undefined,
    shippingPostalCode: address?.postal_code ?? undefined,
    shippingCountry: address?.region_code ?? undefined,
    paymentMethod: order.payment_method_name ?? undefined,
    fulfillmentStatus: order.status ?? undefined,
    trackingNumber: order.tracking_number ?? undefined,
    trackingCompany: order.shipping_provider ?? undefined,
    source: "tiktokshop",
    importedFrom: ctx.importedFrom ?? "api",
  };
}

// ─── COGS maps ──────────────────────────────────────────────────────────────

export interface TikTokShopCogsMaps {
  cogsBySku: Map<string, number>;
  cogsByExternalId: Map<string, number>;
}

/** Merchant-entered COGS by seller SKU / TikTok sku_id / product_id. */
export async function loadTikTokShopCogsMaps(
  storeId: string,
  teamId: string
): Promise<TikTokShopCogsMaps> {
  const cogsBySku = new Map<string, number>();
  const cogsByExternalId = new Map<string, number>();
  const products = await ProductModel.find({
    storeId: new mongoose.Types.ObjectId(storeId),
    teamId: new mongoose.Types.ObjectId(teamId),
  })
    .select("sku externalId defaultCogs variantCogs")
    .lean();
  for (const prod of products) {
    if (prod.sku && prod.defaultCogs) cogsBySku.set(prod.sku, prod.defaultCogs);
    if (prod.externalId && prod.defaultCogs) {
      cogsByExternalId.set(prod.externalId, prod.defaultCogs);
    }
    for (const v of prod.variantCogs ?? []) {
      if (v.variantId && v.cogs) cogsByExternalId.set(v.variantId, v.cogs);
    }
  }
  return { cogsBySku, cogsByExternalId };
}

// ─── Main sync ──────────────────────────────────────────────────────────────

export async function syncTikTokShopStore(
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
    platform: "tiktokshop",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "tiktokshop")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }
  if (!store.externalShopId) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "TikTok Shop id missing — reconnect the store.",
    });
    throw new Error("TikTok Shop id missing");
  }

  // Watermark captured before any fetching: orders updated after
  // this instant are picked up by the next incremental run.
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
    const accessToken = await getValidTikTokShopToken(store);

    // ── Shop cipher (stored at connect; re-resolve if missing) ────
    let shopCipher = (store.metadata as Record<string, unknown> | undefined)
      ?.shopCipher;
    if (typeof shopCipher !== "string" || !shopCipher) {
      const shops = await getTikTokShopAuthorizedShops(accessToken);
      const match = shops.find((s) => s.shopId === store.externalShopId);
      if (!match) {
        throw new TikTokShopApiError(
          "TikTok Shop authorization no longer covers this shop — reconnect the store.",
          401,
          "API_ERROR"
        );
      }
      shopCipher = match.cipher;
      await StoreModel.findByIdAndUpdate(storeId, {
        metadata: { ...(store.metadata ?? {}), shopCipher, region: match.region },
        ...(match.region ? { marketplaceId: match.region } : {}),
      });
    }

    // ── Settlement fees (best-effort: a finance failure must not
    //    block order import; fees simply stay unknown this run) ───
    let feesByOrder = new Map<string, TikTokShopOrderFees>();
    try {
      const feeWindowStart = incremental
        ? new Date(watermark.getTime() - FEE_LOOKBACK_DAYS * 86_400_000)
        : new Date(watermark.getTime() - BACKFILL_DAYS * 86_400_000);
      let feePages = 0;
      let feeTruncated = false;
      const transactions: TikTokShopStatementTransaction[] = [];

      const statements = await paginateTikTokShop(
        async (pageToken) => {
          const page = await listTikTokShopStatementsPage({
            accessToken,
            shopCipher: shopCipher as string,
            statementTimeGe: Math.floor(feeWindowStart.getTime() / 1000),
            statementTimeLt: Math.floor(watermark.getTime() / 1000),
            pageSize: PAGE_SIZE,
            pageToken,
          });
          return { items: page.statements, nextPageToken: page.nextPageToken };
        },
        { maxPages: MAX_FEE_PAGES }
      );
      feePages += statements.pages;
      feeTruncated = statements.truncated;

      for (const statement of statements.items) {
        if (feePages >= MAX_FEE_PAGES) {
          feeTruncated = true;
          break;
        }
        const txPage = await paginateTikTokShop(
          async (pageToken) => {
            const page = await getTikTokShopStatementTransactionsPage({
              accessToken,
              shopCipher: shopCipher as string,
              statementId: statement.id,
              pageSize: PAGE_SIZE,
              pageToken,
            });
            return {
              items: page.transactions,
              nextPageToken: page.nextPageToken,
            };
          },
          { maxPages: MAX_FEE_PAGES - feePages }
        );
        feePages += txPage.pages;
        if (txPage.truncated) feeTruncated = true;
        transactions.push(...txPage.items);
      }

      feesByOrder = parseStatementFees(transactions);
      if (feeTruncated) {
        logger.warn(
          "tiktokshop fee scan truncated at page budget; fees may be partial this run",
          { storeId: result.storeId, feePages, statements: statements.items.length }
        );
      }
    } catch (e) {
      logger.warn(
        "tiktokshop statement fetch failed; syncing orders without fees this run",
        { storeId: result.storeId },
        toLogError(e)
      );
    }

    // ── COGS maps from merchant-entered products ───────────────────
    let cogs: TikTokShopCogsMaps = {
      cogsBySku: new Map(),
      cogsByExternalId: new Map(),
    };
    try {
      cogs = await loadTikTokShopCogsMaps(storeId, teamId);
    } catch (e) {
      logger.warn("tiktokshop cogs map from DB failed (continuing with 0 COGS)", {}, toLogError(e));
    }

    const tracker = await resolveOrderCapTracker(teamId, options);

    // ── Orders ─────────────────────────────────────────────────────
    const body = since
      ? { update_time_ge: Math.floor(since.getTime() / 1000) }
      : {
          create_time_ge: Math.floor(
            (watermark.getTime() - BACKFILL_DAYS * 86_400_000) / 1000
          ),
        };
    const seenOrderIds = new Set<string>();
    let truncated = false;
    let pageToken: string | undefined;

    while (result.pages < maxPages) {
      const page = await searchTikTokShopOrdersPage({
        accessToken,
        shopCipher: shopCipher as string,
        body,
        pageSize: PAGE_SIZE,
        pageToken,
        sortField: since ? "update_time" : "create_time",
      });
      result.pages++;

      for (const order of page.orders) {
        seenOrderIds.add(String(order.id));
        try {
          const fees = feesByOrder.get(String(order.id));
          const mapped = mapTikTokShopOrder(order, {
            teamId,
            storeId,
            storeCurrency: store.currency ?? undefined,
            transactionFees: fees?.transactionFees,
            refundAmount: fees?.refundAmount,
            cogsBySku: cogs.cogsBySku,
            cogsByExternalId: cogs.cogsByExternalId,
          });
          if (!(await admitOrder(tracker, mapped))) continue;
          await upsertNormalizedOrder(mapped);
          result.synced++;
        } catch (e) {
          result.skipped++;
          logger.warn(
            "tiktokshop order upsert failed",
            { orderId: order.id },
            toLogError(e)
          );
        }
      }

      await StoreModel.findByIdAndUpdate(storeId, {
        syncPages: result.pages,
        syncSyncedCount: result.synced,
      }).catch(() => undefined);

      if (!page.nextPageToken) break;
      if (result.pages >= maxPages) {
        truncated = true;
        break;
      }
      pageToken = page.nextPageToken;
    }

    // ── Late-fee pass: settled fees for orders not in this run's
    //    scan (settlement posted after the order synced).
    //    Partial-merge upsert touches fees/refund only. ────────────
    for (const [orderId, fees] of feesByOrder) {
      if (seenOrderIds.has(orderId)) continue;
      try {
        const existing = await OrderModel.findOne({
          teamId: store.teamId,
          storeId: store._id,
          externalId: orderId,
        })
          .select("orderDate currency transactionFees refundAmount")
          .lean();
        if (!existing) continue;
        if (
          existing.transactionFees === fees.transactionFees &&
          (fees.refundAmount === undefined ||
            existing.refundAmount === fees.refundAmount)
        ) {
          continue;
        }
        await upsertNormalizedOrder({
          teamId,
          storeId,
          externalId: orderId,
          orderDate: existing.orderDate,
          currency: existing.currency,
          transactionFees: fees.transactionFees,
          refundAmount: fees.refundAmount,
        });
        result.synced++;
      } catch (e) {
        logger.warn("tiktokshop late-fee update failed", { orderId }, toLogError(e));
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
      logger.warn("tiktokshop sync truncated at maxPages; watermark not advanced", {
        storeId: result.storeId,
        pages: result.pages,
        maxPages,
      });
    }

    logger.info("tiktokshop sync complete", {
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
      err instanceof TikTokShopApiError
        ? `TikTok Shop API error ${err.status || err.code}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("tiktokshop sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
