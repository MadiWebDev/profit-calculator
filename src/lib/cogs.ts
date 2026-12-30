/**
 * COGS resolution + backfill — the one place merchant cost data
 * (landed-cost CogsRules, Product.defaultCogs / variantCogs, Shopify
 * variant "cost per item") is turned into per-line order COGS.
 *
 * Precedence (first usable candidate wins):
 *   1. CogsRule for the exact variant
 *   2. Product.variantCogs for the variant
 *   3. CogsRule for the product (all variants)
 *   4. Product.defaultCogs
 *   5. CogsRule / Product matched by SKU
 *   6. Shopify GraphQL variant cost (passed in by the sync)
 *
 * Currency: every candidate carries its own currency. A candidate is
 * usable for an order only when its currency matches the order's, or
 * FX rates are available to convert it. A foreign-currency cost is
 * NEVER applied 1:1 and never silently treated as USD — it is skipped
 * (falling through to the next candidate, else 0 = honestly unknown).
 */
import mongoose from "mongoose";
import CogsRuleModel from "@/models/CogsRule";
import ProductModel from "@/models/Product";
import OrderModel from "@/models/Order";
import { calcOrderProfit, convertCurrency, round, toMoney } from "@/lib/profit-engine";
import { extendedOtherCosts } from "@/lib/profit-extended";
import { getFxRates } from "@/lib/fx";
import { logger, toLogError } from "@/lib/logger";

export interface LandedCostBreakdown {
  supplierCost: number;
  shippingToWarehouse: number;
  importDuties: number;
  packagingCost: number;
  prepCost: number;
  otherLandedCost: number;
}

export function landedCostTotal(b: Partial<LandedCostBreakdown>): number {
  return round(
    toMoney(b.supplierCost) +
      toMoney(b.shippingToWarehouse) +
      toMoney(b.importDuties) +
      toMoney(b.packagingCost) +
      toMoney(b.prepCost) +
      toMoney(b.otherLandedCost),
  );
}

interface CogsCandidate {
  cogs: number;
  currency?: string | null;
}

export interface CogsLineRef {
  productId?: string | null;
  variantId?: string | null;
  sku?: string | null;
}

export interface CogsResolver {
  /** Unit COGS for a line, in the order's currency; 0 = unknown. */
  resolve(line: CogsLineRef, orderCurrency: string): number;
  /** True when any merchant/Shopify cost source exists for the store. */
  hasAny: boolean;
}

const normSku = (sku?: string | null) => (sku ?? "").trim().toLowerCase();

export interface CogsSourceData {
  rules: {
    productId: string;
    variantId?: string | null;
    sku?: string | null;
    cogs: number;
    currency?: string | null;
  }[];
  products: {
    externalId?: string | null;
    sku?: string | null;
    defaultCogs: number;
    currency?: string | null;
    variantCogs?: { variantId: string; cogs: number }[];
  }[];
  /** Shopify GraphQL variant cost-per-item, in shop currency. */
  shopifyVariantCosts?: Map<string, number>;
  shopCurrency?: string | null;
  /** FX rates table (any consistent base); null = conversion unavailable. */
  rates?: Record<string, number> | null;
}

