/**
 * Walmart Marketplace API client — solution-provider OAuth 2.0
 * (authorization code) + the authenticated fetch wrapper every
 * Walmart call goes through.
 *
 * Provider facts this module encodes (developer.walmart.com,
 * US/Global Marketplace docs, checked 2026-12-27):
 *  - Auth model: NEW third-party integrations must use OAuth 2.0 as an
 *    approved Solution Provider. Delegated Access (per-seller Client
 *    ID/Secret handed to a provider) is closed to new partners, and
 *    client-credentials tokens only reach the credential owner's own
 *    seller account — neither can serve other merchants, so neither
 *    is implemented here. The merchant authorizes in Seller Center
 *    (Apps → Connect) or via the partner-site entry below; Walmart
 *    redirects to our Auth Callback URL with `code`, `type=auth`,
 *    `clientId`, `sellerId` and `state`.
 *  - Authorization endpoint: https://login.account.wal-mart.com/authorize
 *    with responseType=code, clientId, redirectUri, nonce, state and
 *    clientType=seller (US) / seller-ca / seller-mx. When the flow
 *    starts in Seller Center, Walmart loads our App Log-in URL with a
 *    `walmartCallbackUri` parameter naming the authorization server;
 *    we honour it only when it is an https *.wal-mart.com /
 *    *.walmart.com URL (never an arbitrary redirect target).
 *  - Token: POST https://marketplace.walmartapis.com/v3/token,
 *    form-encoded, HTTP Basic base64(clientId:clientSecret) app
 *    credentials, headers WM_PARTNER.ID=<sellerId>, WM_MARKET=us|ca|mx,
 *    WM_QOS.CORRELATION_ID=<uuid>, WM_SVC.NAME="Walmart Marketplace",
 *    optional WM_CONSUMER.CHANNEL.TYPE (issued at onboarding).
 *    grant_type=authorization_code (+code, redirect_uri) returns
 *    access_token (15 min / 900s) + refresh_token (1 year);
 *    grant_type=refresh_token (+refresh_token) returns a new access
 *    token. Refresh-token rotation is not documented; if a response
 *    ever carries a new refresh_token we persist it.
 *  - API calls carry WM_SEC.ACCESS_TOKEN (not Authorization: Bearer),
 *    WM_GLOBAL_VERSION: 3.1, WM_MARKET, a unique
 *    WM_QOS.CORRELATION_ID per request, WM_SVC.NAME and optionally
 *    WM_CONSUMER.CHANNEL.TYPE.
 *  - Orders: GET /v3/orders (all orders; /v3/orders/released is only
 *    Created-status seller-fulfilled, so sync uses /v3/orders).
 *    Only the last 180 days are available; limit ≤ 200; pagination
 *    via list.meta.nextCursor (a query string to append verbatim).
 *  - Fees: order payloads carry NO commission. Commission lives in
 *    the reconciliation report (reconFileJson, US only — see
 *    src/lib/sync/walmart.ts). Never estimate a fee.
 */
import { randomBytes, randomUUID } from "crypto";
import { connectDB } from "@/lib/db";
import StoreModel, { type IStore } from "@/models/Store";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { missingEnvVars } from "@/lib/store-platforms";
import { logger } from "@/lib/logger";

export const WALMART_API_BASE = "https://marketplace.walmartapis.com";
export const WALMART_TOKEN_URL = `${WALMART_API_BASE}/v3/token`;
export const WALMART_AUTH_URL = "https://login.account.wal-mart.com/authorize";
export const WALMART_SVC_NAME = "Walmart Marketplace";

/** HttpOnly cookie holding the OAuth state nonce (see oauth-state.ts). */
export const WALMART_NONCE_COOKIE = "walmart_oauth_nonce";

// ─── Markets ────────────────────────────────────────────────────────────────

export const WALMART_MARKETS = ["us", "ca", "mx"] as const;
export type WalmartMarket = (typeof WALMART_MARKETS)[number];

export function isWalmartMarket(value: unknown): value is WalmartMarket {
  return (
    typeof value === "string" &&
    (WALMART_MARKETS as readonly string[]).includes(value)
  );
}

/** clientType authorize parameter per market (seller / seller-ca / seller-mx). */
export function walmartClientType(market: WalmartMarket): string {
  return market === "us" ? "seller" : `seller-${market}`;
}

