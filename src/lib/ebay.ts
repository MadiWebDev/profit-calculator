/**
 * eBay Sell API client + OAuth helpers (Phase 1 store connector).
 *
 * Auth model (differs from every other platform here): eBay OAuth2
 * authorization-code grant where `redirect_uri` is NOT a URL but the
 * RuName registered in the eBay developer portal (EBAY_RUNAME); the
 * RuName's "Auth Accepted URL" points at /api/stores/ebay/callback.
 * Access tokens live ~2h; refresh tokens ~18 months and the refresh
 * response usually does NOT rotate the refresh token (persist it only
 * when eBay returns a new one).
 *
 * No mock/fallback data anywhere: missing env vars are reported
 * honestly by the auth route, API failures throw EbayApiError.
 */
import { createHash } from "crypto";
import { connectDB } from "@/lib/db";
import StoreModel, { type IStore } from "@/models/Store";
import { encrypt, safeDecrypt } from "@/lib/encryption";
import { missingEnvVars, STORE_PLATFORMS } from "@/lib/store-platforms";
import type { OrderStatus } from "@/lib/sync/types";

/**
 * Scopes requested at connect:
 *  - base scope: identity (GET apiz.ebay.com/commerce/identity/v1/user/)
 *  - sell.fulfillment.readonly: orders
 *  - sell.finances: marketplace fees / refunds (managed payments).
 *    Finances is opt-in on eBay's side for some accounts; sync degrades
 *    honestly (orders still sync, fees preserved) on a 403 — see
 *    src/lib/sync/ebay.ts.
 */
export const EBAY_SCOPES = [
  "https://api.ebay.com/oauth/api_scope",
  "https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly",
  "https://api.ebay.com/oauth/api_scope/sell.finances",
] as const;

export const EBAY_AUTH_URL = "https://auth.ebay.com/oauth2/authorize";
export const EBAY_TOKEN_URL = "https://api.ebay.com/identity/v1/oauth2/token";
export const EBAY_IDENTITY_URL = "https://apiz.ebay.com/commerce/identity/v1/user/";
export const EBAY_ORDERS_URL = "https://api.ebay.com/sell/fulfillment/v1/order";
export const EBAY_TRANSACTIONS_URL =
  "https://api.ebay.com/sell/finances/v1/transaction";

/** Marketplace -> settlement currency, for the registry's marketplaces. */
export const EBAY_MARKETPLACE_CURRENCIES: Record<string, string> = {
  EBAY_US: "USD",
  EBAY_GB: "GBP",
  EBAY_DE: "EUR",
  EBAY_AU: "AUD",
  EBAY_CA: "CAD",
  EBAY_FR: "EUR",
  EBAY_IT: "EUR",
  EBAY_ES: "EUR",
};

export const DEFAULT_EBAY_MARKETPLACE = "EBAY_US";

export function isValidEbayMarketplace(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (STORE_PLATFORMS.ebay.marketplaces ?? []).some((m) => m.id === value)
  );
}

export function ebayMarketplaceCurrency(marketplaceId: string): string {
  return EBAY_MARKETPLACE_CURRENCIES[marketplaceId] ?? "USD";
}

/** Missing EBAY_* app env vars (incl. RuName). Server-only. */
export function missingEbayEnvVars(
  env: Record<string, string | undefined> = process.env
): string[] {
  return missingEnvVars("ebay", env);
}

export class EbayApiError extends Error {
  status: number;
  /** eBay errorId from the errors[] body, when present. */
  ebayErrorId?: number;
  constructor(status: number, message: string, ebayErrorId?: number) {
    super(message);
    this.name = "EbayApiError";
    this.status = status;
    this.ebayErrorId = ebayErrorId;
  }
}

// ─── OAuth ──────────────────────────────────────────────────────────────────

/**
 * Build the eBay consent URL. `redirect_uri` is the RuName value, not a
 * URL — eBay resolves it to the Auth Accepted URL registered for that
 * RuName in the developer portal.
 */