/** Pure resolver construction (unit-testable without a DB). */
export function buildCogsResolver(data: CogsSourceData): CogsResolver {
  const ruleByVariant = new Map<string, CogsCandidate>();
  const ruleByProduct = new Map<string, CogsCandidate>();
  const ruleBySku = new Map<string, CogsCandidate>();
  for (const r of data.rules) {
    if (!(r.cogs > 0)) continue;
    const cand = { cogs: r.cogs, currency: r.currency };
    if (r.variantId) {
      if (!ruleByVariant.has(r.variantId)) ruleByVariant.set(r.variantId, cand);
    } else if (r.productId && !ruleByProduct.has(r.productId)) {
      ruleByProduct.set(r.productId, cand);
    }
    const sku = normSku(r.sku);
    if (sku && !ruleBySku.has(sku)) ruleBySku.set(sku, cand);
  }

  const variantCogs = new Map<string, CogsCandidate>();
  const defaultByProduct = new Map<string, CogsCandidate>();
  const defaultBySku = new Map<string, CogsCandidate>();
  for (const prod of data.products) {
    for (const v of prod.variantCogs ?? []) {
      if (v.cogs > 0 && !variantCogs.has(v.variantId)) {
        variantCogs.set(v.variantId, { cogs: v.cogs, currency: prod.currency });
      }
    }
    if (prod.defaultCogs > 0) {
      const cand = { cogs: prod.defaultCogs, currency: prod.currency };
      if (prod.externalId && !defaultByProduct.has(String(prod.externalId))) {
        defaultByProduct.set(String(prod.externalId), cand);
      }
      const sku = normSku(prod.sku);
      if (sku && !defaultBySku.has(sku)) defaultBySku.set(sku, cand);
    }
  }

  const rates = data.rates ?? null;
  const usable = (cand: CogsCandidate | undefined, orderCurrency: string): number | null => {
    if (!cand || !(cand.cogs > 0)) return null;
    const from = (cand.currency ?? "").toUpperCase().trim();
    const to = orderCurrency.toUpperCase().trim();
    // A cost with no recorded currency cannot be assumed to be the
    // order's currency (and never USD): only usable when we also have
    // no order currency to contradict it — which callers never pass.
    if (!from) return null;
    if (from === to) return round(cand.cogs);
    if (!rates) return null;
    try {
      return convertCurrency(cand.cogs, from, to, rates);
    } catch {
      return null;
    }
  };

  return {
    hasAny:
      ruleByVariant.size + ruleByProduct.size + ruleBySku.size +
        variantCogs.size + defaultByProduct.size + defaultBySku.size +
        (data.shopifyVariantCosts?.size ?? 0) >
      0,
    resolve(line, orderCurrency) {
      const variantId = line.variantId ? String(line.variantId) : null;
      const productId = line.productId ? String(line.productId) : null;
      const sku = normSku(line.sku);
      const candidates: (CogsCandidate | undefined)[] = [
        variantId ? ruleByVariant.get(variantId) : undefined,
        variantId ? variantCogs.get(variantId) : undefined,
        productId ? ruleByProduct.get(productId) : undefined,
        productId ? defaultByProduct.get(productId) : undefined,
        sku ? ruleBySku.get(sku) : undefined,
        sku ? defaultBySku.get(sku) : undefined,
        variantId && data.shopifyVariantCosts?.has(variantId)
          ? { cogs: data.shopifyVariantCosts.get(variantId)!, currency: data.shopCurrency }
          : undefined,
      ];
      for (const cand of candidates) {
        const value = usable(cand, orderCurrency);
        if (value !== null) return value;
      }
      return 0;
    },
  };
}

/** Load rules + products for one store and build its resolver. */
export async function loadCogsResolver(args: {
  teamId: string;
  storeId: string;
  shopifyVariantCosts?: Map<string, number>;
  shopCurrency?: string | null;
  rates?: Record<string, number> | null;
  /** When set (single-order webhook), FX rates load only if some
   *  candidate currency actually differs from the order's. */
  orderCurrency?: string;
}): Promise<CogsResolver> {
  const teamOid = new mongoose.Types.ObjectId(args.teamId);
  const storeOid = new mongoose.Types.ObjectId(args.storeId);
  const [rules, products] = await Promise.all([
    CogsRuleModel.find({ teamId: teamOid, storeId: storeOid, applyToNewOrders: true })
      .select("productId variantId sku cogs currency")
      .lean(),
    ProductModel.find({ teamId: teamOid, storeId: storeOid })
      .select("externalId sku defaultCogs variantCogs currency")
      .lean(),
  ]);
  let rates = args.rates ?? null;
  if (rates === null && args.rates === undefined) {
    const currencies = new Set<string>();
    for (const r of rules) if (r.currency) currencies.add(r.currency.toUpperCase());
    for (const prod of products) if (prod.currency) currencies.add(prod.currency.toUpperCase());
    if (args.shopifyVariantCosts?.size && args.shopCurrency) {
      currencies.add(args.shopCurrency.toUpperCase());
    }
    const orderCurrency = args.orderCurrency?.toUpperCase().trim();
    const needsConversion =
      currencies.size > 0 &&
      (!orderCurrency || [...currencies].some((c) => c !== orderCurrency));
    if (needsConversion) rates = await loadCogsRates();
  }
  return buildCogsResolver({
    rules,
    products,
    shopifyVariantCosts: args.shopifyVariantCosts,
    shopCurrency: args.shopCurrency,
    rates,
  });
}

/** FX rates for COGS conversion, or null when unavailable (fail closed
 *  for foreign-currency costs: they are skipped, never applied 1:1). */
export async function loadCogsRates(): Promise<Record<string, number> | null> {
  try {
    return (await getFxRates("USD")).rates;
  } catch (e) {
    logger.warn("cogs: FX rates unavailable, foreign-currency costs will be skipped", {}, toLogError(e));
    return null;
  }
}

// ─── Backfill ────────────────────────────────────────────────────────────────

export interface BackfillResult {
  ordersUpdated: number;
  /** Orders skipped because the cost currency could not be converted. */
  ordersSkippedCurrency: number;
}

