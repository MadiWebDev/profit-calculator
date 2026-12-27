/**
 * TikTok Shop Open Platform client — seller OAuth, rotating refresh
 * tokens, HMAC-SHA256 request signing, and the signed fetch wrapper
 * every TikTok Shop call goes through.
 *
 * Provider facts this module encodes (TikTok Shop Partner Center docs,
 * partner.tiktokshop.com; researched 2026-12-27 — no live calls made):
 *  - Authorization: a public/listed app sends the seller to
 *    https://services.tiktokshop.com/open/authorize?service_id=…&state=…
 *    (US shops: services.us.tiktokshop.com). A custom app can instead
 *    use https://auth.tiktok-shops.com/oauth/authorize?app_key=…&state=….
 *    We use the service_id flow when TIKTOK_SHOP_SERVICE_ID is set and
 *    the app_key flow otherwise. TikTok redirects to the app's
 *    registered Redirect URL with ?code=…&state=… (code expires in
 *    ~30 min, single use; rejection returns code=null&error=auth_denied).
 *  - Token: GET https://auth.tiktok-shops.com/api/v2/token/get with
 *    app_key, app_secret, auth_code, grant_type=authorized_code (sic —
 *    not authorization_code). Refresh: GET …/api/v2/token/refresh with
 *    grant_type=refresh_token. Both return an envelope
 *    { code, message, data: { access_token, access_token_expire_in,
 *    refresh_token, refresh_token_expire_in, open_id, seller_name,
 *    seller_base_region, user_type, granted_scopes } } where the
 *    *_expire_in fields are Unix timestamps in SECONDS despite the
 *    name (access token ~7 days). Refresh tokens rotate: persist the
 *    new pair before using the access token.
 *  - Business API base: https://open-api.tiktokglobalshop.com, dated
 *    paths (/order/202309/…, /authorization/202309/shops,
 *    /finance/202309/…, /finance/202501/…). Every call carries query
 *    params app_key, timestamp (Unix seconds), sign, and — for
 *    shop-scoped calls — shop_cipher; the access token travels in the
 *    x-tts-access-token HEADER, never in the query or the signature.
 *  - Signing ("Sign your API request"): sort query params (excluding
 *    sign and access_token) by key, concatenate key+value with no
 *    separators, prepend the request path, append the exact request
 *    body bytes (unless multipart), wrap with the app secret on BOTH
 *    ends, then HMAC-SHA256 keyed with the app secret, lowercase hex.
 *  - Authorized shops: GET /authorization/202309/shops returns
 *    data.shops[] with id, name, region, seller_type and cipher (the
 *    shop_cipher every shop-scoped call needs). One seller
 *    authorization can cover several shops.
 *  - Money amounts are decimal STRINGS in major units ("12.34").
 *  - Webhooks: signature in the Authorization header (no Bearer
 *    prefix), lowercase-hex HMAC-SHA256 keyed with the app secret over
 *    app_key + raw body. No timestamp → no replay protection; dedupe
 *    on tts_notification_id and reconcile via the polling sync.
 *
 * App approval: a Connector-category app needs Partner Center review
 * before arbitrary sellers can authorize (until then only test shops /
 * invited sellers connect). That is an owner-side gate, exactly like
 * Amazon SP-API review — the code is env-configured and honest about
 * the not-configured state; it never fakes a connection.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { connectDB } from "@/lib/db";
import StoreModel, { type IStore } from "@/models/Store";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { missingEnvVars } from "@/lib/store-platforms";
import { logger } from "@/lib/logger";

export const TIKTOK_SHOP_API_BASE = "https://open-api.tiktokglobalshop.com";
export const TIKTOK_SHOP_AUTH_BASE = "https://auth.tiktok-shops.com";
export const TIKTOK_SHOP_AUTHORIZE_URL =
  "https://services.tiktokshop.com/open/authorize";
export const TIKTOK_SHOP_AUTHORIZE_URL_US =
  "https://services.us.tiktokshop.com/open/authorize";
export const TIKTOK_SHOP_CUSTOM_AUTHORIZE_URL =
  "https://auth.tiktok-shops.com/oauth/authorize";

/** HttpOnly cookie holding the OAuth state nonce (see oauth-state.ts). */
export const TIKTOK_SHOP_NONCE_COOKIE = "tiktokshop_oauth_nonce";

