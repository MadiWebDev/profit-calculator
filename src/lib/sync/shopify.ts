/**
 * Shopify order sync — server-side library (no HTTP hop).
 *
 * Called directly from:
 *  - the OAuth callback via `after()` (non-blocking initial sync)
 *  - POST /api/stores/shopify/sync (manual refresh, authenticated)
 *  - the scheduled cron job (Phase 6)
 *
 * Properties:
 *  - Incremental: uses Store.lastSyncAt as updated_at_min on subsequent runs.
 *  - Paginated via the Link header; 429/Retry-After + call-limit backoff.
 *  - Idempotent: orders are upserted by the unique (teamId, storeId, externalId)
 *    index — safe to run twice.
 *  - Plan caps: enforced in-module via plan-guard (effective plan limit
 *    unless { orderCap } overrides); over-cap new orders are counted in
 *    result.overLimit, never deleted, and hold the watermark.
 */

import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import { fetchVariantCostsSafe, fetchShopInfo } from "@/lib/shopify-graphql";
import { safeDecrypt } from "@/lib/encryption";
import { calcOrderProfit } from "@/lib/profit-engine";
import { extendedOtherCosts } from "@/lib/profit-extended";
import { recomputeProfitAfterRefund } from "@/lib/shopify-webhook";
import {
  buildCogsResolver,
  loadCogsRates,
  loadCogsResolver,
  type CogsResolver,
} from "@/lib/cogs";
import { parseUtmFromLandingSite } from "@/lib/meta-ads-hardening";
import { logger, toLogError } from "@/lib/logger";
import {
  SHOPIFY_API_VERSION,
  adminRestBase,
  parseLinkHeader,
  shopifyFetch,
  ShopifyApiError,
} from "@/lib/shopify";

// Shared sync contract lives in ./types; re-exported for existing imports.
export type { SyncOptions, SyncResult } from "@/lib/sync/types";
import type { SyncOptions, SyncResult } from "@/lib/sync/types";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  pausedStoreResult,
  planSyncOutcome,
  resolveOrderCapTracker,
} from "@/lib/sync/plan-guard";

const DEFAULT_MAX_PAGES = 40; // 40 × 250 = 10k orders per run max

// ─── Shopify order shape (partial) ──────────────────────────────────────────

export interface ShopifyOrder {
  id: number;
  name: string;
  created_at: string;
  updated_at?: string;
  currency: string;
  total_price: string;
  subtotal_price: string;
  total_discounts: string;
  total_shipping_price_set?: { shop_money?: { amount?: string } };
  total_tax: string;
  financial_status: string;
  cancelled_at?: string | null;
  refunds?: { id?: number; transactions?: { id?: number; amount?: string }[] }[];
  line_items?: {
    product_id?: number;
    sku?: string;
    title: string;
    quantity: number;
    price: string;
    variant_id?: number;
  }[];
  customer?: { id?: number; email?: string; orders_count?: number };
  email?: string;
  phone?: string;
  shipping_address?: { name?: string; address1?: string; city?: string; zip?: string; country_code?: string };
  billing_address?: { city?: string; zip?: string };
  payment_gateway_names?: string[];
  client_details?: { browser_ip?: string };
  landing_site?: string;
}

// ─── Webhook registration ───────────────────────────────────────────────────

/**
 * Register mandatory + order webhooks on the shop after OAuth connect.
 * Idempotent: Shopify dedupes identical (topic, address) subscriptions;
 * failures are logged, never thrown (connect must not fail because of this).
 */
export async function registerShopifyWebhooks(
  shop: string,
  accessToken: string,
  siteUrl: string
): Promise<void> {
  const topics = [
    // Mandatory GDPR webhooks
    "customers/data_request",
    "customers/redact",
    "shop/redact",
    // App lifecycle
    "app/uninstalled",
    // Order lifecycle for near-real-time profit data
    "orders/create",
    "orders/updated",
    "orders/cancelled",
    "refunds/create",
    // Fulfillment + catalogue (Phase 2)
    "fulfillments/create",
    "fulfillments/update",
    "products/update",
  ];

  for (const topic of topics) {
    const address = `${siteUrl}/api/webhooks/shopify/${topic.replace("/", "-")}`;
    try {
      await shopifyFetch(`${adminRestBase(shop)}/webhooks.json`, accessToken, {
        method: "POST",
        body: JSON.stringify({
          webhook: { topic, address, format: "json" },
        }),
      });
      logger.info("shopify webhook registered", { topic });
    } catch (e) {
      // Non-fatal — Shopify dedupes; a 422 (already exists) is fine too
      logger.warn("shopify webhook registration failed (non-fatal)", { topic }, toLogError(e));
    }
  }
}

