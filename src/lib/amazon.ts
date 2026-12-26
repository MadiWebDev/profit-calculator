/**
 * Amazon Selling Partner API (SP-API) client + Login with Amazon (LWA) OAuth.
 *
 * Auth model (current, post-2023): no AWS SigV4 signing. The seller
 * authorises the app on Seller Central, Amazon redirects back with
 * `spapi_oauth_code` + `selling_partner_id`, and we exchange the code at
 * the LWA token endpoint for a 1-hour access token + a long-lived refresh
 * token. SP-API calls then carry the access token in the
 * `x-amz-access-token` header against the regional endpoint.
 *
 * Rate limits are per-operation usage plans (rate + burst). Every SP-API
 * response carries `x-amzn-RateLimit-Limit` (requests/second allowed for
 * that operation); the client paces subsequent calls to that rate and
 * retries 429/5xx with backoff honouring Retry-After when present.
 *
 * Env (app-level, registered in src/lib/env.ts + the store-platforms
 * registry): AMAZON_SP_API_APP_ID (the SP-API application id used in the
 * Seller Central consent URL), AMAZON_SP_API_CLIENT_ID /
 * AMAZON_SP_API_CLIENT_SECRET (the LWA credentials from the same app).
 * AMAZON_SP_API_APP_VERSION=beta is only for draft/private apps that have
 * not passed Amazon's app review yet (consent URL needs &version=beta).
 *
 * Per-store tokens live encrypted on the Store document
 * (accessToken/refreshToken/tokenExpiresAt) — never in env or metadata.
 */
import { connectDB } from "@/lib/db";
import StoreModel, { type IStore } from "@/models/Store";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { STORE_PLATFORMS } from "@/lib/store-platforms";

export type AmazonRegion = "na" | "eu" | "fe";

/** Regional SP-API endpoints. A seller's data only exists in its region. */
export const AMAZON_SP_API_ENDPOINTS: Record<AmazonRegion, string> = {
  na: "https://sellingpartnerapi-na.amazon.com",
  eu: "https://sellingpartnerapi-eu.amazon.com",
  fe: "https://sellingpartnerapi-fe.amazon.com",
};

/** Seller Central consent hosts per region (where the seller authorises). */
export const AMAZON_SELLER_CENTRAL_HOSTS: Record<AmazonRegion, string> = {
  na: "sellercentral.amazon.com",
  eu: "sellercentral-europe.amazon.com",
  fe: "sellercentral.amazon.co.jp",
};

export const AMAZON_LWA_TOKEN_URL = "https://api.amazon.com/auth/o2/token";

export function isAmazonRegion(value: unknown): value is AmazonRegion {
  return value === "na" || value === "eu" || value === "fe";
}

export interface AmazonMarketplace {
  id: string;
  label: string;
  region: AmazonRegion;
  /** Fallback currency when the Sellers API doesn't report one. */
  currency: string;
}

const MARKETPLACE_CURRENCIES: Record<string, string> = {
  ATVPDKIKX0DER: "USD", // Amazon.com (US)
  A2EUQ1WTGCTBG2: "CAD", // Amazon.ca (CA)
  A1AM78C64UM0Y8: "MXN", // Amazon.com.mx (MX)
  A2Q3Y263D00KWC: "BRL", // Amazon.com.br (BR)
  A1F83G8C2ARO7P: "GBP", // Amazon.co.uk (UK)
  A1PA6795UKMFR9: "EUR", // Amazon.de (DE)
  A13V1IB3VIYZZH: "EUR", // Amazon.fr (FR)
  APJ6JRA9NG5V4: "EUR", // Amazon.it (IT)
  A1RKKUPIHCS9HS: "EUR", // Amazon.es (ES)
  A1805IZSGTT6HS: "EUR", // Amazon.nl (NL)
  A2NODRKZP88ZB9: "SEK", // Amazon.se (SE)
  A1C3SOZRARQ6R3: "PLN", // Amazon.pl (PL)
  A1VC38T7YXB528: "JPY", // Amazon.co.jp (JP)
  A39IBJ37TRP1C6: "AUD", // Amazon.com.au (AU)
  A19VAU5U5O7RUS: "SGD", // Amazon.sg (SG)
};

