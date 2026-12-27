/**
 * Daraz / Lazada Open Platform client — seller OAuth (code-for-token),
 * HMAC-SHA256 signed requests, rotating refresh tokens.
 *
 * Provider facts this module encodes (Daraz Open Platform
 * open.daraz.com + Lazada Open Platform open.lazada.com docs; the two
 * are the same Alibaba TOP-style platform):
 *  - One connection = one country. Daraz ventures (PK/BD/LK/NP/MM)
 *    authorize on the venture API host itself
 *    (https://api.daraz.pk/oauth/authorize, MM is shop.com.mm);
 *    Lazada SEA (SG/MY/TH/VN/PH/ID) authorizes centrally at
 *    https://auth.lazada.com/oauth/authorize. Authorize params:
 *    response_type=code, force_auth=true, redirect_uri,
 *    client_id=<app key>, state. The code lives ~30 minutes, single use.
 *  - Token: signed POST /auth/token/create { code } and
 *    /auth/token/refresh { refresh_token } on the venture gateway
 *    (Daraz: https://api.daraz.pk/rest; Lazada central:
 *    https://auth.lazada.com/rest). Access tokens live ~30 days,
 *    refresh tokens ~180 days and ROTATE on every refresh — persist
 *    the new refresh token before using the access token.
 *  - Every API call is signed: sign = UPPERCASE hex HMAC-SHA256,
 *    keyed with the app secret, over
 *    apiPath + concat(sortedParams as key+value) — all params except
 *    `sign` itself, ASCII-sorted by name. Common params: app_key,
 *    timestamp (epoch ms), sign_method=sha256, access_token (when
 *    authorized), sign.
 *  - Envelope: { code: "0", data, request_id } on success; errors
 *    carry a non-"0" code + message (throttling surfaces as E901 /
 *    ApiCallLimit-style codes, sometimes with HTTP 200).
 *  - Orders: GET /orders/get (created_after/update_after mandatory,
 *    ISO 8601 with offset, limit ≤ 100, offset) + /order/items/get
 *    per order for line amounts. Finance:
 *    /finance/transaction/details/get (start_time/end_time dates,
 *    ≤ 180-day window, limit ≤ 500).
 *
 * App credentials are app-level env (DARAZ_APP_KEY / DARAZ_APP_SECRET);
 * per-seller tokens are stored encrypted on the Store document.
 * Honest limit: a single key/secret pair is read for every country —
 * if Daraz/Lazada issue separate apps per venture, the pair must
 * belong to an app approved for the countries merchants connect.
 */
import { createHmac } from "crypto";
import { connectDB } from "@/lib/db";
import StoreModel, { type IStore } from "@/models/Store";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { missingEnvVars } from "@/lib/store-platforms";
import { logger } from "@/lib/logger";

// ─── Regions ────────────────────────────────────────────────────────────────

export const DARAZ_REGION_CODES = [
  "PK",
  "BD",
  "LK",
  "NP",
  "MM",
  "SG",
  "MY",
  "TH",
  "VN",
  "PH",
  "ID",
] as const;

export type DarazRegion = (typeof DARAZ_REGION_CODES)[number];

export interface DarazRegionDef {
  code: DarazRegion;
  label: string;
  brand: "daraz" | "lazada";
  currency: string;
  /** REST gateway base, e.g. https://api.daraz.pk/rest */
  apiBase: string;
  /** Browser authorize URL base (no query string). */
  authorizeUrl: string;
  /** Gateway for /auth/token/* (Lazada SEA is central). */
  tokenBase: string;
}

const darazVenture = (
  code: DarazRegion,
  label: string,
  currency: string,
  host: string
): DarazRegionDef => ({
  code,
  label,
  brand: "daraz",
  currency,
  apiBase: `https://${host}/rest`,
  authorizeUrl: `https://${host}/oauth/authorize`,
  tokenBase: `https://${host}/rest`,
});

const lazadaVenture = (
  code: DarazRegion,
  label: string,
  currency: string,
  host: string
): DarazRegionDef => ({
  code,
  label,
  brand: "lazada",
  currency,
  apiBase: `https://${host}/rest`,
  authorizeUrl: "https://auth.lazada.com/oauth/authorize",
  tokenBase: "https://auth.lazada.com/rest",
});

/**
 * Region/host table. Daraz hosts per Daraz seller-authorization docs
 * (MM trades as shop.com.mm); Lazada REST hosts per open.lazada.com
 * service-endpoint tables, authorize/token central at auth.lazada.com.
 */