// ─── Typed error ────────────────────────────────────────────────────────────

export type TikTokShopErrorCode =
  | "NOT_CONFIGURED"
  | "NO_REFRESH_TOKEN"
  | "REFRESH_FAILED"
  | "TOKEN_EXCHANGE_FAILED"
  | "API_ERROR"
  | "RATE_LIMITED";

export class TikTokShopApiError extends Error {
  constructor(
    message: string,
    public readonly status: number = 0,
    public readonly code: TikTokShopErrorCode = "API_ERROR",
    /** TikTok envelope code (0 = success) when the API returned one. */
    public readonly apiCode?: number
  ) {
    super(message);
    this.name = "TikTokShopApiError";
  }
}

// ─── Credentials ────────────────────────────────────────────────────────────

export interface TikTokShopCredentials {
  appKey: string;
  appSecret: string;
  /** Optional: public-app service_id for the authorize URL. */
  serviceId?: string;
}

/** App credentials from env, or null when key/secret is missing/blank. */
export function tiktokShopCredentials(
  env: Record<string, string | undefined> = process.env
): TikTokShopCredentials | null {
  const appKey = env.TIKTOK_SHOP_APP_KEY?.trim();
  const appSecret = env.TIKTOK_SHOP_APP_SECRET?.trim();
  if (!appKey || !appSecret) return null;
  const serviceId = env.TIKTOK_SHOP_SERVICE_ID?.trim();
  return { appKey, appSecret, ...(serviceId ? { serviceId } : {}) };
}

/** Missing TIKTOK_SHOP_* env vars (for honest not-configured UI/errors). */
export function tiktokShopMissingEnvVars(
  env: Record<string, string | undefined> = process.env
): string[] {
  return missingEnvVars("tiktokshop", env);
}

function requireCredentials(): TikTokShopCredentials {
  const creds = tiktokShopCredentials();
  if (!creds) {
    throw new TikTokShopApiError(
      `TikTok Shop is not configured on this server (missing ${tiktokShopMissingEnvVars().join(", ")}).`,
      503,
      "NOT_CONFIGURED"
    );
  }
  return creds;
}

// ─── Authorization URL ──────────────────────────────────────────────────────

/**
 * Seller authorization URL. With a service_id (public app) TikTok
 * hosts the consent page per region — US shops must use the US host,
 * everyone else the ROW host; `region: "US"` selects it. Without a
 * service_id (custom app) the app_key authorize URL is region-agnostic.
 * The redirect target is the Redirect URL registered in Partner
 * Center, not a query param.
 */
export function buildTikTokShopAuthUrl(opts: {
  state: string;
  /** Seller market hint for the service_id flow ("US" → US host). */
  region?: string;
  credentials?: TikTokShopCredentials;
}): string {
  const creds = opts.credentials ?? requireCredentials();
  if (creds.serviceId) {
    const base =
      opts.region?.toUpperCase() === "US"
        ? TIKTOK_SHOP_AUTHORIZE_URL_US
        : TIKTOK_SHOP_AUTHORIZE_URL;
    const params = new URLSearchParams({
      service_id: creds.serviceId,
      state: opts.state,
    });
    return `${base}?${params.toString()}`;
  }
  const params = new URLSearchParams({
    app_key: creds.appKey,
    state: opts.state,
  });
  return `${TIKTOK_SHOP_CUSTOM_AUTHORIZE_URL}?${params.toString()}`;
}