export function buildEbayAuthUrl(opts: {
  clientId: string;
  runame: string;
  state: string;
  scopes?: readonly string[];
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.runame,
    response_type: "code",
    scope: (opts.scopes ?? EBAY_SCOPES).join(" "),
    state: opts.state,
  });
  return `${EBAY_AUTH_URL}?${params.toString()}`;
}

export interface EbayTokens {
  accessToken: string;
  /** Present on code exchange; usually absent on refresh (no rotation). */
  refreshToken?: string;
  /** Access-token lifetime in seconds (~7200). */
  expiresIn?: number;
  /** Refresh-token lifetime in seconds (~18 months), when returned. */
  refreshTokenExpiresIn?: number;
}

function ebayCredentials(): { clientId: string; clientSecret: string; runame: string } {
  const missing = missingEbayEnvVars();
  if (missing.length > 0) {
    throw new EbayApiError(
      503,
      `eBay integration is not configured (missing ${missing.join(", ")})`
    );
  }
  return {
    clientId: process.env.EBAY_CLIENT_ID!,
    clientSecret: process.env.EBAY_CLIENT_SECRET!,
    runame: process.env.EBAY_RUNAME!,
  };
}

async function ebayTokenRequest(body: URLSearchParams): Promise<EbayTokens> {
  const { clientId, clientSecret } = ebayCredentials();
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch(EBAY_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new EbayApiError(
      res.status,
      `eBay token request failed (HTTP ${res.status}): ${
        data.error_description ?? data.error ?? "no access_token in response"
      }`
    );
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
    refreshTokenExpiresIn: data.refresh_token_expires_in,
  };
}

/** Exchange an authorization code. redirect_uri must be the RuName again. */
export async function exchangeEbayCode(code: string): Promise<EbayTokens> {
  const { runame } = ebayCredentials();
  return ebayTokenRequest(
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: runame,
    })
  );
}

/** Refresh an access token. eBay requires the scope list on refresh. */
export async function refreshEbayAccessToken(
  refreshToken: string
): Promise<EbayTokens> {
  return ebayTokenRequest(
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      scope: EBAY_SCOPES.join(" "),
    })
  );
}

/**
 * Return a valid access token for a connected eBay store, refreshing
 * (and persisting) when expired or <60s from expiry. Modelled on
 * getValidPinterestToken / getValidGoogleToken. eBay refresh responses
 * may not rotate the refresh token — the stored one is kept unless a
 * new one is returned.
 */
export async function getValidEbayToken(store: IStore): Promise<string> {
  const now = Date.now();
  const expiresAt = store.tokenExpiresAt?.getTime() ?? Infinity;
  const accessToken = safeDecrypt(store.accessToken);
  if (expiresAt - now >= 60_000 && accessToken) return accessToken;

  const refreshToken = safeDecrypt(store.refreshToken);
  if (!refreshToken) {
    throw new EbayApiError(
      401,
      "eBay access token expired and no refresh token is available. " +
        "The user must reconnect their eBay store."
    );
  }

  const refreshed = await refreshEbayAccessToken(refreshToken);
  await connectDB();
  await StoreModel.findByIdAndUpdate(store._id, {
    accessToken: encrypt(refreshed.accessToken),
    ...(refreshed.refreshToken
      ? { refreshToken: encrypt(refreshed.refreshToken) }
      : {}),
    ...(refreshed.expiresIn
      ? { tokenExpiresAt: new Date(now + refreshed.expiresIn * 1000) }
      : {}),
  });
  return refreshed.accessToken;
}

// ─── API fetch with backoff ─────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface EbayFetchOptions {
  maxAttempts?: number;
  /** Injectable for tests; defaults to real sleep. */
  sleepFn?: (ms: number) => Promise<unknown>;
}

/**
 * Authenticated eBay API fetch: Bearer token + X-EBAY-C-MARKETPLACE-ID,
 * retries 429/5xx with exponential backoff (honouring Retry-After),
 * throws a typed EbayApiError (status + eBay errorId/message) otherwise.
 */
