/**
 * Etsy Open API v3 client — OAuth2 authorization-code + PKCE (S256,
 * mandatory), rotating refresh tokens, and the authenticated fetch
 * wrapper every Etsy call goes through.
 *
 * Provider facts this module encodes (Etsy Open API v3 docs):
 *  - Authorization: GET https://www.etsy.com/oauth/connect with
 *    response_type=code, redirect_uri, scope (space-separated),
 *    client_id (the app "keystring"), state, code_challenge and
 *    code_challenge_method=S256.
 *  - Token: POST https://openapi.etsy.com/v3/public/oauth/token,
 *    form-encoded. Access tokens live 1 hour; refresh tokens live
 *    90 days and ROTATE on every refresh — the new refresh token must
 *    be persisted before the access token is used, because the old
 *    refresh token is spent the moment the refresh succeeds.
 *  - Every API request carries BOTH `Authorization: Bearer <token>`
 *    and `x-api-key: <keystring>:<shared_secret>`. The keystring is
 *    ETSY_CLIENT_ID, the shared secret is ETSY_CLIENT_SECRET.
 *  - Base URL: https://openapi.etsy.com/v3/application.
 *  - Rate limits: per-second + per-day quotas; responses carry
 *    x-limit-per-second / x-remaining-this-second /
 *    x-limit-per-day / x-remaining-today headers, and 429s carry
 *    Retry-After. We honour Retry-After, back off exponentially on
 *    429/5xx, and pace when the per-second budget is exhausted.
 *  - Money objects are { amount, divisor, currency_code } where the
 *    major-unit value is amount / divisor (divisor is 100 for most
 *    currencies, 1 for zero-decimal currencies like JPY).
 *
 * No webhooks exist on Etsy — order updates arrive only via the
 * polling sync (src/lib/sync/etsy.ts) driven by cron dispatch.
 */
import { createHash, randomBytes } from "crypto";
import { connectDB } from "@/lib/db";
import StoreModel, { type IStore } from "@/models/Store";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { missingEnvVars } from "@/lib/store-platforms";
import { logger } from "@/lib/logger";

export const ETSY_API_BASE = "https://openapi.etsy.com/v3/application";
export const ETSY_AUTH_URL = "https://www.etsy.com/oauth/connect";
export const ETSY_TOKEN_URL = "https://openapi.etsy.com/v3/public/oauth/token";

/** Scopes requested at connect: shop identity, receipts/transactions, listings (COGS/SKU context). */
export const ETSY_SCOPES = ["shops_r", "transactions_r", "listings_r"] as const;

/** HttpOnly cookie holding the PKCE code_verifier between auth + callback. */
export const ETSY_PKCE_COOKIE = "etsy_pkce_verifier";
/** HttpOnly cookie holding the OAuth state nonce (see oauth-state.ts). */
export const ETSY_NONCE_COOKIE = "etsy_oauth_nonce";

// ─── Typed error ────────────────────────────────────────────────────────────

export type EtsyErrorCode =
  | "NOT_CONFIGURED"
  | "NO_REFRESH_TOKEN"
  | "REFRESH_FAILED"
  | "TOKEN_EXCHANGE_FAILED"
  | "API_ERROR"
  | "RATE_LIMITED";

export class EtsyApiError extends Error {
  constructor(
    message: string,
    public readonly status: number = 0,
    public readonly code: EtsyErrorCode = "API_ERROR"
  ) {
    super(message);
    this.name = "EtsyApiError";
  }
}

// ─── Credentials ────────────────────────────────────────────────────────────

export interface EtsyCredentials {
  /** App keystring (ETSY_CLIENT_ID). */
  clientId: string;
  /** App shared secret (ETSY_CLIENT_SECRET). */
  clientSecret: string;
}

