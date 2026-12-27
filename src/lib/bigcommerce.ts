/**
 * BigCommerce client — single-click app OAuth (authorization-code
 * grant), the authenticated fetch wrapper every BigCommerce call goes
 * through, and webhook registration helpers.
 *
 * Provider facts this module encodes (BigCommerce developer docs,
 * checked 2026-12-27):
 *  - Connect starts from GetProfitCalc via the direct installation
 *    link: GET https://login.bigcommerce.com/oauth2/authorize with
 *    client_id, scope (space-separated), redirect_uri,
 *    response_type=code and our HMAC-signed state. The same
 *    redirect_uri must be registered as the app's Auth Callback URL
 *    in the Developer Portal, and the scopes selected there must
 *    match BIGCOMMERCE_SCOPES (merchants approve them as a set).
 *  - BigCommerce redirects to the callback with code + scope +
 *    context ("stores/{store_hash}") + state. A marketplace-initiated
 *    install hits the same callback WITHOUT state — the callback
 *    route rejects that honestly, because there is no GetProfitCalc
 *    team to attach the store to; the merchant reconnects from
 *    GetProfitCalc instead.
 *  - Token: POST https://login.bigcommerce.com/oauth2/token, JSON
 *    body { client_id, client_secret, code, scope, context,
 *    grant_type: "authorization_code", redirect_uri }. The response
 *    carries a semi-permanent access_token + context + user/owner.
 *    There is NO refresh token and no expiry: the token lives until
 *    the app is uninstalled, scopes change, or the merchant's email
 *    changes — after which API calls return 401 and the merchant
 *    must reconnect (typed RECONNECT_REQUIRED below, never faked).
 *  - API base: https://api.bigcommerce.com/stores/{store_hash}/…
 *    Auth header: X-Auth-Token: <access_token> (X-Auth-Client is
 *    also sent when the app client id is configured).
 *  - v2 list endpoints paginate with page/limit (max 250) and
 *    answer 204 No Content when nothing matches.
 *  - Rate limits are plan-based; responses carry
 *    X-Rate-Limit-Requests-Left / X-Rate-Limit-Time-Reset-Ms and
 *    429s may carry Retry-After. We honour Retry-After, back off
 *    exponentially on 429/5xx, and pace when the budget is spent.
 *  - Money fields are decimal strings in major units ("62.6793").
 *  - Webhooks: POST /v3/hooks { scope, destination, is_active,
 *    headers } — custom headers are echoed on every delivery and
 *    are the authenticity check (BigCommerce sends no signature).
 *    Payloads are pointers ({ scope, store_id, data: { type, id } });
 *    the order itself is fetched from the API. Destination must be
 *    public HTTPS on port 443. Hooks are visible only to the token
 *    that created them.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { missingEnvVars } from "@/lib/store-platforms";
import { logger, toLogError } from "@/lib/logger";

export const BIGCOMMERCE_API_BASE = "https://api.bigcommerce.com";
export const BIGCOMMERCE_AUTH_URL = "https://login.bigcommerce.com/oauth2/authorize";
export const BIGCOMMERCE_TOKEN_URL = "https://login.bigcommerce.com/oauth2/token";

/** Read-only scopes requested at connect: orders, catalogue, store identity. */
export const BIGCOMMERCE_SCOPES = [
  "store_v2_orders_read_only",
  "store_v2_products_read_only",
  "store_v2_information_read_only",
] as const;

/** HttpOnly cookie holding the OAuth state nonce (see oauth-state.ts). */
export const BIGCOMMERCE_NONCE_COOKIE = "bigcommerce_oauth_nonce";

/** Custom header BigCommerce echoes on webhook deliveries (shared secret). */
export const BIGCOMMERCE_WEBHOOK_SECRET_HEADER = "x-getprofitcalc-webhook-secret";
/** One wildcard subscription covers created/updated/statusUpdated/… */
export const BIGCOMMERCE_WEBHOOK_SCOPE = "store/order/*";

// ─── Typed error ────────────────────────────────────────────────────────────