export async function ebayFetch(
  url: string,
  accessToken: string,
  marketplaceId: string,
  init: RequestInit = {},
  opts: EbayFetchOptions = {}
): Promise<Response> {
  const maxAttempts = opts.maxAttempts ?? 5;
  const sleepFn = opts.sleepFn ?? sleep;
  let lastError: EbayApiError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "X-EBAY-C-MARKETPLACE-ID": marketplaceId,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {
      lastError = new EbayApiError(
        0,
        `eBay request failed (network): ${e instanceof Error ? e.message : "unknown"}`
      );
      if (attempt < maxAttempts - 1) await sleepFn(Math.min(1000 * 2 ** attempt, 30_000));
      continue;
    }

    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number.parseFloat(res.headers.get("retry-after") ?? "");
      const wait =
        res.status === 429 && Number.isFinite(retryAfter) && retryAfter >= 0
          ? Math.min(retryAfter * 1000, 60_000)
          : Math.min(1000 * 2 ** attempt, 30_000);
      await res.arrayBuffer().catch(() => undefined);
      lastError = new EbayApiError(res.status, `eBay API error ${res.status}`);
      if (attempt < maxAttempts - 1) await sleepFn(wait);
      continue;
    }

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        errors?: { errorId?: number; message?: string; longMessage?: string }[];
      } | null;
      const first = body?.errors?.[0];
      throw new EbayApiError(
        res.status,
        `eBay API error ${res.status}: ${
          first?.longMessage ?? first?.message ?? "request failed"
        }`,
        first?.errorId
      );
    }
    return res;
  }
  throw lastError ?? new EbayApiError(0, "eBay request failed");
}

// ─── Identity ───────────────────────────────────────────────────────────────

export interface EbayIdentity {
  userId: string;
  username: string;
}

export async function fetchEbayIdentity(
  accessToken: string,
  marketplaceId: string = DEFAULT_EBAY_MARKETPLACE
): Promise<EbayIdentity> {
  const res = await ebayFetch(EBAY_IDENTITY_URL, accessToken, marketplaceId);
  const data = (await res.json()) as { userId?: string; username?: string };
  if (!data.userId) {
    throw new EbayApiError(502, "eBay identity response had no userId");
  }
  return { userId: data.userId, username: data.username ?? data.userId };
}

// ─── Orders (Fulfillment API) ───────────────────────────────────────────────

export interface EbayAmount {
  value?: string;
  currency?: string;
}

export interface EbayLineItem {
  lineItemId?: string;
  legacyItemId?: string;
  sku?: string;
  title?: string;
  quantity?: number;
  lineItemCost?: EbayAmount;
}

export interface EbayOrder {
  orderId: string;
  creationDate?: string;
  orderFulfillmentStatus?: string; // NOT_STARTED | IN_PROGRESS | FULFILLED
  orderPaymentStatus?: string; // PAID | PENDING | FAILED | FULLY_REFUNDED | PARTIALLY_REFUNDED
  cancelStatus?: { cancelState?: string; cancelledDate?: string };
  pricingSummary?: {
    priceSubtotal?: EbayAmount;
    priceDiscount?: EbayAmount;
    deliveryCost?: EbayAmount;
    tax?: EbayAmount;
    total?: EbayAmount;
  };
  paymentSummary?: {
    refunds?: { refundAmount?: EbayAmount; refundStatus?: string }[];
  };
  lineItems?: EbayLineItem[];
  buyer?: { username?: string };
  fulfillmentStartInstructions?: {
    shippingStep?: {
      shipTo?: {
        fullName?: string;
        email?: string;
        primaryPhone?: { phoneNumber?: string };
        contactAddress?: {
          city?: string;
          postalCode?: string;
          countryCode?: string;
        };
      };
    };
  }[];
}

