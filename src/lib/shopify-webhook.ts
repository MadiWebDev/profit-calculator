/**
 * Shopify webhook helpers — HMAC verification and refund profit
 * recomputation. Kept out of the route module: Next.js route files may
 * only export route handlers/config, so these live here for the route
 * and its unit tests to import.
 */
import { createHmac, timingSafeEqual } from "crypto";

export function verifyShopifyHmac(rawBody: string, headerHmac: string | null): boolean {
  const secret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!secret || !headerHmac) return false;
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
  const a = Buffer.from(digest, "utf8");
  const b = Buffer.from(headerHmac, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Recompute an order's profit after a refund changes its refund total. */
export function recomputeProfitAfterRefund(order: {
  grossRevenue: number;
  refundAmount: number;
  chargebackAmount: number;
  totalCogs: number;
  shippingCost: number;
  transactionFees: number;
  adSpendAllocated: number;
  /** Extended/other costs already folded by the caller (see profit-extended). */
  otherCosts?: number;
}): { netRevenue: number; netProfit: number; profitMargin: number } {
  const netRevenue = order.grossRevenue - order.refundAmount - order.chargebackAmount;
  const netProfit =
    netRevenue - order.totalCogs - order.shippingCost - order.transactionFees - order.adSpendAllocated - (order.otherCosts ?? 0);
  return {
    netRevenue: Math.round(netRevenue * 100) / 100,
    netProfit: Math.round(netProfit * 100) / 100,
    profitMargin: netRevenue > 0 ? Math.round((netProfit / netRevenue) * 100 * 100) / 100 : 0,
  };
}

