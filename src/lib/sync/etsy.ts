/**
 * Etsy order sync — server-side library (no HTTP hop).
 *
 * Etsy has NO webhooks, so this polling sync is the only update path:
 * cron dispatch (src/lib/sync/dispatch.ts) and the manual sync route
 * pick it up via the one loader entry, and the OAuth callback runs it
 * once via after() for the initial backfill.
 *
 * Properties (mirrors the Shopify sync bookkeeping pattern):
 *  - Incremental: Store.lastSyncAt → min_last_modified on receipts.
 *    First run backfills min_created = 365 days ago, bounded by
 *    maxPages (default 40 × 100 = 4,000 receipts).
 *  - Watermark = sync start time. lastSyncAt advances to the
 *    watermark ONLY when the receipt scan completed; a truncated
 *    (page-bounded) scan leaves lastSyncAt untouched so the next run
 *    re-scans instead of silently skipping unseen receipts.
 *  - Idempotent upserts via upsertNormalizedOrder (partial-merge:
 *    undefined preserves; merchant costs 0-preserve).
 *  - Plan caps: enforced in-module via plan-guard (effective plan
 *    limit unless { orderCap } overrides); over-cap new orders are
 *    counted in result.overLimit, never deleted, and hold the watermark.
 *
 * Money contract (src/lib/profit-engine.ts): grossRevenue is
 * tax-exclusive, net of discounts, shipping charged included →
 * grandtotal − total_tax_cost − total_vat_cost. discounts and
 * shippingRevenue are memos; taxes (sales tax + VAT) pass through.
 *
 * Fees — honest limits: receipts carry NO fee fields. Etsy fees
 * (6.5% transaction fee, payment processing, regulatory operating
 * fee) live in the payment-account ledger. Ledger entries do not
 * reliably carry a receipt reference in the documented shape, so we
 * link an entry to a receipt ONLY when a reference is actually
 * present (receipt_id / reference_id / order_id field, or an
 * explicit "order/receipt #<id>" in the description). Unlinked fee
 * entries are counted and logged, never allocated or estimated —
 * inventing a per-order fee would corrupt profit numbers. When no
 * linked fee is known, transactionFees is left undefined so a
 * previously recorded fee is preserved (first insert defaults 0).
 * Listing/renewal/ads/shipping-label ledger entries are excluded:
 * they are not per-order transaction fees.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { logger, toLogError } from "@/lib/logger";
import {
  EtsyApiError,
  etsyGetJson,
  getValidEtsyToken,
  moneyToMajor,
  paginateEtsy,
  type EtsyLedgerEntry,
  type EtsyPage,
  type EtsyReceipt,
} from "@/lib/etsy";
import { upsertNormalizedOrder, type NormalizedOrderInput } from "@/lib/sync/order-upsert";
import type { OrderStatus, SyncOptions, SyncResult } from "@/lib/sync/types";
import {
  admitOrder,
  pauseStoreIfPlanPaused,
  pausedStoreResult,
  planSyncOutcome,
  resolveOrderCapTracker,
} from "@/lib/sync/plan-guard";

export type { SyncOptions, SyncResult } from "@/lib/sync/types";

const DEFAULT_MAX_PAGES = 40; // 40 × 100 = 4,000 receipts per run max
const PAGE_SIZE = 100;
const BACKFILL_DAYS = 365;
/** Ledger look-back on incremental runs, to catch late-posted fees. */
const FEE_LOOKBACK_DAYS = 45;

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

// ─── Status mapping ─────────────────────────────────────────────────────────

/**
 * Etsy receipt → canonical status.
 *  - canceled (status field / is_canceled, when present) → cancelled
 *  - fully refunded (refund ≥ grandtotal) → refunded
 *  - paid → fulfilled (a paid Etsy order is a completed sale in enum
 *    terms; shipped-vs-not is carried in fulfillmentStatus)
 *  - unpaid → pending
 */
export function mapEtsyStatus(
  receipt: EtsyReceipt,
  refundAmount: number,
  grandtotal: number
): OrderStatus {
  const raw = receipt.status?.toLowerCase();
  if (receipt.is_canceled || raw === "canceled" || raw === "cancelled") {
    return "cancelled";
  }
  if (refundAmount > 0 && grandtotal > 0 && refundAmount >= grandtotal) {
    return "refunded";
  }
  if (raw === "refunded") return "refunded";
  return receipt.is_paid ? "fulfilled" : "pending";
}