export const amountValue = (a: EbayAmount | undefined): number => {
  const n = Number.parseFloat(a?.value ?? "0");
  return Number.isFinite(n) ? n : 0;
};

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Canonical status derivation. Paid orders that are being/have been
 * fulfilled count as fulfilled; paid-but-not-started and unpaid orders
 * are pending; a completed cancellation wins over everything; a full
 * refund (payment status or refunds covering the total) is refunded.
 */
export function mapEbayOrderStatus(order: EbayOrder): OrderStatus {
  const cancelState = order.cancelStatus?.cancelState;
  if (cancelState === "CANCELED" || cancelState === "CANCELLED") {
    return "cancelled";
  }
  const total = amountValue(order.pricingSummary?.total);
  const refunded = sumEbayRefunds(order);
  if (
    order.orderPaymentStatus === "FULLY_REFUNDED" ||
    (total > 0 && refunded >= total)
  ) {
    return "refunded";
  }
  const paid =
    order.orderPaymentStatus === "PAID" ||
    order.orderPaymentStatus === "PARTIALLY_REFUNDED";
  if (!paid) return "pending";
  return order.orderFulfillmentStatus === "IN_PROGRESS" ||
    order.orderFulfillmentStatus === "FULFILLED"
    ? "fulfilled"
    : "pending";
}

/** Gross refunds from paymentSummary (successful refunds only). */
export function sumEbayRefunds(order: EbayOrder): number {
  return round2(
    (order.paymentSummary?.refunds ?? []).reduce((sum, r) => {
      const status = r.refundStatus;
      if (status && status !== "SUCCEEDED" && status !== "COMPLETED") return sum;
      return sum + amountValue(r.refundAmount);
    }, 0)
  );
}

export interface EbayMappedOrder {
  externalId: string;
  orderDate: Date;
  currency: string;
  status: OrderStatus;
  grossRevenue: number;
  discounts: number;
  shippingRevenue: number;
  taxes: number;
  refundAmount: number;
  totalCogs: number;
  lineItems: {
    productId?: string;
    sku?: string;
    name: string;
    quantity: number;
    price: number;
    cogs: number;
    totalRevenue: number;
    totalCogs: number;
  }[];
  customerId?: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  shippingCity?: string;
  shippingPostalCode?: string;
  shippingCountry?: string;
  fulfillmentStatus?: string;
  paymentMethod?: string;
}

/**
 * Map an eBay order onto the money contract (profit-engine.ts):
 * grossRevenue = pricingSummary.total − tax (tax-exclusive, shipping
 * charged included, already net of discounts); deliveryCost and
 * priceDiscount are memos; tax is pass-through; fees are NOT here —
 * they arrive via the Finances API partial merge. COGS comes from the
 * merchant's SKU costs, else an honest 0 (0-preserves in the upsert).
 */
export function mapEbayOrder(
  order: EbayOrder,
  cogsBySku: Map<string, number> = new Map(),
  fallbackCurrency = "USD"
): EbayMappedOrder {
  const pricing = order.pricingSummary ?? {};
  const taxes = amountValue(pricing.tax);
  const shippingRevenue = amountValue(pricing.deliveryCost);
  const discounts = amountValue(pricing.priceDiscount);
  const total =
    pricing.total !== undefined
      ? amountValue(pricing.total)
      : amountValue(pricing.priceSubtotal) - discounts + shippingRevenue + taxes;
  const currency =
    pricing.total?.currency ?? pricing.priceSubtotal?.currency ?? fallbackCurrency;

  const lineItems = (order.lineItems ?? []).map((li) => {
    const quantity = li.quantity ?? 1;
    const lineTotal = amountValue(li.lineItemCost);
    const cogs = li.sku ? (cogsBySku.get(li.sku) ?? 0) : 0;
    return {
      productId: li.legacyItemId ?? undefined,
      sku: li.sku ?? undefined,
      name: li.title ?? "eBay item",
      quantity,
      price: quantity > 0 ? round2(lineTotal / quantity) : lineTotal,
      cogs,
      totalRevenue: round2(lineTotal),
      totalCogs: round2(cogs * quantity),
    };
  });

  const shipTo = order.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo;
  return {
    externalId: order.orderId,
    orderDate: order.creationDate ? new Date(order.creationDate) : new Date(),
    currency,
    status: mapEbayOrderStatus(order),
    grossRevenue: round2(total - taxes),
    discounts: round2(discounts),
    shippingRevenue: round2(shippingRevenue),
    taxes: round2(taxes),
    refundAmount: sumEbayRefunds(order),
    totalCogs: round2(lineItems.reduce((s, li) => s + li.totalCogs, 0)),
    lineItems,
    customerId: order.buyer?.username ?? undefined,
    customerName: shipTo?.fullName ?? undefined,
    customerEmail: shipTo?.email ?? undefined,
    customerPhone: shipTo?.primaryPhone?.phoneNumber ?? undefined,
    shippingCity: shipTo?.contactAddress?.city ?? undefined,
    shippingPostalCode: shipTo?.contactAddress?.postalCode ?? undefined,
    shippingCountry: shipTo?.contactAddress?.countryCode ?? undefined,
    fulfillmentStatus: order.orderFulfillmentStatus ?? undefined,
    paymentMethod: "eBay managed payments",
  };
}

