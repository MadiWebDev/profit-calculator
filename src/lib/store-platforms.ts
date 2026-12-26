/**
 * Store platform registry — the single source of truth for every store
 * integration (Phase 1 foundation for Amazon / Etsy / eBay / WooCommerce).
 *
 * Client-safe: no server-only imports, so dashboard components can import
 * labels/icons from here. `platformConfigured` / `missingEnvVars` read
 * process.env and are therefore only meaningful on the server (in the
 * browser every app-level var reads as missing); pass an explicit env map
 * in tests.
 *
 * Connector builders: add your sync module + one entry in
 * src/lib/sync/dispatch.ts, your auth/callback routes under
 * connectPath / callbackPath below, and read credentials from the env
 * names listed here (registered in src/lib/env.ts + .env.example).
 * Per-store secrets (WooCommerce consumer key/secret, OAuth tokens) are
 * stored encrypted on the Store document via src/lib/encryption.ts
 * (encrypt/safeDecrypt) — never in env, never in Store.metadata.
 */

export const STORE_PLATFORM_IDS = [
  "shopify",
  "csv_manual",
  "amazon",
  "etsy",
  "ebay",
  "woocommerce",
] as const;

export type StorePlatform = (typeof STORE_PLATFORM_IDS)[number];

export type StoreAuthType = "oauth" | "oauth_pkce" | "api_keys" | "manual";

export interface StorePlatformDef {
  id: StorePlatform;
  label: string;
  icon: string;
  authType: StoreAuthType;
  /** App-level env vars required before any merchant can connect. Empty = per-store keys or manual. */
  envVars: readonly string[];
  /** OAuth scopes requested at connect time ([] when the provider has none / uses roles or keys). */
  scopes: readonly string[];
  /** Provider regions where relevant (Amazon SP-API na/eu/fe). */
  regions?: readonly string[];
  /** Marketplace ids where relevant (Amazon marketplaceId / eBay marketplace). */
  marketplaces?: readonly { id: string; label: string; region?: string }[];
  /** How provider fees reach the profit engine (transactionFees), for connector builders + UI copy. */
  feeNotes: string;
  /** Route that starts the connect flow; null for manual/CSV. */
  connectPath: string | null;
  /** OAuth redirect URI path registered with the provider; null when N/A. */
  callbackPath: string | null;
  /** True when orders can be pulled by an API sync (all except csv_manual). */
  syncable: boolean;
}

