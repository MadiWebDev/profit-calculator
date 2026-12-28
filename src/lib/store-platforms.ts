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
  "walmart",
  "tiktokshop",
  "aliexpress",
  "daraz",
  "mercadolibre",
  "bigcommerce",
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
  walmart: {
    id: "walmart",
    label: "Walmart Marketplace",
    icon: "⭐",
    // Approved Solution Provider OAuth 2.0 (authorization code).
    // Delegated Access (per-seller keys) is closed to new partners and
    // client-credentials only reaches the credential owner's own
    // account, so neither is offered. Optional
    // WALMART_CONSUMER_CHANNEL_TYPE (WM_CONSUMER.CHANNEL.TYPE) is not
    // listed: connect works without it.
    authType: "oauth",
    envVars: ["WALMART_CLIENT_ID", "WALMART_CLIENT_SECRET"],
    // Walmart authorizes via app registration + seller consent, not scopes.
    scopes: [],
    regions: ["us", "ca", "mx"],
    marketplaces: [
      { id: "us", label: "Walmart.com (US)", region: "us" },
      { id: "ca", label: "Walmart.ca (CA)", region: "ca" },
      { id: "mx", label: "Walmart.com.mx (MX)", region: "mx" },
    ],
    feeNotes:
      "Order payloads carry no commission; referral commission comes from the reconciliation report (reconFileJson, US only), partial-merged into transactionFees when it posts. CA/MX fees stay unknown (undefined) until a fee source exists — never estimated.",
    connectPath: "/api/stores/walmart/auth",
    callbackPath: "/api/stores/walmart/callback",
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
  tiktokshop: {
    id: "tiktokshop",
    label: "TikTok Shop",
    icon: "🎵",
    authType: "oauth",
    envVars: ["TIKTOK_SHOP_APP_KEY", "TIKTOK_SHOP_APP_SECRET"],
    // TikTok Shop authorizes via Partner Center app permissions
    // (order + finance information), not OAuth scope strings.
    // TIKTOK_SHOP_SERVICE_ID is optional: set it for a public app's
    // service_id authorize URL; without it the custom-app app_key
    // authorize URL is used.
    scopes: [],
    feeNotes:
      "Platform commission / referral / transaction / affiliate fees arrive at settlement via Finance statements (fee_tax_amount per order transaction); sync partial-merges them into transactionFees. App review in Partner Center gates seller authorization, like Amazon SP-API review.",
    connectPath: "/api/stores/tiktokshop/auth",
    callbackPath: "/api/stores/tiktokshop/callback",
    syncable: true,
  },
  aliexpress: {
    id: "aliexpress",
    label: "AliExpress",
    icon: "🌐",
    authType: "oauth",
    envVars: ["ALIEXPRESS_APP_KEY", "ALIEXPRESS_APP_SECRET"],
    // IOP authorizes via app category + API permission groups approved
    // by AliExpress, not OAuth scopes. Seller access is approval-gated:
    // developer review, app-category approval, then per-group activation
    // (see src/lib/aliexpress.ts header).
    scopes: [],
    feeNotes:
      "AliExpress commission/platform fees are deducted at settlement and are not reliably on order payloads; map commission/fee fields into transactionFees only when present, never estimate from category rates. Settlement-period finance API is the documented late-fee source (not wired yet).",
    connectPath: "/api/stores/aliexpress/auth",
    callbackPath: "/api/stores/aliexpress/callback",
    syncable: true,
  },
  daraz: {
    id: "daraz",
    label: "Daraz / Lazada",
    icon: "🧡",
    authType: "oauth",
    envVars: ["DARAZ_APP_KEY", "DARAZ_APP_SECRET"],
    // Daraz/Lazada Open Platform authorizes by app category, not OAuth scopes.
    scopes: [],
    regions: ["PK", "BD", "LK", "NP", "MM", "SG", "MY", "TH", "VN", "PH", "ID"],
    marketplaces: [
      { id: "PK", label: "Daraz Pakistan", region: "PK" },
      { id: "BD", label: "Daraz Bangladesh", region: "BD" },
      { id: "LK", label: "Daraz Sri Lanka", region: "LK" },
      { id: "NP", label: "Daraz Nepal", region: "NP" },
      { id: "MM", label: "Shop.com.mm (Myanmar)", region: "MM" },
      { id: "SG", label: "Lazada Singapore", region: "SG" },
      { id: "MY", label: "Lazada Malaysia", region: "MY" },
      { id: "TH", label: "Lazada Thailand", region: "TH" },
      { id: "VN", label: "Lazada Vietnam", region: "VN" },
      { id: "PH", label: "Lazada Philippines", region: "PH" },
      { id: "ID", label: "Lazada Indonesia", region: "ID" },
    ],
    feeNotes:
      "Commission / payment / shipping-charged fees come from /finance/transaction/details/get (signed amounts, debits negative); sync partial-merges them into transactionFees by order id and never estimates fees. One connection = one country (region stored as marketplaceId).",
    connectPath: "/api/stores/daraz/auth",
    callbackPath: "/api/stores/daraz/callback",
    syncable: true,
  },
  mercadolibre: {
    id: "mercadolibre",
    label: "Mercado Libre",
    icon: "🤝",
    authType: "oauth",
    envVars: ["MERCADOLIBRE_CLIENT_ID", "MERCADOLIBRE_CLIENT_SECRET"],
    // Permissions (read + offline_access) are configured on the
    // application in the Mercado Libre developer centre, not sent as
    // an OAuth scope parameter. Consent host is per site/country —
    // the merchant picks their site at connect time.
    scopes: [],
    marketplaces: [
      { id: "MLA", label: "Mercado Libre Argentina (MLA)" },
      { id: "MLB", label: "Mercado Livre Brasil (MLB)" },
      { id: "MLM", label: "Mercado Libre México (MLM)" },
      { id: "MLC", label: "Mercado Libre Chile (MLC)" },
      { id: "MCO", label: "Mercado Libre Colombia (MCO)" },
      { id: "MLU", label: "Mercado Libre Uruguay (MLU)" },
      { id: "MPE", label: "Mercado Libre Perú (MPE)" },
      { id: "MLV", label: "Mercado Libre Venezuela (MLV)" },
      { id: "MEC", label: "Mercado Libre Ecuador (MEC)" },
      { id: "MCR", label: "Mercado Libre Costa Rica (MCR)" },
      { id: "MPA", label: "Mercado Libre Panamá (MPA)" },
      { id: "MRD", label: "Mercado Libre República Dominicana (MRD)" },
    ],
    feeNotes:
      "Marketplace fee is order_items[].sale_fee per line; map Σ sale_fee into transactionFees (payments[].marketplace_fee is the same fee — fallback only, never added). Access tokens live 6h; refresh tokens are single-use and rotate.",
    connectPath: "/api/stores/mercadolibre/auth",
    callbackPath: "/api/stores/mercadolibre/callback",
    syncable: true,
  },
  bigcommerce: {
    id: "bigcommerce",
    label: "BigCommerce",
    icon: "🏬",
    authType: "oauth",
    envVars: ["BIGCOMMERCE_CLIENT_ID", "BIGCOMMERCE_CLIENT_SECRET"],
    scopes: [
      "store_v2_orders_read_only",
      "store_v2_products_read_only",
      "store_v2_information_read_only",
    ],
    feeNotes:
      "BigCommerce order payloads carry no gateway/platform fee; transactionFees is left unset on sync (preserving any merchant-entered fee) until a fee source is wired. Access tokens are semi-permanent — no refresh token; a 401 means reconnect.",
    connectPath: "/api/stores/bigcommerce/auth",
    callbackPath: "/api/stores/bigcommerce/callback",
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

/**
 * Configured status for every platform at once — booleans only, so the
 * onboarding UI can badge unconfigured platforms "Upcoming" without the
 * server ever sending env var values (or names) to the browser.
 * WooCommerce (per-store keys) and CSV/manual are always true.
 * Server-only (reads process.env unless an env map is passed).
 */
export function platformConfiguredMap(
  env: Record<string, string | undefined> = process.env
): Record<StorePlatform, boolean> {
  return Object.fromEntries(
    STORE_PLATFORM_IDS.map((id) => [id, platformConfigured(id, env)])
  ) as Record<StorePlatform, boolean>;
}