/** Sum of refund amounts on a receipt (defensive over payload shapes). */
export function receiptRefundAmount(receipt: EtsyReceipt): number {
  let total = 0;
  for (const refund of receipt.refunds ?? []) {
    const amt = refund.amount ?? refund.refund_amount;
    if (typeof amt === "number" && Number.isFinite(amt)) total += amt;
    else if (amt && typeof amt === "object") total += moneyToMajor(amt);
  }
  return round2(total);
}

// ─── Ledger fee parsing ─────────────────────────────────────────────────────

/** Ledger types/descriptions that are per-order Etsy fees. */
const FEE_PATTERNS: readonly RegExp[] = [
  /transaction[_ ]fee/i,
  /payment[_ ]processing/i,
  /processing[_ ]fee/i,
  /regulatory/i,
];

/** Ledger entries that are explicitly NOT per-order transaction fees. */
const NON_FEE_PATTERNS: readonly RegExp[] = [
  /listing/i,
  /renew/i,
  /shipping[_ ]label/i,
  /etsy[_ ]ads/i,
  /offsite[_ ]ads/i,
  /subscription/i,
  /refund/i,
  /payment[_ ]gross/i,
  /sales[_ ]tax/i,
  /vat/i,
  /deposit/i,
  /payout/i,
];

export function isEtsyFeeEntry(entry: EtsyLedgerEntry): boolean {
  const haystack = `${entry.ledger_type ?? ""} ${entry.description ?? ""}`;
  if (NON_FEE_PATTERNS.some((p) => p.test(haystack))) return false;
  return FEE_PATTERNS.some((p) => p.test(haystack));
}

/**
 * Receipt id a ledger entry references, or null when the entry
 * carries no reliable reference. Checks documented-ish fields first,
 * then an explicit "order/receipt #<digits>" in the description
 * (Etsy's order number is the receipt id). Never guesses from dates
 * or amounts.
 */
export function ledgerEntryReceiptId(entry: EtsyLedgerEntry): string | null {
  for (const v of [entry.receipt_id, entry.reference_id, entry.order_id]) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return String(v);
    if (typeof v === "string" && /^\d+$/.test(v.trim())) return v.trim();
  }
  const m = (entry.description ?? "").match(
    /(?:receipt|order)\s*#?\s*(\d{5,})/i
  );
  return m ? m[1] : null;
}

export interface LedgerFeeResult {
  /** receiptId → total linked fees (major units, positive). */
  feesByReceipt: Map<string, number>;
  /** Fee entries with no reliable receipt reference (not allocated). */
  unlinkedFeeEntries: number;
  unlinkedFeeTotal: number;
}

/**
 * Parse payment-account ledger entries into per-receipt fees.
 * Ledger amounts are signed minor units (fees negative) → major
 * units via /100, absolute value. Zero-decimal currencies are not
 * distinguished in the ledger shape; amounts are still minor units
 * per Etsy's docs, so /100 applies uniformly here.
 */
export function parseLedgerFees(entries: EtsyLedgerEntry[]): LedgerFeeResult {
  const feesByReceipt = new Map<string, number>();
  let unlinkedFeeEntries = 0;
  let unlinkedFeeTotal = 0;

  for (const entry of entries) {
    if (!isEtsyFeeEntry(entry)) continue;
    if (typeof entry.amount !== "number" || !Number.isFinite(entry.amount)) {
      continue;
    }
    const fee = round2(Math.abs(entry.amount) / 100);
    if (fee === 0) continue;
    const receiptId = ledgerEntryReceiptId(entry);
    if (receiptId) {
      feesByReceipt.set(
        receiptId,
        round2((feesByReceipt.get(receiptId) ?? 0) + fee)
      );
    } else {
      unlinkedFeeEntries++;
      unlinkedFeeTotal = round2(unlinkedFeeTotal + fee);
    }
  }
  return { feesByReceipt, unlinkedFeeEntries, unlinkedFeeTotal };
}

// ─── Receipt → normalized order ─────────────────────────────────────────────

export interface MapEtsyReceiptContext {
  teamId: string;
  storeId: string;
  storeCurrency: string;
  /** Linked ledger fees for this receipt; undefined = unknown (preserve). */
  transactionFees?: number;
  /** COGS per unit by SKU and/or listing_id (merchant-entered). */
  cogsBySku?: Map<string, number>;
  cogsByListingId?: Map<string, number>;
}