/** Marketplaces from the foundation registry, with fallback currencies. */
export const AMAZON_MARKETPLACES: AmazonMarketplace[] = (
  STORE_PLATFORMS.amazon.marketplaces ?? []
).map((m) => ({
  id: m.id,
  label: m.label,
  region: m.region as AmazonRegion,
  currency: MARKETPLACE_CURRENCIES[m.id] ?? "USD",
}));

export function findAmazonMarketplace(
  marketplaceId: string | null | undefined
): AmazonMarketplace | null {
  if (!marketplaceId) return null;
  return AMAZON_MARKETPLACES.find((m) => m.id === marketplaceId) ?? null;
}

/** True when the marketplace exists in the registry AND belongs to `region`. */
export function isValidAmazonMarketplace(
  region: unknown,
  marketplaceId: unknown
): marketplaceId is string {
  if (!isAmazonRegion(region) || typeof marketplaceId !== "string") return false;
  const marketplace = findAmazonMarketplace(marketplaceId);
  return marketplace !== null && marketplace.region === region;
}

// ─── Typed error ─────────────────────────────────────────────────────────────

export class AmazonApiError extends Error {
  readonly status: number;
  /** SP-API/LWA error code (e.g. "InvalidInput", "invalid_grant") when sent. */
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "AmazonApiError";
    this.status = status;
    this.code = code;
  }
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500 || this.status === 0;
  }
}

/** Sanitized message safe for Store.syncError / logs — never tokens/bodies. */
export function sanitizeAmazonError(err: unknown): string {
  if (err instanceof AmazonApiError) {
    return err.code
      ? `Amazon API error ${err.status} (${err.code})`
      : `Amazon API error ${err.status}`;
  }
  if (err instanceof Error) return err.message.slice(0, 200);
  return "Amazon sync failed";
}

// ─── Consent URL ─────────────────────────────────────────────────────────────

/**
 * Seller Central authorisation URL. `application_id` is the SP-API app id
 * (AMAZON_SP_API_APP_ID), NOT the LWA client id. Draft apps that have not
 * completed Amazon's review must add `version=beta` or consent fails.
 */
export function buildAmazonConsentUrl(opts: {
  region: AmazonRegion;
  applicationId: string;
  state: string;
  version?: string;
}): string {
  const host = AMAZON_SELLER_CENTRAL_HOSTS[opts.region];
  const params = new URLSearchParams({
    application_id: opts.applicationId,
    state: opts.state,
  });
  if (opts.version) params.set("version", opts.version);
  return `https://${host}/apps/authorize/consent?${params.toString()}`;
}

// ─── LWA token exchange / refresh ────────────────────────────────────────────

export interface AmazonTokens {
  accessToken: string;
  /** Present on code exchange; LWA may or may not rotate it on refresh. */
  refreshToken?: string;
  /** Access-token lifetime in seconds (3600). */
  expiresIn: number;
}

function lwaCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.AMAZON_SP_API_CLIENT_ID;
  const clientSecret = process.env.AMAZON_SP_API_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new AmazonApiError(
      0,
      "AMAZON_SP_API_CLIENT_ID / AMAZON_SP_API_CLIENT_SECRET are not configured",
      "not_configured"
    );
  }
  return { clientId, clientSecret };
}

