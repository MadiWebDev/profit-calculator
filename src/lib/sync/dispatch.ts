/**
 * Store sync dispatch — the extension point connector phases plug into.
 *
 * To land a new platform connector:
 *   1. Create src/lib/sync/<platform>.ts exporting a StoreSyncFn
 *      (see ./types.ts; write orders via ./order-upsert.ts).
 *   2. Add ONE entry to STORE_SYNC_LOADERS below.
 * Cron (jobs.ts) and the manual sync route pick it up automatically —
 * SYNCABLE_PLATFORMS is derived from registry `syncable` ∩ loaders, so a
 * platform with no loader yet is honestly "not supported" (manual route
 * 400s, cron never queries it) instead of fake-syncing. A loader pointing
 * at a missing module is a build error by design.
 *
 * Loaders are lazy dynamic imports so cron/route bundles don't pull every
 * platform SDK-shaped module up front.
 */
import {
  STORE_PLATFORM_IDS,
  STORE_PLATFORMS,
  isStorePlatform,
  type StorePlatform,
} from "@/lib/store-platforms";
import type { StoreSyncFn } from "@/lib/sync/types";

type SyncLoader = () => Promise<StoreSyncFn>;

export const STORE_SYNC_LOADERS: Partial<Record<StorePlatform, SyncLoader>> = {
  shopify: async () => (await import("@/lib/sync/shopify")).syncShopifyStore,
  amazon: async () => (await import("@/lib/sync/amazon")).syncAmazonStore,
  etsy: async () => (await import("@/lib/sync/etsy")).syncEtsyStore,
  ebay: async () => (await import("@/lib/sync/ebay")).syncEbayStore,
  woocommerce: async () => (await import("@/lib/sync/woocommerce")).syncWooCommerceStore,
  walmart: async () => (await import("@/lib/sync/walmart")).syncWalmartStore,
  tiktokshop: async () => (await import("@/lib/sync/tiktokshop")).syncTikTokShopStore,
  aliexpress: async () => (await import("@/lib/sync/aliexpress")).syncAliExpressStore,
  daraz: async () => (await import("@/lib/sync/daraz")).syncDarazStore,
  mercadolibre: async () => (await import("@/lib/sync/mercadolibre")).syncMercadoLibreStore,
  bigcommerce: async () => (await import("@/lib/sync/bigcommerce")).syncBigCommerceStore,
};

/** Platforms cron should sync: registry-syncable AND a loader exists. */
export const SYNCABLE_PLATFORMS: StorePlatform[] = STORE_PLATFORM_IDS.filter(
  (id) => STORE_PLATFORMS[id].syncable && STORE_SYNC_LOADERS[id] !== undefined
);

/** Resolve the sync fn for a stored platform string; null = not supported (yet). */
export async function getStoreSyncer(
  platform: string
): Promise<StoreSyncFn | null> {
  if (!isStorePlatform(platform)) return null;
  const loader = STORE_SYNC_LOADERS[platform];
  return loader ? loader() : null;
}