export interface EbayOrdersPage {
  orders: EbayOrder[];
  total: number;
  offset: number;
  limit: number;
}

export async function fetchEbayOrdersPage(
  accessToken: string,
  marketplaceId: string,
  filter: string,
  offset: number,
  limit = 200,
  fetchOpts: EbayFetchOptions = {}
): Promise<EbayOrdersPage> {
  const params = new URLSearchParams({
    filter,
    limit: String(limit),
    offset: String(offset),
  });
  const res = await ebayFetch(
    `${EBAY_ORDERS_URL}?${params.toString()}`,
    accessToken,
    marketplaceId,
    {},
    fetchOpts
  );
  const data = (await res.json()) as {
    orders?: EbayOrder[];
    total?: number;
    offset?: number;
    limit?: number;
  };
  return {
    orders: data.orders ?? [],
    total: data.total ?? (data.orders?.length ?? 0),
    offset: data.offset ?? offset,
    limit: data.limit ?? limit,
  };
}

/** Yield order pages until exhausted or maxPages reached. */
export async function* ebayOrderPages(
  accessToken: string,
  marketplaceId: string,
  filter: string,
  opts: { limit?: number; maxPages?: number; fetchOpts?: EbayFetchOptions } = {}
): AsyncGenerator<EbayOrdersPage> {
  const limit = opts.limit ?? 200;
  const maxPages = opts.maxPages ?? 50;
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchEbayOrdersPage(
      accessToken,
      marketplaceId,
      filter,
      offset,
      limit,
      opts.fetchOpts
    );
    yield result;
    offset += result.orders.length;
    if (result.orders.length < limit || offset >= result.total) return;
  }
}

// ─── Finances API (fees / refunds) ──────────────────────────────────────────

export interface EbayTransaction {
  transactionId?: string;
  transactionType?: string; // SALE | REFUND | CREDIT | NON_SALE_CHARGE | ...
  transactionDate?: string;
  orderId?: string;
  /** Net impact on the seller balance (SALE positive, REFUND negative). */
  amount?: EbayAmount;
  totalFeeBasisAmount?: EbayAmount;
  orderLineItems?: {
    lineItemId?: string;
    marketplaceFees?: { feeType?: string; amount?: EbayAmount }[];
  }[];
}

export interface EbayOrderFees {
  /** Net marketplace fees for the order (sale fees − refund/credit fee returns), ≥ 0. */
  transactionFees: number;
  /**
   * Gross refund reconstructed from REFUND transactions
   * (|net debit| + returned fees), when any refund transaction exists.
   */
  refundAmount?: number;
}