export type BigCommerceErrorCode =
  | "NOT_CONFIGURED"
  | "TOKEN_EXCHANGE_FAILED"
  | "INVALID_CONTEXT"
  | "RECONNECT_REQUIRED"
  | "API_ERROR"
  | "RATE_LIMITED";

export class BigCommerceApiError extends Error {
  constructor(
    message: string,
    public readonly status: number = 0,
    public readonly code: BigCommerceErrorCode = "API_ERROR"
  ) {
    super(message);
    this.name = "BigCommerceApiError";
  }
}

// ─── Credentials ────────────────────────────────────────────────────────────

export interface BigCommerceCredentials {
  clientId: string;
  clientSecret: string;
}

/** App credentials from env, or null when either var is missing/blank. */
export function bigCommerceCredentials(
  env: Record<string, string | undefined> = process.env
): BigCommerceCredentials | null {
  const clientId = env.BIGCOMMERCE_CLIENT_ID?.trim();
  const clientSecret = env.BIGCOMMERCE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** Missing BIGCOMMERCE_* env vars (for honest not-configured UI/errors). */
export function bigCommerceMissingEnvVars(
  env: Record<string, string | undefined> = process.env
): string[] {
  return missingEnvVars("bigcommerce", env);
}

function requireCredentials(): BigCommerceCredentials {
  const creds = bigCommerceCredentials();
  if (!creds) {
    throw new BigCommerceApiError(
      `BigCommerce is not configured on this server (missing ${bigCommerceMissingEnvVars().join(", ")}).`,
      503,
      "NOT_CONFIGURED"
    );
  }
  return creds;
}

// ─── Authorization URL + context ────────────────────────────────────────────

export function buildBigCommerceAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: readonly string[];
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    scope: (opts.scopes ?? BIGCOMMERCE_SCOPES).join(" "),
    redirect_uri: opts.redirectUri,
    response_type: "code",
    state: opts.state,
  });
  return `${BIGCOMMERCE_AUTH_URL}?${params.toString()}`;
}