export const DARAZ_REGIONS: Record<DarazRegion, DarazRegionDef> = {
  PK: darazVenture("PK", "Daraz Pakistan", "PKR", "api.daraz.pk"),
  BD: darazVenture("BD", "Daraz Bangladesh", "BDT", "api.daraz.com.bd"),
  LK: darazVenture("LK", "Daraz Sri Lanka", "LKR", "api.daraz.lk"),
  NP: darazVenture("NP", "Daraz Nepal", "NPR", "api.daraz.com.np"),
  MM: darazVenture("MM", "Shop.com.mm (Myanmar)", "MMK", "api.shop.com.mm"),
  SG: lazadaVenture("SG", "Lazada Singapore", "SGD", "api.lazada.sg"),
  MY: lazadaVenture("MY", "Lazada Malaysia", "MYR", "api.lazada.com.my"),
  TH: lazadaVenture("TH", "Lazada Thailand", "THB", "api.lazada.co.th"),
  VN: lazadaVenture("VN", "Lazada Vietnam", "VND", "api.lazada.vn"),
  PH: lazadaVenture("PH", "Lazada Philippines", "PHP", "api.lazada.com.ph"),
  ID: lazadaVenture("ID", "Lazada Indonesia", "IDR", "api.lazada.co.id"),
};

export function isDarazRegion(value: unknown): value is DarazRegion {
  return (
    typeof value === "string" &&
    (DARAZ_REGION_CODES as readonly string[]).includes(value)
  );
}

/** Region for a stored Daraz store (marketplaceId, then metadata). */
export function darazStoreRegion(store: {
  marketplaceId?: string | null;
  metadata?: Record<string, unknown> | null;
}): DarazRegion | null {
  if (isDarazRegion(store.marketplaceId)) return store.marketplaceId;
  const meta = store.metadata?.darazRegion;
  return isDarazRegion(meta) ? meta : null;
}

/** HttpOnly cookie holding the OAuth state nonce (see oauth-state.ts). */
export const DARAZ_NONCE_COOKIE = "daraz_oauth_nonce";

// ─── Typed error ────────────────────────────────────────────────────────────

export type DarazErrorCode =
  | "NOT_CONFIGURED"
  | "NO_REFRESH_TOKEN"
  | "REFRESH_FAILED"
  | "TOKEN_EXCHANGE_FAILED"
  | "API_ERROR"
  | "RATE_LIMITED";

export class DarazApiError extends Error {
  constructor(
    message: string,
    public readonly status: number = 0,
    public readonly code: DarazErrorCode = "API_ERROR",
    /** Provider envelope code (e.g. "E901", "InvalidAccessToken"), when present. */
    public readonly providerCode?: string
  ) {
    super(message);
    this.name = "DarazApiError";
  }
}

// ─── Credentials ────────────────────────────────────────────────────────────

export interface DarazCredentials {
  appKey: string;
  appSecret: string;
}

/** App credentials from env, or null when either var is missing/blank. */
export function darazCredentials(
  env: Record<string, string | undefined> = process.env
): DarazCredentials | null {
  const appKey = env.DARAZ_APP_KEY?.trim();
  const appSecret = env.DARAZ_APP_SECRET?.trim();
  if (!appKey || !appSecret) return null;
  return { appKey, appSecret };
}

/** Missing DARAZ_* env vars (for honest not-configured UI/errors). */
export function darazMissingEnvVars(
  env: Record<string, string | undefined> = process.env
): string[] {
  return missingEnvVars("daraz", env);
}

function requireCredentials(): DarazCredentials {
  const creds = darazCredentials();
  if (!creds) {
    throw new DarazApiError(
      `Daraz is not configured on this server (missing ${darazMissingEnvVars().join(", ")}).`,
      503,
      "NOT_CONFIGURED"
    );
  }
  return creds;
}

// ─── Signing ────────────────────────────────────────────────────────────────

/**
 * Lazada/Daraz request signature: UPPERCASE hex HMAC-SHA256 keyed
 * with the app secret over apiPath + sorted key+value concatenation
 * (all params except `sign`, ASCII sort by name). Pure function —
 * unit-tested against fixed vectors.
 */
export function signDarazRequest(
  apiPath: string,
  params: Record<string, string>,
  appSecret: string
): string {
  const base =
    apiPath +
    Object.keys(params)
      .filter((k) => k !== "sign")
      .sort()
      .map((k) => `${k}${params[k]}`)
      .join("");
  return createHmac("sha256", appSecret)
    .update(base, "utf8")
    .digest("hex")
    .toUpperCase();
}