interface OrderLineLike {
  productId?: string;
  variantId?: string;
  sku?: string;
  name: string;
  quantity: number;
  price: number;
  cogs: number;
  totalRevenue: number;
  totalCogs: number;
}

function recomputeOrder(order: Record<string, unknown>, lineItems: OrderLineLike[]) {
  const totalCogs = round(lineItems.reduce((s, li) => s + li.totalCogs, 0));
  const n = (k: string) => toMoney(order[k]);
  const profit = calcOrderProfit({
    grossRevenue: n("grossRevenue"),
    discounts: n("discounts"),
    shippingRevenue: n("shippingRevenue"),
    shippingCost: n("shippingCost"),
    totalCogs,
    transactionFees: n("transactionFees"),
    taxes: n("taxes"),
    refundAmount: n("refundAmount"),
    chargebackAmount: n("chargebackAmount"),
    adSpendAllocated: n("adSpendAllocated"),
    otherCosts: extendedOtherCosts(order as Parameters<typeof extendedOtherCosts>[0]),
  });
  return { totalCogs, netRevenue: profit.netRevenue, netProfit: profit.netProfit, profitMargin: profit.netMargin };
}

/**
 * Promptly backfill one product's orders after a COGS save: matching
 * lines take the new unit cost (converted into each order's currency;
 * unconvertible orders are skipped and counted, never written 1:1),
 * then line COGS, order totalCogs and netProfit/margin recompute.
 */
export async function backfillProductCogs(args: {
  teamId: string;
  /** Null = team-wide (manual product with no store; match by SKU). */
  storeId: string | null;
  productId?: string | null;
  variantId?: string | null;
  sku?: string | null;
  cogs: number;
  currency: string;
  rates?: Record<string, number> | null;
}): Promise<BackfillResult> {
  const result: BackfillResult = { ordersUpdated: 0, ordersSkippedCurrency: 0 };
  if (!args.productId && !args.sku) return result;

  const teamOid = new mongoose.Types.ObjectId(args.teamId);
  const lineMatch: Record<string, unknown>[] = [];
  if (args.productId) lineMatch.push({ "lineItems.productId": args.productId });
  if (args.sku) lineMatch.push({ "lineItems.sku": args.sku });
  const orders = await OrderModel.find({
    teamId: teamOid,
    ...(args.storeId ? { storeId: new mongoose.Types.ObjectId(args.storeId) } : {}),
    $or: lineMatch,
  }).lean();
  const rates =
    args.rates === undefined
      ? orders.some(
          (o) => (o.currency ?? "").toUpperCase().trim() !== args.currency.toUpperCase().trim(),
        )
        ? await loadCogsRates()
        : null
      : args.rates;

  const bulk: Parameters<typeof OrderModel.bulkWrite>[0] = [];
  for (const order of orders) {
    const orderCurrency = (order.currency ?? "").toUpperCase().trim();
    const from = args.currency.toUpperCase().trim();
    let unitCogs: number;
    if (from === orderCurrency) {
      unitCogs = round(args.cogs);
    } else if (rates && from && orderCurrency) {
      try {
        unitCogs = convertCurrency(args.cogs, from, orderCurrency, rates);
      } catch {
        result.ordersSkippedCurrency++;
        continue;
      }
    } else {
      result.ordersSkippedCurrency++;
      continue;
    }

    let changed = false;
    const lineItems = (order.lineItems ?? []).map((li: OrderLineLike) => {
      const line = { ...li } as OrderLineLike;
      const productMatches = args.productId
        ? line.productId === args.productId
        : normSku(line.sku) === normSku(args.sku);
      // Variant rule: only that variant's lines. Lines stored before
      // variantId existed match via the rule's SKU when provided.
      const variantMatches = !args.variantId
        ? true
        : line.variantId === args.variantId ||
          (!line.variantId && !!args.sku && normSku(line.sku) === normSku(args.sku));
      if (productMatches && variantMatches) {
        line.cogs = unitCogs;
        line.totalCogs = round(unitCogs * (line.quantity ?? 1));
        changed = true;
      }
      return line;
    });
    if (!changed) continue;
    const recomputed = recomputeOrder(order as unknown as Record<string, unknown>, lineItems);
    bulk.push({
      updateOne: {
        filter: { _id: order._id },
        update: { $set: { lineItems, cogsBackfilled: true, ...recomputed } },
      },
    });
  }
  if (bulk.length > 0) {
    const res = await OrderModel.bulkWrite(bulk, { ordered: false });
    result.ordersUpdated = res.modifiedCount ?? bulk.length;
  }
  return result;
}

