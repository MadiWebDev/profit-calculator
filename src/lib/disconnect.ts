/**
 * Token revocation helpers for store / ad-account disconnects.
 *
 * Best-effort: if the provider's revoke call fails (network, expired token),
 * we still clear local credentials — a failed revoke must never leave
 * encrypted tokens readable in the DB after the user asked to disconnect.
 */
import { safeDecrypt } from "@/lib/encryption";
import { logger } from "@/lib/logger";

/** Revoke a Meta user access token: DELETE /{user-id}/permissions */
export async function revokeMetaToken(accessToken: string | null): Promise<void> {
  if (!accessToken) return;
  try {
    await fetch("https://graph.facebook.com/v21.0/me/permissions", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (e) {
    logger.warn("meta token revoke failed (non-fatal)", {
      error: e instanceof Error ? e.message : "unknown",
    });
  }
}

/** Revoke a TikTok access token: POST /open_api/v1.3/oauth2/revoke/ */
export async function revokeTikTokToken(accessToken: string | null): Promise<void> {
  if (!accessToken) return;
  try {
    await fetch("https://business-api.tiktok.com/open_api/v1.3/oauth2/revoke/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ access_token: accessToken }),
    });
  } catch (e) {
    logger.warn("tiktok token revoke failed (non-fatal)", {
      error: e instanceof Error ? e.message : "unknown",
    });
  }
}

/** Revoke a Google Ads/OAuth token: POST https://oauth2.googleapis.com/revoke */
export async function revokeGoogleToken(accessToken: string | null): Promise<void> {
  if (!accessToken) return;
  try {
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `token=${encodeURIComponent(accessToken)}`,
    });
  } catch (e) {
    logger.warn("google token revoke failed (non-fatal)", {
      error: e instanceof Error ? e.message : "unknown",
    });
  }
}

/** Revoke a Pinterest token: POST /v5/oauth/token with grant_type=revoke */
export async function revokePinterestToken(accessToken: string | null): Promise<void> {
  if (!accessToken) return;
  try {
    const id = process.env.PINTEREST_APP_ID;
    const secret = process.env.PINTEREST_APP_SECRET;
    if (!id || !secret) return;
    await fetch("https://api.pinterest.com/v5/oauth/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "revoke", token: accessToken }).toString(),
    });
  } catch (e) {
    logger.warn("pinterest token revoke failed (non-fatal)", {
      error: e instanceof Error ? e.message : "unknown",
    });
  }
}

/** Snapchat has no programmatic token revocation — clearing locally is the revocation. */
export async function revokeSnapchatToken(accessToken: string | null): Promise<void> {
  if (!accessToken) return;
  logger.info("snapchat disconnect: no provider revoke endpoint; local credentials cleared");
}

/**
 * Revoke whatever provider tokens a Store holds, then return the DB update
 * that clears them. Shopify offline tokens have no server-side revocation endpoint available
 * to us — they die on app uninstall; clearing our encrypted copies is what matters.
 */
export async function revokeStoreTokens(store: {
  platform: string;
  accessToken?: string | null;
  refreshToken?: string | null;
  domain?: string | null;
  externalShopId?: string | null;
  metadata?: Record<string, unknown> | null;
}): Promise<void> {
  const token = safeDecrypt(store.accessToken);
  switch (store.platform) {
    case "meta":
      await revokeMetaToken(token);
      break;
    case "tiktok":
      await revokeTikTokToken(token);
      break;
    case "google":
      await revokeGoogleToken(token);
      break;
    case "pinterest":
      await revokePinterestToken(token);
      break;
    case "snapchat":
      await revokeSnapchatToken(token);
      break;
    case "aliexpress":
      // IOP has no token-revocation endpoint wired; the seller can
      // withdraw the app authorization in the AliExpress Open Platform
      // console. Clearing our encrypted copies locally is the revocation.
      logger.info("aliexpress disconnect: no provider revoke endpoint; local credentials cleared");
    case "daraz":
      // Daraz/Lazada Open Platform has no token-revocation endpoint;
      // clearing our encrypted copies locally is the revocation.
      logger.info("daraz disconnect: no provider revoke endpoint; local credentials cleared");
      break;
    case "woocommerce": {
      // No key-revocation endpoint (the merchant deletes the REST API key
      // in wp-admin), but delete the webhooks we registered so the store
      // stops POSTing to us. Best-effort: Read-only keys can't delete
      // webhooks — failure is non-fatal, local clearing still happens.
      const consumerSecret = safeDecrypt(store.refreshToken);
      const metadata = (store.metadata ?? {}) as Record<string, unknown>;
      const webhookIds = Array.isArray(metadata.webhookIds)
        ? metadata.webhookIds.filter((id): id is number => typeof id === "number")
        : [];
      const baseUrl =
        (typeof metadata.siteUrl === "string" && metadata.siteUrl) ||
        (store.domain ? `https://${store.domain}` : "");
      if (token && consumerSecret && baseUrl && webhookIds.length > 0) {
        const { deleteWooWebhooks } = await import("@/lib/woocommerce");
        await deleteWooWebhooks(
          { baseUrl, consumerKey: token, consumerSecret },
          webhookIds
        );
      }
      logger.info("woocommerce disconnect: webhooks deleted best-effort; local credentials cleared");
      break;
    }
    case "bigcommerce": {
      // No token-revocation endpoint (the semi-permanent token dies
      // on app uninstall in BigCommerce), but delete the order
      // webhook we registered so the store stops POSTing to us.
      // Best-effort: failure is non-fatal, local clearing still
      // happens in the caller.
      const metadata = (store.metadata ?? {}) as Record<string, unknown>;
      const webhookIds = Array.isArray(metadata.webhookIds)
        ? metadata.webhookIds.filter((id): id is number => typeof id === "number")
        : [];
      const storeHash =
        store.externalShopId ??
        (typeof metadata.storeHash === "string" ? metadata.storeHash : null);
      if (token && storeHash && webhookIds.length > 0) {
        const { deleteBigCommerceWebhooks } = await import("@/lib/bigcommerce");
        await deleteBigCommerceWebhooks(storeHash, token, webhookIds);
      }
      logger.info("bigcommerce disconnect: webhooks deleted best-effort; local credentials cleared");
      break;
    }
    case "shopify":
    case "amazon":
    case "etsy":
    case "ebay":
    case "walmart":
    case "tiktokshop":
    case "mercadolibre":
    case "csv_manual":
      // Store platforms: no provider revoke endpoint wired (Shopify tokens
      // die on app uninstall; Walmart sellers revoke in Seller Center
      // Apps; other connector phases may upgrade this if their provider
      // offers revocation). Clearing our
      // encrypted copies locally is the revocation for now. Explicit
      // cases so store platforms can never fall through to ad-platform
      // revoke calls above.
      logger.info("store disconnect: no provider revoke endpoint; local credentials cleared", {
        platform: store.platform,
      });
      break;
    default:
      break;
  }
}
