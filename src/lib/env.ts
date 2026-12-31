/**
 * Startup environment validation — Zod-validated, fails fast at boot.
 *
 * validateEnv() lists ALL missing required vars in one error so deploys
 * don't die one variable at a time. Critical vars throw in production;
 * in development they log an error (so `next dev` still boots for UI work).
 *
 * Recommended (non-critical) vars produce warnings only.
 *
 * Call once at app boot — see src/instrumentation.ts.
 */

import { z } from "zod";
import { logger } from "@/lib/logger";

const EnvSchema = z
  .object({
    // ── Auth ───────────────────────────────────────────────────────────────
    AUTH_SECRET: z.string().min(16, "AUTH_SECRET must be at least 16 chars"),
    MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),

    // ── Paddle (only payment gateway) ──────────────────────────────────────
    PADDLE_API_KEY: z.string().min(1, "PADDLE_API_KEY is required"),
    PADDLE_WEBHOOK_SECRET: z.string().min(1, "PADDLE_WEBHOOK_SECRET is required"),
    NEXT_PUBLIC_PADDLE_ENV: z.enum(["sandbox", "production"]).default("sandbox"),

    // ── Cron ───────────────────────────────────────────────────────────────
    // Optional in the global schema ON PURPOSE: cron routes enforce the
    // secret per-request via verifyCronAuth (500s when unset, 401 on a
    // wrong token), so a missing secret must not fail `next build`
    // prerendering or server boot — preview deployments don't have it
    // (Vercel Preview env scope) and need no cron access.
    CRON_SECRET: z.string().min(16, "CRON_SECRET must be at least 16 chars").optional(),

    // ── Recommended (warn, don't fail) ─────────────────────────────────────
    /** Owner admin bootstrap email(s), comma-separated (see src/lib/owner-admin.ts). */
    OWNER_EMAIL: z
      .string()
      .refine(
        (v) => v.split(",").every((e) => z.string().email().safeParse(e.trim()).success),
        "OWNER_EMAIL must be an email or comma-separated list of emails",
      )
      .optional(),
    ENCRYPTION_KEY: z.string().min(32).optional(),
    RESEND_API_KEY: z.string().min(1).optional(),
    /** Svix signing secret for Resend delivery webhooks (Phase 2). Optional — the webhook route answers 503 without it. */
    RESEND_WEBHOOK_SECRET: z.string().min(1).optional(),
        // ── AI insights (OpenRouter + Groq; OpenAI removed) ────────────────
    AI_PROVIDER: z.enum(["openrouter", "groq"]).optional(),
    OPENROUTER_API_KEY: z.string().min(1).optional(),
    OPENROUTER_MODEL: z.string().min(1).optional(),
    GROQ_API_KEY: z.string().min(1).optional(),
    GROQ_MODEL: z.string().min(1).optional(),
    NEXT_PUBLIC_SITE_URL: z.string().url().optional(),
    NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: z.string().min(1).optional(),
    UPSTASH_REDIS_REST_URL: z.string().url().optional(),
    UPSTASH_REDIS_REST_TOKEN: z.string().min(1).optional(),

    // ── Shopify ────────────────────────────────────────────────────────────
    SHOPIFY_CLIENT_ID: z.string().min(1).optional(),
    SHOPIFY_CLIENT_SECRET: z.string().min(1).optional(),


    // ── Store platforms (Phase 1: Amazon / Etsy / eBay; Phase 2: BigCommerce;
    //    WooCommerce uses
    //    per-store consumer keys, no app-level vars) ─────────────────────
    AMAZON_SP_API_APP_ID: z.string().min(1).optional(),
    AMAZON_SP_API_CLIENT_ID: z.string().min(1).optional(),
    AMAZON_SP_API_CLIENT_SECRET: z.string().min(1).optional(),
    // Draft SP-API apps (pre-review) need version=beta on the consent URL.
    AMAZON_SP_API_APP_VERSION: z.enum(["beta"]).optional(),
    ETSY_CLIENT_ID: z.string().min(1).optional(),
    ETSY_CLIENT_SECRET: z.string().min(1).optional(),
    EBAY_CLIENT_ID: z.string().min(1).optional(),
    EBAY_CLIENT_SECRET: z.string().min(1).optional(),
    EBAY_RUNAME: z.string().min(1).optional(),
    /** Verification token for eBay's mandatory marketplace account-deletion endpoint (challenge hash). Optional — the endpoint answers 503 without it. */
    EBAY_VERIFICATION_TOKEN: z.string().min(1).optional(),
    TIKTOK_SHOP_APP_KEY: z.string().min(1).optional(),
    TIKTOK_SHOP_APP_SECRET: z.string().min(1).optional(),
    /** Optional public-app service_id for the TikTok Shop authorize URL; without it the custom-app app_key authorize URL is used. */
    TIKTOK_SHOP_SERVICE_ID: z.string().min(1).optional(),

    // ── Store platforms (Phase 2: Walmart Marketplace solution-provider
    //    OAuth; consumer channel type is issued at onboarding, optional) ──
    WALMART_CLIENT_ID: z.string().min(1).optional(),
    WALMART_CLIENT_SECRET: z.string().min(1).optional(),
    WALMART_CONSUMER_CHANNEL_TYPE: z.string().min(1).optional(),
    // AliExpress Open Platform (IOP) seller app. Access is approval-gated
    // (developer review + app category + API permission groups); without
    // these the connector reports an honest not-configured state.
    ALIEXPRESS_APP_KEY: z.string().min(1).optional(),
    ALIEXPRESS_APP_SECRET: z.string().min(1).optional(),
    // Daraz / Lazada Open Platform (Phase 2): one app key/secret pair.
    DARAZ_APP_KEY: z.string().min(1).optional(),
    DARAZ_APP_SECRET: z.string().min(1).optional(),
    // Mercado Libre (Phase 2): application id/secret from the developer
    // centre; consent host is per site, notifications callback is
    // /api/webhooks/mercadolibre (unsigned — re-fetch validates).
    MERCADOLIBRE_CLIENT_ID: z.string().min(1).optional(),
    MERCADOLIBRE_CLIENT_SECRET: z.string().min(1).optional(),
    // BigCommerce single-click app (Phase 2): semi-permanent token, no refresh.
    BIGCOMMERCE_CLIENT_ID: z.string().min(1).optional(),
    BIGCOMMERCE_CLIENT_SECRET: z.string().min(1).optional(),

    // ── FX rates (currencyapi.net) ───────────────────────────────────────
    CURRENCY_API_KEY: z.string().min(1).optional(),
    CURRENCY_API_CACHE_TTL_SECONDS: z.string().min(1).optional(),
    CURRENCY_API_LIVE: z.string().min(1).optional(),

    // ── Meta Ads ───────────────────────────────────────────────────────────
    META_APP_ID: z.string().min(1).optional(),
    META_APP_SECRET: z.string().min(1).optional(),
    /**
     * Verify token for the Meta WhatsApp webhook handshake (Phase 2):
     * the value entered in the Meta App dashboard when registering
     * /api/webhooks/whatsapp. Optional — the handshake answers 403
     * without it. The POST signature check reuses META_APP_SECRET.
     */
    WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().min(1).optional(),

    // ── TikTok Ads ─────────────────────────────────────────────────────────
    TIKTOK_APP_ID: z.string().min(1).optional(),
    TIKTOK_APP_SECRET: z.string().min(1).optional(),

    // ── Google Ads ─────────────────────────────────────────────────────────
    GOOGLE_ADS_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_ADS_CLIENT_SECRET: z.string().min(1).optional(),
    GOOGLE_ADS_DEVELOPER_TOKEN: z.string().min(1).optional(),

    // ── Pinterest Ads ──────────────────────────────────────────────────────
    PINTEREST_APP_ID: z.string().min(1).optional(),
    PINTEREST_APP_SECRET: z.string().min(1).optional(),

    // ── Snapchat Ads ───────────────────────────────────────────────────────
    SNAPCHAT_CLIENT_ID: z.string().min(1).optional(),
    SNAPCHAT_CLIENT_SECRET: z.string().min(1).optional(),

    // ── Google sign-in (NextAuth) ──────────────────────────────────────────
    GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),

    // ── Misc ───────────────────────────────────────────────────────────────
    ENFORCE_CSRF: z.enum(["true", "false"]).optional(),
    NODE_ENV: z.enum(["development", "test", "production"]).optional(),
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional(),
    NEXT_PUBLIC_WHATSAPP_NUMBER: z.string().optional(),
    SENTRY_DSN: z.string().url().optional(),
    USE_MOCK_ADS: z.enum(["true", "false"]).optional(),
  })
  .passthrough();

