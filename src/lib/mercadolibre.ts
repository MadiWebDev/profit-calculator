/**
 * Mercado Libre client — OAuth2 authorization-code (confidential client,
 * no PKCE), single-use rotating refresh tokens, and the authenticated
 * fetch wrapper every Mercado Libre call goes through.
 *
 * Provider facts this module encodes (developers.mercadolibre.com):
 *  - Authorization is PER SITE/COUNTRY: the seller signs in on their
 *    country's auth host (auth.mercadolibre.com.ar, auth.mercadolivre
 *    .com.br, auth.mercadolibre.com.mx, …) at
 *    GET /authorization?response_type=code&client_id&redirect_uri&state.
 *    The API itself is one host for every site:
 *    https://api.mercadolibre.com.
 *  - Permissions are configured on the application in the developer
 *    centre (read scopes + offline_access for refresh tokens), NOT sent
 *    as an OAuth `scope` parameter. PKCE is an optional per-app toggle
 *    there; this flow is the plain confidential-client flow, so the app
 *    must be registered with PKCE OFF (see .env.example).
 *  - Token: POST https://api.mercadolibre.com/oauth/token, form-encoded,
 *    client_secret in the body. Access tokens live 6 hours
 *    (expires_in 21600); refresh tokens are SINGLE-USE and rotate on
 *    every refresh — the new refresh token must be persisted before the
 *    access token is used, because the old one is spent the moment the
 *    refresh succeeds. The token response also carries `user_id` (the
 *    seller id).
 *  - Identity: GET /users/me → id, nickname, site_id, country_id.
 *  - Orders: GET /orders/search?seller={id} with
 *    order.date_created.from/to and order.date_last_updated.from/to
 *    filters, offset/limit pagination (limit max 50), sort=date_asc.
 *    Single order: GET /orders/{id}.
 *  - Rate limits are per application (429 + Retry-After on excess);
 *    we honour Retry-After and back off exponentially on 429/5xx.
 *  - Notifications (webhooks) are configured per application with a
 *    callback URL + topics (orders_v2, payments, …). They carry NO
 *    signature — see src/app/api/webhooks/mercadolibre/route.ts, which
 *    treats every notice as an untrusted hint and re-fetches the
 *    resource with the store's own token before acting.
 */
import { connectDB } from "@/lib/db";
import StoreModel, { type IStore } from "@/models/Store";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { missingEnvVars } from "@/lib/store-platforms";
import { logger } from "@/lib/logger";

export const MERCADOLIBRE_API_BASE = "https://api.mercadolibre.com";
export const MERCADOLIBRE_TOKEN_URL = "https://api.mercadolibre.com/oauth/token";

/** HttpOnly cookie holding the OAuth state nonce (see oauth-state.ts). */
export const MERCADOLIBRE_NONCE_COOKIE = "mercadolibre_oauth_nonce";

// ─── Sites ──────────────────────────────────────────────────────────────────

export interface MercadoLibreSite {
  /** Site id prefix used across the API (MLA, MLB, …). */
  id: string;
  label: string;
  /** Per-country OAuth consent host. */
  authHost: string;
  /** Site default currency (orders carry their own currency_id). */
  currency: string;
}

/**
 * Sites with a documented per-country auth host. The seller picks their
 * site at connect time; it is stored as Store.marketplaceId and the
 * /users/me site_id is cross-checked against it in the callback.
 */
