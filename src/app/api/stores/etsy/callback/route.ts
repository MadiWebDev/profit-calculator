import { NextResponse, after } from "next/server";
import type { NextRequest } from "next/server";
import { cookies } from "next/headers";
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
  ETSY_NONCE_COOKIE,
  ETSY_PKCE_COOKIE,
  EtsyApiError,
  exchangeEtsyCode,
  etsyRedirectUri,
  getEtsyMe,
  getEtsyShop,
} from "@/lib/etsy";
import { syncEtsyStore } from "@/lib/sync/etsy";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

/**
 * GET /api/stores/etsy/callback
 *
 * Etsy redirects here after the merchant authorises (or declines).
 * Excluded from the auth middleware matcher (Phase 1 foundation) —
 * we validate the HMAC-signed state + nonce cookie ourselves.
 *
 * Flow:
 *  1. Provider error / missing code+state → /onboarding?error=<code>.
 *  2. Verify state HMAC + nonce cookie (oauth-state.ts, single-use).
 *  3. Read + delete the PKCE verifier cookie.
 *  4. Exchange code + verifier for tokens (access 1h, refresh 90d
 *     rotating — both stored encrypted).
 *  5. GET /users/me → shop_id; GET /shops/{shop_id} → name/currency.
 *  6. Entitlement (stores.connect) for NEW shops only — reconnecting
 *     the same shop is never blocked by the plan cap.
 *  7. Upsert Store { platform: etsy, externalShopId, encrypted
 *     tokens + expiry }, audit store.connected.
 *  8. after(): initial backfill sync (365d) in the background.
 *  9. Redirect /onboarding?connected=etsy&shop=<name>.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const providerError = searchParams.get("error");

  if (providerError) {
    logger.warn("[Etsy CB] provider returned error", { providerError });
    return redirect(
      `/onboarding?error=${providerError === "access_denied" ? "etsy_denied" : "etsy_oauth_failed"}`
    );
  }
  if (!code || !state) {
    logger.warn("[Etsy CB] missing code/state");
    return redirect("/onboarding?error=invalid_callback");
  }
  if (!platformConfigured("etsy")) {
    logger.error("[Etsy CB] ETSY_CLIENT_ID/SECRET not configured");
    return redirect("/onboarding?error=not_configured");
  }

  // ── Verify HMAC-signed state + nonce cookie ──────────────────────
  const decoded = await verifyOAuthState<{ teamId?: string; platform?: string }>(
    ETSY_NONCE_COOKIE,
    state
  );
  const teamId = decoded?.teamId ?? "";
  if (!decoded || !teamId || !mongoose.Types.ObjectId.isValid(teamId)) {
    logger.warn("[Etsy CB] invalid state");
    return redirect("/onboarding?error=invalid_state");
  }

  // ── PKCE verifier cookie (single-use) ────────────────────────────
  const cookieStore = await cookies();
  const codeVerifier = cookieStore.get(ETSY_PKCE_COOKIE)?.value;
  cookieStore.delete(ETSY_PKCE_COOKIE);
  if (!codeVerifier) {
    logger.warn("[Etsy CB] PKCE verifier cookie missing/expired");
    return redirect("/onboarding?error=pkce_missing");
  }

  // ── Exchange code for tokens ─────────────────────────────────────
  let tokens;
  try {
    tokens = await exchangeEtsyCode({
      code,
      codeVerifier,
      redirectUri: etsyRedirectUri(SITE_URL),
    });
  } catch (e) {
    logger.error("[Etsy CB] token exchange failed", toLogError(e));
    return redirect("/onboarding?error=token_exchange_failed");
  }

  // ── Resolve shop identity ────────────────────────────────────────
  let shopId: string;
  let shopName: string;
  let currency: string;
  let shopUrl: string | undefined;
  let etsyUserId: number | undefined;
  try {
    const me = await getEtsyMe(tokens.accessToken);
    etsyUserId = me.user_id;
    if (!me.shop_id) {
      logger.warn("[Etsy CB] authorised user has no Etsy shop");
      return redirect("/onboarding?error=no_etsy_shop");
    }
    shopId = String(me.shop_id);
    const shop = await getEtsyShop(shopId, tokens.accessToken);
    shopName = shop.shop_name ?? `Etsy shop ${shopId}`;
    currency = shop.currency_code?.toUpperCase() ?? "USD";
    shopUrl = shop.url;
  } catch (e) {
    if (e instanceof EtsyApiError) {
      logger.error("[Etsy CB] shop lookup failed", { status: e.status });
    } else {
      logger.error("[Etsy CB] shop lookup threw", toLogError(e));
    }
    return redirect("/onboarding?error=shop_lookup_failed");
  }

  // ── Entitlement for new shops (reconnect exempt) ─────────────────
  try {
    await connectDB();
    const existing = await StoreModel.findOne({
      teamId: new mongoose.Types.ObjectId(teamId),
      platform: "etsy",
      externalShopId: shopId,
      isActive: true,
    })
      .select("_id")
      .lean();
    if (!existing) {
      const { checkEntitlement } = await import("@/lib/entitlements");
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) {
        logger.warn("[Etsy CB] store limit reached");
        return redirect("/onboarding?error=plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[Etsy CB] entitlement check failed", {}, toLogError(e));
    return redirect("/onboarding?error=plan_limit");
  }

  // ── Upsert Store with encrypted tokens ───────────────────────────
  let storeId: string;
  try {
    await connectDB();
    const teamOid = new mongoose.Types.ObjectId(teamId);
    const store = await StoreModel.findOneAndUpdate(
      { teamId: teamOid, platform: "etsy", externalShopId: shopId },
      {
        teamId: teamOid,
        name: shopName,
        platform: "etsy",
        externalShopId: shopId,
        currency,
        accessToken: encrypt(tokens.accessToken),
        refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        tokenExpiresAt: tokens.expiresIn
          ? new Date(Date.now() + tokens.expiresIn * 1000)
          : undefined,
        metadata: { shopUrl, etsyUserId },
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
          description: `Connected Etsy shop: ${shopName}`,
          resourceType: "Store",
          resourceId: storeId,
        });
      }
    } catch (auditErr) {
      logger.warn("[Etsy CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
    }
  } catch (dbErr) {
    logger.error("[Etsy CB] DB upsert failed", toLogError(dbErr));
    return redirect("/onboarding?error=db_error");
  }

  // ── Initial backfill sync in the background ──────────────────────
  after(async () => {
    try {
      await syncEtsyStore(storeId, teamId);
    } catch (e) {
      logger.error("[Etsy CB] background initial sync failed", toLogError(e), {
        storeId,
      });
    }
  });

  return redirect(
    `/onboarding?connected=etsy&shop=${encodeURIComponent(shopName)}`
  );
}