/**
 * Aggregate Finances transactions per order.
 *
 * Fee sign conventions vary by transaction type, so magnitude is used:
 * SALE fees add, REFUND/CREDIT marketplaceFees are fee returns and
 * subtract. Other types (NON_SALE_CHARGE promoted-listing charges,
 * shipping labels, payouts…) are not order transaction fees and are
 * ignored rather than guessed into profit.
 */
export function aggregateEbayFees(
  transactions: EbayTransaction[]
): Map<string, EbayOrderFees> {
  const byOrder = new Map<string, { fees: number; refund?: number }>();
  for (const tx of transactions) {
    if (!tx.orderId) continue;
    const type = tx.transactionType;
    if (type !== "SALE" && type !== "REFUND" && type !== "CREDIT") continue;
    const entry = byOrder.get(tx.orderId) ?? { fees: 0 };
    const feeMagnitude = (tx.orderLineItems ?? []).reduce(
      (sum, li) =>
        sum +
        (li.marketplaceFees ?? []).reduce(
          (s, f) => s + Math.abs(amountValue(f.amount)),
          0
        ),
      0
    );
    if (type === "SALE") {
      entry.fees += feeMagnitude;
    } else {
      entry.fees -= feeMagnitude;
      if (type === "REFUND") {
        // amount is the net debit after the fee return; gross refund to
        // the buyer = |amount| + returned fees.
        entry.refund =
          (entry.refund ?? 0) + Math.abs(amountValue(tx.amount)) + feeMagnitude;
      }
    }
    byOrder.set(tx.orderId, entry);
  }
  const out = new Map<string, EbayOrderFees>();
  for (const [orderId, e] of byOrder) {
    out.set(orderId, {
      transactionFees: round2(Math.max(0, e.fees)),
      ...(e.refund !== undefined ? { refundAmount: round2(e.refund) } : {}),
    });
  }
  return out;
}

export interface EbayTransactionsPage {
  transactions: EbayTransaction[];
  total: number;
  offset: number;
  limit: number;
}

export async function fetchEbayTransactionsPage(
  accessToken: string,
  marketplaceId: string,
  filter: string,
  offset: number,
  limit = 1000,
  fetchOpts: EbayFetchOptions = {}
): Promise<EbayTransactionsPage> {
  const params = new URLSearchParams({
    filter,
    limit: String(limit),
    offset: String(offset),
  });
  const res = await ebayFetch(
    `${EBAY_TRANSACTIONS_URL}?${params.toString()}`,
    accessToken,
    marketplaceId,
    {},
    fetchOpts
  );
  const data = (await res.json()) as {
    transactions?: EbayTransaction[];
    total?: number;
    offset?: number;
    limit?: number;
  };
  return {
    transactions: data.transactions ?? [],
    total: data.total ?? (data.transactions?.length ?? 0),
    offset: data.offset ?? offset,
    limit: data.limit ?? limit,
  };
}

/** Yield transaction pages until exhausted or maxPages reached. */
export async function* ebayTransactionPages(
  accessToken: string,
  marketplaceId: string,
  filter: string,
  opts: { limit?: number; maxPages?: number; fetchOpts?: EbayFetchOptions } = {}
): AsyncGenerator<EbayTransactionsPage> {
  const limit = opts.limit ?? 1000;
  const maxPages = opts.maxPages ?? 20;
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchEbayTransactionsPage(
      accessToken,
      marketplaceId,
      filter,
      offset,
      limit,
      opts.fetchOpts
    );
    yield result;
    offset += result.transactions.length;
    if (result.transactions.length < limit || offset >= result.total) return;
  }
}

// ─── Marketplace account-deletion webhook ───────────────────────────────────

/**
 * eBay challenge verification: SHA256(challengeCode + verificationToken
 * + endpointUrl) as lowercase hex. endpointUrl must be the exact URL
 * registered in the developer portal.
 */
export function ebayDeletionChallengeResponse(
  challengeCode: string,
  verificationToken: string,
  endpointUrl: string
): string {
  return createHash("sha256")
    .update(challengeCode + verificationToken + endpointUrl)
    .digest("hex");
}

