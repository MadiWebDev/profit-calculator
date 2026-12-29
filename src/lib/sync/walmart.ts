/**
 * Walmart Marketplace order sync — server-side library (no HTTP hop).
 *
 * No order webhooks are wired, so this polling sync is the update
 * path: cron dispatch (src/lib/sync/dispatch.ts) and the manual sync
 * route pick it up via the one loader entry, and the OAuth callback
 * runs it once via after() for the initial backfill.
 *
 * Properties (mirrors the Etsy sync bookkeeping pattern):
 *  - Window: GET /v3/orders filters by createdStartDate only — there
 *    is no modified-since filter — so incremental runs re-scan from
 *    (lastSyncAt − 45 days) to catch status/refund changes on recent
 *    orders; upserts are idempotent and the plan cap only counts
 *    newly created orders. First run backfills 180 days, the API's
 *    documented availability limit (older orders cannot be fetched).
 *  - Watermark = sync start time. lastSyncAt advances to the
 *    watermark ONLY when the order scan completed; a truncated
 *    (page-bounded) scan leaves lastSyncAt untouched so the next run
 *    re-scans instead of silently skipping unseen orders.
 *  - Idempotent upserts via upsertNormalizedOrder (partial-merge:
 *    undefined preserves; merchant costs 0-preserve).
 *  - Plan caps: enforced in-module via plan-guard (effective plan
 *    limit unless { orderCap } overrides); updates to already-imported
 *    orders always apply. Blocked orders are counted in
 *    result.overLimit, never deleted, and hold the watermark.
 *
 * Money contract (src/lib/profit-engine.ts): grossRevenue is
 * tax-exclusive, net of discounts, shipping charged included. Each
 * order line's charges are line totals, tax-exclusive, with tax in
 * charge.tax.taxAmount → grossRevenue = Σ chargeAmount (discounts
 * signed negative), taxes = Σ taxAmount (pass-through), discounts /
 * shippingRevenue are memos. refundAmount is the tax-exclusive
 * refunded charge total (it subtracts from tax-exclusive gross).
 *
 * Fees — honest limits: order payloads carry NO commission. Referral
 * commission posts later in the reconciliation report
 * (GET /v3/report/reconreport/reconFileJson, US ONLY per docs).
 * We fetch recent report dates (availablereconfiles) and sum signed
 * commission rows per Purchase Order # — commission rows are money
 * out (negative), refund commission credits positive — into
 * transactionFees, partial-merged like Etsy's ledger fees. When no
 * recon fee is known (CA/MX always; US before settlement posts, or
 * on any recon failure) transactionFees is left undefined so a
 * previously recorded fee is preserved (first insert defaults 0).
 * Fees are never estimated from commission rates.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import ProductModel from "@/models/Product";
import { logger, toLogError } from "@/lib/logger";
import {
  WALMART_MARKET_CURRENCY,
  WalmartApiError,
  getValidWalmartToken,
  paginateWalmartOrders,
  storeWalmartMarket,
  walmartGetJson,
  walmartMoneyToMajor,
  type WalmartMarket,
  type WalmartOrder,
  type WalmartOrderLine,
  type WalmartOrdersPage,
} from "@/lib/walmart";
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

const DEFAULT_MAX_PAGES = 40; // 40 × 200 = 8,000 orders per run max
const PAGE_SIZE = 200; // documented limit ceiling
/** Orders API availability: only the last 180 days can be fetched. */
const BACKFILL_DAYS = 180;
/** Incremental re-scan overlap (no modified-since filter) + recon look-back. */
const LOOKBACK_DAYS = 45;
/** Bound recon downloads per run (settlement reports are periodic). */
const MAX_RECON_REPORTS = 12;
const RECON_PAGE_RECORDS = 1000; // documented max

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

// ─── Status mapping ─────────────────────────────────────────────────────────

/** Raw line statuses on an order (Created/Acknowledged/Shipped/Delivered/Cancelled). */
export function walmartLineStatuses(order: WalmartOrder): string[] {
  const statuses: string[] = [];
  for (const line of order.orderLines?.orderLine ?? []) {
    for (const s of line.orderLineStatuses?.orderLineStatus ?? []) {
      if (s.status) statuses.push(s.status);
    }
  }
  return statuses;
}