/** Reverse of walmartClientType; null for unknown values. */
export function marketFromClientType(
  clientType: string | null | undefined
): WalmartMarket | null {
  if (clientType === "seller") return "us";
  if (clientType === "seller-ca") return "ca";
  if (clientType === "seller-mx") return "mx";
  return null;
}

/** Settlement currency per market (order payloads override when present). */
export const WALMART_MARKET_CURRENCY: Record<WalmartMarket, string> = {
  us: "USD",
  ca: "CAD",
  mx: "MXN",
};

/** Market stored on a Store (marketplaceId holds us|ca|mx); defaults US. */
export function storeWalmartMarket(store: {
  marketplaceId?: string | null;
  metadata?: Record<string, unknown> | null;
}): WalmartMarket {
  if (isWalmartMarket(store.marketplaceId)) return store.marketplaceId;
  const metaMarket = store.metadata?.market;
  return isWalmartMarket(metaMarket) ? metaMarket : "us";
}

// ─── Typed error ────────────────────────────────────────────────────────────

export type WalmartErrorCode =
  | "NOT_CONFIGURED"
  | "NO_REFRESH_TOKEN"
  | "REFRESH_FAILED"
  | "TOKEN_EXCHANGE_FAILED"
  | "API_ERROR"
  | "RATE_LIMITED";

export class WalmartApiError extends Error {
  constructor(
    message: string,
    public readonly status: number = 0,
    public readonly code: WalmartErrorCode = "API_ERROR"
  ) {
    super(message);
    this.name = "WalmartApiError";
  }
}

// ─── Credentials ────────────────────────────────────────────────────────────

export interface WalmartCredentials {
  /** Solution-provider app client id (WALMART_CLIENT_ID). */
  clientId: string;
  /** Solution-provider app client secret (WALMART_CLIENT_SECRET). */
  clientSecret: string;
  /** WM_CONSUMER.CHANNEL.TYPE issued at onboarding; optional per docs. */
  consumerChannelType?: string;
}

/** App credentials from env, or null when id/secret are missing/blank. */
export function walmartCredentials(
  env: Record<string, string | undefined> = process.env
): WalmartCredentials | null {
  const clientId = env.WALMART_CLIENT_ID?.trim();
  const clientSecret = env.WALMART_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const consumerChannelType = env.WALMART_CONSUMER_CHANNEL_TYPE?.trim();
  return {
    clientId,
    clientSecret,
    ...(consumerChannelType ? { consumerChannelType } : {}),
  };
}

/** Missing WALMART_* env vars (for honest not-configured UI/errors). */
export function walmartMissingEnvVars(
  env: Record<string, string | undefined> = process.env
): string[] {
  return missingEnvVars("walmart", env);
}

function requireCredentials(): WalmartCredentials {
  const creds = walmartCredentials();
  if (!creds) {
    throw new WalmartApiError(
      `Walmart is not configured on this server (missing ${walmartMissingEnvVars().join(", ")}).`,
      503,
      "NOT_CONFIGURED"
    );
  }
  return creds;
}

// ─── Authorization URL ──────────────────────────────────────────────────────

/**
 * Validate a Seller-Center-supplied walmartCallbackUri. Only https
 * URLs on wal-mart.com / walmart.com (or subdomains) are honoured;
 * anything else falls back to the documented authorize endpoint, so
 * this parameter can never become an open redirect.
 */
export function resolveWalmartAuthBase(
  walmartCallbackUri: string | null | undefined
): string {
  if (!walmartCallbackUri) return WALMART_AUTH_URL;
  try {
    const url = new URL(walmartCallbackUri);
    const host = url.hostname.toLowerCase();
    const ok =
      url.protocol === "https:" &&
      (host === "wal-mart.com" ||
        host.endsWith(".wal-mart.com") ||
        host === "walmart.com" ||
        host.endsWith(".walmart.com"));
    if (ok) return `${url.origin}${url.pathname}`;
  } catch {
    // fall through to the documented endpoint
  }
  return WALMART_AUTH_URL;
}