/** App credentials from env, or null when either var is missing/blank. */
export function etsyCredentials(
  env: Record<string, string | undefined> = process.env
): EtsyCredentials | null {
  const clientId = env.ETSY_CLIENT_ID?.trim();
  const clientSecret = env.ETSY_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** Missing ETSY_* env vars (for honest not-configured UI/errors). */
export function etsyMissingEnvVars(
  env: Record<string, string | undefined> = process.env
): string[] {
  return missingEnvVars("etsy", env);
}

function requireCredentials(): EtsyCredentials {
  const creds = etsyCredentials();
  if (!creds) {
    throw new EtsyApiError(
      `Etsy is not configured on this server (missing ${etsyMissingEnvVars().join(", ")}).`,
      503,
      "NOT_CONFIGURED"
    );
  }
  return creds;
}

// ─── PKCE ───────────────────────────────────────────────────────────────────

export interface PkcePair {
  /** 43–128 char URL-safe verifier; stored in an HttpOnly cookie, never sent to Etsy until token exchange. */
  verifier: string;
  /** base64url(SHA-256(verifier)) — sent in the authorization URL. */
  challenge: string;
}

/** Generate a PKCE verifier/challenge pair (S256). 64 random bytes → 86-char verifier. */
export function generatePkce(): PkcePair {
  const verifier = randomBytes(64).toString("base64url");
  return { verifier, challenge: pkceChallenge(verifier) };
}

/** S256 challenge for a verifier: base64url(SHA-256(verifier)), no padding. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

// ─── Authorization URL ──────────────────────────────────────────────────────

export function buildEtsyAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly string[];
}): string {
  const params = new URLSearchParams({
    response_type: "code",
    redirect_uri: opts.redirectUri,
    scope: (opts.scopes ?? ETSY_SCOPES).join(" "),
    client_id: opts.clientId,
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${ETSY_AUTH_URL}?${params.toString()}`;
}

/** Registered redirect URI for this deployment. */
export function etsyRedirectUri(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, "")}/api/stores/etsy/callback`;
}

// ─── Token endpoint ─────────────────────────────────────────────────────────

export interface EtsyTokens {
  accessToken: string;
  /** Rotates on every refresh; always persist the newest one. */
  refreshToken?: string;
  /** Access-token lifetime in seconds (3600 on Etsy). */
  expiresIn?: number;
}

interface EtsyTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  error?: string;
  error_description?: string;
}

async function postToken(
  body: URLSearchParams,
  failureCode: EtsyErrorCode
): Promise<EtsyTokens> {
  let res: Response;
  try {
    res = await fetch(ETSY_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  } catch (e) {
    throw new EtsyApiError(
      `Etsy token request failed: ${e instanceof Error ? e.message : "network error"}`,
      0,
      failureCode
    );
  }
  const data = (await res.json().catch(() => ({}))) as EtsyTokenResponse;
  if (!res.ok || data.error || !data.access_token) {
    throw new EtsyApiError(
      `Etsy token request failed (HTTP ${res.status}): ${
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

/** Exchange an authorization code (+ PKCE verifier) for tokens. Pure HTTP — unit-testable. */
export async function exchangeEtsyCode(opts: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<EtsyTokens> {
  const { clientId } = requireCredentials();
  return postToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: opts.redirectUri,
      code: opts.code,
      code_verifier: opts.codeVerifier,
    }),
    "TOKEN_EXCHANGE_FAILED"
  );
}

/**
 * Refresh an access token. Etsy ROTATES the refresh token on every
 * refresh (90-day expiry, renewed each time) — callers must persist
 * the returned refreshToken before using the access token.
 * Pure HTTP — unit-testable with a mocked fetch.
 */
export async function refreshEtsyAccessToken(
  refreshToken: string
): Promise<EtsyTokens> {
  const { clientId } = requireCredentials();
  return postToken(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    }),
    "REFRESH_FAILED"
  );
}

/**
 * Valid access token for a connected Etsy store, refreshing (and
 * persisting the rotated refresh token FIRST) when expired or within
 * 60s of expiry. Modelled on getValidPinterestToken.
 */