/** Full signed param set for one call (common params + sign). */
export function buildSignedParams(
  apiPath: string,
  params: Record<string, string>,
  creds: DarazCredentials,
  opts: { accessToken?: string; timestampMs?: number } = {}
): Record<string, string> {
  const all: Record<string, string> = {
    ...params,
    app_key: creds.appKey,
    sign_method: "sha256",
    timestamp: String(opts.timestampMs ?? Date.now()),
  };
  if (opts.accessToken) all.access_token = opts.accessToken;
  all.sign = signDarazRequest(apiPath, all, creds.appSecret);
  return all;
}

// ─── Authorization URL ──────────────────────────────────────────────────────

export function buildDarazAuthUrl(opts: {
  region: DarazRegion;
  appKey: string;
  redirectUri: string;
  state: string;
}): string {
  const def = DARAZ_REGIONS[opts.region];
  const params = new URLSearchParams({
    response_type: "code",
    force_auth: "true",
    redirect_uri: opts.redirectUri,
    client_id: opts.appKey,
    state: opts.state,
  });
  // Lazada central authorize can pin the country dropdown.
  if (def.brand === "lazada") params.set("country", opts.region.toLowerCase());
  return `${def.authorizeUrl}?${params.toString()}`;
}

/** Registered redirect URI for this deployment. */
export function darazRedirectUri(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, "")}/api/stores/daraz/callback`;
}

// ─── Signed fetch ───────────────────────────────────────────────────────────

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Backoff for a failed Daraz request. Pure function.
 *  - 429 with Retry-After (seconds): honour it, capped at 60s.
 *  - Otherwise exponential 1s, 2s, 4s… capped at 30s.
 */
export function computeDarazBackoffMs(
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

/** Provider codes that mean "slow down", retryable like HTTP 429. */
const THROTTLE_CODES = new Set([
  "E901",
  "ApiCallLimit",
  "API_CALL_LIMIT",
  "Throttling",
  "TooManyRequests",
]);

export function isDarazThrottleCode(code: string | undefined): boolean {
  return !!code && THROTTLE_CODES.has(code);
}

export interface DarazEnvelope<T> {
  code?: string;
  data?: T;
  message?: string;
  type?: string;
  request_id?: string;
}

export interface DarazFetchOptions {
  maxAttempts?: number;
  /** Injectable for tests; defaults to real sleep. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injectable clock for signing; defaults to Date.now. */
  nowMs?: () => number;
}

/**
 * One signed Daraz/Lazada API call. Returns the envelope `data`.
 * Retries 429/5xx/network and throttle envelope codes with backoff;
 * re-signs on every attempt (fresh timestamp). Throws DarazApiError
 * on non-retryable failure or when retries are exhausted.
 */
export async function darazApiCall<T>(
  region: DarazRegion,
  apiPath: string,
  params: Record<string, string>,
  opts: DarazFetchOptions & {
    accessToken?: string;
    method?: "GET" | "POST";
    /** Token endpoints live on tokenBase; business APIs on apiBase. */
    base?: "api" | "token";
    failureCode?: DarazErrorCode;
  } = {}
): Promise<T> {
  const creds = requireCredentials();
  const def = DARAZ_REGIONS[region];
  const base = opts.base === "token" ? def.tokenBase : def.apiBase;
  const method = opts.method ?? "GET";
  const maxAttempts = opts.maxAttempts ?? 5;
  const sleepFn = opts.sleepFn ?? sleep;
  const failureCode = opts.failureCode ?? "API_ERROR";
  let lastError: DarazApiError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const signed = buildSignedParams(apiPath, params, creds, {
      accessToken: opts.accessToken,
      timestampMs: opts.nowMs ? opts.nowMs() : undefined,
    });
    const query = new URLSearchParams(signed).toString();
    const url = `${base}${apiPath}${method === "GET" ? `?${query}` : ""}`;

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers:
          method === "POST"
            ? { "Content-Type": "application/x-www-form-urlencoded" }
            : undefined,
        body: method === "POST" ? query : undefined,
      });
    } catch (e) {
      lastError = new DarazApiError(
        `Daraz request failed: ${e instanceof Error ? e.message : "network error"}`,
        0,
        failureCode
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(computeDarazBackoffMs(0, null, attempt));
        continue;
      }
      throw lastError;
    }

    const envelope = (await res
      .json()
      .catch(() => ({}))) as DarazEnvelope<T>;
    const providerCode =
      typeof envelope.code === "string" ? envelope.code : undefined;

    if (res.ok && (providerCode === "0" || providerCode === undefined)) {
      // Token endpoints return fields at the top level (no data wrapper
      // on some ventures); callers that need that pass through data ??
      // envelope via darazTokenCall below.
      return envelope.data as T;
    }

    const throttled = res.status === 429 || isDarazThrottleCode(providerCode);
    const retryable = throttled || res.status >= 500;
    lastError = new DarazApiError(
      `Daraz API error ${res.status}${providerCode ? ` (${providerCode})` : ""}: ${
        envelope.message ?? "request failed"
      }`,
      res.status,
      throttled ? "RATE_LIMITED" : failureCode,
      providerCode
    );
    if (retryable && attempt < maxAttempts - 1) {
      await sleepFn(
        computeDarazBackoffMs(res.status, res.headers.get("retry-after"), attempt)
      );
      continue;
    }
    throw lastError;
  }
  throw lastError ?? new DarazApiError("Daraz request failed", 0, failureCode);
}

// ─── Token endpoints ────────────────────────────────────────────────────────

export interface DarazCountryUserInfo {
  country?: string;
  user_id?: string;
  seller_id?: string;
  short_code?: string;
}

export interface DarazTokens {
  accessToken: string;
  /** Rotates on every refresh; always persist the newest one. */
  refreshToken?: string;
  /** Access-token lifetime in seconds (~30 days). */
  expiresIn?: number;
  /** Refresh-token lifetime in seconds (~180 days). */
  refreshExpiresIn?: number;
  /** Login account (usually the seller email). */
  account?: string;
  country?: string;
  countryUserInfo: DarazCountryUserInfo[];
}

interface DarazTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
  refresh_expires_in?: number | string;
  account?: string;
  account_id?: string;
  country?: string;
  country_user_info?: DarazCountryUserInfo[];
  country_user_info_list?: DarazCountryUserInfo[];
  code?: string;
  message?: string;
}

const toSeconds = (v: number | string | undefined): number | undefined => {
  const n = typeof v === "string" ? Number.parseInt(v, 10) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * Token create/refresh. Unlike business APIs, token responses carry
 * their fields at the top level on Daraz ventures (and under `data`
 * on some Lazada responses) — accept both, never invent.
 */
async function darazTokenCall(
  region: DarazRegion,
  apiPath: "/auth/token/create" | "/auth/token/refresh",
  params: Record<string, string>,
  failureCode: DarazErrorCode
): Promise<DarazTokens> {
  const creds = requireCredentials();
  const def = DARAZ_REGIONS[region];
  const signed = buildSignedParams(apiPath, params, creds);
  let res: Response;
  try {
    res = await fetch(`${def.tokenBase}${apiPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(signed).toString(),
    });
  } catch (e) {
    throw new DarazApiError(
      `Daraz token request failed: ${e instanceof Error ? e.message : "network error"}`,
      0,
      failureCode
    );
  }
  const raw = (await res.json().catch(() => ({}))) as DarazTokenResponse & {
    data?: DarazTokenResponse;
  };
  const data: DarazTokenResponse =
    raw.access_token || !raw.data ? raw : raw.data;
  if (!res.ok || (data.code && data.code !== "0") || !data.access_token) {
    throw new DarazApiError(
      `Daraz token request failed (HTTP ${res.status}): ${
        data.message ?? data.code ?? "no access_token in response"
      }`,
      res.status,
      failureCode,
      data.code
    );
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: toSeconds(data.expires_in),
    refreshExpiresIn: toSeconds(data.refresh_expires_in),
    account: data.account,
    country: data.country,
    countryUserInfo: data.country_user_info ?? data.country_user_info_list ?? [],
  };
}