export function buildWalmartAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  market: WalmartMarket;
  /** Seller-Center walmartCallbackUri, validated by resolveWalmartAuthBase. */
  walmartCallbackUri?: string | null;
  /** Replay-prevention nonce; generated when omitted. */
  nonce?: string;
}): string {
  const params = new URLSearchParams({
    responseType: "code",
    clientId: opts.clientId,
    redirectUri: opts.redirectUri,
    nonce: opts.nonce ?? randomBytes(8).toString("hex"),
    state: opts.state,
    clientType: walmartClientType(opts.market),
  });
  return `${resolveWalmartAuthBase(opts.walmartCallbackUri)}?${params.toString()}`;
}

/** Registered Auth Callback URL for this deployment. */
export function walmartRedirectUri(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, "")}/api/stores/walmart/callback`;
}

// ─── Token endpoint ─────────────────────────────────────────────────────────

export interface WalmartTokens {
  accessToken: string;
  /** 1-year refresh token (authorization-code grant). */
  refreshToken?: string;
  /** Access-token lifetime in seconds (900 on Walmart). */
  expiresIn?: number;
}

interface WalmartTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  error?: string;
  error_description?: string;
}

/** Headers every Walmart request carries (token + API variants). */
export function walmartHeaders(opts: {
  accessToken?: string;
  sellerId?: string;
  market: WalmartMarket;
  consumerChannelType?: string;
  correlationId?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "WM_MARKET": opts.market,
    "WM_QOS.CORRELATION_ID": opts.correlationId ?? randomUUID(),
    "WM_SVC.NAME": WALMART_SVC_NAME,
  };
  if (opts.accessToken) headers["WM_SEC.ACCESS_TOKEN"] = opts.accessToken;
  if (opts.sellerId) headers["WM_PARTNER.ID"] = opts.sellerId;
  if (opts.consumerChannelType) {
    headers["WM_CONSUMER.CHANNEL.TYPE"] = opts.consumerChannelType;
  }
  return headers;
}

async function postToken(
  body: URLSearchParams,
  opts: { sellerId: string; market: WalmartMarket },
  failureCode: WalmartErrorCode
): Promise<WalmartTokens> {
  const creds = requireCredentials();
  let res: Response;
  try {
    res = await fetch(WALMART_TOKEN_URL, {
      method: "POST",
      headers: {
        ...walmartHeaders({
          sellerId: opts.sellerId,
          market: opts.market,
          consumerChannelType: creds.consumerChannelType,
        }),
        Authorization: `Basic ${Buffer.from(
          `${creds.clientId}:${creds.clientSecret}`
        ).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
  } catch (e) {
    throw new WalmartApiError(
      `Walmart token request failed: ${e instanceof Error ? e.message : "network error"}`,
      0,
      failureCode
    );
  }
  const data = (await res.json().catch(() => ({}))) as WalmartTokenResponse;
  if (!res.ok || data.error || !data.access_token) {
    throw new WalmartApiError(
      `Walmart token request failed (HTTP ${res.status}): ${
        data.error_description ?? data.error ?? "no access_token in response"
      }`,
      res.status,
      failureCode
    );
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
  };
}

/** Exchange an authorization code for access + refresh tokens. Pure HTTP. */
export async function exchangeWalmartCode(opts: {
  code: string;
  redirectUri: string;
  sellerId: string;
  market: WalmartMarket;
}): Promise<WalmartTokens> {
  return postToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: opts.redirectUri,
    }),
    opts,
    "TOKEN_EXCHANGE_FAILED"
  );
}

/**
 * Refresh an access token (15-min lifetime, so this runs on most
 * syncs). Pure HTTP — unit-testable with a mocked fetch.
 */
export async function refreshWalmartAccessToken(opts: {
  refreshToken: string;
  sellerId: string;
  market: WalmartMarket;
}): Promise<WalmartTokens> {
  return postToken(
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: opts.refreshToken,
    }),
    opts,
    "REFRESH_FAILED"
  );
}

/**
 * Valid access token for a connected Walmart store, refreshing when
 * expired or within 60s of expiry. A rotated refresh token, if one
 * is ever returned, is persisted before the access token is used.
 */