async function lwaTokenRequest(
  form: Record<string, string>,
  fetchFn: typeof fetch
): Promise<AmazonTokens> {
  const { clientId, clientSecret } = lwaCredentials();
  let res: Response;
  try {
    res = await fetchFn(AMAZON_LWA_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...form,
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
    });
  } catch (e) {
    throw new AmazonApiError(
      0,
      `Amazon token request failed: ${e instanceof Error ? e.message : "network error"}`
    );
  }

  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || body.error || !body.access_token) {
    throw new AmazonApiError(
      res.status,
      `Amazon token request failed (HTTP ${res.status}): ${
        body.error_description ?? body.error ?? "no access_token in response"
      }`.slice(0, 300),
      body.error
    );
  }

  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresIn: body.expires_in ?? 3600,
  };
}

/** Exchange the `spapi_oauth_code` from the consent redirect for tokens. */
export function exchangeAmazonCode(
  code: string,
  redirectUri: string,
  fetchFn: typeof fetch = fetch
): Promise<AmazonTokens> {
  return lwaTokenRequest(
    { grant_type: "authorization_code", code, redirect_uri: redirectUri },
    fetchFn
  );
}

/** Refresh a 1-hour access token. Pure HTTP — unit-testable, no DB. */
export function refreshAmazonAccessToken(
  refreshToken: string,
  fetchFn: typeof fetch = fetch
): Promise<AmazonTokens> {
  return lwaTokenRequest(
    { grant_type: "refresh_token", refresh_token: refreshToken },
    fetchFn
  );
}

/**
 * Valid access token for a connected Amazon store, refreshing + persisting
 * when expired (or <60s from expiry). Modelled on getValidPinterestToken:
 * if LWA rotates the refresh token, the new one is always persisted.
 */
export async function getValidAmazonToken(
  store: Pick<IStore, "_id" | "accessToken" | "refreshToken" | "tokenExpiresAt">
): Promise<string> {
  const now = Date.now();
  const expiresAt = store.tokenExpiresAt?.getTime() ?? 0;
  const accessToken = safeDecrypt(store.accessToken);
  if (accessToken && expiresAt - now >= 60_000) {
    return accessToken;
  }

  const refreshToken = safeDecrypt(store.refreshToken);
  if (!refreshToken) {
    throw new AmazonApiError(
      401,
      "Amazon access token expired and no refresh token is available. " +
        "The seller must reconnect their Amazon store.",
      "no_refresh_token"
    );
  }

  const refreshed = await refreshAmazonAccessToken(refreshToken);

  await connectDB();
  await StoreModel.findByIdAndUpdate(store._id, {
    accessToken: encrypt(refreshed.accessToken),
    // Persist rotation when LWA sends a new refresh token; otherwise the
    // stored one stays valid and must not be blanked.
    ...(refreshed.refreshToken
      ? { refreshToken: encrypt(refreshed.refreshToken) }
      : {}),
    tokenExpiresAt: new Date(now + refreshed.expiresIn * 1000),
  });

  return refreshed.accessToken;
}

// ─── SP-API HTTP client (pacing + retry) ─────────────────────────────────────

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Backoff before retrying an SP-API call. Pure function.
 * - Retry-After (seconds) wins when Amazon sends it.
 * - Otherwise exponential: 1s, 2s, 4s, 8s… capped at 30s. SP-API usage
 *   plans refill slowly (e.g. getOrderItems 0.5 req/s), so short retries
 *   just burn burst tokens.
 */
export function computeAmazonBackoffMs(
  retryAfterHeader: string | null,
  attempt: number
): number {
  if (retryAfterHeader) {
    const secs = Number.parseFloat(retryAfterHeader);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
  }
  return Math.min(1_000 * 2 ** Math.max(0, attempt), 30_000);
}

/** Parse `x-amzn-RateLimit-Limit` ("0.5" = 0.5 req/s) into a min interval. */
export function rateLimitIntervalMs(header: string | null): number {
  if (!header) return 0;
  const perSecond = Number.parseFloat(header);
  if (!Number.isFinite(perSecond) || perSecond <= 0) return 0;
  return Math.ceil(1000 / perSecond);
}

export interface AmazonClientOptions {
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  maxAttempts?: number;
}