export const STORE_PLATFORMS: Record<StorePlatform, StorePlatformDef> = {
  shopify: {
    id: "shopify",
    label: "Shopify",
    icon: "🛍️",
    authType: "oauth",
    envVars: ["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"],
    scopes: [
      "read_orders",
      "read_products",
      "read_inventory",
      "read_customers",
      "read_fulfillments",
      "read_shipping",
    ],
    feeNotes:
      "Shopify order payloads carry no gateway/platform fee; transactionFees stays 0 until a fee source is wired.",
    connectPath: "/api/stores/shopify/auth",
    callbackPath: "/api/stores/shopify/callback",
    syncable: true,
  },
  csv_manual: {
    id: "csv_manual",
    label: "CSV / Manual",
    icon: "📄",
    authType: "manual",
    envVars: [],
    scopes: [],
    feeNotes: "Fees come from the imported file / manual entry only.",
    connectPath: null,
    callbackPath: null,
    syncable: false,
  },
  amazon: {
    id: "amazon",
    label: "Amazon",
    icon: "📦",
    authType: "oauth",
    envVars: [
      "AMAZON_SP_API_APP_ID",
      "AMAZON_SP_API_CLIENT_ID",
      "AMAZON_SP_API_CLIENT_SECRET",
    ],
    // SP-API authorizes via app roles + Login with Amazon, not OAuth scopes.
    scopes: [],
    regions: ["na", "eu", "fe"],
    marketplaces: [
      { id: "ATVPDKIKX0DER", label: "Amazon.com (US)", region: "na" },
      { id: "A2EUQ1WTGCTBG2", label: "Amazon.ca (CA)", region: "na" },
      { id: "A1AM78C64UM0Y8", label: "Amazon.com.mx (MX)", region: "na" },
      { id: "A2Q3Y263D00KWC", label: "Amazon.com.br (BR)", region: "na" },
      { id: "A1F83G8C2ARO7P", label: "Amazon.co.uk (UK)", region: "eu" },
      { id: "A1PA6795UKMFR9", label: "Amazon.de (DE)", region: "eu" },
      { id: "A13V1IB3VIYZZH", label: "Amazon.fr (FR)", region: "eu" },
      { id: "APJ6JRA9NG5V4", label: "Amazon.it (IT)", region: "eu" },
      { id: "A1RKKUPIHCS9HS", label: "Amazon.es (ES)", region: "eu" },
      { id: "A1805IZSGTT6HS", label: "Amazon.nl (NL)", region: "eu" },
      { id: "A2NODRKZP88ZB9", label: "Amazon.se (SE)", region: "eu" },
      { id: "A1C3SOZRARQ6R3", label: "Amazon.pl (PL)", region: "eu" },
      { id: "A1VC38T7YXB528", label: "Amazon.co.jp (JP)", region: "fe" },
      { id: "A39IBJ37TRP1C6", label: "Amazon.com.au (AU)", region: "fe" },
      { id: "A19VAU5U5O7RUS", label: "Amazon.sg (SG)", region: "fe" },
    ],
    feeNotes:
      "Referral/FBA fees arrive late via the Finances API (days after the order); sync must partial-merge fee updates (see sync/order-upsert.ts) and the daily rollup recomputes 45 days to cover the lag.",
    connectPath: "/api/stores/amazon/auth",
    callbackPath: "/api/stores/amazon/callback",
    syncable: true,
  },
  etsy: {
    id: "etsy",
    label: "Etsy",
    icon: "🧶",
    authType: "oauth_pkce",
    envVars: ["ETSY_CLIENT_ID", "ETSY_CLIENT_SECRET"],
    scopes: ["shops_r", "transactions_r", "listings_r"],
    feeNotes:
      "Etsy fees (transaction, payment processing, regulatory) come from payment-account ledger entries; map them into transactionFees, partial-merge on late entries. API calls send x-api-key as keystring:shared_secret.",
    connectPath: "/api/stores/etsy/auth",
    callbackPath: "/api/stores/etsy/callback",
    syncable: true,
  },
  ebay: {
    id: "ebay",
    label: "eBay",
    icon: "🏷️",
    authType: "oauth",
    envVars: ["EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "EBAY_RUNAME"],
    scopes: [
      "https://api.ebay.com/oauth/api_scope",
      "https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly",
      "https://api.ebay.com/oauth/api_scope/sell.finances",
    ],
    marketplaces: [
      { id: "EBAY_US", label: "eBay US" },
      { id: "EBAY_GB", label: "eBay UK" },
      { id: "EBAY_DE", label: "eBay Germany" },
      { id: "EBAY_AU", label: "eBay Australia" },
      { id: "EBAY_CA", label: "eBay Canada" },
      { id: "EBAY_FR", label: "eBay France" },
      { id: "EBAY_IT", label: "eBay Italy" },
      { id: "EBAY_ES", label: "eBay Spain" },
    ],
    feeNotes:
      "Final value / managed-payment fees come from the Finances API transactions; map into transactionFees, partial-merge on late fee/refund updates. OAuth redirect uses the RuName (EBAY_RUNAME), not a raw URL.",
    connectPath: "/api/stores/ebay/auth",
    callbackPath: "/api/stores/ebay/callback",
    syncable: true,
  },
  woocommerce: {
    id: "woocommerce",
    label: "WooCommerce",
    icon: "🛒",
    authType: "api_keys",
    // Per-store consumer key/secret (ck_/cs_) entered by the merchant and
    // stored encrypted on the Store document — no app-level env vars.
    envVars: [],
    scopes: [],
    feeNotes:
      "WooCommerce core reports no gateway fee; transactionFees stays 0 unless the store's gateway meta provides one.",
    connectPath: "/api/stores/woocommerce/connect",
    callbackPath: null,
    syncable: true,
  },
};

export function isStorePlatform(value: unknown): value is StorePlatform {
  return (
    typeof value === "string" &&
    (STORE_PLATFORM_IDS as readonly string[]).includes(value)
  );
}

export function getPlatform(platform: StorePlatform): StorePlatformDef {
  return STORE_PLATFORMS[platform];
}

/** Label for any stored platform string; falls back to the raw value. */
export function platformLabel(platform: string): string {
  return isStorePlatform(platform) ? STORE_PLATFORMS[platform].label : platform;
}

export function platformIcon(platform: string): string {
  return isStorePlatform(platform) ? STORE_PLATFORMS[platform].icon : "🏪";
}

/** App-level env vars for this platform that are unset/blank. Server-only. */
export function missingEnvVars(
  platform: StorePlatform,
  env: Record<string, string | undefined> = process.env
): string[] {
  return STORE_PLATFORMS[platform].envVars.filter((key) => {
    const v = env[key];
    return typeof v !== "string" || v.trim() === "";
  });
}

/**
 * True when the app-level credentials exist so merchants can connect.
 * WooCommerce (per-store keys) and CSV/manual are always configured.
 * Server-only (reads process.env unless an env map is passed).
 */
export function platformConfigured(
  platform: StorePlatform,
  env: Record<string, string | undefined> = process.env
): boolean {
  return missingEnvVars(platform, env).length === 0;
}
