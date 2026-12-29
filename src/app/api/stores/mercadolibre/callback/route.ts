import { NextResponse, after } from "next/server";
import type { NextRequest } from "next/server";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { encrypt } from "@/lib/encryption";
import { auth } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { logger, toLogError } from "@/lib/logger";
import { verifyOAuthState } from "@/lib/oauth-state";
import { platformConfigured } from "@/lib/store-platforms";
import {
  MERCADOLIBRE_NONCE_COOKIE,
  MercadoLibreApiError,
  exchangeMercadoLibreCode,
  findMercadoLibreSite,
  getMercadoLibreMe,
  mercadoLibreRedirectUri,
} from "@/lib/mercadolibre";
import { syncMercadoLibreStore } from "@/lib/sync/mercadolibre";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

/**
 * GET /api/stores/mercadolibre/callback
 *
 * Mercado Libre redirects here after the merchant authorises (or
 * declines) on their site's auth host. Excluded from the auth
 * middleware matcher — we validate the HMAC-signed state + nonce
 * cookie ourselves.
 *
 * Flow:
 *  1. Provider error / missing code+state → /onboarding?error=<code>.
 *  2. Verify state HMAC + nonce cookie (oauth-state.ts, single-use);
 *     state carries teamId + the site chosen at connect time.
 *  3. Exchange code for tokens (access 6h, refresh single-use
 *     rotating — both stored encrypted).
 *  4. GET /users/me → seller id, nickname, site_id. The seller's
 *     actual site_id wins over the chosen site (a merchant can pick
 *     the wrong country; their account knows better) — when it is a
 *     site we support. Store.marketplaceId records the site.
 *  5. Entitlement (stores.connect) for NEW sellers only —
 *     reconnecting the same seller+site is never blocked by the cap.
 *  6. Upsert Store { platform: mercadolibre, externalShopId: seller
 *     id, marketplaceId: site, encrypted tokens + expiry }, audit
 *     store.connected.
 *  7. after(): initial backfill sync (365d) in the background.
 *  8. Redirect /onboarding?connected=mercadolibre&shop=<name>.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const providerError = searchParams.get("error");

  if (providerError) {
    logger.warn("[MercadoLibre CB] provider returned error", { providerError });
    return redirect(
      `/onboarding?error=${providerError === "access_denied" ? "mercadolibre_denied" : "mercadolibre_oauth_failed"}`
    );
  }
  if (!code || !state) {
    logger.warn("[MercadoLibre CB] missing code/state");
    return redirect("/onboarding?error=invalid_callback");
  }
  if (!platformConfigured("mercadolibre")) {
    logger.error("[MercadoLibre CB] MERCADOLIBRE_CLIENT_ID/SECRET not configured");
    return redirect("/onboarding?error=not_configured");
  }

  // ── Verify HMAC-signed state + nonce cookie ──────────────────────
  const decoded = await verifyOAuthState<{
    teamId?: string;
    platform?: string;
    site?: string;
  }>(MERCADOLIBRE_NONCE_COOKIE, state);
  const teamId = decoded?.teamId ?? "";
  if (!decoded || !teamId || !mongoose.Types.ObjectId.isValid(teamId)) {
    logger.warn("[MercadoLibre CB] invalid state");
    return redirect("/onboarding?error=invalid_state");
  }
  const chosenSite = findMercadoLibreSite(decoded.site);

  // ── Exchange code for tokens ─────────────────────────────────────
  let tokens;
  try {
    tokens = await exchangeMercadoLibreCode({
      code,
      redirectUri: mercadoLibreRedirectUri(SITE_URL),
    });
  } catch (e) {
    logger.error("[MercadoLibre CB] token exchange failed", toLogError(e));
    return redirect("/onboarding?error=token_exchange_failed");
  }

  // ── Resolve seller identity ──────────────────────────────────────
  let sellerId: string;
  let shopName: string;
  let siteId: string;
  let currency: string;
  let nickname: string | undefined;
  try {
    const me = await getMercadoLibreMe(tokens.accessToken);
    const id = me.id ?? tokens.userId;
    if (!id) {
      logger.warn("[MercadoLibre CB] /users/me returned no seller id");
      return redirect("/onboarding?error=seller_lookup_failed");
    }
    sellerId = String(id);
    nickname = me.nickname;
    // The account's real site wins over the connect-time choice.
    const actualSite = findMercadoLibreSite(me.site_id);
    const site = actualSite ?? chosenSite;
    if (!site) {
      logger.warn("[MercadoLibre CB] unsupported site", { siteId: me.site_id });
      return redirect("/onboarding?error=unsupported_site");
    }
    siteId = site.id;
    currency = site.currency;
    shopName = nickname ?? `Mercado Libre seller ${sellerId}`;
  } catch (e) {
    if (e instanceof MercadoLibreApiError) {
      logger.error("[MercadoLibre CB] seller lookup failed", { status: e.status });
    } else {
      logger.error("[MercadoLibre CB] seller lookup threw", toLogError(e));
    }
    return redirect("/onboarding?error=seller_lookup_failed");
  }

  // ── Entitlement for new sellers (reconnect exempt) ───────────────
  try {
    await connectDB();
    const existing = await StoreModel.findOne({
      teamId: new mongoose.Types.ObjectId(teamId),
      platform: "mercadolibre",
      externalShopId: sellerId,
      marketplaceId: siteId,
      isActive: true,
    })
      .select("_id")
      .lean();
    if (!existing) {
      const { checkEntitlement } = await import("@/lib/entitlements");
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) {
        logger.warn("[MercadoLibre CB] store limit reached");
        return redirect("/onboarding?error=plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[MercadoLibre CB] entitlement check failed", {}, toLogError(e));
    return redirect("/onboarding?error=plan_limit");
  }

  // ── Upsert Store with encrypted tokens ───────────────────────────
  let storeId: string;
  try {
    await connectDB();
    const teamOid = new mongoose.Types.ObjectId(teamId);
    const store = await StoreModel.findOneAndUpdate(
      {
        teamId: teamOid,
        platform: "mercadolibre",
        externalShopId: sellerId,
        marketplaceId: siteId,
      },
      {
        teamId: teamOid,
        name: shopName,
        platform: "mercadolibre",
        externalShopId: sellerId,
        marketplaceId: siteId,
        currency,
        accessToken: encrypt(tokens.accessToken),
        refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        tokenExpiresAt: tokens.expiresIn
          ? new Date(Date.now() + tokens.expiresIn * 1000)
          : undefined,
        metadata: { siteId, nickname },
        syncStatus: "syncing",
        syncError: null,
        isActive: true,
      },
      { upsert: true, new: true }
    );
    storeId = store._id.toString();

    try {
      const session = await auth();
      const userId = (session?.user as { id?: string } | undefined)?.id;
      if (userId && mongoose.Types.ObjectId.isValid(userId)) {
        await logAudit({
          teamId: teamOid,
          userId: new mongoose.Types.ObjectId(userId),
          action: "store.connected",
          description: `Connected Mercado Libre seller: ${shopName} (${siteId})`,
          resourceType: "Store",
          resourceId: storeId,
        });
      }
    } catch (auditErr) {
      logger.warn("[MercadoLibre CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
    }
  } catch (dbErr) {
    logger.error("[MercadoLibre CB] DB upsert failed", toLogError(dbErr));
    return redirect("/onboarding?error=db_error");
  }

  // ── Initial backfill sync in the background ──────────────────────
  after(async () => {
    try {
      await syncMercadoLibreStore(storeId, teamId);
    } catch (e) {
      logger.error("[MercadoLibre CB] background initial sync failed", toLogError(e), {
        storeId,
      });
    }
  });

  return redirect(
    `/onboarding?connected=mercadolibre&shop=${encodeURIComponent(shopName)}`
  );
}
