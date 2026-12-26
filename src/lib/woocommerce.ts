/**
 * WooCommerce REST API client (wc/v3) — server-side only.
 *
 * Auth model: per-store consumer key/secret (ck_…/cs_…) created by the
 * merchant in WooCommerce → Settings → Advanced → REST API, sent as HTTP
 * Basic auth over HTTPS. There are no app-level env vars (registry:
 * src/lib/store-platforms.ts, authType "api_keys", always configured).
 *
 * Credential storage mapping (foundation contract): the consumer key is
 * stored encrypted in Store.accessToken and the consumer secret encrypted
 * in Store.refreshToken (src/lib/encryption.ts). Neither is an OAuth
 * token — the fields are reused so every platform shares one encrypted
 * credential pair. Never store either in Store.metadata.
 *
 * SSRF: the store URL is merchant-supplied, so every request target is
 * validated before fetching — HTTPS only (http:// is rejected outright,
 * including localhost: Basic-auth credentials must never travel in
 * cleartext), no credentials in the URL, host must not be
 * private/loopback/link-local/metadata (literal check here, DNS check via
 * src/lib/ssrf.ts validateOutboundUrl, all resolved addresses must be
 * public), and redirects are followed manually (max 3) with each hop
 * re-validated so a store cannot 302 us into a private host.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { isIP } from "net";
import { isPublicIp, validateOutboundUrl } from "@/lib/ssrf";
import { logger, toLogError } from "@/lib/logger";

export interface WooCredentials {
  /** Normalised store base URL, e.g. "https://shop.example.com" or "https://example.com/shop" (no trailing slash). */
  baseUrl: string;
  consumerKey: string;
  consumerSecret: string;
}

export class WooApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "WooApiError";
    this.status = status;
    this.code = code;
  }
}

// ─── Store URL validation (SSRF guard) ──────────────────────────────────────

export interface NormalizedStoreUrl {
  /** Origin + optional subdirectory path, no trailing slash. */
  baseUrl: string;
  /** Hostname (with port when non-default) — Store.domain. */
  host: string;
  /** Host + path — Store.externalShopId (plain host for root installs). */
  externalShopId: string;
}

const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".localhost", ".home", ".lan", ".corp"];

/**
 * Synchronous host check: rejects loopback/private/link-local/metadata IP
 * literals and obviously-internal hostnames. DNS resolution is checked
 * separately (assertPublicStoreHost) immediately before fetching.
 * Returns an honest, user-facing reason or null when the host passes.
 */
export function blockedHostReason(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return "Store URL is missing a host name.";
  if (host === "localhost" || host.endsWith(".localhost")) {
    return "Localhost store URLs are not supported — your store must be reachable over public HTTPS.";
  }
  if (isIP(host)) {
    return isPublicIp(host)
      ? null
      : "That IP address is private or reserved — enter your store's public HTTPS address.";
  }
  if (!host.includes(".")) {
    return "Enter your store's full public address, e.g. https://yourstore.com.";
  }
  if (BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return "That looks like an internal network address — enter your store's public HTTPS address.";
  }
  return null;
}

/**
 * Normalise + validate a merchant-entered store URL. Accepts a bare host
 * ("yourstore.com" → https://yourstore.com) and subdirectory installs
 * ("https://example.com/shop"). Rejects http:// outright with an honest
 * message — WooCommerce keys are sent as Basic auth, so HTTPS is not
 * optional (this also means no localhost exception).
 */