export async function getValidWalmartToken(store: IStore): Promise<string> {
  const now = Date.now();
  const expiresAt = store.tokenExpiresAt?.getTime() ?? 0;
  const accessToken = safeDecrypt(store.accessToken);

  if (accessToken && expiresAt - now >= 60_000) {
    return accessToken;
  }

  const refreshToken = safeDecrypt(store.refreshToken);
  if (!refreshToken) {
    throw new WalmartApiError(
      "Walmart access token expired and no refresh token is available. " +
        "The user must reconnect their Walmart seller account.",
      401,
      "NO_REFRESH_TOKEN"
    );
  }
  if (!store.externalShopId) {
    throw new WalmartApiError(
      "Walmart seller id missing — reconnect the store.",
      401,
      "NO_REFRESH_TOKEN"
    );
  }

  const refreshed = await refreshWalmartAccessToken({
    refreshToken,
    sellerId: store.externalShopId,
    market: storeWalmartMarket(store),
  });

  await connectDB();
  await StoreModel.findByIdAndUpdate(store._id, {
    accessToken: encrypt(refreshed.accessToken),
    ...(refreshed.refreshToken
      ? { refreshToken: encrypt(refreshed.refreshToken) }
      : {}),
    tokenExpiresAt: refreshed.expiresIn
      ? new Date(now + refreshed.expiresIn * 1000)
      : undefined,
    syncError: null,
  });
  if (refreshed.refreshToken) {
    logger.info("walmart refresh returned a new refresh_token; persisted", {
      storeId: store._id.toString(),
    });
  }
  return refreshed.accessToken;
}

// ─── Authenticated fetch ────────────────────────────────────────────────────

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Backoff for a failed Walmart request. Pure function.
 *  - 429 with Retry-After (seconds): honour it, capped at 60s.
 *  - Otherwise exponential 1s, 2s, 4s… capped at 30s.
 */
export function computeWalmartBackoffMs(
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

export interface WalmartFetchOptions {
  maxAttempts?: number;
  /** Injectable for tests; defaults to real sleep. */
  sleepFn?: (ms: number) => Promise<void>;
}

/**
 * Fetch a Walmart API path (relative to WALMART_API_BASE, or absolute
 * URL) with WM_SEC.ACCESS_TOKEN + WM_* headers and 429/5xx retry
 * with backoff. Each attempt gets a fresh correlation id. Throws
 * WalmartApiError on non-retryable failure or exhausted retries.
 */
export async function walmartFetch(
  path: string,
  accessToken: string,
  market: WalmartMarket,
  init: RequestInit = {},
  opts: WalmartFetchOptions = {}
): Promise<Response> {
  const creds = requireCredentials();
  const url = path.startsWith("http") ? path : `${WALMART_API_BASE}${path}`;
  const maxAttempts = opts.maxAttempts ?? 5;
  const sleepFn = opts.sleepFn ?? sleep;
  let lastError: WalmartApiError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          ...walmartHeaders({
            accessToken,
            market,
            consumerChannelType: creds.consumerChannelType,
          }),
          "WM_GLOBAL_VERSION": "3.1",
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {
      lastError = new WalmartApiError(
        `Walmart request failed: ${e instanceof Error ? e.message : "network error"}`,
        0,
        "API_ERROR"
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(computeWalmartBackoffMs(0, null, attempt));
        continue;
      }
      throw lastError;
    }

    if (res.status === 429 || res.status >= 500) {
      const wait = computeWalmartBackoffMs(
        res.status,
        res.headers.get("retry-after"),
        attempt
      );
      await res.arrayBuffer().catch(() => undefined); // drain body
      lastError = new WalmartApiError(
        `Walmart API error ${res.status}`,
        res.status,
        res.status === 429 ? "RATE_LIMITED" : "API_ERROR"
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(wait);
        continue;
      }
      throw lastError;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new WalmartApiError(
        `Walmart API error ${res.status}: ${body.slice(0, 300)}`,
        res.status,
        "API_ERROR"
      );
    }
    return res;
  }
  throw lastError ?? new WalmartApiError("Walmart request failed", 0, "API_ERROR");
}

/** walmartFetch + JSON body. */
export async function walmartGetJson<T>(
  path: string,
  accessToken: string,
  market: WalmartMarket,
  opts: WalmartFetchOptions = {}
): Promise<T> {
  const res = await walmartFetch(path, accessToken, market, {}, opts);
  return (await res.json()) as T;
}

// ─── Orders pagination ──────────────────────────────────────────────────────