/** Registered redirect URI (the app's Auth Callback URL) for this deployment. */
export function bigCommerceRedirectUri(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, "")}/api/stores/bigcommerce/callback`;
}

/**
 * Store hash from an OAuth context ("stores/{store_hash}"), or null
 * when the context is missing/malformed. The hash becomes a URL path
 * segment on every API call, so only BigCommerce's alphanumeric
 * shape is accepted — anything else is rejected, never interpolated.
 */
export function parseStoreHash(context: string | null | undefined): string | null {
  if (!context) return null;
  const m = /^stores\/([A-Za-z0-9]+)$/.exec(context.trim());
  return m ? m[1] : null;
}

/** True for a bare store hash as stored on Store.externalShopId. */
export function isStoreHash(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]+$/.test(value);
}

// ─── Token endpoint ─────────────────────────────────────────────────────────

export interface BigCommerceTokenResult {
  /** Semi-permanent; no refresh token exists (see header). */
  accessToken: string;
  storeHash: string;
  context: string;
  scope?: string;
  accountUuid?: string;
  userId?: number;
  userEmail?: string;
  ownerId?: number;
}

interface BigCommerceTokenResponse {
  access_token?: string;
  scope?: string;
  context?: string;
  account_uuid?: string;
  user?: { id?: number; username?: string; email?: string };
  owner?: { id?: number; username?: string; email?: string };
  error?: string;
  error_description?: string;
  // BigCommerce error bodies also arrive as { status, title, detail }.
  title?: string;
  detail?: string;
}

/**
 * Exchange an authorization code for the store's access token.
 * `scope`/`context` are echoed from the callback when BigCommerce
 * sent them (the documented token-request shape); scope falls back
 * to the scopes we requested. Pure HTTP — unit-testable.
 */
export async function exchangeBigCommerceCode(opts: {
  code: string;
  redirectUri: string;
  scope?: string | null;
  context?: string | null;
}): Promise<BigCommerceTokenResult> {
  const { clientId, clientSecret } = requireCredentials();
  const body: Record<string, string> = {
    client_id: clientId,
    client_secret: clientSecret,
    code: opts.code,
    scope: opts.scope?.trim() || BIGCOMMERCE_SCOPES.join(" "),
    grant_type: "authorization_code",
    redirect_uri: opts.redirectUri,
  };
  if (opts.context?.trim()) body.context = opts.context.trim();

  let res: Response;
  try {
    res = await fetch(BIGCOMMERCE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new BigCommerceApiError(
      `BigCommerce token request failed: ${e instanceof Error ? e.message : "network error"}`,
      0,
      "TOKEN_EXCHANGE_FAILED"
    );
  }
  const data = (await res.json().catch(() => ({}))) as BigCommerceTokenResponse;
  if (!res.ok || data.error || !data.access_token) {
    throw new BigCommerceApiError(
      `BigCommerce token request failed (HTTP ${res.status}): ${
        data.error_description ?? data.error ?? data.detail ?? data.title ?? "no access_token in response"
      }`,
      res.status,
      "TOKEN_EXCHANGE_FAILED"
    );
  }
  const context = data.context ?? opts.context ?? "";
  const storeHash = parseStoreHash(context);
  if (!storeHash) {
    throw new BigCommerceApiError(
      "BigCommerce token response carried no usable store context (stores/{store_hash}).",
      res.status,
      "INVALID_CONTEXT"
    );
  }
  return {
    accessToken: data.access_token,
    storeHash,
    context: `stores/${storeHash}`,
    scope: data.scope,
    accountUuid: data.account_uuid,
    userId: data.user?.id,
    userEmail: data.user?.email,
    ownerId: data.owner?.id,
  };
}

// ─── Authenticated fetch ────────────────────────────────────────────────────

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Backoff for a failed BigCommerce request. Pure function.
 *  - 429 with Retry-After (seconds): honour it, capped at 60s.
 *  - Otherwise exponential 1s, 2s, 4s… capped at 30s.
 */
export function computeBigCommerceBackoffMs(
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

/**
 * Pacing delay after a successful response, from BigCommerce's
 * rate-limit headers. When no requests are left in the window, wait
 * for the reset (capped at 60s) instead of firing into a 429.
 * Pure function.
 */
export function bigCommercePacingMs(headers: Headers): number {
  const left = headers.get("x-rate-limit-requests-left");
  if (left === null) return 0;
  const n = Number.parseInt(left, 10);
  if (!Number.isFinite(n) || n > 0) return 0;
  const resetMs = Number.parseInt(headers.get("x-rate-limit-time-reset-ms") ?? "", 10);
  if (Number.isFinite(resetMs) && resetMs > 0) return Math.min(resetMs, 60_000);
  return 1_000;
}

export interface BigCommerceFetchOptions {
  maxAttempts?: number;
  /** Injectable for tests; defaults to real sleep. */
  sleepFn?: (ms: number) => Promise<void>;
}

/**
 * Fetch a BigCommerce API path (relative to
 * /stores/{storeHash}, e.g. "/v2/orders?page=1&limit=250", or an
 * absolute URL) with X-Auth-Token auth, 429/5xx retry with backoff,
 * and rate-limit pacing. A 401 is typed RECONNECT_REQUIRED: the
 * semi-permanent token was invalidated (uninstall / scope change /
 * email change) and only a reconnect fixes it. Throws
 * BigCommerceApiError on non-retryable failure or exhausted retries.
 */
export async function bigCommerceFetch(
  storeHash: string,
  accessToken: string,
  path: string,
  init: RequestInit = {},
  opts: BigCommerceFetchOptions = {}
): Promise<Response> {
  if (!isStoreHash(storeHash)) {
    throw new BigCommerceApiError(
      "BigCommerce store hash missing or malformed — reconnect the store.",
      0,
      "INVALID_CONTEXT"
    );
  }
  const url = path.startsWith("http")
    ? path
    : `${BIGCOMMERCE_API_BASE}/stores/${storeHash}${path}`;
  const maxAttempts = opts.maxAttempts ?? 5;
  const sleepFn = opts.sleepFn ?? sleep;
  // X-Auth-Client is optional alongside X-Auth-Token; send it when
  // the app credentials are configured, never require them here —
  // the per-store token alone authenticates sync/webhook calls.
  const clientId = bigCommerceCredentials()?.clientId;
  let lastError: BigCommerceApiError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          "X-Auth-Token": accessToken,
          ...(clientId ? { "X-Auth-Client": clientId } : {}),
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {
      lastError = new BigCommerceApiError(
        `BigCommerce request failed: ${e instanceof Error ? e.message : "network error"}`,
        0,
        "API_ERROR"
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(computeBigCommerceBackoffMs(0, null, attempt));
        continue;
      }
      throw lastError;
    }

    if (res.status === 429 || res.status >= 500) {
      const wait = computeBigCommerceBackoffMs(
        res.status,
        res.headers.get("retry-after"),
        attempt
      );
      await res.arrayBuffer().catch(() => undefined); // drain body
      lastError = new BigCommerceApiError(
        `BigCommerce API error ${res.status}`,
        res.status,
        res.status === 429 ? "RATE_LIMITED" : "API_ERROR"
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(wait);
        continue;
      }
      throw lastError;
    }

    if (res.status === 401) {
      await res.arrayBuffer().catch(() => undefined);
      throw new BigCommerceApiError(
        "BigCommerce rejected the access token (401). The app may have been " +
          "uninstalled or its scopes changed — the merchant must reconnect the store.",
        401,
        "RECONNECT_REQUIRED"
      );
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new BigCommerceApiError(
        `BigCommerce API error ${res.status}: ${body.slice(0, 300)}`,
        res.status,
        "API_ERROR"
      );
    }

    const pacing = bigCommercePacingMs(res.headers);
    if (pacing > 0) await sleepFn(pacing);
    return res;
  }
  throw lastError ?? new BigCommerceApiError("BigCommerce request failed", 0, "API_ERROR");
}

/**
 * bigCommerceFetch + JSON body. v2 list endpoints answer 204 No
 * Content when nothing matches — that resolves to null here, and
 * callers treat null as an empty list.
 */
export async function bigCommerceGetJson<T>(
  storeHash: string,
  accessToken: string,
  path: string,
  opts: BigCommerceFetchOptions = {}
): Promise<T | null> {
  const res = await bigCommerceFetch(storeHash, accessToken, path, {}, opts);
  if (res.status === 204) return null;
  return (await res.json()) as T;
}

// ─── Pagination ─────────────────────────────────────────────────────────────

export interface PaginatedResult<T> {
  items: T[];
  pages: number;
  /** True when maxPages stopped us while more results remained. */
  truncated: boolean;
}

/**
 * Page/limit pagination over a BigCommerce list endpoint.
 * `fetchPage` receives (page, limit) with page starting at 1 and
 * resolves to that page's items ([] for a 204/empty page). Stops on
 * a short page; reports `truncated` when the page bound cut a
 * still-full result set so callers can avoid advancing their sync
 * watermark past unseen data.
 */
export async function paginateBigCommerce<T>(
  fetchPage: (page: number, limit: number) => Promise<T[]>,
  opts: { pageSize?: number; maxPages?: number } = {}
): Promise<PaginatedResult<T>> {
  const pageSize = opts.pageSize ?? 250;
  const maxPages = opts.maxPages ?? 40;
  const items: T[] = [];
  let pages = 0;
  let truncated = false;

  while (pages < maxPages) {
    const results = await fetchPage(pages + 1, pageSize);
    pages++;
    items.push(...results);
    if (results.length < pageSize) break;
    if (pages >= maxPages) truncated = true;
  }
  return { items, pages, truncated };
}

// ─── Money + API shapes ─────────────────────────────────────────────────────

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/** Decimal-string/number money → major units at 2dp. Invalid → 0 (never invent). */
export function bcMoney(value: string | number | null | undefined): number {
  const n = typeof value === "number" ? value : Number.parseFloat(value ?? "");
  return Number.isFinite(n) ? round2(n) : 0;
}

export interface BigCommerceBillingAddress {
  first_name?: string;
  last_name?: string;
  company?: string;
  street_1?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  country_iso2?: string;
  phone?: string;
  email?: string;
}

export interface BigCommerceOrder {
  id: number;
  customer_id?: number;
  /** RFC 2822 date string, e.g. "Tue, 20 Nov 2012 00:00:00 +0000". */
  date_created?: string;
  date_modified?: string;
  status_id?: number;
  status?: string;
  is_deleted?: boolean;
  subtotal_ex_tax?: string;
  subtotal_inc_tax?: string;
  shipping_cost_ex_tax?: string;
  handling_cost_ex_tax?: string;
  wrapping_cost_ex_tax?: string;
  /** Tax-exclusive total incl. shipping charged, net of discounts. */
  total_ex_tax?: string;
  total_inc_tax?: string;
  total_tax?: string;
  discount_amount?: string;
  coupon_discount?: string;
  refunded_amount?: string;
  store_credit_amount?: string;
  gift_certificate_amount?: string;
  currency_code?: string;
  default_currency_code?: string;
  payment_method?: string;
  ip_address?: string;
  external_order_id?: string;
  billing_address?: BigCommerceBillingAddress;
}

export interface BigCommerceOrderProduct {
  id?: number;
  order_id?: number;
  product_id?: number;
  variant_id?: number;
  sku?: string;
  name?: string;
  quantity?: number;
  base_price?: string;
  price_ex_tax?: string;
  total_ex_tax?: string;
  total_inc_tax?: string;
}

export interface BigCommerceStoreInfo {
  /** The store hash. */
  id?: string;
  account_uuid?: string;
  domain?: string;
  secure_url?: string;
  name?: string;
  currency?: string;
  country_code?: string;
  timezone?: { name?: string } | string;
}

export interface BigCommerceCatalogProduct {
  id: number;
  name?: string;
  sku?: string;
  is_visible?: boolean;
  images?: Array<{
    url_thumbnail?: string;
    url_standard?: string;
    is_thumbnail?: boolean;
  }>;
}

export interface BigCommerceCatalogPage {
  data?: BigCommerceCatalogProduct[];
  meta?: {
    pagination?: {
      total?: number;
      count?: number;
      per_page?: number;
      current_page?: number;
      total_pages?: number;
    };
  };
}

export async function getBigCommerceStoreInfo(
  storeHash: string,
  accessToken: string
): Promise<BigCommerceStoreInfo> {
  const info = await bigCommerceGetJson<BigCommerceStoreInfo>(
    storeHash,
    accessToken,
    "/v2/store"
  );
  return info ?? {};
}

export async function getBigCommerceOrder(
  storeHash: string,
  accessToken: string,
  orderId: string | number
): Promise<BigCommerceOrder | null> {
  return bigCommerceGetJson<BigCommerceOrder>(
    storeHash,
    accessToken,
    `/v2/orders/${encodeURIComponent(String(orderId))}`
  );
}

export async function getBigCommerceOrderProducts(
  storeHash: string,
  accessToken: string,
  orderId: string | number
): Promise<BigCommerceOrderProduct[]> {
  const products = await bigCommerceGetJson<BigCommerceOrderProduct[]>(
    storeHash,
    accessToken,
    `/v2/orders/${encodeURIComponent(String(orderId))}/products?limit=250`
  );
  return Array.isArray(products) ? products : [];
}

// ─── Webhooks ───────────────────────────────────────────────────────────────

/**
 * Per-store webhook secret, derived — never stored (same pattern as
 * WooCommerce): HMAC-SHA256(ENCRYPTION_KEY, "bigcommerce-webhook:<storeId>").
 * Registration sends it as a custom header; BigCommerce echoes the
 * header on every delivery and the receiver re-derives + compares.
 * Rotating ENCRYPTION_KEY therefore requires reconnecting the store
 * to re-register the webhook with the new secret.
 */
export function deriveBigCommerceWebhookSecret(storeId: string): string {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error("ENCRYPTION_KEY is not set — cannot derive webhook secret");
  return createHmac("sha256", key).update(`bigcommerce-webhook:${storeId}`).digest("hex");
}

/** Constant-time check of the echoed webhook secret header. */
export function verifyBigCommerceWebhookSecret(
  headerValue: string | null,
  storeId: string
): boolean {
  if (!headerValue) return false;
  let expected: string;
  try {
    expected = deriveBigCommerceWebhookSecret(storeId);
  } catch {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(headerValue.trim(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

interface BigCommerceHook {
  id: number;
  scope?: string;
  destination?: string;
  is_active?: boolean;
}

/**
 * Register the order webhook on the store (best-effort, idempotent:
 * an existing active subscription for the same scope + destination
 * is reused). Returns the webhook ids we own (stored non-secretly
 * in Store.metadata so disconnect can delete them). Registration
 * failure is non-fatal — cron polling still syncs the store; only
 * near-real-time updates are lost. Note the destination must be
 * public HTTPS on port 443, so local/dev registration will fail
 * honestly in the log rather than pretending to work.
 */
export async function registerBigCommerceWebhooks(
  storeHash: string,
  accessToken: string,
  storeId: string,
  siteUrl: string,
  opts: BigCommerceFetchOptions = {}
): Promise<number[]> {
  const destination = `${siteUrl.replace(/\/+$/, "")}/api/webhooks/bigcommerce?storeId=${storeId}`;
  let secret: string;
  try {
    secret = deriveBigCommerceWebhookSecret(storeId);
  } catch (e) {
    logger.warn("bigcommerce webhook registration skipped (no ENCRYPTION_KEY)", { storeId }, toLogError(e));
    return [];
  }

  try {
    const existing = await bigCommerceGetJson<{ data?: BigCommerceHook[] }>(
      storeHash,
      accessToken,
      "/v3/hooks",
      opts
    );
    const already = (existing?.data ?? []).find(
      (h) =>
        h.scope === BIGCOMMERCE_WEBHOOK_SCOPE &&
        h.destination === destination &&
        h.is_active !== false
    );
    if (already) return [already.id];
  } catch (e) {
    logger.warn("bigcommerce webhook list failed (registering anyway)", { storeId }, toLogError(e));
  }

  try {
    const res = await bigCommerceFetch(
      storeHash,
      accessToken,
      "/v3/hooks",
      {
        method: "POST",
        body: JSON.stringify({
          scope: BIGCOMMERCE_WEBHOOK_SCOPE,
          destination,
          is_active: true,
          headers: { [BIGCOMMERCE_WEBHOOK_SECRET_HEADER]: secret },
        }),
      },
      opts
    );
    const created = (await res.json().catch(() => ({}))) as { data?: BigCommerceHook };
    if (created.data?.id) {
      logger.info("bigcommerce webhook registered", {
        scope: BIGCOMMERCE_WEBHOOK_SCOPE,
        storeId,
      });
      return [created.data.id];
    }
    logger.warn("bigcommerce webhook registration returned no id", { storeId });
    return [];
  } catch (e) {
    logger.warn(
      "bigcommerce webhook registration failed (non-fatal; polling sync still works)",
      { storeId },
      toLogError(e)
    );
    return [];
  }
}

/** Best-effort deletion of webhooks we created (disconnect path). */
export async function deleteBigCommerceWebhooks(
  storeHash: string,
  accessToken: string,
  webhookIds: number[],
  opts: BigCommerceFetchOptions = {}
): Promise<void> {
  for (const id of webhookIds) {
    try {
      await bigCommerceFetch(
        storeHash,
        accessToken,
        `/v3/hooks/${encodeURIComponent(String(id))}`,
        { method: "DELETE" },
        opts
      );
    } catch (e) {
      logger.warn("bigcommerce webhook deletion failed (non-fatal)", { webhookId: id }, toLogError(e));
    }
  }
}