/** Exchange an authorization code for tokens. Pure HTTP — unit-testable. */
export async function exchangeDarazCode(
  region: DarazRegion,
  code: string
): Promise<DarazTokens> {
  return darazTokenCall(region, "/auth/token/create", { code }, "TOKEN_EXCHANGE_FAILED");
}

/**
 * Refresh an access token. Daraz/Lazada ROTATES the refresh token on
 * every refresh — callers must persist the returned refreshToken
 * before using the access token. Pure HTTP — unit-testable.
 */
export async function refreshDarazAccessToken(
  region: DarazRegion,
  refreshToken: string
): Promise<DarazTokens> {
  return darazTokenCall(
    region,
    "/auth/token/refresh",
    { refresh_token: refreshToken },
    "REFRESH_FAILED"
  );
}

/**
 * Valid access token for a connected Daraz store, refreshing (and
 * persisting the rotated refresh token FIRST) when expired or within
 * 12 hours of expiry (access tokens live ~30 days; syncs are daily,
 * so refresh early rather than mid-sync). Modelled on
 * getValidEtsyToken.
 */
export async function getValidDarazToken(
  store: IStore,
  region: DarazRegion
): Promise<string> {
  const now = Date.now();
  const expiresAt = store.tokenExpiresAt?.getTime() ?? Infinity;
  const accessToken = safeDecrypt(store.accessToken);

  if (accessToken && expiresAt - now >= 12 * 3_600_000) {
    return accessToken;
  }

  const refreshToken = safeDecrypt(store.refreshToken);
  if (!refreshToken) {
    throw new DarazApiError(
      "Daraz access token expired and no refresh token is available. " +
        "The user must reconnect their Daraz shop.",
      401,
      "NO_REFRESH_TOKEN"
    );
  }

  const refreshed = await refreshDarazAccessToken(region, refreshToken);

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
    logger.warn("daraz refresh returned no refresh_token; keeping stored one", {
      storeId: store._id.toString(),
    });
  }
  return refreshed.accessToken;
}