export interface WalmartOrdersPage {
  list?: {
    meta?: {
      totalCount?: number;
      limit?: number;
      /** Query string for the next page, or null when exhausted. */
      nextCursor?: string | null;
    };
    elements?: { order?: WalmartOrder[] };
  };
}

export interface PaginatedResult<T> {
  items: T[];
  pages: number;
  /** True when maxPages stopped us while a nextCursor remained. */
  truncated: boolean;
}

/**
 * Cursor pagination over GET /v3/orders. `firstPath` carries the
 * initial query (dates + limit); each nextCursor is appended
 * verbatim to /v3/orders as documented. Reports `truncated` when
 * the page bound cut a still-paginated result set so callers can
 * avoid advancing their sync watermark past unseen data.
 */
export async function paginateWalmartOrders(
  fetchPage: (path: string) => Promise<WalmartOrdersPage>,
  firstPath: string,
  opts: { maxPages?: number } = {}
): Promise<PaginatedResult<WalmartOrder>> {
  const maxPages = opts.maxPages ?? 40;
  const items: WalmartOrder[] = [];
  let pages = 0;
  let truncated = false;
  let path: string | null = firstPath;

  while (path !== null && pages < maxPages) {
    const page: WalmartOrdersPage = await fetchPage(path);
    pages++;
    items.push(...(page.list?.elements?.order ?? []));
    const nextCursor = page.list?.meta?.nextCursor;
    if (!nextCursor) break;
    if (pages >= maxPages) {
      truncated = true;
      break;
    }
    path = nextCursor.startsWith("?")
      ? `/v3/orders${nextCursor}`
      : `/v3/orders?${nextCursor.replace(/^\?/, "")}`;
  }
  return { items, pages, truncated };
}

// ─── Money + API shapes ─────────────────────────────────────────────────────

/** Walmart money object: major units already (e.g. {currency:"USD",amount:231}). */
export interface WalmartMoney {
  currency?: string;
  amount?: number;
}

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/** Money → major units at 2dp. Missing/invalid → 0 (never invent). */
export function walmartMoneyToMajor(
  money: WalmartMoney | null | undefined
): number {
  if (!money || typeof money.amount !== "number" || !Number.isFinite(money.amount)) {
    return 0;
  }
  return round2(money.amount);
}

export interface WalmartCharge {
  /** PRODUCT | SHIPPING | DISCOUNT | … (open set; read defensively). */
  chargeType?: string;
  chargeName?: string;
  isDiscount?: boolean | null;
  discountType?: string | null;
  /** Line total for this charge, tax-exclusive. */
  chargeAmount?: WalmartMoney;
  tax?: { taxName?: string; taxAmount?: WalmartMoney } | null;
}

export interface WalmartRefundCharge {
  refundReason?: string;
  charge?: WalmartCharge;
}

export interface WalmartOrderLine {
  lineNumber?: string;
  item?: {
    productName?: string;
    sku?: string;
    condition?: string;
    unitPrice?: WalmartMoney;
    unitPriceWithoutTax?: WalmartMoney;
  };
  charges?: { charge?: WalmartCharge[] };
  orderLineQuantity?: { unitOfMeasurement?: string; amount?: string };
  statusDate?: number;
  orderLineStatuses?: {
    orderLineStatus?: Array<{
      status?: string; // Created | Acknowledged | Shipped | Delivered | Cancelled
      statusQuantity?: { unitOfMeasurement?: string; amount?: string };
      trackingInfo?: {
        trackingNumber?: string | null;
        carrierName?: { carrier?: string | null; otherCarrier?: string | null } | null;
      } | null;
    }>;
  };
  refund?: {
    refundId?: string;
    refundCharges?: { refundCharge?: WalmartRefundCharge[] };
  } | null;
  fulfillment?: { shipMethod?: string; shippingProgramType?: string | null } | null;
}

export interface WalmartOrder {
  purchaseOrderId: string;
  customerOrderId?: string;
  customerEmailId?: string;
  orderDate?: number; // epoch ms
  shippingInfo?: {
    phone?: string;
    methodCode?: string;
    postalAddress?: {
      name?: string;
      city?: string;
      state?: string;
      postalCode?: string;
      country?: string;
    };
  };
  orderLines?: { orderLine?: WalmartOrderLine[] };
  orderTotal?: WalmartMoney;
}
