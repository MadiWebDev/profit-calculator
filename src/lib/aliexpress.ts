/**
 * AliExpress Open Platform (IOP) client — OAuth authorization-code flow,
 * HMAC-SHA256 signed requests, and the authenticated call wrapper every
 * AliExpress request goes through.
 *
 * Provider facts this module encodes (AliExpress Open Platform docs,
 * openservice.aliexpress.com; oversea/Singapore gateway):
 *  - Authorization: GET https://api-sg.aliexpress.com/oauth/authorize
 *    with response_type=code, client_id (the app key), redirect_uri
 *    (must exactly match the callback URL registered on the app),
 *    force_auth=true and state. (The legacy oauth.aliexpress.com host
 *    is the old TOP-era endpoint; current IOP docs name the api-sg
 *    oversea address.) Codes expire within ~30 minutes.
 *  - Token: signed POST https://api-sg.aliexpress.com/rest/auth/token/create
 *    with `code`; refresh via /rest/auth/token/refresh with
 *    `refresh_token`. Responses carry access_token, refresh_token,
 *    expires_in and refresh_expires_in (seconds) plus the seller
 *    account identity (account_id / user_id / account). Lifetimes are
 *    app-category dependent (self-developed seller apps are documented
 *    around 365d access / 730d refresh) — always honour the returned
 *    expires_in instead of assuming. A refresh returns a new refresh
 *    token without extending the original refresh expiry.
 *  - Business APIs: signed POST https://api-sg.aliexpress.com/sync
 *    with `method` naming the API (e.g.
 *    aliexpress.trade.seller.orderlist.get). System params on every
 *    call: app_key, access_token (business calls), timestamp
 *    (millisecond epoch), sign_method=sha256, sign.
 *  - Signing: sign = UPPERCASE hex HMAC-SHA256, keyed with the app
 *    secret, over: apiPath + concat of (key + value) for every param
 *    except `sign` and empty values, keys sorted ASCII. apiPath is
 *    "/auth/token/create" / "/auth/token/refresh" for token calls and
 *    "" for /sync calls (the method name is itself a signed param).
 *    Values are signed unencoded, then form-encoded for transport.
 *  - Responses wrap results under `<method_with_underscores>_response`
 *    (often with a nested `result`); gateway refusals arrive as
 *    `error_response` { code, msg, sub_code, sub_msg } — frequently
 *    with HTTP 200. Known codes: IllegalAccessToken (authorization
 *    ended), InvalidAppkey / IncompleteSignature (key/secret/sign
 *    mismatch), InsufficientPermission (app lacks the API permission
 *    group), plus call-limit codes when the app quota is used up.
 *  - Amounts are objects { amount: "<decimal string>", currency_code }.
 *  - Order/sub-order/product ids are long numbers that exceed
 *    Number.MAX_SAFE_INTEGER — responses are parsed with big-integer
 *    preservation (see parseAliExpressJson) so ids stay exact strings.
 *
 * APPROVAL GATE (honest state): seller API access is NOT self-serve.
 * AliExpress reviews the developer profile, must approve the app
 * category (e.g. Seller-inhouse Developer for a seller's own shop, or
 * the relevant ISV/ERP category for third-party shops), and each API
 * permission group on the app must be applied for and activated
 * before its methods answer. A self-developed app may only bind shops
 * legally related to the developer (whitelisted in Auth Management).
 * Until an approved app's ALIEXPRESS_APP_KEY / ALIEXPRESS_APP_SECRET
 * are set, the connector reports an honest not-configured state and
 * no connect is faked. Env vars being present does NOT prove the
 * permission groups are active — InsufficientPermission surfaces as a
 * typed error in the store's syncError instead of fake success.
 */
import { createHmac } from "crypto";
import { connectDB } from "@/lib/db";
import StoreModel, { type IStore } from "@/models/Store";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { missingEnvVars } from "@/lib/store-platforms";
import { logger } from "@/lib/logger";

export const ALIEXPRESS_AUTH_URL = "https://api-sg.aliexpress.com/oauth/authorize";
export const ALIEXPRESS_SYNC_URL = "https://api-sg.aliexpress.com/sync";
export const ALIEXPRESS_REST_BASE = "https://api-sg.aliexpress.com/rest";