export function normalizeWooStoreUrl(
  raw: string
): { ok: true; value: NormalizedStoreUrl } | { ok: false; error: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { ok: false, error: "Enter your store URL, e.g. https://yourstore.com." };

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, error: "That doesn't look like a valid store URL — e.g. https://yourstore.com." };
  }

  if (url.protocol === "http:") {
    return {
      ok: false,
      error:
        "Your store must use HTTPS. WooCommerce API keys are sent with every request, so we only connect over an encrypted connection — enable SSL on your store and try the https:// address.",
    };
  }
  if (url.protocol !== "https:") {
    return { ok: false, error: "Store URL must start with https://." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Remove the username/password from the store URL — use WooCommerce REST API keys instead." };
  }
  const blocked = blockedHostReason(url.hostname);
  if (blocked) return { ok: false, error: blocked };

  const path = url.pathname.replace(/\/+$/, "");
  // Merchants often paste the wp-admin / wp-json URL — strip to the site root.
  const cleanPath = path.replace(/\/(wp-admin|wp-json)(\/.*)?$/i, "");
  const baseUrl = `${url.origin}${cleanPath}`;
  return {
    ok: true,
    value: {
      baseUrl,
      host: url.host.toLowerCase(),
      externalShopId: `${url.host.toLowerCase()}${cleanPath}`,
    },
  };
}

// DNS validation cache: host → expiry. Only successes are cached, briefly,
// so a sync's many page fetches don't re-resolve every time while DNS
// rebinding still gets re-checked regularly.
const dnsOkCache = new Map<string, number>();
const DNS_CACHE_MS = 5 * 60 * 1000;

/**
 * Async SSRF check: the host must resolve (all addresses) to public IPs.
 * Throws WooApiError(400) with an honest message when blocked/unresolvable.
 */
export async function assertPublicStoreHost(
  baseUrl: string,
  resolver?: (host: string) => Promise<string[]>
): Promise<void> {
  const host = new URL(baseUrl).hostname;
  if (!resolver && (dnsOkCache.get(host) ?? 0) > Date.now()) return;
  const check = resolver
    ? await validateOutboundUrl(baseUrl, resolver)
    : await validateOutboundUrl(baseUrl);
  if (!check.ok) {
    throw new WooApiError(
      400,
      check.reason === "DNS resolution failed"
        ? "We couldn't resolve that store address — check the URL and that the site is online."
        : "That store address points to a private or reserved network, so we can't connect to it."
    );
  }
  if (!resolver) dnsOkCache.set(host, Date.now() + DNS_CACHE_MS);
}

// ─── HTTP client ─────────────────────────────────────────────────────────────

