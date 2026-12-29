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
  WALMART_MARKET_CURRENCY,
  WALMART_NONCE_COOKIE,
  exchangeWalmartCode,
  isWalmartMarket,
  walmartRedirectUri,
  type WalmartMarket,
} from "@/lib/walmart";
import { syncWalmartStore } from "@/lib/sync/walmart";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

/**
 * GET /api/stores/walmart/callback
 *
 * Walmart redirects here (the registered Auth Callback URL) after
 * the seller authorises, with ?code&type=auth&clientId&sellerId&state.
 * Excluded from the auth middleware matcher — we validate the
 * HMAC-signed state + nonce cookie ourselves.
 *
 * Flow:
 *  1. Missing code/state/sellerId → /onboarding?error=<code>.
 *  2. Verify state HMAC + nonce cookie (oauth-state.ts, single-use);
 *     market (us/ca/mx) rides in the signed state.
 *  3. Exchange code for tokens (access 15 min, refresh 1 year —
 *     both stored encrypted; WM_PARTNER.ID=sellerId, WM_MARKET).
 *  4. Entitlement (stores.connect) for NEW sellers only —
 *     reconnecting the same seller+market is never blocked.
 *  5. Upsert Store { platform: walmart, externalShopId: sellerId,
 *     marketplaceId: market, encrypted tokens + expiry }, audit
 *     store.connected. No shop-name API is documented for this flow,
 *     so the name is the honest "Walmart seller <sellerId>".
 *  6. after(): initial backfill sync (180d, the API limit).
 *  7. Redirect /onboarding?connected=walmart&shop=<name>.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const sellerId = searchParams.get("sellerId");
  const providerError = searchParams.get("error");

  if (providerError) {
    logger.warn("[Walmart CB] provider returned error", { providerError });
    return redirect(
      `/onboarding?error=${providerError === "access_denied" ? "walmart_denied" : "walmart_oauth_failed"}`
    );
  }
  if (!code || !state || !sellerId) {
    logger.warn("[Walmart CB] missing code/state/sellerId");
    return redirect("/onboarding?error=invalid_callback");
  }
  if (!platformConfigured("walmart")) {
    logger.error("[Walmart CB] WALMART_CLIENT_ID/SECRET not configured");
    return redirect("/onboarding?error=not_configured");
  }

  // ── Verify HMAC-signed state + nonce cookie ──────────────────────
  const decoded = await verifyOAuthState<{
    teamId?: string;
    platform?: string;
    market?: string;
  }>(WALMART_NONCE_COOKIE, state);
  const teamId = decoded?.teamId ?? "";
  if (!decoded || !teamId || !mongoose.Types.ObjectId.isValid(teamId)) {
    logger.warn("[Walmart CB] invalid state");
    return redirect("/onboarding?error=invalid_state");
  }
  const market: WalmartMarket = isWalmartMarket(decoded.market)
    ? decoded.market
    : "us";

  // ── Exchange code for tokens ─────────────────────────────────────
  let tokens;
  try {
    tokens = await exchangeWalmartCode({
      code,
      redirectUri: walmartRedirectUri(SITE_URL),
      sellerId,
      market,
    });
  } catch (e) {
    logger.error("[Walmart CB] token exchange failed", toLogError(e));
    return redirect("/onboarding?error=token_exchange_failed");
  }

  const shopName = `Walmart seller ${sellerId}`;
  const currency = WALMART_MARKET_CURRENCY[market];

  // ── Entitlement for new sellers (reconnect exempt) ───────────────
  try {
    await connectDB();
    const existing = await StoreModel.findOne({
      teamId: new mongoose.Types.ObjectId(teamId),
      platform: "walmart",
      externalShopId: sellerId,
      marketplaceId: market,
      isActive: true,
    })
      .select("_id")
      .lean();
    if (!existing) {
      const { checkEntitlement } = await import("@/lib/entitlements");
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) {
        logger.warn("[Walmart CB] store limit reached");
        return redirect("/onboarding?error=plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[Walmart CB] entitlement check failed", {}, toLogError(e));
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
        platform: "walmart",
        externalShopId: sellerId,
        marketplaceId: market,
      },
      {
        teamId: teamOid,
        name: shopName,
        platform: "walmart",
        externalShopId: sellerId,
        marketplaceId: market,
        currency,
        accessToken: encrypt(tokens.accessToken),
        refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        tokenExpiresAt: tokens.expiresIn
          ? new Date(Date.now() + tokens.expiresIn * 1000)
          : undefined,
        metadata: { market },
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
          description: `Connected Walmart Marketplace seller: ${sellerId} (${market.toUpperCase()})`,
          resourceType: "Store",
          resourceId: storeId,
        });
      }
    } catch (auditErr) {
      logger.warn("[Walmart CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
    }
  } catch (dbErr) {
    logger.error("[Walmart CB] DB upsert failed", toLogError(dbErr));
    return redirect("/onboarding?error=db_error");
  }

  // ── Initial backfill sync in the background ──────────────────────
  after(async () => {
    try {
      await syncWalmartStore(storeId, teamId);
    } catch (e) {
      logger.error("[Walmart CB] background initial sync failed", toLogError(e), {
        storeId,
      });
    }
  });

  return redirect(
    `/onboarding?connected=walmart&shop=${encodeURIComponent(shopName)}`
  );
}