export const MERCADOLIBRE_SITES: readonly MercadoLibreSite[] = [
  { id: "MLA", label: "Mercado Libre Argentina", authHost: "https://auth.mercadolibre.com.ar", currency: "ARS" },
  { id: "MLB", label: "Mercado Livre Brasil", authHost: "https://auth.mercadolivre.com.br", currency: "BRL" },
  { id: "MLM", label: "Mercado Libre México", authHost: "https://auth.mercadolibre.com.mx", currency: "MXN" },
  { id: "MLC", label: "Mercado Libre Chile", authHost: "https://auth.mercadolibre.cl", currency: "CLP" },
  { id: "MCO", label: "Mercado Libre Colombia", authHost: "https://auth.mercadolibre.com.co", currency: "COP" },
  { id: "MLU", label: "Mercado Libre Uruguay", authHost: "https://auth.mercadolibre.com.uy", currency: "UYU" },
  { id: "MPE", label: "Mercado Libre Perú", authHost: "https://auth.mercadolibre.com.pe", currency: "PEN" },
  { id: "MLV", label: "Mercado Libre Venezuela", authHost: "https://auth.mercadolibre.com.ve", currency: "VES" },
  { id: "MEC", label: "Mercado Libre Ecuador", authHost: "https://auth.mercadolibre.com.ec", currency: "USD" },
  { id: "MCR", label: "Mercado Libre Costa Rica", authHost: "https://auth.mercadolibre.com.cr", currency: "CRC" },
  { id: "MPA", label: "Mercado Libre Panamá", authHost: "https://auth.mercadolibre.com.pa", currency: "USD" },
  { id: "MRD", label: "Mercado Libre República Dominicana", authHost: "https://auth.mercadolibre.com.do", currency: "DOP" },
] as const;

export const DEFAULT_MERCADOLIBRE_SITE = "MLA";

export function findMercadoLibreSite(siteId: unknown): MercadoLibreSite | null {
  if (typeof siteId !== "string") return null;
  const wanted = siteId.trim().toUpperCase();
  return MERCADOLIBRE_SITES.find((s) => s.id === wanted) ?? null;
}

export function isValidMercadoLibreSite(siteId: unknown): siteId is string {
  return findMercadoLibreSite(siteId) !== null;
}

// ─── Typed error ────────────────────────────────────────────────────────────

export type MercadoLibreErrorCode =
  | "NOT_CONFIGURED"
  | "NO_REFRESH_TOKEN"
  | "REFRESH_FAILED"
  | "TOKEN_EXCHANGE_FAILED"
  | "INVALID_SITE"
  | "API_ERROR"
  | "RATE_LIMITED";

export class MercadoLibreApiError extends Error {
  constructor(
    message: string,
    public readonly status: number = 0,
    public readonly code: MercadoLibreErrorCode = "API_ERROR"
  ) {
    super(message);
    this.name = "MercadoLibreApiError";
  }
}

// ─── Credentials ────────────────────────────────────────────────────────────

export interface MercadoLibreCredentials {
  /** Application id (MERCADOLIBRE_CLIENT_ID). */
  clientId: string;
  /** Application secret (MERCADOLIBRE_CLIENT_SECRET). */
  clientSecret: string;
}

