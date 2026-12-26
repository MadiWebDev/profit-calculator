/**
 * Store sync dispatch (Phase 1 foundation): only platforms with a real
 * loader are syncable; registered-but-unbuilt platforms resolve to null
 * (honest UNSUPPORTED) rather than a placeholder sync.
 */
import { describe, it, expect } from "vitest";
import {
  STORE_SYNC_LOADERS,
  SYNCABLE_PLATFORMS,
  getStoreSyncer,
} from "@/lib/sync/dispatch";
import { STORE_PLATFORMS } from "@/lib/store-platforms";
import { mapOrderStatus } from "@/lib/sync/types";

describe("store sync dispatch", () => {
  it("SYNCABLE_PLATFORMS = registry-syncable ∩ loaders", () => {
    for (const id of SYNCABLE_PLATFORMS) {
      expect(STORE_PLATFORMS[id].syncable).toBe(true);
      expect(STORE_SYNC_LOADERS[id]).toBeTypeOf("function");
    }
    expect(SYNCABLE_PLATFORMS).toContain("shopify");
    expect(SYNCABLE_PLATFORMS).not.toContain("csv_manual");
  });

  it("resolves shopify to a function, unbuilt/unknown platforms to null", async () => {
    expect(await getStoreSyncer("shopify")).toBeTypeOf("function");
    // Connector phases add loaders; until then these must not fake-sync.
    for (const p of ["amazon", "etsy", "ebay", "woocommerce", "csv_manual", "meta", ""]) {
      if (STORE_SYNC_LOADERS[p as keyof typeof STORE_SYNC_LOADERS]) continue;
      expect(await getStoreSyncer(p)).toBeNull();
    }
  });

  it("mapOrderStatus maps known statuses and falls back", () => {
    const map = { Shipped: "fulfilled", Canceled: "cancelled" } as const;
    expect(mapOrderStatus(map, "Shipped")).toBe("fulfilled");
    expect(mapOrderStatus(map, "Canceled")).toBe("cancelled");
    expect(mapOrderStatus(map, "Pending")).toBe("fulfilled");
    expect(mapOrderStatus(map, null, "pending")).toBe("pending");
    expect(mapOrderStatus(map, undefined, "pending")).toBe("pending");
  });
});