/**
 * Walmart order → canonical status.
 *  - every line Cancelled → cancelled
 *  - tax-exclusive refunds cover the whole gross → refunded
 *  - otherwise fulfilled: a Walmart order is a paid sale at creation
 *    (Created = released for fulfillment); shipped-vs-not is carried
 *    in fulfillmentStatus.
 */
export function mapWalmartStatus(
  order: WalmartOrder,
  refundAmount: number,
  grossRevenue: number
): OrderStatus {
  const statuses = walmartLineStatuses(order);
  if (
    statuses.length > 0 &&
    statuses.every((s) => s.toLowerCase() === "cancelled")
  ) {
    return "cancelled";
  }
  if (refundAmount > 0 && grossRevenue > 0 && refundAmount >= grossRevenue) {
    return "refunded";
  }
  return "fulfilled";
}

/** Most-advanced raw line status, for fulfillmentStatus. */
export function walmartFulfillmentStatus(order: WalmartOrder): string | undefined {
  const rank: Record<string, number> = {
    created: 1,
    acknowledged: 2,
    shipped: 3,
    delivered: 4,
    cancelled: 0,
  };
  let best: string | undefined;
  let bestRank = -1;
  for (const status of walmartLineStatuses(order)) {
    const r = rank[status.toLowerCase()] ?? 1;
    if (r > bestRank) {
      bestRank = r;
      best = status;
    }
  }
  return best?.toLowerCase();
}

// ─── Charge / refund parsing ────────────────────────────────────────────────

export interface WalmartOrderMoney {
  grossRevenue: number;
  discounts: number;
  shippingRevenue: number;
  taxes: number;
  refundAmount: number;
  currency?: string;
}

/**
 * Sum an order's line charges into the money contract. Discount
 * charges arrive signed negative (and/or flagged isDiscount) — the
 * memo is the absolute total, gross takes the signed value. Unknown
 * charge types are customer-paid amounts and join gross signed;
 * their tax joins taxes. Refund charges are summed tax-exclusive.
 */
export function walmartOrderMoney(order: WalmartOrder): WalmartOrderMoney {
  let gross = 0;
  let discounts = 0;
  let shipping = 0;
  let taxes = 0;
  let refunds = 0;
  let currency: string | undefined;

  for (const line of order.orderLines?.orderLine ?? []) {
    for (const charge of line.charges?.charge ?? []) {
      const amount = walmartMoneyToMajor(charge.chargeAmount);
      currency ??= charge.chargeAmount?.currency?.toUpperCase();
      taxes += walmartMoneyToMajor(charge.tax?.taxAmount);
      const type = (charge.chargeType ?? "").toUpperCase();
      if (type === "DISCOUNT" || charge.isDiscount) {
        discounts += Math.abs(amount);
        gross -= Math.abs(amount);
      } else {
        gross += amount;
        if (type === "SHIPPING") shipping += amount;
      }
    }
    for (const rc of line.refund?.refundCharges?.refundCharge ?? []) {
      refunds += Math.abs(walmartMoneyToMajor(rc.charge?.chargeAmount));
    }
  }

  return {
    grossRevenue: round2(gross),
    discounts: round2(discounts),
    shippingRevenue: round2(shipping),
    taxes: round2(taxes),
    refundAmount: round2(refunds),
    currency,
  };
}

function lineQuantity(line: WalmartOrderLine): number {
  const qty = Number.parseFloat(line.orderLineQuantity?.amount ?? "");
  return Number.isFinite(qty) && qty > 0 ? qty : 1;
}

/** Product-charge line total (tax-exclusive, before discounts). */
function lineProductTotal(line: WalmartOrderLine): number {
  let total = 0;
  for (const charge of line.charges?.charge ?? []) {
    if ((charge.chargeType ?? "").toUpperCase() === "PRODUCT") {
      total += walmartMoneyToMajor(charge.chargeAmount);
    }
  }
  return round2(total);
}

// ─── Recon report fees (US only) ────────────────────────────────────────────

/** One reconFileJson row: human column names → string values. */
export type WalmartReconRow = Record<string, string | undefined>;

/**
 * Commission rows are the per-order referral fee. Amount Type values
 * include "Commission on Product" / "Commission on Shipping";
 * tax-withheld and product/shipping/tax rows are NOT fees.
 */
export function isWalmartCommissionRow(row: WalmartReconRow): boolean {
  const amountType = row["Amount Type"] ?? "";
  return /commission/i.test(amountType) && !/tax/i.test(amountType);
}