/** App credentials from env, or null when either var is missing/blank. */
export function mercadoLibreCredentials(
  env: Record<string, string | undefined> = process.env
): MercadoLibreCredentials | null {
  const clientId = env.MERCADOLIBRE_CLIENT_ID?.trim();
  const clientSecret = env.MERCADOLIBRE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** Missing MERCADOLIBRE_* env vars (for honest not-configured UI/errors). */
export function mercadoLibreMissingEnvVars(
  env: Record<string, string | undefined> = process.env
): string[] {
  return missingEnvVars("mercadolibre", env);
}

function requireCredentials(): MercadoLibreCredentials {
  const creds = mercadoLibreCredentials();
  if (!creds) {
    throw new MercadoLibreApiError(
      `Mercado Libre is not configured on this server (missing ${mercadoLibreMissingEnvVars().join(", ")}).`,
      503,
      "NOT_CONFIGURED"
    );
  }
  return creds;
}

// ─── Authorization URL ──────────────────────────────────────────────────────

export function buildMercadoLibreAuthUrl(opts: {
  siteId: string;
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const site = findMercadoLibreSite(opts.siteId);
  if (!site) {
    throw new MercadoLibreApiError(
      `Unknown Mercado Libre site: ${opts.siteId}`,
      400,
      "INVALID_SITE"
    );
  }
  const params = new URLSearchParams({
    response_type: "code",
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    state: opts.state,
  });
  return `${site.authHost}/authorization?${params.toString()}`;
}

/** Registered redirect URI for this deployment. */
export function mercadoLibreRedirectUri(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, "")}/api/stores/mercadolibre/callback`;
}

// ─── Token endpoint ─────────────────────────────────────────────────────────

export interface MercadoLibreTokens {
  accessToken: string;
  /** Single-use; rotates on every refresh. Always persist the newest. */
  refreshToken?: string;
  /** Access-token lifetime in seconds (21600 = 6h on Mercado Libre). */
  expiresIn?: number;
  /** Seller id, when the token response carries it. */
  userId?: number;
  scope?: string;
}

interface MercadoLibreTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  user_id?: number;
  error?: string;
  error_description?: string;
  message?: string;
}

async function postToken(
  body: URLSearchParams,
  failureCode: MercadoLibreErrorCode
): Promise<MercadoLibreTokens> {
  let res: Response;
  try {
    res = await fetch(MERCADOLIBRE_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });
  } catch (e) {
    throw new MercadoLibreApiError(
      `Mercado Libre token request failed: ${e instanceof Error ? e.message : "network error"}`,
      0,
      failureCode
    );
  }
  const data = (await res.json().catch(() => ({}))) as MercadoLibreTokenResponse;
  if (!res.ok || data.error || !data.access_token) {
    throw new MercadoLibreApiError(
      `Mercado Libre token request failed (HTTP ${res.status}): ${
        data.error_description ?? data.message ?? data.error ?? "no access_token in response"
      }`,
      res.status,
      failureCode
    );
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
    userId: data.user_id,
    scope: data.scope,
  };
}

/** Exchange an authorization code for tokens. Pure HTTP — unit-testable. */
export async function exchangeMercadoLibreCode(opts: {
  code: string;
  redirectUri: string;
}): Promise<MercadoLibreTokens> {
  const { clientId, clientSecret } = requireCredentials();
  return postToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      client_secret: clientSecret,
      code: opts.code,
      redirect_uri: opts.redirectUri,
    }),
    "TOKEN_EXCHANGE_FAILED"
  );
}

/**
 * Refresh an access token. Mercado Libre refresh tokens are SINGLE-USE:
 * every refresh returns a new refresh token and spends the old one —
 * callers must persist the returned refreshToken before using the
 * access token. Pure HTTP — unit-testable with a mocked fetch.
 */
export async function refreshMercadoLibreAccessToken(
  refreshToken: string
): Promise<MercadoLibreTokens> {
  const { clientId, clientSecret } = requireCredentials();
  return postToken(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    }),
    "REFRESH_FAILED"
  );
}

/**
 * Valid access token for a connected Mercado Libre store, refreshing
 * (and persisting the rotated refresh token FIRST) when expired or
 * within 60s of expiry. Modelled on getValidEtsyToken.
 */
export async function getValidMercadoLibreToken(store: IStore): Promise<string> {
  const now = Date.now();
  const expiresAt = store.tokenExpiresAt?.getTime() ?? Infinity;
  const accessToken = safeDecrypt(store.accessToken);

  if (accessToken && expiresAt - now >= 60_000) {
    return accessToken;
  }

  const refreshToken = safeDecrypt(store.refreshToken);
  if (!refreshToken) {
    throw new MercadoLibreApiError(
      "Mercado Libre access token expired and no refresh token is available. " +
        "The user must reconnect their Mercado Libre account.",
      401,
      "NO_REFRESH_TOKEN"
    );
  }

  const refreshed = await refreshMercadoLibreAccessToken(refreshToken);

  // Persist BEFORE returning/using the access token: the old refresh
  // token is already spent, so losing the new one would strand the
  // store until the merchant reconnects.
  await connectDB();
  await StoreModel.findByIdAndUpdate(store._id, {
    accessToken: encrypt(refreshed.accessToken),
    refreshToken: refreshed.refreshToken
      ? encrypt(refreshed.refreshToken)
      : store.refreshToken,
    tokenExpiresAt: refreshed.expiresIn
      ? new Date(now + refreshed.expiresIn * 1000)
      : undefined,
    syncError: null,
  });
  if (!refreshed.refreshToken) {
    // Mercado Libre documents rotation on every refresh; if a response
    // ever omits it we keep the stored one and say so in the log.
    logger.warn("mercadolibre refresh returned no refresh_token; keeping stored one", {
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
 * Backoff for a failed Mercado Libre request. Pure function.
 *  - 429 with Retry-After (seconds): honour it, capped at 60s.
 *  - Otherwise exponential 1s, 2s, 4s… capped at 30s.
 */
export function computeMercadoLibreBackoffMs(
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

export interface MercadoLibreFetchOptions {
  maxAttempts?: number;
  /** Injectable for tests; defaults to real sleep. */
  sleepFn?: (ms: number) => Promise<void>;
}

/**
 * Fetch a Mercado Libre API path (relative to MERCADOLIBRE_API_BASE)
 * with Bearer auth, 429/5xx retry with backoff. Absolute URLs are
 * rejected: callers build paths from validated ids, so a token can
 * never be sent to a host taken from untrusted input (e.g. a webhook
 * `resource` field). Throws MercadoLibreApiError on non-retryable
 * failure or when retries are exhausted.
 */
export async function mercadoLibreFetch(
  path: string,
  accessToken: string,
  init: RequestInit = {},
  opts: MercadoLibreFetchOptions = {}
): Promise<Response> {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new MercadoLibreApiError(
      `Mercado Libre API path must be relative: ${path.slice(0, 80)}`,
      400,
      "API_ERROR"
    );
  }
  const url = `${MERCADOLIBRE_API_BASE}${path}`;
  const maxAttempts = opts.maxAttempts ?? 5;
  const sleepFn = opts.sleepFn ?? sleep;
  let lastError: MercadoLibreApiError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {
      lastError = new MercadoLibreApiError(
        `Mercado Libre request failed: ${e instanceof Error ? e.message : "network error"}`,
        0,
        "API_ERROR"
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(computeMercadoLibreBackoffMs(0, null, attempt));
        continue;
      }
      throw lastError;
    }

    if (res.status === 429 || res.status >= 500) {
      const wait = computeMercadoLibreBackoffMs(
        res.status,
        res.headers.get("retry-after"),
        attempt
      );
      await res.arrayBuffer().catch(() => undefined); // drain body
      lastError = new MercadoLibreApiError(
        `Mercado Libre API error ${res.status}`,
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
      throw new MercadoLibreApiError(
        `Mercado Libre API error ${res.status}: ${body.slice(0, 300)}`,
        res.status,
        "API_ERROR"
      );
    }

    return res;
  }
  throw lastError ?? new MercadoLibreApiError("Mercado Libre request failed", 0, "API_ERROR");
}

/** mercadoLibreFetch + JSON body. */
export async function mercadoLibreGetJson<T>(
  path: string,
  accessToken: string,
  opts: MercadoLibreFetchOptions = {}
): Promise<T> {
  const res = await mercadoLibreFetch(path, accessToken, {}, opts);
  return (await res.json()) as T;
}

// ─── Pagination ─────────────────────────────────────────────────────────────

export interface MercadoLibrePage<T> {
  results?: T[];
  paging?: { total?: number; offset?: number; limit?: number };
}

export interface PaginatedResult<T> {
  items: T[];
  pages: number;
  /** True when maxPages stopped us while more results remained. */
  truncated: boolean;
}

/**
 * Offset/limit pagination over a Mercado Libre search endpoint
 * (limit max 50). `fetchPage` receives (limit, offset). Stops on a
 * short page or when paging.total is reached; reports `truncated`
 * when the page bound cut a still-full result set so callers can
 * avoid advancing their sync watermark past unseen data.
 */
export async function paginateMercadoLibre<T>(
  fetchPage: (limit: number, offset: number) => Promise<MercadoLibrePage<T>>,
  opts: { pageSize?: number; maxPages?: number } = {}
): Promise<PaginatedResult<T>> {
  const pageSize = Math.min(opts.pageSize ?? 50, 50);
  const maxPages = opts.maxPages ?? 80;
  const items: T[] = [];
  let pages = 0;
  let truncated = false;

  while (pages < maxPages) {
    const page = await fetchPage(pageSize, pages * pageSize);
    pages++;
    const results = page.results ?? [];
    items.push(...results);
    const total = page.paging?.total;
    if (results.length < pageSize) break;
    if (typeof total === "number" && items.length >= total) break;
    if (pages >= maxPages) truncated = true;
  }
  return { items, pages, truncated };
}

// ─── API shapes ─────────────────────────────────────────────────────────────

export interface MercadoLibreMe {
  id?: number;
  nickname?: string;
  site_id?: string;
  country_id?: string;
  email?: string;
}

export async function getMercadoLibreMe(
  accessToken: string
): Promise<MercadoLibreMe> {
  return mercadoLibreGetJson<MercadoLibreMe>("/users/me", accessToken);
}

export interface MercadoLibreOrderItem {
  item?: {
    id?: string;
    title?: string;
    seller_custom_field?: string | null;
    seller_sku?: string | null;
  };
  quantity?: number;
  unit_price?: number;
  full_unit_price?: number;
  currency_id?: string;
  /** Marketplace fee for this order line (major units). */
  sale_fee?: number;
  listing_type_id?: string;
}

export interface MercadoLibrePayment {
  id?: number;
  status?: string;
  status_detail?: string;
  payment_method_id?: string;
  payment_type?: string;
  transaction_amount?: number;
  total_paid_amount?: number;
  shipping_cost?: number;
  coupon_amount?: number;
  taxes_amount?: number;
  marketplace_fee?: number;
  /** Refunded portion, when the payment payload carries it. */
  transaction_amount_refunded?: number;
  currency_id?: string;
  date_approved?: string | null;
}

export interface MercadoLibreOrder {
  id: number;
  pack_id?: number | null;
  /** confirmed | payment_required | payment_in_process | partially_paid | paid | partially_refunded | cancelled | invalid */
  status?: string;
  status_detail?: string | null;
  date_created?: string;
  date_last_updated?: string;
  /** Items total (Σ unit_price × quantity), before coupon/shipping. */
  total_amount?: number;
  /** Amount the buyer actually paid. */
  paid_amount?: number;
  currency_id?: string;
  coupon?: { id?: number | string | null; amount?: number } | null;
  /** Shipping charged to the buyer, when reported at order level. */
  shipping_cost?: number;
  taxes?: { amount?: number; currency_id?: string } | null;
  order_items?: MercadoLibreOrderItem[];
  payments?: MercadoLibrePayment[];
  buyer?: { id?: number; nickname?: string; email?: string };
  seller?: { id?: number; nickname?: string };
  shipping?: {
    id?: number;
    status?: string;
    receiver_address?: {
      city?: { name?: string };
      state?: { name?: string };
      zip_code?: string;
      country?: { id?: string; name?: string };
    };
  } | null;
  tags?: string[];
}

export async function getMercadoLibreOrder(
  orderId: string,
  accessToken: string
): Promise<MercadoLibreOrder> {
  if (!/^\d+$/.test(orderId)) {
    throw new MercadoLibreApiError(
      `Invalid Mercado Libre order id: ${orderId.slice(0, 40)}`,
      400,
      "API_ERROR"
    );
  }
  return mercadoLibreGetJson<MercadoLibreOrder>(`/orders/${orderId}`, accessToken);
}
