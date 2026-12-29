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
import { checkEntitlement } from "@/lib/entitlements";
import {
  EbayApiError,
  ebayMarketplaceCurrency,
  exchangeEbayCode,
  fetchEbayIdentity,
  isValidEbayMarketplace,
  missingEbayEnvVars,
  DEFAULT_EBAY_MARKETPLACE,
} from "@/lib/ebay";
import { syncEbayStore } from "@/lib/sync/ebay";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

/**
 * GET /api/stores/ebay/callback
 *
 * eBay redirects here (the RuName's Auth Accepted URL) after consent.
 * Excluded from the auth middleware matcher — state is verified here
 * (HMAC + one-time nonce cookie via oauth-state.ts).
 *
 * Flow: state verify → code exchange (redirect_uri = RuName) →
 * identity (userId/username) → entitlement (skipped for a reconnect of
 * the same eBay user; identity must be known first, hence this order)
 * → upsert Store with encrypted tokens → audit → after() initial sync
 * → /onboarding?connected=ebay&shop=<username>. Errors land on
 * /onboarding?error=<key>.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const oauthError = searchParams.get("error");

  if (oauthError) {
    logger.warn("[eBay CB] consent denied/error", { error: oauthError });
    return redirect("/onboarding?error=access_denied");
  }
  if (!code || !state) {
    return redirect("/onboarding?error=invalid_callback");
  }
  if (missingEbayEnvVars().length > 0) {
    logger.error("[eBay CB] EBAY_* env vars not configured");
    return redirect("/onboarding?error=not_configured");
  }

  const decoded = await verifyOAuthState<{
    teamId?: string;
    marketplaceId?: string;
  }>("ebay_oauth_nonce", state);
  const teamId = decoded?.teamId ?? "";
  if (!decoded || !mongoose.Types.ObjectId.isValid(teamId)) {
    logger.warn("[eBay CB] invalid state");
    return redirect("/onboarding?error=invalid_state");
  }
  const marketplaceId = isValidEbayMarketplace(decoded.marketplaceId)
    ? decoded.marketplaceId
    : DEFAULT_EBAY_MARKETPLACE;

  // ── Exchange code + identity ────────────────────────────────────────
  let tokens;
  let identity;
  try {
    tokens = await exchangeEbayCode(code);
    identity = await fetchEbayIdentity(tokens.accessToken, marketplaceId);
  } catch (e) {
    logger.error("[eBay CB] token exchange / identity failed", toLogError(e));
    return redirect(
      e instanceof EbayApiError && e.status === 503
        ? "/onboarding?error=not_configured"
        : "/onboarding?error=token_exchange_failed"
    );
  }

  // ── Entitlement (new store only; reconnects are never blocked) ─────
  const teamOid = new mongoose.Types.ObjectId(teamId);
  try {
    await connectDB();
    const existing = await StoreModel.findOne({
      teamId: teamOid,
      platform: "ebay",
      externalShopId: identity.userId,
      // Only an ACTIVE row is an exempt reconnect; reactivating an
      // inactive store consumes a slot like a new connect.
      isActive: true,
    })
      .select("_id")
      .lean();
    if (!existing) {
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) {
        logger.warn("[eBay CB] store limit reached");
        return redirect("/onboarding?error=plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[eBay CB] entitlement check failed", {}, toLogError(e));
    return redirect("/onboarding?error=plan_limit");
  }

  // ── Upsert Store ────────────────────────────────────────────────────
  let storeId: string;
  try {
    const store = await StoreModel.findOneAndUpdate(
      { teamId: teamOid, platform: "ebay", externalShopId: identity.userId },
      {
        teamId: teamOid,
        name: identity.username,
        platform: "ebay",
        externalShopId: identity.userId,
        marketplaceId,
        currency: ebayMarketplaceCurrency(marketplaceId),
        accessToken: encrypt(tokens.accessToken),
        ...(tokens.refreshToken
          ? { refreshToken: encrypt(tokens.refreshToken) }
          : {}),
        ...(tokens.expiresIn
          ? { tokenExpiresAt: new Date(Date.now() + tokens.expiresIn * 1000) }
          : {}),
        metadata: { username: identity.username, marketplaceId },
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
          description: `Connected eBay store: ${identity.username} (${marketplaceId})`,
          resourceType: "Store",
          resourceId: storeId,
        });
      }
    } catch (auditErr) {
      logger.warn("[eBay CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
    }
  } catch (dbErr) {
    logger.error("[eBay CB] DB upsert failed", toLogError(dbErr));
    return redirect("/onboarding?error=db_error");
  }

  after(async () => {
    try {
      await syncEbayStore(storeId, teamId);
    } catch (e) {
      logger.error("[eBay CB] background initial sync failed", toLogError(e), { storeId });
    }
  });

  return redirect(
    `/onboarding?connected=ebay&shop=${encodeURIComponent(identity.username)}`
  );
}