export interface ReconFeeResult {
  /** purchaseOrderId → net commission fee (major units, positive = cost). */
  feesByPurchaseOrder: Map<string, number>;
  /** Commission rows with no Purchase Order # (not allocated). */
  unlinkedRows: number;
}

/**
 * Parse recon rows into per-order fees. Amounts are signed as money
 * movement toward Total Payable: commission charged is negative,
 * commission credited back on a refund is positive, so the fee is
 * the negated signed sum. Rows without a Purchase Order # are
 * counted, never allocated by guesswork.
 */
export function parseReconFees(rows: WalmartReconRow[]): ReconFeeResult {
  const feesByPurchaseOrder = new Map<string, number>();
  let unlinkedRows = 0;
  for (const row of rows) {
    if (!isWalmartCommissionRow(row)) continue;
    const amount = Number.parseFloat((row["Amount"] ?? "").replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount === 0) continue;
    const po = row["Purchase Order #"]?.trim();
    if (!po) {
      unlinkedRows++;
      continue;
    }
    feesByPurchaseOrder.set(
      po,
      round2((feesByPurchaseOrder.get(po) ?? 0) - amount)
    );
  }
  return { feesByPurchaseOrder, unlinkedRows };
}

/**
 * Report dates from availablereconfiles, defensively: the payload
 * shape is loosely documented, so accept an array of date strings,
 * an object wrapping one, or rows carrying a date-ish field.
 * Returns YYYYMMDD strings, newest first.
 */
export function parseReconReportDates(payload: unknown): string[] {
  const dates = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      const m = value.match(/(\d{4})-?(\d{2})-?(\d{2})/);
      if (m) dates.add(`${m[1]}${m[2]}${m[3]}`);
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        if (/date/i.test(key)) visit(v);
        else if (Array.isArray(v)) visit(v);
      }
    }
  };
  visit(payload);
  return [...dates].sort().reverse();
}

interface ReconJsonPage {
  reportData?: WalmartReconRow[];
  nextOffset?: number;
  totalRecords?: number;
}

/**
 * Best-effort commission fees from recent recon reports (US only).
 * Any failure returns an empty map — fees stay unknown this run and
 * order import proceeds (same contract as Etsy's ledger pass).
 */
export async function fetchWalmartReconFees(opts: {
  accessToken: string;
  market: WalmartMarket;
  sellerId: string;
  since: Date;
}): Promise<Map<string, number>> {
  if (opts.market !== "us") return new Map();

  const available = await walmartGetJson<unknown>(
    `/v3/report/reconreport/availablereconfiles?partnerid=${encodeURIComponent(
      opts.sellerId
    )}&reportversion=v1`,
    opts.accessToken,
    opts.market
  );
  const sinceKey = opts.since.toISOString().slice(0, 10).replace(/-/g, "");
  const reportDates = parseReconReportDates(available)
    .filter((d) => d >= sinceKey)
    .slice(0, MAX_RECON_REPORTS);

  const rows: WalmartReconRow[] = [];
  for (const reportDate of reportDates) {
    let offset = 0;
    // nextOffset pagination; bound pages so a bad cursor can't loop.
    for (let page = 0; page < 50; page++) {
      const params = new URLSearchParams({
        reportDate,
        offset: String(offset),
        noOfRecords: String(RECON_PAGE_RECORDS),
      });
      const data = await walmartGetJson<ReconJsonPage>(
        `/v3/report/reconreport/reconFileJson?${params}`,
        opts.accessToken,
        opts.market
      );
      const batch = data.reportData ?? [];
      rows.push(...batch);
      const next = data.nextOffset;
      if (
        batch.length === 0 ||
        typeof next !== "number" ||
        next <= offset ||
        batch.length < RECON_PAGE_RECORDS
      ) {
        break;
      }
      offset = next;
    }
  }

  const parsed = parseReconFees(rows);
  if (parsed.unlinkedRows > 0) {
    logger.warn("walmart recon commission rows without purchase order not allocated", {
      unlinkedRows: parsed.unlinkedRows,
    });
  }
  return parsed.feesByPurchaseOrder;
}

// ─── Order → normalized order ───────────────────────────────────────────────

export interface MapWalmartOrderContext {
  teamId: string;
  storeId: string;
  storeCurrency: string;
  /** Recon commission for this order; undefined = unknown (preserve). */
  transactionFees?: number;
  /** COGS per unit by SKU (merchant-entered). */
  cogsBySku?: Map<string, number>;
}