export async function getValidEtsyToken(store: IStore): Promise<string> {
  const now = Date.now();
  const expiresAt = store.tokenExpiresAt?.getTime() ?? Infinity;
  const accessToken = safeDecrypt(store.accessToken);

  if (accessToken && expiresAt - now >= 60_000) {
    return accessToken;
  }

  const refreshToken = safeDecrypt(store.refreshToken);
  if (!refreshToken) {
    throw new EtsyApiError(
      "Etsy access token expired and no refresh token is available. " +
        "The user must reconnect their Etsy shop.",
      401,
      "NO_REFRESH_TOKEN"
    );
  }

  const refreshed = await refreshEtsyAccessToken(refreshToken);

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
    // Etsy documents rotation on every refresh; if a response ever
    // omits it we keep the stored one and say so in the log.
    logger.warn("etsy refresh returned no refresh_token; keeping stored one", {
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
 * Backoff for a failed Etsy request. Pure function.
 *  - 429 with Retry-After (seconds): honour it, capped at 60s.
 *  - Otherwise exponential 1s, 2s, 4s… capped at 30s.
 */
export function computeEtsyBackoffMs(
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
 * Pacing delay after a successful response, from Etsy's quota
 * headers. When the per-second budget is exhausted, wait a second
 * rather than firing the next request into a 429. Pure function.
 */
export function etsyPacingMs(headers: Headers): number {
  const remainingSecond = headers.get("x-remaining-this-second");
  if (remainingSecond !== null) {
    const n = Number.parseInt(remainingSecond, 10);
    if (Number.isFinite(n) && n <= 0) return 1_000;
  }
  return 0;
}

export interface EtsyFetchOptions {
  maxAttempts?: number;
  /** Injectable for tests; defaults to real sleep. */
  sleepFn?: (ms: number) => Promise<void>;
}

/**
 * Fetch an Etsy API path (relative to ETSY_API_BASE, or absolute URL)
 * with Bearer + x-api-key auth, 429/5xx retry with backoff, and
 * per-second quota pacing. Throws EtsyApiError on non-retryable
 * failure or when retries are exhausted.
 */
export async function etsyFetch(
  path: string,
  accessToken: string,
  init: RequestInit = {},
  opts: EtsyFetchOptions = {}
): Promise<Response> {
  const { clientId, clientSecret } = requireCredentials();
  const url = path.startsWith("http") ? path : `${ETSY_API_BASE}${path}`;
  const maxAttempts = opts.maxAttempts ?? 5;
  const sleepFn = opts.sleepFn ?? sleep;
  let lastError: EtsyApiError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "x-api-key": `${clientId}:${clientSecret}`,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {
      lastError = new EtsyApiError(
        `Etsy request failed: ${e instanceof Error ? e.message : "network error"}`,
        0,
        "API_ERROR"
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(computeEtsyBackoffMs(0, null, attempt));
        continue;
      }
      throw lastError;
    }

    if (res.status === 429 || res.status >= 500) {
      const wait = computeEtsyBackoffMs(
        res.status,
        res.headers.get("retry-after"),
        attempt
      );
      await res.arrayBuffer().catch(() => undefined); // drain body
      lastError = new EtsyApiError(
        `Etsy API error ${res.status}`,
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
      throw new EtsyApiError(
        `Etsy API error ${res.status}: ${body.slice(0, 300)}`,
        res.status,
        "API_ERROR"
      );
    }

    const pacing = etsyPacingMs(res.headers);
    if (pacing > 0) await sleepFn(pacing);
    return res;
  }
  throw lastError ?? new EtsyApiError("Etsy request failed", 0, "API_ERROR");
}

/** etsyFetch + JSON body. */
export async function etsyGetJson<T>(
  path: string,
  accessToken: string,
  opts: EtsyFetchOptions = {}
): Promise<T> {
  const res = await etsyFetch(path, accessToken, {}, opts);
  return (await res.json()) as T;
}

// ─── Pagination ─────────────────────────────────────────────────────────────

export interface EtsyPage<T> {
  results?: T[];
  count?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  pages: number;
  /** True when maxPages stopped us while more results remained. */
  truncated: boolean;
}

/**
 * Offset/limit pagination over an Etsy list endpoint. `fetchPage`
 * receives (limit, offset). Stops on a short page; reports
 * `truncated` when the page bound cut a still-full result set so
 * callers can avoid advancing their sync watermark past unseen data.
 */
export async function paginateEtsy<T>(
  fetchPage: (limit: number, offset: number) => Promise<EtsyPage<T>>,
  opts: { pageSize?: number; maxPages?: number } = {}
): Promise<PaginatedResult<T>> {
  const pageSize = opts.pageSize ?? 100;
  const maxPages = opts.maxPages ?? 40;
  const items: T[] = [];
  let pages = 0;
  let truncated = false;

  while (pages < maxPages) {
    const page = await fetchPage(pageSize, pages * pageSize);
    pages++;
    const results = page.results ?? [];
    items.push(...results);
    if (results.length < pageSize) break;
    if (pages >= maxPages) truncated = true;
  }
  return { items, pages, truncated };
}

// ─── Money + API shapes ─────────────────────────────────────────────────────

/** Etsy Money object: major-unit value = amount / divisor. */
export interface EtsyMoney {
  amount?: number;
  divisor?: number;
  currency_code?: string;
}

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/** Money → major units at 2dp. Missing/invalid → 0 (never invent). */
export function moneyToMajor(money: EtsyMoney | null | undefined): number {
  if (!money || typeof money.amount !== "number" || !Number.isFinite(money.amount)) {
    return 0;
  }
  const divisor =
    typeof money.divisor === "number" && money.divisor > 0 ? money.divisor : 100;
  return round2(money.amount / divisor);
}

export interface EtsyTransaction {
  transaction_id?: number;
  listing_id?: number;
  sku?: string;
  title?: string;
  quantity?: number;
  price?: EtsyMoney;
}

export interface EtsyRefund {
  amount?: EtsyMoney | number;
  refund_amount?: EtsyMoney | number;
  status?: string;
}

export interface EtsyReceipt {
  receipt_id: number;
  create_timestamp?: number; // epoch seconds
  update_timestamp?: number; // epoch seconds
  grandtotal?: EtsyMoney;
  subtotal?: EtsyMoney;
  total_price?: EtsyMoney;
  total_shipping_cost?: EtsyMoney;
  total_tax_cost?: EtsyMoney;
  total_vat_cost?: EtsyMoney;
  discount_amt?: EtsyMoney;
  gift_wrap_price?: EtsyMoney;
  is_paid?: boolean;
  is_shipped?: boolean;
  /** Present on some payloads; not guaranteed — code defensively. */
  status?: string;
  is_canceled?: boolean;
  buyer_user_id?: number;
  buyer_email?: string;
  name?: string;
  city?: string;
  zip?: string;
  country_iso?: string;
  payment_method?: string;
  transactions?: EtsyTransaction[];
  refunds?: EtsyRefund[];
}

export interface EtsyLedgerEntry {
  entry_id?: number;
  shop_id?: number;
  ledger_id?: number;
  sequence_number?: number;
  /** Signed amount in minor units (cents); fees are negative. */
  amount?: number;
  currency?: string;
  description?: string;
  balance?: number;
  create_date?: number; // epoch seconds
  ledger_type?: string;
  // Linkage fields are not documented on every entry; read defensively.
  receipt_id?: number;
  reference_id?: number | string;
  order_id?: number | string;
}

export interface EtsyMe {
  user_id?: number;
  shop_id?: number | null;
}

export interface EtsyShop {
  shop_id?: number;
  shop_name?: string;
  currency_code?: string;
  url?: string;
  title?: string;
}

export async function getEtsyMe(accessToken: string): Promise<EtsyMe> {
  return etsyGetJson<EtsyMe>("/users/me", accessToken);
}

export async function getEtsyShop(
  shopId: string | number,
  accessToken: string
): Promise<EtsyShop> {
  return etsyGetJson<EtsyShop>(
    `/shops/${encodeURIComponent(String(shopId))}`,
    accessToken
  );
}