/**
 * Fill missing (zero) line COGS from the store resolver — the weekly
 * backfill job's per-store work. Variant/store/currency aware via the
 * resolver; recomputes totalCogs + netProfit. Existing non-zero line
 * COGS is never overwritten here (a COGS save backfills its own product
 * promptly via backfillProductCogs).
 */
export async function backfillMissingCogsForStore(args: {
  teamId: string;
  storeId: string;
  resolver: CogsResolver;
  limit?: number;
}): Promise<BackfillResult> {
  const result: BackfillResult = { ordersUpdated: 0, ordersSkippedCurrency: 0 };
  if (!args.resolver.hasAny) return result;
  const orders = await OrderModel.find({
    teamId: new mongoose.Types.ObjectId(args.teamId),
    storeId: new mongoose.Types.ObjectId(args.storeId),
    $or: [{ totalCogs: 0 }, { totalCogs: { $exists: false } }, { "lineItems.cogs": 0 }],
  })
    .limit(args.limit ?? 5000)
    .lean();

  const bulk: Parameters<typeof OrderModel.bulkWrite>[0] = [];
  for (const order of orders) {
    let changed = false;
    const lineItems = (order.lineItems ?? []).map((li: OrderLineLike) => {
      const line = { ...li } as OrderLineLike;
      if (!(line.cogs > 0)) {
        const resolved = args.resolver.resolve(
          { productId: line.productId, variantId: line.variantId, sku: line.sku },
          order.currency ?? "",
        );
        if (resolved > 0) {
          line.cogs = resolved;
          line.totalCogs = round(resolved * (line.quantity ?? 1));
          changed = true;
        }
      }
      return line;
    });
    if (!changed) continue;
    const recomputed = recomputeOrder(order as unknown as Record<string, unknown>, lineItems);
    bulk.push({
      updateOne: {
        filter: { _id: order._id },
        update: { $set: { lineItems, cogsBackfilled: true, ...recomputed } },
      },
    });
  }
  if (bulk.length > 0) {
    const res = await OrderModel.bulkWrite(bulk, { ordered: false });
    result.ordersUpdated = res.modifiedCount ?? bulk.length;
  }
  return result;
}

/**
 * After a landed-cost rule save: mirror the total into the Product
 * (defaultCogs, or variantCogs for a variant rule — converting into the
 * product's currency, skipped when unconvertible) so every surface
 * that reads Product costs agrees, then promptly backfill the
 * product's orders. Returns the backfill outcome for the API response.
 */
export async function applyCogsRuleSave(args: {
  teamId: string;
  storeId: string;
  productId: string;
  variantId?: string | null;
  variantTitle?: string | null;
  sku?: string | null;
  cogs: number;
  currency: string;
}): Promise<BackfillResult> {
  const teamOid = new mongoose.Types.ObjectId(args.teamId);
  const storeOid = new mongoose.Types.ObjectId(args.storeId);
  try {
    const product = await ProductModel.findOne({
      teamId: teamOid,
      storeId: storeOid,
      $or: [
        { externalId: args.productId },
        ...(args.sku ? [{ sku: args.sku }] : []),
      ],
    });
    if (product) {
      const productCurrency = (product.currency ?? "").toUpperCase().trim();
      const from = args.currency.toUpperCase().trim();
      let productCogs: number | null = null;
      if (productCurrency && productCurrency === from) {
        productCogs = round(args.cogs);
      } else if (productCurrency && from) {
        const rates = await loadCogsRates();
        if (rates) {
          try {
            productCogs = convertCurrency(args.cogs, from, productCurrency, rates);
          } catch {
            productCogs = null;
          }
        }
      }
      if (productCogs !== null) {
        if (args.variantId) {
          const existing = (product.variantCogs ?? []).find(
            (v: { variantId: string }) => v.variantId === args.variantId,
          );
          if (existing) {
            existing.cogs = productCogs;
            if (args.variantTitle) existing.variantTitle = args.variantTitle;
          } else {
            product.variantCogs = [
              ...(product.variantCogs ?? []),
              {
                variantId: args.variantId,
                variantTitle: args.variantTitle ?? "",
                cogs: productCogs,
              },
            ];
          }
        } else {
          product.defaultCogs = productCogs;
        }
        await product.save();
      }
    }
  } catch (e) {
    logger.warn("cogs: product mirror failed (rule still saved)", {}, toLogError(e));
  }
  return backfillProductCogs({
    teamId: args.teamId,
    storeId: args.storeId,
    productId: args.productId,
    variantId: args.variantId,
    sku: args.sku,
    cogs: args.cogs,
    currency: args.currency,
  });
}