export function wooBasicAuthHeader(consumerKey: string, consumerSecret: string): string {
  return `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`, "utf8").toString("base64")}`;
}

export interface WooFetchOptions {
  /** Test seams — production callers omit these. */
  fetchFn?: typeof fetch;
  resolver?: (host: string) => Promise<string[]>;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

export interface WooResponse<T> {
  data: T;
  headers: Headers;
  status: number;
}

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function backoffMs(status: number, retryAfter: string | null, attempt: number): number {
  if (status === 429 && retryAfter) {
    const secs = Number.parseFloat(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
  }
  return Math.min(1_000 * 2 ** Math.max(0, attempt), 30_000);
}

/** Parse WooCommerce's X-WP-TotalPages pagination header (null when absent). */
export function parseTotalPages(headers: Headers): number | null {
  const raw = headers.get("x-wp-totalpages");
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Fetch a wc/v3 path (e.g. "/orders?per_page=100&page=1") with Basic auth.
 * Retries 429/5xx and network failures with backoff; follows redirects
 * manually, re-validating each hop (HTTPS + public host) so a redirect
 * can never bounce us to a private address. Throws WooApiError — messages
 * never contain the consumer key/secret or the Authorization header.
 */
export async function wooFetch<T>(
  creds: WooCredentials,
  path: string,
  init: RequestInit = {},
  opts: WooFetchOptions = {}
): Promise<WooResponse<T>> {
  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? sleepDefault;
  const maxAttempts = opts.maxAttempts ?? 4;

  const normalized = normalizeWooStoreUrl(creds.baseUrl);
  if (!normalized.ok) throw new WooApiError(400, normalized.error);
  const baseUrl = normalized.value.baseUrl;
  await assertPublicStoreHost(baseUrl, opts.resolver);

  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let url = `${baseUrl}/wp-json/wc/v3${path}`;
    let res: Response | null = null;
    try {
      for (let hop = 0; hop <= 3; hop++) {
        res = await fetchFn(url, {
          ...init,
          redirect: "manual",
          signal: init.signal ?? AbortSignal.timeout(30_000),
          headers: {
            Authorization: wooBasicAuthHeader(creds.consumerKey, creds.consumerSecret),
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": "GetProfitCalc/1.0 (+https://getprofitcalc.com)",
            ...(init.headers ?? {}),
          },
        });
        if (res.status < 300 || res.status >= 400) break;
        const location = res.headers.get("location");
        await res.arrayBuffer().catch(() => undefined);
        if (!location || hop === 3) {
          throw new WooApiError(res.status, "Your store redirected the API request too many times.");
        }
        const next = new URL(location, url);
        // No redirects to private hosts (or off HTTPS) — re-validate fully.
        const hopCheck = normalizeWooStoreUrl(next.toString());
        if (!hopCheck.ok) {
          throw new WooApiError(400, "Your store redirected the API request to an address we can't follow.");
        }
        await assertPublicStoreHost(next.origin, opts.resolver);
        url = next.toString();
        // A 303 (or 301/302 on POST) becomes a GET without a body.
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && init.method && init.method !== "GET")) {
          init = { ...init, method: "GET", body: undefined };
        }
      }
    } catch (e) {
      if (e instanceof WooApiError) throw e;
      lastError = e;
      if (attempt < maxAttempts - 1) await sleep(backoffMs(0, null, attempt));
      continue;
    }

    if (!res) continue;
    if (res.status === 429 || res.status >= 500) {
      const wait = backoffMs(res.status, res.headers.get("retry-after"), attempt);
      await res.arrayBuffer().catch(() => undefined);
      lastError = new WooApiError(res.status, `WooCommerce request failed with ${res.status}`);
      if (attempt < maxAttempts - 1) await sleep(wait);
      continue;
    }
    if (!res.ok) {
      let code: string | undefined;
      let message = `WooCommerce API error ${res.status}`;
      try {
        const body = (await res.json()) as { code?: string; message?: string };
        if (body.code) code = body.code;
        if (body.message) message = body.message.replace(/<[^>]*>/g, "").slice(0, 300);
      } catch {
        /* non-JSON error body (WAF HTML etc.) — keep the generic message */
      }
      throw new WooApiError(res.status, message, code);
    }
    const data = (await res.json().catch(() => null)) as T;
    return { data, headers: res.headers, status: res.status };
  }

  if (lastError instanceof WooApiError) throw lastError;
  throw new WooApiError(
    0,
    "We couldn't reach your store — check it's online and the URL is correct."
  );
}

// ─── Credential validation / store info ─────────────────────────────────────

export interface WooStoreInfo {
  name?: string;
  currency?: string;
  timezone?: string;
}

interface WooSystemStatus {
  environment?: { site_url?: string; home_url?: string };
  settings?: { currency?: string; timezone?: string };
}

/**
 * Validate consumer key/secret against the store and read store facts.
 * Prefers GET /system_status (currency/timezone); some hosts/users can't
 * read it (403 — key belongs to a non-admin, or a security plugin blocks
 * it), so fall back to GET /orders?per_page=1, which any Read key can do.
 * A 401 from either is genuinely bad keys (or the host stripping the
 * Authorization header — the connect route's message covers both).
 */
export async function validateWooCredentials(
  creds: WooCredentials,
  opts: WooFetchOptions = {}
): Promise<WooStoreInfo> {
  try {
    const { data } = await wooFetch<WooSystemStatus>(creds, "/system_status", {}, opts);
    const currency = data?.settings?.currency?.toUpperCase().trim();
    const timezone = data?.settings?.timezone?.trim();
    return {
      currency: currency || undefined,
      timezone: timezone || undefined,
    };
  } catch (e) {
    if (!(e instanceof WooApiError)) throw e;
    if (e.status === 401) throw e; // bad keys / stripped auth header
    // 403/404/405: system_status unavailable — prove the keys on /orders.
    const { data } = await wooFetch<Array<{ currency?: string }>>(
      creds,
      "/orders?per_page=1",
      {},
      opts
    );
    const currency = data?.[0]?.currency?.toUpperCase().trim();
    return { currency: currency || undefined };
  }
}

// ─── Webhooks ────────────────────────────────────────────────────────────────

/**
 * Per-store webhook secret, derived — never stored. Foundation rule: no
 * secrets in Store.metadata, and there is no spare encrypted column, so
 * the secret is HMAC-SHA256(ENCRYPTION_KEY, "woocommerce-webhook:<storeId>").
 * Registration sends this value to WooCommerce; the webhook route
 * re-derives it from the ?storeId= in the delivery URL and verifies
 * X-WC-Webhook-Signature against it. Rotating ENCRYPTION_KEY therefore
 * requires re-registering webhooks (reconnect the store).
 */
export function deriveWooWebhookSecret(storeId: string): string {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error("ENCRYPTION_KEY is not set — cannot derive webhook secret");
  return createHmac("sha256", key).update(`woocommerce-webhook:${storeId}`).digest("hex");
}

/** Verify X-WC-Webhook-Signature: base64 HMAC-SHA256 of the raw body. */
export function verifyWooWebhookSignature(
  rawBody: string,
  signature: string | null,
  secret: string
): boolean {
  if (!signature) return false;
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
  const a = Buffer.from(digest, "utf8");
  const b = Buffer.from(signature.trim(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export const WOO_WEBHOOK_TOPICS = ["order.created", "order.updated"] as const;

/**
 * Register order webhooks on the store (best-effort, idempotent: existing
 * subscriptions for the same topic + delivery URL are reused). Needs a
 * Read/Write key — a Read-only key gets 403s here, which we log and
 * swallow: cron sync still works, only near-real-time updates are lost.
 * Returns the webhook ids we own (stored non-secretly in metadata so
 * disconnect can delete them).
 */
export async function registerWooWebhooks(
  creds: WooCredentials,
  storeId: string,
  siteUrl: string,
  opts: WooFetchOptions = {}
): Promise<number[]> {
  const deliveryUrl = `${siteUrl.replace(/\/+$/, "")}/api/webhooks/woocommerce?storeId=${storeId}`;
  const secret = deriveWooWebhookSecret(storeId);
  const ids: number[] = [];

  let existing: Array<{ id: number; topic?: string; delivery_url?: string }> = [];
  try {
    const { data } = await wooFetch<typeof existing>(creds, "/webhooks?per_page=100", {}, opts);
    existing = Array.isArray(data) ? data : [];
  } catch (e) {
    logger.warn("woocommerce webhook list failed (registering anyway)", {}, toLogError(e));
  }

  for (const topic of WOO_WEBHOOK_TOPICS) {
    const already = existing.find((w) => w.topic === topic && w.delivery_url === deliveryUrl);
    if (already) {
      ids.push(already.id);
      continue;
    }
    try {
      const { data } = await wooFetch<{ id: number }>(
        creds,
        "/webhooks",
        {
          method: "POST",
          body: JSON.stringify({
            name: `GetProfitCalc ${topic}`,
            topic,
            delivery_url: deliveryUrl,
            secret,
            status: "active",
          }),
        },
        opts
      );
      if (data?.id) ids.push(data.id);
      logger.info("woocommerce webhook registered", { topic, storeId });
    } catch (e) {
      logger.warn(
        "woocommerce webhook registration failed (non-fatal; Read/Write key required)",
        { topic, storeId },
        toLogError(e)
      );
    }
  }
  return ids;
}

/** Best-effort deletion of webhooks we created (disconnect path). */
export async function deleteWooWebhooks(
  creds: WooCredentials,
  webhookIds: number[],
  opts: WooFetchOptions = {}
): Promise<void> {
  for (const id of webhookIds) {
    try {
      await wooFetch(creds, `/webhooks/${id}?force=true`, { method: "DELETE" }, opts);
    } catch (e) {
      logger.warn("woocommerce webhook deletion failed (non-fatal)", { webhookId: id }, toLogError(e));
    }
  }
}