// ─── Main sync ──────────────────────────────────────────────────────────────

export async function syncShopifyStore(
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
    platform: "shopify",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "shopify")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }

  const accessToken = safeDecrypt(store.accessToken);
  if (!accessToken) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "Access token missing or corrupt — reconnect the store.",
    });
    throw new Error("Access token missing or corrupt");
  }

  // ── Refresh the store's shop currency from Shopify itself ────────────────
  // Store currency was previously only read at OAuth connect time, so a
  // merchant who later changed their shop currency kept syncing orders
  // against the stale currency whenever an order carried no currency.
  // Best-effort: a failure here must never fail the order sync.
  if (store.domain) {
    try {
      const shopInfo = await fetchShopInfo(store.domain, accessToken);
      const shopCurrency = shopInfo.currency?.toUpperCase().trim();
      if (shopCurrency && shopCurrency !== store.currency) {
        store.currency = shopCurrency;
        await StoreModel.findByIdAndUpdate(storeId, { currency: shopCurrency });
      }
    } catch (e) {
      logger.warn("shopify store currency refresh failed (keeping stored currency)", {}, toLogError(e));
    }
  }

  // ── Incremental window ────────────────────────────────────────────────────
  const since = options.since ?? store.lastSyncAt ?? undefined;
  const incremental = !!since;

  await StoreModel.findByIdAndUpdate(storeId, {
    syncStatus: "syncing",
    syncError: null,
    syncStartedAt: new Date(),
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
    const params = new URLSearchParams({
      status: "any",
      limit: "250",
      fields:
        "id,name,created_at,updated_at,currency,total_price,subtotal_price," +
        "total_discounts,total_shipping_price_set,total_tax,financial_status," +
        "refunds,line_items,customer,email",
    });
    if (since) params.set("updated_at_min", since.toISOString());

    let page: string | null =
      `${adminRestBase(store.domain!)}/orders.json?${params.toString()}`;
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  
    const tracker = await resolveOrderCapTracker(teamId, options);

    // COGS resolution (lib/cogs): landed-cost rules > variant COGS >
    // product rule > defaultCogs > SKU > Shopify GraphQL variant cost,
    // currency-aware (converted or skipped, never applied 1:1 across
    // currencies). Best-effort: failures leave COGS at 0 for the COGS
    // editor / backfill to fill later — never an invented cost.
    let gqlCosts = new Map<string, number>();
    if (store.domain) {
      gqlCosts = await fetchVariantCostsSafe(store.domain, accessToken);
    }
    let cogsResolver: CogsResolver;
    try {
      cogsResolver = await loadCogsResolver({
        teamId,
        storeId,
        shopifyVariantCosts: gqlCosts,
        shopCurrency: store.currency ?? null,
      });
    } catch (e) {
      logger.warn("shopify cogs resolver load failed (GraphQL costs only)", {}, toLogError(e));
      cogsResolver = buildCogsResolver({
        rules: [],
        products: [],
        shopifyVariantCosts: gqlCosts,
        shopCurrency: store.currency ?? null,
        rates: await loadCogsRates(),
      });
    }

    let truncated = false;
    while (page && result.pages < maxPages) {
      const res = await shopifyFetch(page, accessToken);
      result.pages++;

      const data = (await res.json()) as { orders?: ShopifyOrder[] };
      const orders = data.orders ?? [];

      for (const order of orders) {
        try {
          // Existence-aware cap: updates/cancelled always import;
          // new non-cancelled orders consume their orderDate month.
          const admitted = await admitOrder(tracker, {
            teamId,
            storeId,
            externalId: String(order.id),
            orderDate: new Date(order.created_at),
            status: order.cancelled_at
              ? "cancelled"
              : mapShopifyStatus(order.financial_status),
          });
          if (!admitted) continue;
          await upsertShopifyOrder(
            order,
            store._id.toString(),
            teamId,
            store.currency ?? "USD",
            cogsResolver
          );
          result.synced++;
        } catch (e) {
          result.skipped++;
          logger.warn("shopify order upsert failed", { orderId: order.id }, toLogError(e));
        }
      }

      // Sync progress (polled by the dashboard): resumable because a
      // re-run restarts from lastSyncAt and upserts are idempotent.
      await StoreModel.findByIdAndUpdate(storeId, {
        syncPages: result.pages,
        syncSyncedCount: result.synced,
      }).catch(() => undefined);

      const links = parseLinkHeader(res.headers.get("link"));
      page = links.next ?? null;
      if (page && result.pages >= maxPages) truncated = true;
    }

    const totalOrders = await OrderModel.countDocuments({
      teamId: store.teamId,
      storeId: store._id,
    });
    const outcome = planSyncOutcome(tracker, { truncated });
    result.overLimit = outcome.overLimit;
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: outcome.syncStatus,
      // Watermark holds past cap-skipped/truncated orders (plan-guard).
      ...(outcome.advanceWatermark ? { lastSyncAt: new Date() } : {}),
      ordersCount: totalOrders,
      syncPages: result.pages,
      syncSyncedCount: result.synced,
      syncError: outcome.syncError,
    });

    logger.info("shopify sync complete", {
      storeId: result.storeId,
      synced: result.synced,
      skipped: result.skipped,
      overLimit: result.overLimit,
      pages: result.pages,
      incremental,
    });
    return result;
  } catch (err) {
    // Sanitized error — never include tokens or raw bodies
    const message =
      err instanceof ShopifyApiError
        ? `Shopify API error ${err.status}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("shopify sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}

// ─── Order upsert ───────────────────────────────────────────────────────────

const p = (v: string | undefined | null): number => {
  const n = parseFloat(v ?? "0");
  return Number.isFinite(n) ? n : 0;
};

export function mapShopifyStatus(
  financialStatus: string
): "pending" | "fulfilled" | "refunded" | "cancelled" {
  const map: Record<string, "pending" | "fulfilled" | "refunded" | "cancelled"> = {
    paid: "fulfilled",
    pending: "pending",
    partially_paid: "pending",
    refunded: "refunded",
    voided: "cancelled",
    partially_refunded: "fulfilled",
    authorized: "pending",
  };
  return map[financialStatus] ?? "fulfilled";
}

export async function upsertShopifyOrder(
  order: ShopifyOrder,
  storeId: string,
  teamId: string,
  storeCurrency: string,
  cogsSource?: Map<string, number> | CogsResolver
): Promise<void> {
  // Webhook deliveries pass no source: load the store resolver so
  // defaultCogs / landed-cost rules apply there too, not just in sync.
  // A plain Map is the legacy variant-cost map (shop currency).
  const resolver: CogsResolver =
    cogsSource && !(cogsSource instanceof Map)
      ? cogsSource
      : cogsSource instanceof Map && cogsSource.size > 0
        ? buildCogsResolver({
            rules: [],
            products: [],
            shopifyVariantCosts: cogsSource,
            shopCurrency: storeCurrency,
            rates:
              (order.currency || storeCurrency) === storeCurrency
                ? null
                : await loadCogsRates(),
          })
        : await loadCogsResolver({
            teamId,
            storeId,
            shopCurrency: storeCurrency,
            orderCurrency: order.currency || storeCurrency,
          }).catch(() =>
            buildCogsResolver({ rules: [], products: [], rates: null })
          );
  // Money contract (see profit-engine.ts): grossRevenue is tax-exclusive and
  // already net of discounts; discounts/shippingRevenue/taxes are memos.
  const taxes = p(order.total_tax);
  const grossRevenue = p(order.total_price) - taxes;
  const discounts = p(order.total_discounts);
  const shippingRevenue = p(order.total_shipping_price_set?.shop_money?.amount);
  const currency = order.currency || storeCurrency;

  const teamOid = new mongoose.Types.ObjectId(teamId);
  const storeOid = new mongoose.Types.ObjectId(storeId);
  const key = { teamId: teamOid, storeId: storeOid, externalId: String(order.id) };

  // Partial-merge (like sync/order-upsert): Shopify's order payload does
  // not carry merchant-entered shippingCost / transactionFees /
  // adSpendAllocated / chargebacks / extended costs. Re-sync must
  // preserve those, never hard-write 0 over them.
  const existing = await OrderModel.findOne(key).lean();

  // Refunds: the payload total is absolute, and the refund ids in it are
  // recorded so a refunds/create delivery for the same refund cannot
  // increment on top. If a refunds/create already claimed a refund this
  // (stale) payload does not list yet, keep the larger stored total and
  // the union of ids instead of overwriting the claim away.
  const payloadRefundIds = (order.refunds ?? [])
    .map((r) => (r.id != null ? String(r.id) : null))
    .filter((v): v is string => v !== null);
  const payloadRefundAmount = (order.refunds ?? []).reduce(
    (sum, r) =>
      sum + (r.transactions ?? []).reduce((s, tx) => s + p(tx.amount), 0),
    0
  );
  const existingRefundIds: string[] = existing?.appliedRefundIds ?? [];
  const unlistedClaim = existingRefundIds.some(
    (id) => !payloadRefundIds.includes(id)
  );
  const refundAmount =
    unlistedClaim && (existing?.refundAmount ?? 0) > payloadRefundAmount
      ? (existing?.refundAmount ?? 0)
      : payloadRefundAmount;
  const appliedRefundIds = [...new Set([...existingRefundIds, ...payloadRefundIds])];

  // COGS: resolver (rules/defaultCogs/variant/GraphQL, currency-aware)
  // -> previously stored line COGS -> 0. Never invent a cost: an unknown
  // variant honestly reports 0, and a re-sync with no COGS source must
  // not wipe COGS a merchant/backfill already set.
  const existingLineCogs = new Map<string, number>();
  for (const li of existing?.lineItems ?? []) {
    if (li.cogs > 0) {
      existingLineCogs.set(`${li.productId ?? ""}|${li.sku ?? ""}|${li.name}`, li.cogs);
    }
  }
  const lineItems = (order.line_items ?? []).map((li) => {
    const resolved = resolver.resolve(
      {
        productId: li.product_id ? String(li.product_id) : null,
        variantId: li.variant_id ? String(li.variant_id) : null,
        sku: li.sku ?? null,
      },
      currency
    );
    const cogs =
      resolved > 0
        ? resolved
        : (existingLineCogs.get(
            `${li.product_id ? String(li.product_id) : ""}|${li.sku ?? ""}|${li.title}`
          ) ?? 0);
    return {
      productId: li.product_id ? String(li.product_id) : undefined,
      variantId: li.variant_id ? String(li.variant_id) : undefined,
      sku: li.sku ?? undefined,
      name: li.title,
      quantity: li.quantity,
      price: p(li.price),
      cogs,
      totalRevenue: p(li.price) * li.quantity,
      totalCogs: cogs * li.quantity,
    };
  });
  const incomingTotalCogs = lineItems.reduce((sum, li) => sum + li.totalCogs, 0);
  const totalCogs =
    incomingTotalCogs > 0 ? incomingTotalCogs : (existing?.totalCogs ?? 0);

  const shippingCost = existing?.shippingCost ?? 0;
  const transactionFees = existing?.transactionFees ?? 0;
  const adSpendAllocated = existing?.adSpendAllocated ?? 0;
  const chargebackAmount = existing?.chargebackAmount ?? 0;

  const profit = calcOrderProfit({
    grossRevenue,
    discounts,
    shippingRevenue,
    shippingCost,
    totalCogs,
    transactionFees,
    taxes,
    refundAmount,
    chargebackAmount,
    adSpendAllocated,
    // Extended/other costs stay in their own fields; they still reduce
    // stored netProfit (shared breakdown, lib/profit-extended).
    otherCosts: existing ? extendedOtherCosts(existing) : 0,
  });

  await OrderModel.findOneAndUpdate(
    key,
    {
      $set: {
        storeId: storeOid,
        teamId: teamOid,
        externalId: String(order.id),
        orderNumber: order.name,
        orderDate: new Date(order.created_at),
        currency,
        grossRevenue,
        discounts,
        netRevenue: profit.netRevenue,
        totalCogs,
        shippingCost,
        shippingRevenue,
        transactionFees,
        taxes,
        refundAmount,
        appliedRefundIds,
        chargebackAmount,
        adSpendAllocated,
        netProfit: profit.netProfit,
        profitMargin: profit.netMargin,
        lineItems,
        customerId: order.customer?.id ? String(order.customer.id) : undefined,
        customerEmail: order.email ?? order.customer?.email,
        customerName: order.shipping_address?.name,
        customerPhone: order.phone,
        shippingCity: order.shipping_address?.city,
        shippingPostalCode: order.shipping_address?.zip,
        shippingCountry: order.shipping_address?.country_code,
        billingCity: order.billing_address?.city,
        billingPostalCode: order.billing_address?.zip,
        browserIp: order.client_details?.browser_ip,
        landingSite: order.landing_site ?? undefined,
        source: parseUtmFromLandingSite(order.landing_site).utmSource ?? undefined,
        utmCampaign: parseUtmFromLandingSite(order.landing_site).utmCampaign ?? undefined,
        paymentMethod: order.payment_gateway_names?.[0],
        isFirstOrder: (order.customer?.orders_count ?? 1) <= 1,
        // A cancelled order is cancelled regardless of financial status.
        status: order.cancelled_at ? "cancelled" : mapShopifyStatus(order.financial_status),
        importedFrom: "api",
      },
    },
    { upsert: true }
  );
}

/**
 * Apply one Shopify refund (refunds/create) idempotently per refund id.
 *
 * The claim is atomic: the increment only happens when the refund id is
 * not already in appliedRefundIds, so a redelivery, or an
 * orders/updated that already set the absolute total (and recorded the
 * id), cannot double-count. A partial refund keeps the order's status;
 * only a refund covering the full charged total marks it refunded.
 * Returns true when this call applied the refund.
 */
export async function applyShopifyRefund(args: {
  teamId: string | mongoose.Types.ObjectId;
  storeId: string | mongoose.Types.ObjectId;
  orderExternalId: string;
  refundId: string | null;
  amount: number;
}): Promise<boolean> {
  const { orderExternalId, refundId, amount } = args;
  if (!(amount > 0)) return false;
  const key = {
    teamId: new mongoose.Types.ObjectId(String(args.teamId)),
    storeId: new mongoose.Types.ObjectId(String(args.storeId)),
    externalId: orderExternalId,
  };

  const claimed = refundId
    ? await OrderModel.findOneAndUpdate(
        { ...key, appliedRefundIds: { $ne: refundId } },
        { $inc: { refundAmount: amount }, $addToSet: { appliedRefundIds: refundId } },
        { returnDocument: "after" }
      ).lean()
    : await OrderModel.findOneAndUpdate(
        key,
        { $inc: { refundAmount: amount } },
        { returnDocument: "after" }
      ).lean();
  if (!claimed) return false; // unknown order, or refund already applied

  const recomputed = recomputeProfitAfterRefund({
    grossRevenue: claimed.grossRevenue ?? 0,
    refundAmount: claimed.refundAmount ?? 0,
    chargebackAmount: claimed.chargebackAmount ?? 0,
    totalCogs: claimed.totalCogs ?? 0,
    shippingCost: claimed.shippingCost ?? 0,
    transactionFees: claimed.transactionFees ?? 0,
    adSpendAllocated: claimed.adSpendAllocated ?? 0,
    otherCosts: extendedOtherCosts(claimed),
  });
  const chargedTotal = (claimed.grossRevenue ?? 0) + (claimed.taxes ?? 0);
  const fullyRefunded =
    chargedTotal > 0 && (claimed.refundAmount ?? 0) >= chargedTotal - 0.005;
  await OrderModel.updateOne(
    { _id: claimed._id },
    {
      $set: {
        ...recomputed,
        ...(fullyRefunded && claimed.status !== "cancelled"
          ? { status: "refunded" as const }
          : {}),
      },
    }
  );
  return true;
}

export { SHOPIFY_API_VERSION };
