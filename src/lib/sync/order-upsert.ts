/**
 * Normalized order upsert — the one write path new platform syncs use.
 *
 * Upsert key: the unique { teamId, storeId, externalId } index on Order.
 *
 * Partial-merge semantics (marketplace late fees/refunds):
 *  - Any field left `undefined` in the input preserves the stored value
 *    (or the schema default 0 / absent on first insert). A late fee update
 *    therefore sends only { externalId, transactionFees, ...identity } and
 *    cannot wipe revenue, COGS or merchant-entered costs.
 *  - Merchant-owned cost fields (shippingCost, adSpendAllocated,
 *    totalCogs) additionally treat an incoming 0 as "unknown": platforms
 *    that don't know these costs report 0, and that must never clobber a
 *    merchant-entered value. (Resetting them is a merchant UI action, not
 *    a sync action.)
 *  - Every other money field takes an explicit value as authoritative,
 *    including an explicit 0 (e.g. a refund reversed to 0).
 *  - netRevenue / netProfit / profitMargin are always recomputed from the
 *    merged money picture via calcOrderProfit (money contract:
 *    src/lib/profit-engine.ts — grossRevenue tax-exclusive incl. shipping
 *    charged, discounts/shippingRevenue memos, taxes pass-through, fees in
 *    transactionFees, major-unit Numbers at 2dp).
 *
 * Identity fields (teamId, storeId, externalId, orderDate, currency) are
 * required on every call so a partial update can still create the order if
 * the fee event somehow arrives before the order sync.
 */
import mongoose from "mongoose";
import OrderModel, { type IOrderLineItem } from "@/models/Order";
import { calcOrderProfit, toMoney } from "@/lib/profit-engine";
import type { OrderStatus } from "@/lib/sync/types";

export interface NormalizedOrderInput {
  teamId: string;
  storeId: string;
  /** Platform order id (AmazonOrderId, Etsy receipt_id, eBay orderId, Woo id…). */
  externalId: string;
  orderDate: Date;
  currency: string;
  orderNumber?: string;
  status?: OrderStatus;
  // Money (major units). See partial-merge rules above.
  grossRevenue?: number;
  discounts?: number;
  shippingRevenue?: number;
  shippingCost?: number;
  totalCogs?: number;
  transactionFees?: number;
  taxes?: number;
  refundAmount?: number;
  chargebackAmount?: number;
  adSpendAllocated?: number;
  otherCosts?: number;
  lineItems?: IOrderLineItem[];
  customerId?: string;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  shippingCity?: string;
  shippingPostalCode?: string;
  shippingCountry?: string;
  billingCity?: string;
  billingPostalCode?: string;
  browserIp?: string;
  paymentMethod?: string;
  fulfillmentStatus?: string;
  trackingNumber?: string;
  trackingCompany?: string;
  source?: string;
  utmCampaign?: string;
  landingSite?: string;
  isFirstOrder?: boolean;
  importedFrom?: "api" | "csv" | "webhook";
}

export interface UpsertNormalizedOrderResult {
  created: boolean;
  netRevenue: number;
  netProfit: number;
  profitMargin: number;
}

/** Merchant-owned costs: incoming undefined OR 0 preserves the stored value. */
const MERCHANT_COST_FIELDS = ["shippingCost", "adSpendAllocated", "totalCogs"] as const;

const MONEY_FIELDS = [
  "grossRevenue",
  "discounts",
  "shippingRevenue",
  "shippingCost",
  "totalCogs",
  "transactionFees",
  "taxes",
  "refundAmount",
  "chargebackAmount",
  "adSpendAllocated",
  "otherCosts",
] as const;

type MoneyField = (typeof MONEY_FIELDS)[number];

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export async function upsertNormalizedOrder(
  input: NormalizedOrderInput
): Promise<UpsertNormalizedOrderResult> {
  const teamOid = new mongoose.Types.ObjectId(input.teamId);
  const storeOid = new mongoose.Types.ObjectId(input.storeId);
  const key = { teamId: teamOid, storeId: storeOid, externalId: input.externalId };

  const existing = await OrderModel.findOne(key)
    .select(MONEY_FIELDS.join(" "))
    .lean();

  const merged = {} as Record<MoneyField, number>;
  for (const field of MONEY_FIELDS) {
    const incoming = input[field];
    const stored = existing ? toMoney(existing[field]) : 0;
    if (incoming === undefined) {
      merged[field] = stored;
    } else if (
      (MERCHANT_COST_FIELDS as readonly string[]).includes(field) &&
      toMoney(incoming) === 0 &&
      stored !== 0
    ) {
      merged[field] = stored;
    } else {
      merged[field] = round2(toMoney(incoming));
    }
  }

  const profit = calcOrderProfit(merged);

  const set: Record<string, unknown> = {
    teamId: teamOid,
    storeId: storeOid,
    externalId: input.externalId,
    orderDate: input.orderDate,
    currency: input.currency,
    ...merged,
    netRevenue: profit.netRevenue,
    netProfit: profit.netProfit,
    profitMargin: profit.netMargin,
  };
  // Optional descriptive fields: only write what the caller provided, so a
  // partial fee update never blanks customer/line-item data.
  const optional = [
    "orderNumber",
    "status",
    "lineItems",
    "customerId",
    "customerEmail",
    "customerName",
    "customerPhone",
    "shippingCity",
    "shippingPostalCode",
    "shippingCountry",
    "billingCity",
    "billingPostalCode",
    "browserIp",
    "paymentMethod",
    "fulfillmentStatus",
    "trackingNumber",
    "trackingCompany",
    "source",
    "utmCampaign",
    "landingSite",
    "isFirstOrder",
    "importedFrom",
  ] as const;
  for (const field of optional) {
    if (input[field] !== undefined) set[field] = input[field];
  }

  await OrderModel.findOneAndUpdate(key, { $set: set }, { upsert: true });

  return {
    created: !existing,
    netRevenue: profit.netRevenue,
    netProfit: profit.netProfit,
    profitMargin: profit.netMargin,
  };
}