export function mapWalmartOrder(
  order: WalmartOrder,
  ctx: MapWalmartOrderContext
): NormalizedOrderInput {
  const money = walmartOrderMoney(order);
  const address = order.shippingInfo?.postalAddress;

  const lineItems = (order.orderLines?.orderLine ?? []).map((line) => {
    const quantity = lineQuantity(line);
    const productTotal = lineProductTotal(line);
    const sku = line.item?.sku ?? undefined;
    // COGS: merchant-entered by SKU; else 0 (0-preserves any
    // merchant-entered totalCogs on re-sync).
    const cogs = (sku ? ctx.cogsBySku?.get(sku) : undefined) ?? 0;
    return {
      sku,
      name: line.item?.productName ?? "Walmart item",
      quantity,
      price: round2(productTotal / quantity),
      cogs,
      totalRevenue: productTotal,
      totalCogs: round2(cogs * quantity),
    };
  });
  const totalCogs = round2(lineItems.reduce((sum, li) => sum + li.totalCogs, 0));

  const tracking = (order.orderLines?.orderLine ?? [])
    .flatMap((l) => l.orderLineStatuses?.orderLineStatus ?? [])
    .find((s) => s.trackingInfo?.trackingNumber)?.trackingInfo;

  return {
    teamId: ctx.teamId,
    storeId: ctx.storeId,
    externalId: order.purchaseOrderId,
    orderNumber: order.customerOrderId ?? order.purchaseOrderId,
    orderDate: order.orderDate ? new Date(order.orderDate) : new Date(),
    currency: money.currency || ctx.storeCurrency,
    status: mapWalmartStatus(order, money.refundAmount, money.grossRevenue),
    grossRevenue: money.grossRevenue,
    discounts: money.discounts,
    shippingRevenue: money.shippingRevenue,
    totalCogs,
    // Undefined when no recon commission is known — preserves any
    // previously recorded fee instead of wiping it to 0.
    transactionFees: ctx.transactionFees,
    taxes: money.taxes,
    refundAmount: money.refundAmount,
    lineItems,
    customerEmail: order.customerEmailId ?? undefined,
    customerName: address?.name ?? undefined,
    customerPhone: order.shippingInfo?.phone ?? undefined,
    shippingCity: address?.city ?? undefined,
    shippingPostalCode: address?.postalCode ?? undefined,
    shippingCountry: address?.country ?? undefined,
    fulfillmentStatus: walmartFulfillmentStatus(order),
    trackingNumber: tracking?.trackingNumber ?? undefined,
    trackingCompany:
      tracking?.carrierName?.carrier ??
      tracking?.carrierName?.otherCarrier ??
      undefined,
    source: "walmart",
    importedFrom: "api",
  };
}

// ─── Main sync ──────────────────────────────────────────────────────────────