/**
 * Default usage plans (rate req/s + burst) for the operations this
 * connector calls, per Amazon's SP-API usage-plan docs. The live
 * `x-amzn-RateLimit-Limit` header overrides the rate once seen; burst is
 * not reported by the API, so the documented defaults stand.
 */
const AMAZON_USAGE_PLANS: Record<string, { ratePerSecond: number; burst: number }> = {
  "/orders/v0/orders": { ratePerSecond: 0.0167, burst: 20 },
  "/orders/v0/orders/{id}/orderItems": { ratePerSecond: 0.5, burst: 30 },
  "/finances/v0/financialEvents": { ratePerSecond: 0.5, burst: 30 },
  "/sellers/v1/marketplaceParticipations": { ratePerSecond: 0.0167, burst: 15 },
};
const DEFAULT_USAGE_PLAN = { ratePerSecond: 0.5, burst: 10 };

/** Operation key for pacing: usage plans are per-operation, not per-client. */
export function amazonOperationKey(path: string): string {
  return path.replace(/\/orders\/[^/]+\/orderItems$/, "/orders/{id}/orderItems");
}

interface TokenBucket {
  tokens: number;
  capacity: number;
  ratePerSecond: number;
  lastRefillAt: number;
}

/**
 * Minimal SP-API GET client for one region + access token.
 * Paces calls with a token bucket per operation (usage-plan aware: burst
 * first, then the sustained rate — getOrders is only ~1 req/min sustained,
 * getOrderItems 0.5 req/s, and mixing them up would stall syncs), retries
 * 429/5xx/network failures with backoff, and throws AmazonApiError with
 * Amazon's error code on hard failures.
 */
export class AmazonClient {
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly maxAttempts: number;
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(
    readonly region: AmazonRegion,
    private readonly accessToken: string,
    options: AmazonClientOptions = {}
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? sleep;
    this.nowFn = options.nowFn ?? Date.now;
    this.maxAttempts = options.maxAttempts ?? 5;
  }

  private bucketFor(path: string): TokenBucket {
    const key = amazonOperationKey(path);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      const plan = AMAZON_USAGE_PLANS[key] ?? DEFAULT_USAGE_PLAN;
      bucket = {
        tokens: plan.burst,
        capacity: plan.burst,
        ratePerSecond: plan.ratePerSecond,
        lastRefillAt: this.nowFn(),
      };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private async pace(path: string): Promise<void> {
    const bucket = this.bucketFor(path);
    const now = this.nowFn();
    const elapsedSeconds = Math.max(0, now - bucket.lastRefillAt) / 1000;
    bucket.tokens = Math.min(
      bucket.capacity,
      bucket.tokens + elapsedSeconds * bucket.ratePerSecond
    );
    bucket.lastRefillAt = now;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return;
    }
    const waitMs = Math.ceil(((1 - bucket.tokens) / bucket.ratePerSecond) * 1000);
    await this.sleepFn(waitMs);
    bucket.tokens = 0;
    bucket.lastRefillAt = this.nowFn();
  }

