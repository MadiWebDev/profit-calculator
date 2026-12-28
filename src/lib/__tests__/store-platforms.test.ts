/**
 * Store platform registry (Phase 1 foundation): env-configured checks and
 * enum agreement with the Store mongoose model, so a platform can never be
 * registered in one place and rejected by the other.
 */
import { describe, it, expect } from "vitest";
import {
  STORE_PLATFORM_IDS,
  STORE_PLATFORMS,
  isStorePlatform,
  getPlatform,
  platformLabel,
  platformIcon,
  missingEnvVars,
  platformConfigured,
  platformConfiguredMap,
} from "@/lib/store-platforms";
import StoreModel from "@/models/Store";

describe("store platform registry", () => {
  it("registers all twelve platforms with labels/icons/auth types", () => {
    expect([...STORE_PLATFORM_IDS]).toEqual([
      "shopify",
      "csv_manual",
      "amazon",
      "etsy",
      "ebay",
      "woocommerce",
      "walmart",
      "tiktokshop",
      "aliexpress",
      "daraz",
      "mercadolibre",
      "bigcommerce",
    ]);
    for (const id of STORE_PLATFORM_IDS) {
      const def = getPlatform(id);
      expect(def.id).toBe(id);
      expect(def.label.length).toBeGreaterThan(0);
      expect(def.icon.length).toBeGreaterThan(0);
      expect(def.feeNotes.length).toBeGreaterThan(0);
    }
    expect(platformLabel("woocommerce")).toBe("WooCommerce");
    expect(platformLabel("ebay")).toBe("eBay");
    expect(platformLabel("etsy")).toBe("Etsy");
    expect(platformLabel("amazon")).toBe("Amazon");
    expect(platformLabel("csv_manual")).toBe("CSV / Manual");
    expect(platformLabel("walmart")).toBe("Walmart Marketplace");
    expect(platformLabel("tiktokshop")).toBe("TikTok Shop");
    expect(platformLabel("aliexpress")).toBe("AliExpress");
    expect(platformLabel("daraz")).toBe("Daraz / Lazada");
    expect(platformLabel("mercadolibre")).toBe("Mercado Libre");
    expect(platformLabel("bigcommerce")).toBe("BigCommerce");
    expect(platformLabel("unknown_thing")).toBe("unknown_thing");
    expect(platformIcon("unknown_thing")).toBe("🏪");
  });

  it("isStorePlatform narrows only known ids", () => {
    expect(isStorePlatform("amazon")).toBe(true);
    expect(isStorePlatform("meta")).toBe(false);
    expect(isStorePlatform(undefined)).toBe(false);
    expect(isStorePlatform(42)).toBe(false);
  });

  it("Store model platform enum matches the registry exactly", () => {
    const enumValues = (StoreModel.schema.path("platform") as unknown as { enumValues: string[] }).enumValues;
    expect([...enumValues].sort()).toEqual([...STORE_PLATFORM_IDS].sort());
  });

  it("woocommerce + csv_manual are always configured (per-store keys / manual)", () => {
    expect(platformConfigured("woocommerce", {})).toBe(true);
    expect(platformConfigured("csv_manual", {})).toBe(true);
    expect(missingEnvVars("woocommerce", {})).toEqual([]);
  });

  it("oauth platforms need their app-level env vars", () => {
    expect(platformConfigured("amazon", {})).toBe(false);
    expect(missingEnvVars("amazon", {})).toEqual([
      "AMAZON_SP_API_APP_ID",
      "AMAZON_SP_API_CLIENT_ID",
      "AMAZON_SP_API_CLIENT_SECRET",
    ]);
    expect(
      platformConfigured("amazon", {
        AMAZON_SP_API_CLIENT_ID: "id",
        AMAZON_SP_API_CLIENT_SECRET: "  ",
      })
    ).toBe(false); // blank counts as missing
    expect(
      platformConfigured("amazon", {
        AMAZON_SP_API_APP_ID: "app",
        AMAZON_SP_API_CLIENT_ID: "id",
        AMAZON_SP_API_CLIENT_SECRET: "secret",
      })
    ).toBe(true);
    expect(missingEnvVars("ebay", { EBAY_CLIENT_ID: "id" })).toEqual([
      "EBAY_CLIENT_SECRET",
      "EBAY_RUNAME",
    ]);
    expect(missingEnvVars("etsy", {})).toEqual([
      "ETSY_CLIENT_ID",
      "ETSY_CLIENT_SECRET",
    ]);
    expect(missingEnvVars("tiktokshop", {})).toEqual([
      "TIKTOK_SHOP_APP_KEY",
      "TIKTOK_SHOP_APP_SECRET",
    ]);
    expect(missingEnvVars("aliexpress", {})).toEqual([
      "ALIEXPRESS_APP_KEY",
      "ALIEXPRESS_APP_SECRET",
    ]);
    expect(
      platformConfigured("aliexpress", {
        ALIEXPRESS_APP_KEY: "key",
        ALIEXPRESS_APP_SECRET: "secret",
      })
    ).toBe(true);
    expect(missingEnvVars("mercadolibre", {})).toEqual([
      "MERCADOLIBRE_CLIENT_ID",
      "MERCADOLIBRE_CLIENT_SECRET",
    ]);
    expect(missingEnvVars("shopify", {})).toEqual([
      "SHOPIFY_CLIENT_ID",
      "SHOPIFY_CLIENT_SECRET",
    ]);
    expect(missingEnvVars("walmart", {})).toEqual([
      "WALMART_CLIENT_ID",
      "WALMART_CLIENT_SECRET",
    ]);
    expect(
      platformConfigured("walmart", {
        WALMART_CLIENT_ID: "id",
        WALMART_CLIENT_SECRET: "secret",
      })
    ).toBe(true);
    expect(missingEnvVars("daraz", {})).toEqual([
      "DARAZ_APP_KEY",
      "DARAZ_APP_SECRET",
    ]);
    expect(missingEnvVars("bigcommerce", {})).toEqual([
      "BIGCOMMERCE_CLIENT_ID",
      "BIGCOMMERCE_CLIENT_SECRET",
    ]);
  });

  it("platformConfiguredMap: booleans for all platforms, woo/csv always true", () => {
    const empty = platformConfiguredMap({});
    expect(Object.keys(empty).sort()).toEqual([...STORE_PLATFORM_IDS].sort());
    for (const id of STORE_PLATFORM_IDS) {
      expect(typeof empty[id]).toBe("boolean");
      expect(empty[id]).toBe(id === "woocommerce" || id === "csv_manual");
    }

    const partial = platformConfiguredMap({
      SHOPIFY_CLIENT_ID: "id",
      SHOPIFY_CLIENT_SECRET: "secret-value",
      DARAZ_APP_KEY: "key",
      // DARAZ_APP_SECRET missing; blank counts as missing too
      ETSY_CLIENT_ID: "  ",
      ETSY_CLIENT_SECRET: "secret-value",
    });
    expect(partial.shopify).toBe(true);
    expect(partial.daraz).toBe(false);
    expect(partial.etsy).toBe(false);
    expect(partial.woocommerce).toBe(true);
    expect(partial.csv_manual).toBe(true);
    // No env values or names leak into the map shape.
    const serialized = JSON.stringify(partial);
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("SHOPIFY_CLIENT_SECRET");
  });

  it("syncable flags: every API platform syncs, csv_manual does not", () => {
    for (const id of STORE_PLATFORM_IDS) {
      expect(STORE_PLATFORMS[id].syncable).toBe(id !== "csv_manual");
    }
  });

  it("oauth platforms declare the callback path providers redirect to", () => {
    expect(getPlatform("amazon").callbackPath).toBe("/api/stores/amazon/callback");
    expect(getPlatform("etsy").callbackPath).toBe("/api/stores/etsy/callback");
    expect(getPlatform("ebay").callbackPath).toBe("/api/stores/ebay/callback");
    expect(getPlatform("walmart").callbackPath).toBe("/api/stores/walmart/callback");
    expect(getPlatform("tiktokshop").callbackPath).toBe("/api/stores/tiktokshop/callback");
    expect(getPlatform("tiktokshop").connectPath).toBe("/api/stores/tiktokshop/auth");
    expect(getPlatform("aliexpress").callbackPath).toBe("/api/stores/aliexpress/callback");
    expect(getPlatform("daraz").callbackPath).toBe("/api/stores/daraz/callback");
    expect(getPlatform("mercadolibre").callbackPath).toBe("/api/stores/mercadolibre/callback");
    expect(getPlatform("bigcommerce").callbackPath).toBe("/api/stores/bigcommerce/callback");
    expect(getPlatform("woocommerce").callbackPath).toBeNull();
    expect(getPlatform("csv_manual").connectPath).toBeNull();
  });
});