export function mapEtsyReceipt(
  receipt: EtsyReceipt,
  ctx: MapEtsyReceiptContext
): NormalizedOrderInput {
  const grandtotal = moneyToMajor(receipt.grandtotal);
  const taxes = round2(
    moneyToMajor(receipt.total_tax_cost) + moneyToMajor(receipt.total_vat_cost)
  );
  // Tax-exclusive, discount-net, shipping-included (money contract).
  const grossRevenue = round2(grandtotal - taxes);
  const discounts = moneyToMajor(receipt.discount_amt);
  const shippingRevenue = moneyToMajor(receipt.total_shipping_cost);
  const refundAmount = receiptRefundAmount(receipt);
  const currency =
    receipt.grandtotal?.currency_code?.toUpperCase() || ctx.storeCurrency;

  const lineItems = (receipt.transactions ?? []).map((tx) => {
    const quantity =
      typeof tx.quantity === "number" && tx.quantity > 0 ? tx.quantity : 1;
    const price = moneyToMajor(tx.price);
    const listingId = tx.listing_id ? String(tx.listing_id) : undefined;
    // COGS: merchant-entered by SKU first, then by listing id; else 0
    // (0-preserves any merchant-entered totalCogs on re-sync).
    const cogs =
      (tx.sku ? ctx.cogsBySku?.get(tx.sku) : undefined) ??
      (listingId ? ctx.cogsByListingId?.get(listingId) : undefined) ??
      0;
    return {
      productId: listingId,
      sku: tx.sku ?? undefined,
      name: tx.title ?? "Etsy item",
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

  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: String(receipt.receipt_id),
    orderNumber: String(receipt.receipt_id),
    orderDate: receipt.create_timestamp
      ? new Date(receipt.create_timestamp * 1000)
      : new Date(),
    currency,
    status: mapEtsyStatus(receipt, refundAmount, grandtotal),
    grossRevenue,
    discounts,
    shippingRevenue,
    totalCogs,
    // Undefined when no linked ledger fee is known — preserves any
    // previously recorded fee instead of wiping it to 0.
    transactionFees: ctx.transactionFees,
    taxes,
    refundAmount,
    lineItems,
    customerId: receipt.buyer_user_id ? String(receipt.buyer_user_id) : undefined,
    customerEmail: receipt.buyer_email ?? undefined,
    customerName: receipt.name ?? undefined,
    shippingCity: receipt.city ?? undefined,
    shippingPostalCode: receipt.zip ?? undefined,
    shippingCountry: receipt.country_iso ?? undefined,
    paymentMethod: receipt.payment_method ?? undefined,
    fulfillmentStatus: receipt.is_shipped ? "shipped" : "unshipped",
    source: "etsy",
    importedFrom: "api",
  };
}

// ─── Main sync ──────────────────────────────────────────────────────────────

export async function syncEtsyStore(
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
    platform: "etsy",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "etsy")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }
  if (!store.externalShopId) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "Etsy shop id missing — reconnect the store.",
    });
    throw new Error("Etsy shop id missing");
  }
  const shopId = store.externalShopId;

  // Watermark captured before any fetching: receipts modified after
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
    const accessToken = await getValidEtsyToken(store);

    // ── Ledger fees (best-effort: a ledger failure must not block
    //    order import; fees simply stay unknown this run) ──────────
    let feesByReceipt = new Map<string, number>();
    try {
      const feeWindowStart = incremental
        ? new Date(watermark.getTime() - FEE_LOOKBACK_DAYS * 86_400_000)
        : new Date(watermark.getTime() - BACKFILL_DAYS * 86_400_000);
      const ledger = await paginateEtsy<EtsyLedgerEntry>(
        (limit, offset) => {
          const params = new URLSearchParams({
            limit: String(limit),
            offset: String(offset),
            min_created: String(Math.floor(feeWindowStart.getTime() / 1000)),
            max_created: String(Math.floor(watermark.getTime() / 1000)),
          });
          return etsyGetJson<EtsyPage<EtsyLedgerEntry>>(
            `/shops/${encodeURIComponent(shopId)}/payment-account/ledger-entries?${params}`,
            accessToken
          );
        },
        { pageSize: PAGE_SIZE, maxPages }
      );
      const parsed = parseLedgerFees(ledger.items);
      feesByReceipt = parsed.feesByReceipt;
      if (parsed.unlinkedFeeEntries > 0) {
        logger.warn(
          "etsy ledger fees without receipt reference were not allocated",
          {
            storeId: result.storeId,
            unlinkedFeeEntries: parsed.unlinkedFeeEntries,
            unlinkedFeeTotal: parsed.unlinkedFeeTotal,
            ledgerTruncated: ledger.truncated,
          }
        );
      }
    } catch (e) {
      logger.warn(
        "etsy ledger fetch failed; syncing receipts without fees this run",
        { storeId: result.storeId },
        toLogError(e)
      );
    }

    // ── COGS maps from merchant-entered products ───────────────────
    const cogsBySku = new Map<string, number>();
    const cogsByListingId = new Map<string, number>();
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
          cogsByListingId.set(prod.externalId, prod.defaultCogs);
        }
        for (const v of prod.variantCogs ?? []) {
          if (v.variantId && v.cogs) cogsByListingId.set(v.variantId, v.cogs);
        }
      }
    } catch (e) {
      logger.warn("etsy cogs map from DB failed (continuing with 0 COGS)", {}, toLogError(e));
    }

    const tracker = await resolveOrderCapTracker(teamId, options);

    // ── Receipts ───────────────────────────────────────────────────
    const seenReceiptIds = new Set<string>();
    let truncated = false;
    let offset = 0;
    while (result.pages < maxPages) {
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(offset),
      });
      if (since) {
        params.set("min_last_modified", String(Math.floor(since.getTime() / 1000)));
      } else {
        params.set(
          "min_created",
          String(Math.floor((watermark.getTime() - BACKFILL_DAYS * 86_400_000) / 1000))
        );
      }
      const page = await etsyGetJson<EtsyPage<EtsyReceipt>>(
        `/shops/${encodeURIComponent(shopId)}/receipts?${params}`,
        accessToken
      );
      result.pages++;
      const receipts = page.results ?? [];

      for (let receipt of receipts) {
        seenReceiptIds.add(String(receipt.receipt_id));
        try {
          // List payloads normally embed transactions; if a payload
          // lacks them, fetch the single receipt defensively.
          if (!Array.isArray(receipt.transactions)) {
            receipt = await etsyGetJson<EtsyReceipt>(
              `/shops/${encodeURIComponent(shopId)}/receipts/${receipt.receipt_id}`,
              accessToken
            );
          }
          const mapped = mapEtsyReceipt(receipt, {
            teamId,
            storeId,
            storeCurrency: store.currency ?? "USD",
            transactionFees: feesByReceipt.get(String(receipt.receipt_id)),
            cogsBySku,
            cogsByListingId,
          });
          if (!(await admitOrder(tracker, mapped))) continue;
          await upsertNormalizedOrder(mapped);
          result.synced++;
        } catch (e) {
          result.skipped++;
          logger.warn(
            "etsy receipt upsert failed",
            { receiptId: receipt.receipt_id },
            toLogError(e)
          );
        }
      }

      await StoreModel.findByIdAndUpdate(storeId, {
        syncPages: result.pages,
        syncSyncedCount: result.synced,
      }).catch(() => undefined);

      if (receipts.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
      if (result.pages >= maxPages) truncated = true;
    }

    // ── Late-fee pass: linked fees for receipts not in this run's
    //    scan (ledger posted after the order synced). Partial-merge
    //    upsert touches transactionFees only. ───────────────────────
    for (const [receiptId, fees] of feesByReceipt) {
      if (seenReceiptIds.has(receiptId)) continue;
      try {
        const existing = await OrderModel.findOne({
          teamId: store.teamId,
          storeId: store._id,
          externalId: receiptId,
        })
          .select("orderDate currency transactionFees")
          .lean();
        if (!existing || existing.transactionFees === fees) continue;
        await upsertNormalizedOrder({
          teamId,
          storeId,
          externalId: receiptId,
          orderDate: existing.orderDate,
          currency: existing.currency,
          transactionFees: fees,
        });
        result.synced++;
      } catch (e) {
        logger.warn("etsy late-fee update failed", { receiptId }, toLogError(e));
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
      logger.warn("etsy sync truncated at maxPages; watermark not advanced", {
        storeId: result.storeId,
        pages: result.pages,
        maxPages,
      });
    }

    logger.info("etsy sync complete", {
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
      err instanceof EtsyApiError
        ? `Etsy API error ${err.status || err.code}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("etsy sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}