export type AppEnv = z.infer<typeof EnvSchema>;

const RECOMMENDED_VARS: Array<{ key: string; description: string }> = [
  { key: "ENCRYPTION_KEY", description: "AES-256 key — OAuth tokens stored unencrypted without it" },
  { key: "CRON_SECRET", description: "Cron endpoints (Vercel Cron) — cron routes return 500 without it" },
  { key: "RESEND_API_KEY", description: "Transactional email (invites, alerts, receipts)" },
  { key: "EMAIL_FROM", description: "Verified sender address — without it production email falls back to the Resend sandbox sender and cannot reach customers" },
  { key: "RESEND_WEBHOOK_SECRET", description: "Resend delivery webhooks (Svix) — campaign tracking answers 503 without it" },
  { key: "WHATSAPP_WEBHOOK_VERIFY_TOKEN", description: "Meta WhatsApp webhook handshake token — registration fails without it" },
  { key: "OPENROUTER_API_KEY / GROQ_API_KEY", description: "AI insights via OpenRouter or Groq (Growth/Pro feature)" },
  { key: "NEXT_PUBLIC_SITE_URL", description: "Public site URL — used in emails and checkout success URLs" },
  { key: "SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET", description: "Shopify store OAuth" },
  { key: "AMAZON_SP_API_APP_ID / AMAZON_SP_API_CLIENT_ID / AMAZON_SP_API_CLIENT_SECRET", description: "Amazon SP-API store OAuth (Login with Amazon)" },
  { key: "ETSY_CLIENT_ID / ETSY_CLIENT_SECRET", description: "Etsy store OAuth (PKCE; x-api-key keystring:shared_secret)" },
  { key: "EBAY_CLIENT_ID / EBAY_CLIENT_SECRET / EBAY_RUNAME / EBAY_VERIFICATION_TOKEN", description: "eBay store OAuth (RuName redirect) + account-deletion webhook verification" },
  { key: "WALMART_CLIENT_ID / WALMART_CLIENT_SECRET / WALMART_CONSUMER_CHANNEL_TYPE", description: "Walmart Marketplace solution-provider OAuth (channel type optional, issued at onboarding)" },
  { key: "TIKTOK_SHOP_APP_KEY / TIKTOK_SHOP_APP_SECRET", description: "TikTok Shop store OAuth (Partner Center app; optional TIKTOK_SHOP_SERVICE_ID for public-app authorize URL)" },
  { key: "ALIEXPRESS_APP_KEY / ALIEXPRESS_APP_SECRET", description: "AliExpress Open Platform seller OAuth (approval-gated app + permission groups)" },
  { key: "DARAZ_APP_KEY / DARAZ_APP_SECRET", description: "Daraz / Lazada Open Platform store OAuth (signed requests)" },
  { key: "MERCADOLIBRE_CLIENT_ID / MERCADOLIBRE_CLIENT_SECRET", description: "Mercado Libre store OAuth (per-site consent hosts; orders_v2/payments notifications)" },
  { key: "BIGCOMMERCE_CLIENT_ID / BIGCOMMERCE_CLIENT_SECRET", description: "BigCommerce single-click app OAuth (semi-permanent token, no refresh)" },
  { key: "CURRENCY_API_KEY", description: "Real-time FX rates from currencyapi.net (commercial use requires a paid plan; without it, falls back to open.er-api.com)" },
  { key: "META_APP_ID / META_APP_SECRET", description: "Meta Ads OAuth" },
  { key: "TIKTOK_APP_ID / TIKTOK_APP_SECRET", description: "TikTok Ads OAuth" },
  { key: "GOOGLE_ADS_CLIENT_ID / GOOGLE_ADS_CLIENT_SECRET / GOOGLE_ADS_DEVELOPER_TOKEN", description: "Google Ads OAuth (requires approved developer token)" },
  { key: "PINTEREST_APP_ID / PINTEREST_APP_SECRET", description: "Pinterest Ads OAuth" },
  { key: "SNAPCHAT_CLIENT_ID / SNAPCHAT_CLIENT_SECRET", description: "Snapchat Ads OAuth" },
  { key: "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET", description: "Google sign-in via NextAuth" },
  { key: "UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN", description: "Distributed rate limiting (falls back to in-memory)" },
];