  async get<T>(
    path: string,
    params: Record<string, string | undefined> = {}
  ): Promise<T> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") query.set(key, value);
    }
    const qs = query.toString();
    const url = `${AMAZON_SP_API_ENDPOINTS[this.region]}${path}${qs ? `?${qs}` : ""}`;

    let lastError: AmazonApiError | null = null;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      await this.pace(path);

      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: "GET",
          headers: {
            "x-amz-access-token": this.accessToken,
            accept: "application/json",
            "user-agent": "GetProfitCalc/1.0 (Language=TypeScript)",
          },
        });
      } catch (e) {
        lastError = new AmazonApiError(
          0,
          `Amazon request failed: ${e instanceof Error ? e.message : "network error"}`
        );
        if (attempt < this.maxAttempts - 1) {
          await this.sleepFn(computeAmazonBackoffMs(null, attempt));
        }
        continue;
      }

      // Live usage-plan rate for this operation overrides the default.
      const headerRate = Number.parseFloat(
        res.headers.get("x-amzn-ratelimit-limit") ?? ""
      );
      if (Number.isFinite(headerRate) && headerRate > 0) {
        this.bucketFor(path).ratePerSecond = headerRate;
      }

      if (res.status === 429 || res.status >= 500) {
        const wait = computeAmazonBackoffMs(res.headers.get("retry-after"), attempt);
        await res.arrayBuffer().catch(() => undefined); // drain body
        lastError = new AmazonApiError(res.status, `Amazon request failed with ${res.status}`);
        if (attempt < this.maxAttempts - 1) await this.sleepFn(wait);
        continue;
      }

      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          errors?: { code?: string; message?: string }[];
        } | null;
        const first = body?.errors?.[0];
        throw new AmazonApiError(
          res.status,
          `Amazon API error ${res.status}${first?.message ? `: ${first.message}` : ""}`.slice(0, 300),
          first?.code
        );
      }

      return (await res.json()) as T;
    }

    throw lastError ?? new AmazonApiError(0, "Amazon request failed after retries");
  }
}

/**
 * Drain a NextToken-paginated SP-API list operation. `fetchPage` receives
 * the token for the next page (undefined first) and returns items + the
 * following token. Stops at maxPages and reports `truncated` so callers
 * never advance a sync watermark past data they did not fetch.
 */
export async function fetchAllPages<T>(
  fetchPage: (nextToken: string | undefined) => Promise<{ items: T[]; nextToken?: string }>,
  maxPages: number,
  onPage?: (page: number, items: T[]) => Promise<void>
): Promise<{ items: T[]; pages: number; truncated: boolean }> {
  const items: T[] = [];
  let nextToken: string | undefined;
  let pages = 0;
  while (pages < maxPages) {
    const page = await fetchPage(nextToken);
    pages++;
    items.push(...page.items);
    if (onPage) await onPage(pages, page.items);
    nextToken = page.nextToken || undefined;
    if (!nextToken) return { items, pages, truncated: false };
  }
  return { items, pages, truncated: nextToken !== undefined };
}

// ─── SP-API payload shapes (partial, only what the connector reads) ─────────

export interface AmazonMoney {
  CurrencyCode?: string;
  Amount?: string;
}

export interface AmazonOrder {
  AmazonOrderId: string;
  PurchaseDate?: string;
  LastUpdateDate?: string;
  OrderStatus?: string;
  FulfillmentChannel?: string; // "AFN" (FBA) | "MFN" (seller-fulfilled)
  SalesChannel?: string;
  MarketplaceId?: string;
  /** Absent while the order is Pending. Includes tax. */
  OrderTotal?: AmazonMoney;
  NumberOfItemsShipped?: number;
  NumberOfItemsUnshipped?: number;
}

export interface AmazonOrderItem {
  OrderItemId?: string;
  ASIN?: string;
  SellerSKU?: string;
  Title?: string;
  QuantityOrdered?: number;
  QuantityShipped?: number;
  /** Line total for the quantity ordered (not per-unit), tax-exclusive. */
  ItemPrice?: AmazonMoney;
  ShippingPrice?: AmazonMoney;
  ItemTax?: AmazonMoney;
  ShippingTax?: AmazonMoney;
  PromotionDiscount?: AmazonMoney;
  ShippingDiscount?: AmazonMoney;
}

export interface AmazonMarketplaceParticipation {
  marketplace?: {
    id?: string;
    name?: string;
    countryCode?: string;
    defaultCurrencyCode?: string;
    defaultLanguageCode?: string;
    domainName?: string;
  };
  storeName?: string;
  participation?: {
    isParticipating?: boolean;
    hasSuspendedListings?: boolean;
  };
}

export interface AmazonChargeComponent {
  ChargeType?: string;
  ChargeAmount?: AmazonMoney;
}