/** Redirect URI to register in Partner Center for this deployment. */
export function tiktokShopRedirectUri(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, "")}/api/stores/tiktokshop/callback`;
}

// ─── Request signing ────────────────────────────────────────────────────────

/**
 * TikTok Shop request signature (pure function — unit-test vector in
 * src/lib/__tests__/tiktokshop.test.ts):
 *   sign = HMAC_SHA256(key=appSecret,
 *     appSecret + path + Σ(sorted key+value, excl. sign/access_token)
 *     + body + appSecret) as lowercase hex.
 * `body` must be the EXACT bytes sent (serialize once, sign, send).
 */
export function signTikTokShopRequest(opts: {
  appSecret: string;
  /** Request path only, e.g. "/order/202309/orders/search" (no query). */
  path: string;
  queryParams: Record<string, string>;
  body?: string;
}): string {
  const sorted = Object.keys(opts.queryParams)
    .filter((k) => k !== "sign" && k !== "access_token")
    .sort()
    .map((k) => `${k}${opts.queryParams[k]}`)
    .join("");
  const base = `${opts.path}${sorted}${opts.body ?? ""}`;
  return createHmac("sha256", opts.appSecret)
    .update(`${opts.appSecret}${base}${opts.appSecret}`)
    .digest("hex");
}

// ─── Token endpoint ─────────────────────────────────────────────────────────

export interface TikTokShopTokens {
  accessToken: string;
  /** Rotates on refresh; always persist the newest one. */
  refreshToken?: string;
  /** Access-token expiry (from access_token_expire_in). */
  accessTokenExpiresAt?: Date;
  refreshTokenExpiresAt?: Date;
  openId?: string;
  sellerName?: string;
  sellerBaseRegion?: string;
  grantedScopes?: string[];
}

interface TikTokShopTokenData {
  access_token?: string;
  access_token_expire_in?: number;
  refresh_token?: string;
  refresh_token_expire_in?: number;
  open_id?: string;
  seller_name?: string;
  seller_base_region?: string;
  user_type?: number;
  granted_scopes?: string[];
}

interface TikTokShopEnvelope<T> {
  code?: number;
  message?: string;
  request_id?: string;
  data?: T;
}

/**
 * *_expire_in is documented as a Unix timestamp (seconds). Defend
 * against a duration-shaped value anyway: anything implausibly small
 * for an epoch is treated as seconds-from-now.
 */
export function tokenExpiryToDate(
  value: number | undefined,
  nowMs: number = Date.now()
): Date | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  // 2001-09-09 in epoch seconds; a 7-day duration is 604800.
  if (value > 1_000_000_000) return new Date(value * 1000);
  return new Date(nowMs + value * 1000);
}

async function tokenRequest(
  path: "/api/v2/token/get" | "/api/v2/token/refresh",
  params: Record<string, string>,
  failureCode: TikTokShopErrorCode
): Promise<TikTokShopTokens> {
  const { appKey, appSecret } = requireCredentials();
  const query = new URLSearchParams({
    app_key: appKey,
    app_secret: appSecret,
    ...params,
  });
  let res: Response;
  try {
    // NOTE: the URL carries app_secret — never log it.
    res = await fetch(`${TIKTOK_SHOP_AUTH_BASE}${path}?${query.toString()}`, {
      method: "GET",
      headers: { "Content-Type": "application/json" },
    });
  } catch (e) {
    throw new TikTokShopApiError(
      `TikTok Shop token request failed: ${e instanceof Error ? e.message : "network error"}`,
      0,
      failureCode
    );
  }
  const envelope = (await res
    .json()
    .catch(() => ({}))) as TikTokShopEnvelope<TikTokShopTokenData>;
  const data = envelope.data;
  if (!res.ok || envelope.code !== 0 || !data?.access_token) {
    throw new TikTokShopApiError(
      `TikTok Shop token request failed (HTTP ${res.status}, code ${envelope.code ?? "?"}): ${
        envelope.message ?? "no access_token in response"
      }`,
      res.status,
      failureCode,
      envelope.code
    );
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    accessTokenExpiresAt: tokenExpiryToDate(data.access_token_expire_in),
    refreshTokenExpiresAt: tokenExpiryToDate(data.refresh_token_expire_in),
    openId: data.open_id,
    sellerName: data.seller_name,
    sellerBaseRegion: data.seller_base_region,
    grantedScopes: data.granted_scopes,
  };
}

/** Exchange an authorization code for tokens. Pure HTTP — unit-testable. */
export async function exchangeTikTokShopCode(
  code: string
): Promise<TikTokShopTokens> {
  return tokenRequest(
    "/api/v2/token/get",
    { auth_code: code, grant_type: "authorized_code" },
    "TOKEN_EXCHANGE_FAILED"
  );
}

/**
 * Refresh an access token. TikTok rotates the refresh token — callers
 * must persist the returned refreshToken before using the access token.
 * Pure HTTP — unit-testable with a mocked fetch.
 */
export async function refreshTikTokShopAccessToken(
  refreshToken: string
): Promise<TikTokShopTokens> {
  return tokenRequest(
    "/api/v2/token/refresh",
    { refresh_token: refreshToken, grant_type: "refresh_token" },
    "REFRESH_FAILED"
  );
}

/**
 * Valid access token for a connected TikTok Shop store, refreshing
 * (and persisting the rotated refresh token FIRST) when expired or
 * within 5 minutes of expiry. One seller authorization can cover
 * several shops (one Store row each, same open_id in metadata), and a
 * refresh spends the shared refresh token — so the new pair is also
 * written to every sibling store of the same authorization, or their
 * stored refresh token would be dead on next use.
 */
export async function getValidTikTokShopToken(store: IStore): Promise<string> {
  const now = Date.now();
  const expiresAt = store.tokenExpiresAt?.getTime() ?? Infinity;
  const accessToken = safeDecrypt(store.accessToken);

  if (accessToken && expiresAt - now >= 5 * 60_000) {
    return accessToken;
  }

  const refreshToken = safeDecrypt(store.refreshToken);
  if (!refreshToken) {
    throw new TikTokShopApiError(
      "TikTok Shop access token expired and no refresh token is available. " +
        "The user must reconnect their TikTok Shop.",
      401,
      "NO_REFRESH_TOKEN"
    );
  }

  const refreshed = await refreshTikTokShopAccessToken(refreshToken);

  // Persist BEFORE returning/using the access token: the old refresh
  // token is already spent, so losing the new one would strand the
  // store(s) until the merchant reconnects.
  const update = {
    accessToken: encrypt(refreshed.accessToken),
    refreshToken: refreshed.refreshToken
      ? encrypt(refreshed.refreshToken)
      : store.refreshToken,
    tokenExpiresAt: refreshed.accessTokenExpiresAt,
    syncError: null,
  };
  await connectDB();
  await StoreModel.findByIdAndUpdate(store._id, update);
  const openId = (store.metadata as Record<string, unknown> | undefined)
    ?.openId;
  if (typeof openId === "string" && openId) {
    await StoreModel.updateMany(
      {
        teamId: store.teamId,
        platform: "tiktokshop",
        "metadata.openId": openId,
        _id: { $ne: store._id },
      },
      update
    ).catch((e) =>
      logger.warn("tiktokshop sibling token update failed", {
        storeId: store._id.toString(),
        error: e instanceof Error ? e.message : "unknown",
      })
    );
  }
  if (!refreshed.refreshToken) {
    logger.warn(
      "tiktokshop refresh returned no refresh_token; keeping stored one",
      { storeId: store._id.toString() }
    );
  }
  return refreshed.accessToken;
}

// ─── Signed fetch ───────────────────────────────────────────────────────────

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Backoff for a failed TikTok Shop request. Pure function.
 *  - 429 with Retry-After (seconds): honour it, capped at 60s.
 *  - Otherwise exponential 1s, 2s, 4s… capped at 30s.
 */
export function computeTikTokShopBackoffMs(
  status: number,
  retryAfterHeader: string | null,
  attempt: number
): number {
  if (status === 429 && retryAfterHeader) {
    const secs = Number.parseFloat(retryAfterHeader);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
  }
  return Math.min(1_000 * 2 ** Math.max(0, attempt), 30_000);
}

export interface TikTokShopFetchOptions {
  maxAttempts?: number;
  /** Injectable for tests; defaults to real sleep. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injectable clock (Unix seconds) for deterministic signing tests. */
  nowSeconds?: () => number;
}

export interface TikTokShopRequest {
  method?: "GET" | "POST";
  accessToken: string;
  /** Shop cipher for shop-scoped calls; omit for authorization calls. */
  shopCipher?: string;
  /** Extra query params (page_size, page_token, ids, …). */
  query?: Record<string, string>;
  /** JSON body object (POST). Serialized once; signed bytes = sent bytes. */
  body?: unknown;
}

/**
 * Signed TikTok Shop API call. Returns the envelope's `data`.
 * Retries 429/5xx with backoff (re-signing each attempt so the
 * timestamp stays inside TikTok's acceptance window); throws
 * TikTokShopApiError on envelope code != 0 or exhausted retries.
 */
export async function tiktokShopRequest<T>(
  path: string,
  req: TikTokShopRequest,
  opts: TikTokShopFetchOptions = {}
): Promise<T> {
  const { appKey, appSecret } = requireCredentials();
  const method = req.method ?? (req.body !== undefined ? "POST" : "GET");
  const bodyText = req.body !== undefined ? JSON.stringify(req.body) : undefined;
  const maxAttempts = opts.maxAttempts ?? 5;
  const sleepFn = opts.sleepFn ?? sleep;
  const nowSeconds = opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  let lastError: TikTokShopApiError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const queryParams: Record<string, string> = {
      app_key: appKey,
      timestamp: String(nowSeconds()),
      ...(req.shopCipher ? { shop_cipher: req.shopCipher } : {}),
      ...(req.query ?? {}),
    };
    const sign = signTikTokShopRequest({
      appSecret,
      path,
      queryParams,
      body: bodyText,
    });
    const query = new URLSearchParams({ ...queryParams, sign });
    const url = `${TIKTOK_SHOP_API_BASE}${path}?${query.toString()}`;

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          "x-tts-access-token": req.accessToken,
          "Content-Type": "application/json",
        },
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });
    } catch (e) {
      lastError = new TikTokShopApiError(
        `TikTok Shop request failed: ${e instanceof Error ? e.message : "network error"}`,
        0,
        "API_ERROR"
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(computeTikTokShopBackoffMs(0, null, attempt));
        continue;
      }
      throw lastError;
    }

    if (res.status === 429 || res.status >= 500) {
      const wait = computeTikTokShopBackoffMs(
        res.status,
        res.headers.get("retry-after"),
        attempt
      );
      await res.arrayBuffer().catch(() => undefined); // drain body
      lastError = new TikTokShopApiError(
        `TikTok Shop API error ${res.status} on ${path}`,
        res.status,
        res.status === 429 ? "RATE_LIMITED" : "API_ERROR"
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(wait);
        continue;
      }
      throw lastError;
    }

    const envelope = (await res
      .json()
      .catch(() => ({}))) as TikTokShopEnvelope<T>;
    if (!res.ok || envelope.code !== 0) {
      throw new TikTokShopApiError(
        `TikTok Shop API error (HTTP ${res.status}, code ${envelope.code ?? "?"}) on ${path}: ${
          envelope.message ?? "unknown error"
        }`,
        res.status,
        "API_ERROR",
        envelope.code
      );
    }
    return envelope.data as T;
  }
  throw lastError ?? new TikTokShopApiError("TikTok Shop request failed", 0, "API_ERROR");
}

// ─── Pagination ─────────────────────────────────────────────────────────────

export interface PaginatedResult<T> {
  items: T[];
  pages: number;
  /** True when maxPages stopped us while a next_page_token remained. */
  truncated: boolean;
}

/**
 * page_token pagination. `fetchPage` receives the opaque token for the
 * next page (undefined first) and returns items + nextPageToken.
 * Reports `truncated` when the page bound cut a still-paginated
 * result set so callers can avoid advancing their sync watermark
 * past unseen data.
 */
export async function paginateTikTokShop<T>(
  fetchPage: (
    pageToken: string | undefined
  ) => Promise<{ items: T[]; nextPageToken?: string }>,
  opts: { maxPages?: number } = {}
): Promise<PaginatedResult<T>> {
  const maxPages = opts.maxPages ?? 40;
  const items: T[] = [];
  let pages = 0;
  let truncated = false;
  let pageToken: string | undefined;

  while (pages < maxPages) {
    const page = await fetchPage(pageToken);
    pages++;
    items.push(...page.items);
    if (!page.nextPageToken) break;
    if (pages >= maxPages) {
      truncated = true;
      break;
    }
    pageToken = page.nextPageToken;
  }
  return { items, pages, truncated };
}

// ─── Money + API shapes ─────────────────────────────────────────────────────

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * TikTok Shop money → major units at 2dp. Amounts arrive as decimal
 * strings in major units ("12.34", "-3.75"); numbers are accepted
 * defensively. Missing/invalid → 0 (never invent).
 */
export function parseTikTokMoney(
  value: string | number | null | undefined
): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? round2(value) : 0;
  }
  if (typeof value !== "string") return 0;
  const n = Number.parseFloat(value.trim());
  return Number.isFinite(n) ? round2(n) : 0;
}

export interface TikTokShopAuthorizedShop {
  id?: string;
  shop_id?: string;
  name?: string;
  shop_name?: string;
  region?: string;
  seller_type?: string;
  cipher?: string;
  shop_cipher?: string;
}

/** Normalized authorized shop (defensive over id/name/cipher aliases). */
export interface TikTokShopShop {
  shopId: string;
  name: string;
  region?: string;
  cipher: string;
}

export function normalizeAuthorizedShop(
  shop: TikTokShopAuthorizedShop
): TikTokShopShop | null {
  const shopId = shop.id ?? shop.shop_id;
  const cipher = shop.cipher ?? shop.shop_cipher;
  if (!shopId || !cipher) return null;
  return {
    shopId: String(shopId),
    name: shop.name ?? shop.shop_name ?? `TikTok Shop ${shopId}`,
    region: shop.region,
    cipher,
  };
}

/** GET /authorization/202309/shops — shops this authorization covers. */
export async function getTikTokShopAuthorizedShops(
  accessToken: string,
  opts: TikTokShopFetchOptions = {}
): Promise<TikTokShopShop[]> {
  const data = await tiktokShopRequest<{ shops?: TikTokShopAuthorizedShop[] }>(
    "/authorization/202309/shops",
    { accessToken },
    opts
  );
  return (data.shops ?? [])
    .map(normalizeAuthorizedShop)
    .filter((s): s is TikTokShopShop => s !== null);
}

// ── Orders ──────────────────────────────────────────────────────────────────

export interface TikTokShopPayment {
  currency?: string;
  /** Buyer-paid product subtotal (original − seller/platform discount). */
  sub_total?: string;
  /** Buyer-paid shipping fee (net of shipping discounts). */
  shipping_fee?: string;
  seller_discount?: string;
  platform_discount?: string;
  payment_platform_discount?: string;
  /** Buyer-paid total = sub_total + shipping_fee + tax + retail_delivery_fee. */
  total_amount?: string;
  original_total_product_price?: string;
  original_shipping_fee?: string;
  shipping_fee_seller_discount?: string;
  shipping_fee_platform_discount?: string;
  shipping_fee_cofunded_discount?: string;
  /** Buyer-paid taxes (US + cross-border). */
  tax?: string;
  shipping_fee_tax?: string;
  product_tax?: string;
  /** US retail delivery fee — buyer-paid, pass-through. */
  retail_delivery_fee?: string;
}

export interface TikTokShopLineItem {
  id?: string;
  sku_id?: string;
  product_id?: string;
  product_name?: string;
  sku_name?: string;
  /** Seller-defined SKU. */
  seller_sku?: string;
  original_price?: string;
  sale_price?: string;
  platform_discount?: string;
  seller_discount?: string;
  currency?: string;
  display_status?: string;
  tracking_number?: string;
  shipping_provider_name?: string;
  // No quantity field: each line_items entry is ONE unit; the same SKU
  // repeats per unit bought.
}

export interface TikTokShopRecipientAddress {
  name?: string;
  phone_number?: string;
  region_code?: string;
  postal_code?: string;
  post_town?: string;
  district_info?: Array<{
    address_level_name?: string;
    address_name?: string;
    address_level?: string;
  }>;
}

export interface TikTokShopOrder {
  id: string;
  status?: string;
  create_time?: number; // epoch seconds
  update_time?: number; // epoch seconds
  paid_time?: number;
  user_id?: string;
  buyer_email?: string;
  payment?: TikTokShopPayment;
  line_items?: TikTokShopLineItem[];
  recipient_address?: TikTokShopRecipientAddress;
  payment_method_name?: string;
  shipping_provider?: string;
  tracking_number?: string;
  is_sample_order?: boolean;
}

export interface TikTokShopOrderSearchBody {
  order_status?: string;
  create_time_ge?: number;
  create_time_lt?: number;
  update_time_ge?: number;
  update_time_lt?: number;
}

interface TikTokShopOrderPage {
  orders?: TikTokShopOrder[];
  next_page_token?: string;
  total_count?: number;
}

/** One page of POST /order/202309/orders/search. */
export async function searchTikTokShopOrdersPage(
  opts: {
    accessToken: string;
    shopCipher: string;
    body: TikTokShopOrderSearchBody;
    pageSize?: number;
    pageToken?: string;
    sortField?: "create_time" | "update_time";
  },
  fetchOpts: TikTokShopFetchOptions = {}
): Promise<{ orders: TikTokShopOrder[]; nextPageToken?: string }> {
  const data = await tiktokShopRequest<TikTokShopOrderPage>(
    "/order/202309/orders/search",
    {
      method: "POST",
      accessToken: opts.accessToken,
      shopCipher: opts.shopCipher,
      query: {
        page_size: String(opts.pageSize ?? 100),
        sort_field: opts.sortField ?? "create_time",
        sort_order: "ASC",
        ...(opts.pageToken ? { page_token: opts.pageToken } : {}),
      },
      body: opts.body,
    },
    fetchOpts
  );
  return {
    orders: data.orders ?? [],
    nextPageToken: data.next_page_token || undefined,
  };
}

/** GET /order/202309/orders?ids=… (max 50 ids) — full order detail. */
export async function getTikTokShopOrdersByIds(
  opts: { accessToken: string; shopCipher: string; ids: string[] },
  fetchOpts: TikTokShopFetchOptions = {}
): Promise<TikTokShopOrder[]> {
  if (opts.ids.length === 0) return [];
  const data = await tiktokShopRequest<TikTokShopOrderPage>(
    "/order/202309/orders",
    {
      accessToken: opts.accessToken,
      shopCipher: opts.shopCipher,
      query: { ids: opts.ids.slice(0, 50).join(",") },
    },
    fetchOpts
  );
  return data.orders ?? [];
}

// ── Finance (settlement statements) ─────────────────────────────────────────

export interface TikTokShopStatement {
  id: string;
  statement_time?: number; // epoch seconds
  currency?: string;
  settlement_amount?: string;
  revenue_amount?: string;
  fee_amount?: string;
  shipping_cost_amount?: string;
  adjustment_amount?: string;
  payment_status?: string;
}

export interface TikTokShopStatementTransaction {
  id?: string;
  /** ORDER | RESERVE | adjustment type (CHARGE_BACK, PLATFORM_PENALTY, …). */
  type?: string;
  order_id?: string;
  adjustment_id?: string;
  adjustment_order_id?: string;
  adjustment_amount?: string;
  settlement_amount?: string;
  revenue_amount?: string;
  /** Net seller shipping cost at settlement (signed; charges negative). */
  shipping_cost_amount?: string;
  /**
   * Total platform fees + fee-related taxes deducted at settlement,
   * shipping excluded (signed; charges negative, credits positive).
   * Breakdown lives in fee_tax_breakdown.{fee,tax}.
   */
  fee_tax_amount?: string;
  fee_tax_breakdown?: {
    fee?: Record<string, string>;
    tax?: Record<string, string>;
  };
  supplementary_component?: {
    customer_payment_amount?: string;
    customer_refund_amount?: string;
    platform_discount_amount?: string;
    [key: string]: string | undefined;
  };
  order_create_time?: number;
}

interface TikTokShopStatementPage {
  statements?: TikTokShopStatement[];
  next_page_token?: string;
  total_count?: number;
}

/** One page of GET /finance/202309/statements. */
export async function listTikTokShopStatementsPage(
  opts: {
    accessToken: string;
    shopCipher: string;
    statementTimeGe: number;
    statementTimeLt: number;
    pageSize?: number;
    pageToken?: string;
  },
  fetchOpts: TikTokShopFetchOptions = {}
): Promise<{ statements: TikTokShopStatement[]; nextPageToken?: string }> {
  const data = await tiktokShopRequest<TikTokShopStatementPage>(
    "/finance/202309/statements",
    {
      accessToken: opts.accessToken,
      shopCipher: opts.shopCipher,
      query: {
        statement_time_ge: String(opts.statementTimeGe),
        statement_time_lt: String(opts.statementTimeLt),
        page_size: String(opts.pageSize ?? 100),
        sort_field: "statement_time",
        sort_order: "ASC",
        ...(opts.pageToken ? { page_token: opts.pageToken } : {}),
      },
    },
    fetchOpts
  );
  return {
    statements: data.statements ?? [],
    nextPageToken: data.next_page_token || undefined,
  };
}

interface TikTokShopStatementTransactionPage {
  transactions?: TikTokShopStatementTransaction[];
  next_page_token?: string;
  total_count?: number;
  currency?: string;
}

/**
 * One page of GET /finance/202501/statements/{id}/statement_transactions
 * (the current dated version of Get Transactions by Statement).
 */
export async function getTikTokShopStatementTransactionsPage(
  opts: {
    accessToken: string;
    shopCipher: string;
    statementId: string;
    pageSize?: number;
    pageToken?: string;
  },
  fetchOpts: TikTokShopFetchOptions = {}
): Promise<{
  transactions: TikTokShopStatementTransaction[];
  nextPageToken?: string;
}> {
  const data =
    await tiktokShopRequest<TikTokShopStatementTransactionPage>(
      `/finance/202501/statements/${encodeURIComponent(opts.statementId)}/statement_transactions`,
      {
        accessToken: opts.accessToken,
        shopCipher: opts.shopCipher,
        query: {
          page_size: String(opts.pageSize ?? 100),
          sort_field: "order_create_time",
          sort_order: "ASC",
          ...(opts.pageToken ? { page_token: opts.pageToken } : {}),
        },
      },
      fetchOpts
    );
  return {
    transactions: data.transactions ?? [],
    nextPageToken: data.next_page_token || undefined,
  };
}

// ─── Webhook signature ──────────────────────────────────────────────────────

/**
 * Verify a TikTok Shop webhook: Authorization header = lowercase-hex
 * HMAC-SHA256(key=app_secret, message=app_key + raw body). Compare in
 * constant time against the RAW body exactly as received.
 */
export function verifyTikTokShopWebhookSignature(
  rawBody: string,
  authorizationHeader: string | null | undefined,
  credentials?: TikTokShopCredentials
): boolean {
  const creds = credentials ?? tiktokShopCredentials();
  if (!creds || !authorizationHeader) return false;
  const expected = createHmac("sha256", creds.appSecret)
    .update(`${creds.appKey}${rawBody}`)
    .digest("hex");
  const provided = authorizationHeader.trim().toLowerCase();
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}