/** Seller order list (paginated, date/status filtered). */
export const ALIEXPRESS_ORDER_LIST_METHOD = "aliexpress.trade.seller.orderlist.get";
/** Seller order detail (amounts, sub-orders, tracking). */
export const ALIEXPRESS_ORDER_GET_METHOD = "aliexpress.trade.seller.order.get";

/** HttpOnly cookie holding the OAuth state nonce (see oauth-state.ts). */
export const ALIEXPRESS_NONCE_COOKIE = "aliexpress_oauth_nonce";

// ─── Typed error ────────────────────────────────────────────────────────────

export type AliExpressErrorCode =
  | "NOT_CONFIGURED"
  | "NO_REFRESH_TOKEN"
  | "REFRESH_FAILED"
  | "TOKEN_EXCHANGE_FAILED"
  | "API_ERROR"
  | "RATE_LIMITED"
  | "PERMISSION_DENIED"
  | "ILLEGAL_ACCESS_TOKEN";

export class AliExpressApiError extends Error {
  constructor(
    message: string,
    public readonly status: number = 0,
    public readonly code: AliExpressErrorCode = "API_ERROR",
    /** Raw provider error code (e.g. "InsufficientPermission"), when present. */
    public readonly providerCode?: string
  ) {
    super(message);
    this.name = "AliExpressApiError";
  }
}

// ─── Credentials ────────────────────────────────────────────────────────────

export interface AliExpressCredentials {
  /** App key (ALIEXPRESS_APP_KEY) — also the OAuth client_id. */
  appKey: string;
  /** App secret (ALIEXPRESS_APP_SECRET) — signing key, never sent. */
  appSecret: string;
}

/** App credentials from env, or null when either var is missing/blank. */
export function aliexpressCredentials(
  env: Record<string, string | undefined> = process.env
): AliExpressCredentials | null {
  const appKey = env.ALIEXPRESS_APP_KEY?.trim();
  const appSecret = env.ALIEXPRESS_APP_SECRET?.trim();
  if (!appKey || !appSecret) return null;
  return { appKey, appSecret };
}

/** Missing ALIEXPRESS_* env vars (for honest not-configured UI/errors). */
export function aliexpressMissingEnvVars(
  env: Record<string, string | undefined> = process.env
): string[] {
  return missingEnvVars("aliexpress", env);
}

function requireCredentials(): AliExpressCredentials {
  const creds = aliexpressCredentials();
  if (!creds) {
    throw new AliExpressApiError(
      `AliExpress is not configured on this server (missing ${aliexpressMissingEnvVars().join(", ")}).`,
      503,
      "NOT_CONFIGURED"
    );
  }
  return creds;
}

// ─── Signing ────────────────────────────────────────────────────────────────

/**
 * IOP signature: uppercase-hex HMAC-SHA256 over
 *   apiPath + sorted(key + value) for all params except `sign`/empties,
 * keyed with the app secret. apiPath is "/auth/token/create" or
 * "/auth/token/refresh" for token calls, "" for /sync business calls.
 * Pure function — pinned by a fixed test vector in aliexpress.test.ts.
 */
export function signAliExpressParams(
  params: Record<string, string>,
  apiPath: string,
  appSecret: string
): string {
  const message =
    apiPath +
    Object.keys(params)
      .sort()
      .filter((key) => key !== "sign" && params[key] !== "")
      .map((key) => key + params[key])
      .join("");
  return createHmac("sha256", appSecret)
    .update(message, "utf8")
    .digest("hex")
    .toUpperCase();
}

// ─── Authorization URL ──────────────────────────────────────────────────────

export function buildAliExpressAuthUrl(opts: {
  appKey: string;
  redirectUri: string;
  state: string;
}): string {
  const params = new URLSearchParams({
    response_type: "code",
    force_auth: "true",
    client_id: opts.appKey,
    redirect_uri: opts.redirectUri,
    state: opts.state,
  });
  return `${ALIEXPRESS_AUTH_URL}?${params.toString()}`;
}