export interface AmazonFeeComponent {
  FeeType?: string;
  FeeAmount?: AmazonMoney;
}

export interface AmazonPromotionComponent {
  PromotionType?: string;
  PromotionAmount?: AmazonMoney;
}

export interface AmazonShipmentItem {
  OrderItemId?: string;
  SellerSKU?: string;
  QuantityShipped?: number;
  ItemChargeList?: AmazonChargeComponent[];
  ItemChargeAdjustmentList?: AmazonChargeComponent[];
  ItemFeeList?: AmazonFeeComponent[];
  ItemFeeAdjustmentList?: AmazonFeeComponent[];
  PromotionList?: AmazonPromotionComponent[];
  PromotionAdjustmentList?: AmazonPromotionComponent[];
}

export interface AmazonFinancialEvent {
  AmazonOrderId?: string;
  PostedDate?: string;
  MarketplaceName?: string;
  ShipmentItemList?: AmazonShipmentItem[];
  ShipmentItemAdjustmentList?: AmazonShipmentItem[];
  ShipmentFeeList?: AmazonFeeComponent[];
  ShipmentFeeAdjustmentList?: AmazonFeeComponent[];
}

export interface AmazonFinancialEvents {
  ShipmentEventList?: AmazonFinancialEvent[];
  RefundEventList?: AmazonFinancialEvent[];
  [key: string]: unknown;
}

// ─── SP-API operations ───────────────────────────────────────────────────────

export interface AmazonOrdersPage {
  payload?: { Orders?: AmazonOrder[]; NextToken?: string; LastUpdatedBefore?: string };
}

export function listAmazonOrdersPage(
  client: AmazonClient,
  params: {
    marketplaceId: string;
    createdAfter?: string;
    lastUpdatedAfter?: string;
    nextToken?: string;
  }
): Promise<AmazonOrdersPage> {
  // NextToken requests must repeat the original filters minus the dates:
  // Amazon rejects NextToken combined with CreatedAfter/LastUpdatedAfter.
  return client.get<AmazonOrdersPage>("/orders/v0/orders", {
    MarketplaceIds: params.marketplaceId,
    MaxResultsPerPage: "100",
    ...(params.nextToken
      ? { NextToken: params.nextToken }
      : {
          CreatedAfter: params.createdAfter,
          LastUpdatedAfter: params.lastUpdatedAfter,
        }),
  });
}

export interface AmazonOrderItemsPage {
  payload?: { OrderItems?: AmazonOrderItem[]; NextToken?: string; AmazonOrderId?: string };
}

export function listAmazonOrderItemsPage(
  client: AmazonClient,
  amazonOrderId: string,
  nextToken?: string
): Promise<AmazonOrderItemsPage> {
  return client.get<AmazonOrderItemsPage>(
    `/orders/v0/orders/${encodeURIComponent(amazonOrderId)}/orderItems`,
    { NextToken: nextToken }
  );
}

export interface AmazonFinancialEventsPage {
  payload?: { FinancialEvents?: AmazonFinancialEvents; NextToken?: string };
}

export function listAmazonFinancialEventsPage(
  client: AmazonClient,
  params: { postedAfter: string; postedBefore?: string; nextToken?: string }
): Promise<AmazonFinancialEventsPage> {
  return client.get<AmazonFinancialEventsPage>("/finances/v0/financialEvents", {
    MaxResultsPerPage: "100",
    ...(params.nextToken
      ? { NextToken: params.nextToken }
      : { PostedAfter: params.postedAfter, PostedBefore: params.postedBefore }),
  });
}

export interface AmazonParticipationsResponse {
  payload?: AmazonMarketplaceParticipation[];
}

/** Marketplaces the seller participates in — validates connect + currency. */
export function getAmazonMarketplaceParticipations(
  client: AmazonClient
): Promise<AmazonParticipationsResponse> {
  return client.get<AmazonParticipationsResponse>(
    "/sellers/v1/marketplaceParticipations"
  );
}