// ─── Pagination ─────────────────────────────────────────────────────────────

export interface PaginatedResult<T> {
  items: T[];
  pages: number;
  /** True when maxPages stopped us while more results remained. */
  truncated: boolean;
}

/**
 * Offset/limit pagination. `fetchPage` receives (limit, offset) and
 * returns that page's items. Stops on a short page; reports
 * `truncated` when the page bound cut a still-full result set so
 * callers can avoid advancing their sync watermark past unseen data.
 */
export async function paginateDaraz<T>(
  fetchPage: (limit: number, offset: number) => Promise<T[]>,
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
    items.push(...page);
    if (page.length < pageSize) break;
    if (pages >= maxPages) truncated = true;
  }
  return { items, pages, truncated };
}

// ─── Money + API shapes ─────────────────────────────────────────────────────

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/** Daraz money fields are major-unit strings ("106.00"). Invalid → 0. */
export function darazMoney(value: string | number | null | undefined): number {
  const n = typeof value === "number" ? value : Number.parseFloat(value ?? "");
  return Number.isFinite(n) ? round2(n) : 0;
}

export interface DarazAddress {
  first_name?: string;
  last_name?: string;
  phone?: string;
  city?: string;
  post_code?: string;
  country?: string;
}

export interface DarazOrder {
  order_id?: string | number;
  order_number?: string | number;
  created_at?: string;
  updated_at?: string;
  /** Item total (major units, string). Shipping is separate. */
  price?: string;
  shipping_fee?: string;
  shipping_fee_original?: string;
  shipping_fee_discount_seller?: string;
  shipping_fee_discount_platform?: string;
  voucher?: string;
  voucher_seller?: string;
  voucher_platform?: string;
  payment_method?: string;
  items_count?: string | number;
  statuses?: string[];
  customer_first_name?: string;
  customer_last_name?: string;
  address_shipping?: DarazAddress;
  address_billing?: DarazAddress;
}

export interface DarazOrderItem {
  order_item_id?: string | number;
  order_id?: string | number;
  name?: string;
  sku?: string;
  shop_sku?: string;
  seller_sku?: string;
  /** List/deal price for this unit row (one row per unit). */
  item_price?: string | number;
  /** What the buyer paid for this unit: item_price − voucher. */
  paid_price?: string | number;
  voucher_amount?: string | number;
  voucher_seller?: string | number;
  voucher_platform?: string | number;
  shipping_amount?: string | number;
  shipping_service_cost?: string | number;
  tax_amount?: string | number;
  currency?: string;
  status?: string;
  tracking_code?: string;
  shipment_provider?: string;
}

export interface DarazFinanceRow {
  order_no?: string | number;
  orderItem_no?: string | number;
  transaction_date?: string;
  transaction_type?: string;
  fee_name?: string;
  /** Numeric transaction/fee type id, as string (16=commission, 3=payment…). */
  fee_type?: string | number;
  /** Signed major units: debits (fees) negative, credits positive. */
  amount?: string | number;
  paid_status?: string;
}

export interface DarazSeller {
  name?: string;
  short_code?: string;
  seller_id?: string | number;
  email?: string;
  location?: string;
}

/** GET /seller/get — shop identity for the connected seller. */
export async function getDarazSeller(
  region: DarazRegion,
  accessToken: string
): Promise<DarazSeller> {
  return darazApiCall<DarazSeller>(region, "/seller/get", {}, { accessToken });
}

/** Seller id from a token response, preferring the connected country. */
export function darazSellerIdFromTokens(
  tokens: DarazTokens,
  region: DarazRegion
): string | null {
  const match =
    tokens.countryUserInfo.find(
      (u) => u.country?.toUpperCase() === region && u.seller_id
    ) ?? tokens.countryUserInfo.find((u) => u.seller_id);
  return match?.seller_id ? String(match.seller_id) : null;
}