let validated = false;

/**
 * Validate process.env against the schema. Fails fast at boot.
 * Safe to call multiple times — validates once.
 */
export function validateEnv(): AppEnv {
  if (validated) return process.env as unknown as AppEnv;
  if (process.env.NODE_ENV === "test") {
    validated = true;
    return process.env as unknown as AppEnv;
  }

  const parsed = EnvSchema.safeParse(process.env);

  if (!parsed.success) {
    const missing = parsed.error.issues
      .map((i) => `  • ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    const msg =
      `\n[env] Missing or invalid REQUIRED environment variables:\n${missing}\n\n` +
      `Set these in .env.local (development) or your deployment environment (production).\n` +
      `See .env.example for where to obtain each value.\n`;

    if (process.env.NODE_ENV === "production") {
      throw new Error(msg);
    }
    logger.error("[env] required env vars invalid (continuing in dev)", { issues: parsed.error.issues.length });
    console.error(msg);
  }

  // S4: refuse to boot in production with weak/placeholder secrets, and
  // validate the encryption keyring format when it is configured.
  if (process.env.NODE_ENV === "production") {
    const WEAK = ["dev-secret-change-me", "change-me", "test-secret", "secret", "password"];
    const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET ?? "";
    if (WEAK.some((w) => secret.toLowerCase().includes(w)) || secret.length < 32) {
      throw new Error("[env] AUTH_SECRET/NEXTAUTH_SECRET is weak or placeholder in production (must be >= 32 chars, not a known placeholder).");
    }
    const cron = process.env.CRON_SECRET ?? "";
    if (WEAK.some((w) => cron.toLowerCase().includes(w))) {
      throw new Error("[env] CRON_SECRET is a known placeholder in production.");
    }
    if (!process.env.NEXT_PUBLIC_SITE_URL) {
      throw new Error("[env] NEXT_PUBLIC_SITE_URL is required in production (used in all email links).");
    }
    if (process.env.ENCRYPTION_KEYS_JSON) {
      try {
        const parsedKeys = JSON.parse(process.env.ENCRYPTION_KEYS_JSON) as Record<string, unknown>;
        for (const [id, val] of Object.entries(parsedKeys)) {
          if (typeof val !== "string" || !/^[0-9a-fA-F]{64}$/.test(val)) {
            throw new Error(`ENCRYPTION_KEYS_JSON key "${id}" must be 64 hex chars (32 bytes)`);
          }
        }
      } catch (e) {
        throw new Error(`[env] ENCRYPTION_KEYS_JSON is invalid: ${(e as Error).message}`);
      }
    }
  }

  // Warn about recommended-but-missing vars
  const warnings: string[] = [];
  for (const v of RECOMMENDED_VARS) {
    const keys = v.key.split(" / ");
    const anySet = keys.some((k) => {
      const val = process.env[k];
      return typeof val === "string" && val.trim() !== "";
    });
    if (!anySet) warnings.push(`  • ${v.key} — ${v.description}`);
  }
  if (warnings.length > 0) {
    logger.warn("[env] optional env vars missing (features may degrade)", { count: warnings.length });
    console.warn(`\n[env] Missing optional environment variables (features may degrade):\n${warnings.join("\n")}\n`);
  }

  validated = true;
  return (parsed.success ? parsed.data : process.env) as AppEnv;
}

/** True when running with the full production-required env set. */
export function isEnvValid(): boolean {
  return EnvSchema.safeParse(process.env).success;
}