/** Registered redirect URI for this deployment. */
export function aliexpressRedirectUri(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, "")}/api/stores/aliexpress/callback`;
}

// ─── Signed transport ───────────────────────────────────────────────────────

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Backoff for a failed AliExpress request. Pure function.
 *  - 429 / call-limit with Retry-After (seconds): honour it, cap 60s.
 *  - Otherwise exponential 1s, 2s, 4s… capped at 30s.
 */
export function computeAliExpressBackoffMs(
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

export interface AliExpressCallOptions {
  maxAttempts?: number;
  /** Injectable for tests; defaults to real sleep. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injectable clock for tests (millisecond epoch). */
  nowFn?: () => number;
}

/**
 * Parse an IOP JSON body preserving long ids: integer literals with
 * 16+ digits (order/product ids exceed Number.MAX_SAFE_INTEGER) are
 * quoted before JSON.parse so they survive as exact strings. Amounts
 * arrive as decimal strings and timestamps are 13 digits, so neither
 * is affected.
 */
export function parseAliExpressJson(text: string): unknown {
  const preserved = text.replace(/:(\d{16,})(?=[,}\]])/g, ':"$1"');
  return JSON.parse(preserved) as unknown;
}

interface ErrorEnvelope {
  code?: string | number;
  msg?: string;
  sub_code?: string;
  sub_msg?: string;
}

function providerErrorToTyped(
  err: ErrorEnvelope,
  httpStatus: number,
  fallbackCode: AliExpressErrorCode
): AliExpressApiError {
  const providerCode = err.sub_code ?? (err.code !== undefined ? String(err.code) : undefined);
  const haystack = `${providerCode ?? ""} ${err.msg ?? ""} ${err.sub_msg ?? ""}`;
  let code: AliExpressErrorCode = fallbackCode;
  if (/InsufficientPermission|permission/i.test(haystack)) code = "PERMISSION_DENIED";
  else if (/IllegalAccessToken|InvalidAccessToken|access.?token/i.test(haystack)) {
    code = fallbackCode === "API_ERROR" ? "ILLEGAL_ACCESS_TOKEN" : fallbackCode;
  } else if (/limit|throttl|too many|frequency/i.test(haystack)) code = "RATE_LIMITED";
  const detail = err.sub_msg ?? err.msg ?? providerCode ?? "unknown provider error";
  return new AliExpressApiError(
    `AliExpress API error${providerCode ? ` ${providerCode}` : ""}: ${detail}`.slice(0, 300),
    httpStatus,
    code,
    providerCode
  );
}

/**
 * One signed IOP POST (form-encoded) with 429/5xx/network retry and
 * error_response envelope detection (which can arrive with HTTP 200).
 * `apiPath` is the signing prefix: "/auth/token/…" for token calls,
 * "" for /sync. Returns the parsed JSON body.
 */
async function signedPost(
  url: string,
  apiPath: string,
  businessParams: Record<string, string>,
  failureCode: AliExpressErrorCode,
  opts: AliExpressCallOptions = {}
): Promise<Record<string, unknown>> {
  const { appKey, appSecret } = requireCredentials();
  const maxAttempts = opts.maxAttempts ?? 5;
  const sleepFn = opts.sleepFn ?? sleep;
  const nowFn = opts.nowFn ?? Date.now;
  let lastError: AliExpressApiError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Fresh timestamp + signature per attempt (stale timestamps are
    // rejected by the gateway).
    const params: Record<string, string> = {
      app_key: appKey,
      sign_method: "sha256",
      timestamp: String(nowFn()),
      ...businessParams,
    };
    params.sign = signAliExpressParams(params, apiPath, appSecret);

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
        body: new URLSearchParams(params).toString(),
      });
    } catch (e) {
      lastError = new AliExpressApiError(
        `AliExpress request failed: ${e instanceof Error ? e.message : "network error"}`,
        0,
        failureCode
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(computeAliExpressBackoffMs(0, null, attempt));
        continue;
      }
      throw lastError;
    }

    const text = await res.text().catch(() => "");
    let data: Record<string, unknown> = {};
    try {
      const parsed = text ? parseAliExpressJson(text) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON body: handled by the status checks below.
    }

    const envelope = data.error_response as ErrorEnvelope | undefined;
    if (envelope && typeof envelope === "object") {
      const typed = providerErrorToTyped(envelope, res.status, failureCode);
      lastError = typed;
      if (typed.code === "RATE_LIMITED" && attempt < maxAttempts - 1) {
        await sleepFn(
          computeAliExpressBackoffMs(429, res.headers.get("retry-after"), attempt)
        );
        continue;
      }
      throw typed;
    }

    if (res.status === 429 || res.status >= 500) {
      lastError = new AliExpressApiError(
        `AliExpress API error ${res.status}`,
        res.status,
        res.status === 429 ? "RATE_LIMITED" : failureCode
      );
      if (attempt < maxAttempts - 1) {
        await sleepFn(
          computeAliExpressBackoffMs(res.status, res.headers.get("retry-after"), attempt)
        );
        continue;
      }
      throw lastError;
    }

    if (!res.ok) {
      throw new AliExpressApiError(
        `AliExpress API error ${res.status}: ${text.slice(0, 300)}`,
        res.status,
        failureCode
      );
    }

    return data;
  }
  throw lastError ?? new AliExpressApiError("AliExpress request failed", 0, failureCode);
}

// ─── Token endpoint ─────────────────────────────────────────────────────────

export interface AliExpressTokens {
  accessToken: string;
  /** A refresh returns a new refresh token (same overall expiry). */
  refreshToken?: string;
  /** Access-token lifetime in seconds, as returned by AliExpress. */
  expiresIn?: number;
  /** Refresh-token lifetime in seconds, as returned by AliExpress. */
  refreshExpiresIn?: number;
  /** Seller account identity from the token response, when present. */
  accountId?: string;
  userId?: string;
  account?: string;
}

function parseTokenResponse(
  data: Record<string, unknown>,
  failureCode: AliExpressErrorCode
): AliExpressTokens {
  // Token fields sit at the top level; tolerate a nested result too.
  const nested =
    data.result && typeof data.result === "object"
      ? (data.result as Record<string, unknown>)
      : {};
  const src: Record<string, unknown> = { ...nested, ...data };
  const code = src.code !== undefined ? String(src.code) : "0";
  const accessToken =
    typeof src.access_token === "string" && src.access_token ? src.access_token : undefined;
  if (code !== "0" || !accessToken) {
    const detail =
      (typeof src.message === "string" && src.message) ||
      (typeof src.msg === "string" && src.msg) ||
      "no access_token in response";
    throw new AliExpressApiError(
      `AliExpress token request failed (code ${code}): ${detail}`.slice(0, 300),
      0,
      failureCode,
      code
    );
  }
  const num = (v: unknown): number | undefined => {
    const n = typeof v === "string" ? Number(v) : (v as number);
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const str = (v: unknown): string | undefined =>
    v === undefined || v === null || v === "" ? undefined : String(v);
  return {
    accessToken,
    refreshToken: str(src.refresh_token),
    expiresIn: num(src.expires_in),
    refreshExpiresIn: num(src.refresh_expires_in),
    accountId: str(src.account_id),
    userId: str(src.user_id),
    account: str(src.account),
  };
}

/** Exchange an authorization code for tokens. Pure HTTP — unit-testable. */
export async function exchangeAliExpressCode(
  code: string,
  opts: AliExpressCallOptions = {}
): Promise<AliExpressTokens> {
  const data = await signedPost(
    `${ALIEXPRESS_REST_BASE}/auth/token/create`,
    "/auth/token/create",
    { code },
    "TOKEN_EXCHANGE_FAILED",
    opts
  );
  return parseTokenResponse(data, "TOKEN_EXCHANGE_FAILED");
}

/**
 * Refresh an access token via /auth/token/refresh. The response
 * carries a new refresh token (the overall refresh expiry does not
 * move) — callers must persist it before using the access token.
 * Pure HTTP — unit-testable with a mocked fetch.
 */
export async function refreshAliExpressAccessToken(
  refreshToken: string,
  opts: AliExpressCallOptions = {}
): Promise<AliExpressTokens> {
  const data = await signedPost(
    `${ALIEXPRESS_REST_BASE}/auth/token/refresh`,
    "/auth/token/refresh",
    { refresh_token: refreshToken },
    "REFRESH_FAILED",
    opts
  );
  return parseTokenResponse(data, "REFRESH_FAILED");
}

/**
 * Valid access token for a connected AliExpress store, refreshing
 * (and persisting the new refresh token FIRST) when expired or
 * within 60s of expiry. Modelled on getValidEtsyToken.
 */
export async function getValidAliExpressToken(store: IStore): Promise<string> {
  const now = Date.now();
  const expiresAt = store.tokenExpiresAt?.getTime() ?? Infinity;
  const accessToken = safeDecrypt(store.accessToken);

  if (accessToken && expiresAt - now >= 60_000) {
    return accessToken;
  }

  const refreshToken = safeDecrypt(store.refreshToken);
  if (!refreshToken) {
    throw new AliExpressApiError(
      "AliExpress access token expired and no refresh token is available. " +
        "The user must reconnect their AliExpress shop.",
      401,
      "NO_REFRESH_TOKEN"
    );
  }

  const refreshed = await refreshAliExpressAccessToken(refreshToken);

  // Persist BEFORE returning/using the access token: losing the new
  // refresh token would strand the store until the merchant
  // reconnects (the refresh window itself is finite — see header).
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
    logger.warn("aliexpress refresh returned no refresh_token; keeping stored one", {
      storeId: store._id.toString(),
    });
  }
  return refreshed.accessToken;
}

// ─── Business API calls ─────────────────────────────────────────────────────

/** Business param values: objects/arrays are JSON-stringified (signed as sent). */
export type AliExpressParams = Record<
  string,
  string | number | boolean | Record<string, unknown> | unknown[] | undefined
>;

function flattenParams(params: AliExpressParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    out[key] =
      typeof value === "object" ? JSON.stringify(value) : String(value);
  }
  return out;
}

/**
 * Call a seller business API on /sync and return the unwrapped
 * `<method>_response` payload (or the raw body when no wrapper is
 * present). Throws AliExpressApiError on gateway refusal — including
 * InsufficientPermission when the app's permission group for the
 * method is not active (approval gate, see header).
 */
export async function aliexpressCall(
  method: string,
  accessToken: string,
  params: AliExpressParams = {},
  opts: AliExpressCallOptions = {}
): Promise<Record<string, unknown>> {
  const data = await signedPost(
    ALIEXPRESS_SYNC_URL,
    "",
    { method, access_token: accessToken, ...flattenParams(params) },
    "API_ERROR",
    opts
  );
  const wrapperKey = `${method.replace(/\./g, "_")}_response`;
  const wrapped = data[wrapperKey];
  if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
    return wrapped as Record<string, unknown>;
  }
  // Tolerate any single *_response wrapper the gateway chose.
  for (const [key, value] of Object.entries(data)) {
    if (key.endsWith("_response") && value && typeof value === "object") {
      return value as Record<string, unknown>;
    }
  }
  return data;
}

// ─── Pagination ─────────────────────────────────────────────────────────────

export interface AliExpressPage<T> {
  items: T[];
  /** Total result count when the payload reports one. */
  total?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  pages: number;
  /** True when maxPages stopped us while more results remained. */
  truncated: boolean;
}

/**
 * 1-based page pagination over an AliExpress list API (seller order
 * lists page from 1, up to 50 per page). `fetchPage` receives
 * (page, pageSize). Stops on a short page or when `total` is
 * reached; reports `truncated` when the page bound cut a still-full
 * result set so callers can avoid advancing their sync watermark
 * past unseen data.
 */
export async function paginateAliExpress<T>(
  fetchPage: (page: number, pageSize: number) => Promise<AliExpressPage<T>>,
  opts: { pageSize?: number; maxPages?: number } = {}
): Promise<PaginatedResult<T>> {
  const pageSize = opts.pageSize ?? 50;
  const maxPages = opts.maxPages ?? 40;
  const items: T[] = [];
  let pages = 0;
  let truncated = false;

  while (pages < maxPages) {
    const page = await fetchPage(pages + 1, pageSize);
    pages++;
    items.push(...page.items);
    if (page.items.length < pageSize) break;
    if (page.total !== undefined && items.length >= page.total) break;
    if (pages >= maxPages) truncated = true;
  }
  return { items, pages, truncated };
}

// ─── Money + API shapes ─────────────────────────────────────────────────────

/** AliExpress money object: decimal-string amount + currency code. */
export interface AliExpressMoney {
  amount?: string | number;
  currency_code?: string;
}

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/** Money (object / decimal string / number) → major units at 2dp. Missing/invalid → 0. */
export function aliexpressMoneyToMajor(
  money: AliExpressMoney | string | number | null | undefined
): number {
  if (money === null || money === undefined) return 0;
  const raw = typeof money === "object" ? money.amount : money;
  const n = typeof raw === "string" ? Number.parseFloat(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) return 0;
  return round2(n);
}

/** True when a money field is actually present (distinguishes unknown from 0). */
export function hasAliExpressMoney(
  money: AliExpressMoney | string | number | null | undefined
): boolean {
  if (money === null || money === undefined) return false;
  const raw = typeof money === "object" ? money.amount : money;
  if (raw === undefined || raw === null || raw === "") return false;
  const n = typeof raw === "string" ? Number.parseFloat(raw) : raw;
  return typeof n === "number" && Number.isFinite(n);
}

export function aliexpressMoneyCurrency(
  money: AliExpressMoney | string | number | null | undefined
): string | undefined {
  if (money && typeof money === "object" && money.currency_code) {
    return money.currency_code.toUpperCase();
  }
  return undefined;
}

/** One sub-order (line item) inside a seller order. Fields are read defensively. */
export interface AliExpressChildOrder {
  id?: string | number;
  child_id?: string | number;
  product_id?: string | number;
  sku_id?: string | number;
  sku_code?: string;
  product_name?: string;
  title?: string;
  product_count?: number;
  quantity?: number;
  product_price?: AliExpressMoney | string | number;
  unit_price?: AliExpressMoney | string | number;
  sale_price?: AliExpressMoney | string | number;
  shipping_amount?: AliExpressMoney | string | number;
  commission_amount?: AliExpressMoney | string | number;
  end_reason?: string;
  extend_map?: Record<string, unknown>;
}

/**
 * Seller order as returned by the order list / detail methods.
 * Amount field names vary by method/version, so every money field is
 * optional and the mapper (sync/aliexpress.ts) reads them in a
 * documented precedence — absent fields stay unknown, never invented.
 * Note `init_oder_amount` is AliExpress's own (mis)spelling for the
 * product amount on the order detail payload.
 */
export interface AliExpressOrder {
  order_id?: string | number;
  order_status?: string;
  logistics_status?: string;
  fund_status?: string;
  issue_status?: string;
  /** "yyyy-MM-dd HH:mm:ss" in US Pacific Time. */
  gmt_create?: string;
  gmt_pay_time?: string;
  gmt_update?: string;
  /** Amount the buyer paid. */
  pay_amount?: AliExpressMoney | string | number;
  order_amount?: AliExpressMoney | string | number;
  /** Product amount (AliExpress spelling, sic). */
  init_oder_amount?: AliExpressMoney | string | number;
  init_order_amount?: AliExpressMoney | string | number;
  product_amount?: AliExpressMoney | string | number;
  shipping_amount?: AliExpressMoney | string | number;
  logistics_amount?: AliExpressMoney | string | number;
  tax_amount?: AliExpressMoney | string | number;
  vat_amount?: AliExpressMoney | string | number;
  discount_amount?: AliExpressMoney | string | number;
  coupon_amount?: AliExpressMoney | string | number;
  refund_amount?: AliExpressMoney | string | number;
  /** Platform commission / fees, when the payload carries them. */
  commission_amount?: AliExpressMoney | string | number;
  platform_fee?: AliExpressMoney | string | number;
  service_fee?: AliExpressMoney | string | number;
  transaction_fee?: AliExpressMoney | string | number;
  buyer_name?: string;
  buyer_login_id?: string;
  buyer_email?: string;
  receipt_address?: {
    contact_person?: string;
    city?: string;
    zip?: string;
    country?: string;
    province?: string;
  };
  child_order_list?:
    | AliExpressChildOrder[]
    | { aeop_child_order_info?: AliExpressChildOrder[] };
  extend_map?: Record<string, unknown>;
}

/** Child orders from either list shape (array or aeop_child_order_info wrapper). */
export function childOrdersOf(order: AliExpressOrder): AliExpressChildOrder[] {
  const list = order.child_order_list;
  if (Array.isArray(list)) return list;
  if (list && Array.isArray(list.aeop_child_order_info)) {
    return list.aeop_child_order_info;
  }
  return [];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/**
 * Extract the order array + total from an order-list payload.
 * Tolerates the documented wrapper variations: result.order_list
 * (array, or an object wrapping the array), result.orders / data /
 * list / target_list, and total under total_count / total / count.
 */
export function extractAliExpressOrders(payload: Record<string, unknown>): {
  orders: AliExpressOrder[];
  total?: number;
} {
  const result = asRecord(payload.result) ?? payload;
  const totalRaw = result.total_count ?? result.total ?? result.count;
  const total =
    typeof totalRaw === "number"
      ? totalRaw
      : typeof totalRaw === "string" && /^\d+$/.test(totalRaw)
        ? Number(totalRaw)
        : undefined;

  for (const key of ["order_list", "orders", "order_info_list", "target_list", "data", "list"]) {
    const value = result[key];
    if (Array.isArray(value)) return { orders: value as AliExpressOrder[], total };
    const wrapped = asRecord(value);
    if (wrapped) {
      for (const inner of Object.values(wrapped)) {
        if (Array.isArray(inner)) return { orders: inner as AliExpressOrder[], total };
      }
    }
  }
  return { orders: [], total };
}

/** Extract a single order from an order-detail payload. */
export function extractAliExpressOrder(
  payload: Record<string, unknown>
): AliExpressOrder | null {
  const result = asRecord(payload.result) ?? payload;
  if (result.order_id !== undefined) return result as AliExpressOrder;
  for (const key of ["order_info", "order", "data"]) {
    const inner = asRecord(result[key]);
    if (inner && inner.order_id !== undefined) return inner as AliExpressOrder;
  }
  return null;
}

/**
 * One page of seller orders created in [createStart, createEnd].
 * Dates are sent as "yyyy-MM-dd HH:mm:ss" (US Pacific, matching the
 * order timestamps the API returns). NOTE: the exact request-param
 * names of the seller order list have not been live-verified (no
 * approved app exists yet — see the approval gate in the header);
 * they follow the documented seller order-list shape, and a refusal
 * surfaces as a typed AliExpressApiError, never fake success.
 */
export async function listAliExpressSellerOrders(
  accessToken: string,
  opts: {
    page: number;
    pageSize: number;
    createStart: string;
    createEnd: string;
    orderStatus?: string;
  },
  callOpts: AliExpressCallOptions = {}
): Promise<{ orders: AliExpressOrder[]; total?: number }> {
  const payload = await aliexpressCall(
    ALIEXPRESS_ORDER_LIST_METHOD,
    accessToken,
    {
      current_page: opts.page,
      page_size: opts.pageSize,
      create_date_start: opts.createStart,
      create_date_end: opts.createEnd,
      order_status: opts.orderStatus,
    },
    callOpts
  );
  return extractAliExpressOrders(payload);
}

/** One seller order's detail (amounts, sub-orders, tracking). */
export async function getAliExpressSellerOrder(
  accessToken: string,
  orderId: string,
  callOpts: AliExpressCallOptions = {}
): Promise<AliExpressOrder | null> {
  const payload = await aliexpressCall(
    ALIEXPRESS_ORDER_GET_METHOD,
    accessToken,
    { order_id: orderId },
    callOpts
  );
  return extractAliExpressOrder(payload);
}