export async function syncWalmartStore(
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
    platform: "walmart",
    isActive: true,
  });
  if (!store) throw new Error("Store not found");
  if (await pauseStoreIfPlanPaused(storeId, teamId, "walmart")) {
    return pausedStoreResult(storeId, !!(options.since ?? store.lastSyncAt));
  }
  if (!store.externalShopId) {
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: "Walmart seller id missing — reconnect the store.",
    });
    throw new Error("Walmart seller id missing");
  }
  const sellerId = store.externalShopId;
  const market = storeWalmartMarket(store);

  // Watermark captured before any fetching: orders created after
  // this instant are picked up by the next run's re-scan window.
  const watermark = new Date();
  const since = options.since ?? store.lastSyncAt ?? undefined;
  const incremental = !!since;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const windowStart = since
    ? new Date(since.getTime() - LOOKBACK_DAYS * 86_400_000)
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
    const accessToken = await getValidWalmartToken(store);

    // ── Recon commission fees (best-effort, US only: a recon failure
    //    must not block order import) ──────────────────────────────
    let feesByPurchaseOrder = new Map<string, number>();
    try {
      feesByPurchaseOrder = await fetchWalmartReconFees({
        accessToken,
        market,
        sellerId,
        since: incremental
          ? new Date(watermark.getTime() - LOOKBACK_DAYS * 86_400_000)
          : windowStart,
      });
    } catch (e) {
      logger.warn(
        "walmart recon fetch failed; syncing orders without fees this run",
        { storeId: result.storeId, market },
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
      logger.warn("walmart cogs map from DB failed (continuing with 0 COGS)", {}, toLogError(e));
    }

    const tracker = await resolveOrderCapTracker(teamId, options);

    // ── Orders (cursor pagination, page-bounded) ───────────────────
    const seenPurchaseOrderIds = new Set<string>();
    const firstParams = new URLSearchParams({
      createdStartDate: windowStart.toISOString(),
      createdEndDate: watermark.toISOString(),
      limit: String(PAGE_SIZE),
    });
    let truncated = false;

    // Fetch page-by-page (not via paginateWalmartOrders) so orders
    // upsert as they arrive and progress persists on long scans.
    let path: string | null = `/v3/orders?${firstParams}`;
    while (path !== null && result.pages < maxPages) {
      const page: WalmartOrdersPage = await walmartGetJson<WalmartOrdersPage>(
        path,
        accessToken,
        market
      );
      result.pages++;
      const orders = page.list?.elements?.order ?? [];

      // Which of these already exist? Cap blocks only NEW imports;
      // status/refund updates to imported orders always apply.
      let existingIds = new Set<string>();
      if (tracker.limit !== -1 && orders.length > 0) {
        const existing = await OrderModel.find({
          teamId: store.teamId,
          storeId: store._id,
          externalId: { $in: orders.map((o) => o.purchaseOrderId) },
        })
          .select("externalId")
          .lean();
        existingIds = new Set(existing.map((o) => o.externalId));
      }

      for (const order of orders) {
        seenPurchaseOrderIds.add(order.purchaseOrderId);
        try {
          const mapped = mapWalmartOrder(order, {
            teamId,
            storeId,
            storeCurrency: store.currency ?? WALMART_MARKET_CURRENCY[market],
            transactionFees: feesByPurchaseOrder.get(order.purchaseOrderId),
            cogsBySku,
          });
          if (!(await admitOrder(tracker, { ...mapped, existingIds }))) {
            continue;
          }
          await upsertNormalizedOrder(mapped);
          result.synced++;
        } catch (e) {
          result.skipped++;
          logger.warn(
            "walmart order upsert failed",
            { purchaseOrderId: order.purchaseOrderId },
            toLogError(e)
          );
        }
      }

      await StoreModel.findByIdAndUpdate(storeId, {
        syncPages: result.pages,
        syncSyncedCount: result.synced,
      }).catch(() => undefined);

      const nextCursor = page.list?.meta?.nextCursor;
      if (!nextCursor) break;
      if (result.pages >= maxPages) {
        truncated = true;
        break;
      }
      path = nextCursor.startsWith("?")
        ? `/v3/orders${nextCursor}`
        : `/v3/orders?${nextCursor}`;
    }

    // ── Late-fee pass: recon commission for orders not in this run's
    //    scan (settlement posted after the order synced).
    //    Partial-merge upsert touches transactionFees only. ─────────
    for (const [purchaseOrderId, fees] of feesByPurchaseOrder) {
      if (seenPurchaseOrderIds.has(purchaseOrderId)) continue;
      try {
        const existing = await OrderModel.findOne({
          teamId: store.teamId,
          storeId: store._id,
          externalId: purchaseOrderId,
        })
          .select("orderDate currency transactionFees")
          .lean();
        if (!existing || existing.transactionFees === fees) continue;
        await upsertNormalizedOrder({
          teamId,
          storeId,
          externalId: purchaseOrderId,
          orderDate: existing.orderDate,
          currency: existing.currency,
          transactionFees: fees,
        });
        result.synced++;
      } catch (e) {
        logger.warn("walmart late-fee update failed", { purchaseOrderId }, toLogError(e));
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
      logger.warn("walmart sync truncated at maxPages; watermark not advanced", {
        storeId: result.storeId,
        pages: result.pages,
        maxPages,
      });
    }

    logger.info("walmart sync complete", {
      storeId: result.storeId,
      market,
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
      err instanceof WalmartApiError
        ? `Walmart API error ${err.status || err.code}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "Sync failed";
    await StoreModel.findByIdAndUpdate(storeId, {
      syncStatus: "error",
      syncError: message,
    });
    logger.error("walmart sync failed", toLogError(err), { storeId: result.storeId });
    throw err;
  }
}

// Re-exported for tests / callers that paginate outside a full sync.
export { paginateWalmartOrders };
