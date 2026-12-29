/**
 * Shared store-sync contract — every platform sync module
 * (src/lib/sync/<platform>.ts) implements StoreSyncFn with these shapes.
 *
 * Money contract: see src/lib/profit-engine.ts. In short, normalized
 * orders carry grossRevenue tax-exclusive and already net of discounts
 * (shipping charged included); discounts/shippingRevenue are memos;
 * taxes are pass-through; platform + payment fees go in transactionFees;
 * all amounts are major-unit Numbers rounded to 2dp.
 */

export interface SyncOptions {
  /** Import orders updated on/after this date (defaults to incremental). */
  since?: Date;
  /**
   * Orders-per-month cap override (-1 = unlimited). When omitted the
   * sync module resolves the team's effective plan limit itself —
   * omitting it never means uncapped (see ./plan-guard.ts).
   */
  orderCap?: number;
  /** Max pages to fetch per run (safety bound for cron). */
  maxPages?: number;
}

export interface SyncResult {
  storeId: string;
  synced: number; // orders upserted this run
  skipped: number; // orders that failed to upsert (logged)
  overLimit: number; // orders seen but not imported because of the plan cap
  pages: number;
  incremental: boolean;
  /** True when the store is paused by the plan store allowance and nothing synced. */
  pausedPlan?: boolean;
}

/** Canonical order status every platform status maps onto (Order.status enum). */
export type OrderStatus = "pending" | "fulfilled" | "refunded" | "cancelled";

/** Provider status string -> canonical OrderStatus. */
export type StatusMap<S extends string = string> = Readonly<Record<S, OrderStatus>>;

/** Map a provider status, falling back (default "fulfilled") for unknown values. */
export function mapOrderStatus<S extends string>(
  map: StatusMap<S>,
  raw: string | null | undefined,
  fallback: OrderStatus = "fulfilled"
): OrderStatus {
  if (!raw) return fallback;
  return (map as Record<string, OrderStatus>)[raw] ?? fallback;
}

/**
 * Signature every platform sync exports, e.g.
 *   export const syncAmazonStore: StoreSyncFn = async (storeId, teamId, options) => { ... }
 * Implementations own their Store.syncStatus/lastSyncAt bookkeeping and
 * throw on hard failure (dispatchers isolate per-store errors).
 */
export type StoreSyncFn = (
  storeId: string,
  teamId: string,
  options?: SyncOptions
) => Promise<SyncResult>;
