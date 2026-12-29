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
  DARAZ_NONCE_COOKIE,
  DARAZ_REGIONS,
  DarazApiError,
  darazSellerIdFromTokens,
  exchangeDarazCode,
  getDarazSeller,
  isDarazRegion,
} from "@/lib/daraz";
import { syncDarazStore } from "@/lib/sync/daraz";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

/**
 * GET /api/stores/daraz/callback
 *
 * Daraz/Lazada redirects here after the seller authorises (or
 * declines) with ?code&state. Excluded from the auth middleware
 * matcher — we validate the HMAC-signed state + nonce cookie.
 *
 * Flow:
 *  1. Provider error / missing code+state → /onboarding?error=<code>.
 *  2. Verify state HMAC + nonce cookie (oauth-state.ts, single-use);
 *     region comes from the signed state, never from the query.
 *  3. Signed POST /auth/token/create { code } on the venture gateway
 *     (access ~30d, refresh ~180d rotating — both stored encrypted).
 *  4. Seller identity from the token response (country_user_info
 *     seller_id, account) + GET /seller/get for the shop name
 *     (best-effort; identity never depends on it).
 *  5. Entitlement (stores.connect) for NEW shops only — reconnecting
 *     the same seller+country is never blocked by the plan cap.
 *  6. Upsert Store { platform: daraz, externalShopId: sellerId,
 *     marketplaceId: region, encrypted tokens + expiry }, audit
 *     store.connected. (Store.region is the Amazon na/eu/fe enum, so
 *     the Daraz country lives in marketplaceId like eBay's.)
 *  7. after(): initial backfill sync (365d) in the background.
 *  8. Redirect /onboarding?connected=daraz&shop=<name>.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const providerError = searchParams.get("error");

  if (providerError) {
    logger.warn("[Daraz CB] provider returned error", { providerError });
    return redirect(
      `/onboarding?error=${providerError === "access_denied" ? "daraz_denied" : "daraz_oauth_failed"}`
    );
  }
  if (!code || !state) {
    logger.warn("[Daraz CB] missing code/state");
    return redirect("/onboarding?error=invalid_callback");
  }
  if (!platformConfigured("daraz")) {
    logger.error("[Daraz CB] DARAZ_APP_KEY/SECRET not configured");
    return redirect("/onboarding?error=not_configured");
  }

  // ── Verify HMAC-signed state + nonce cookie ──────────────────────
  const decoded = await verifyOAuthState<{
    teamId?: string;
    platform?: string;
    region?: string;
  }>(DARAZ_NONCE_COOKIE, state);
  const teamId = decoded?.teamId ?? "";
  if (
    !decoded ||
    !teamId ||
    !mongoose.Types.ObjectId.isValid(teamId) ||
    !isDarazRegion(decoded.region)
  ) {
    logger.warn("[Daraz CB] invalid state");
    return redirect("/onboarding?error=invalid_state");
  }
  const region = decoded.region;
  const regionDef = DARAZ_REGIONS[region];

  // ── Exchange code for tokens ─────────────────────────────────────
  let tokens;
  try {
    tokens = await exchangeDarazCode(region, code);
  } catch (e) {
    logger.error("[Daraz CB] token exchange failed", toLogError(e));
    return redirect("/onboarding?error=token_exchange_failed");
  }

  // ── Resolve seller identity ──────────────────────────────────────
  const sellerId =
    darazSellerIdFromTokens(tokens, region) ?? tokens.account ?? null;
  if (!sellerId) {
    logger.warn("[Daraz CB] token response carried no seller identity");
    return redirect("/onboarding?error=no_daraz_seller");
  }
  let shopName = `${regionDef.label} seller ${sellerId}`;
  let shortCode: string | undefined;
  try {
    const seller = await getDarazSeller(region, tokens.accessToken);
    if (seller.name) shopName = seller.name;
    shortCode = seller.short_code;
  } catch (e) {
    // Name lookup is cosmetic; the token identity already connected.
    if (e instanceof DarazApiError) {
      logger.warn("[Daraz CB] seller lookup failed (non-fatal)", {
        status: e.status,
      });
    } else {
      logger.warn("[Daraz CB] seller lookup threw (non-fatal)", {}, toLogError(e));
    }
  }

  // ── Entitlement for new shops (reconnect exempt) ─────────────────
  try {
    await connectDB();
    const existing = await StoreModel.findOne({
      teamId: new mongoose.Types.ObjectId(teamId),
      platform: "daraz",
      externalShopId: sellerId,
      marketplaceId: region,
      isActive: true,
    })
      .select("_id")
      .lean();
    if (!existing) {
      const { checkEntitlement } = await import("@/lib/entitlements");
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) {
        logger.warn("[Daraz CB] store limit reached");
        return redirect("/onboarding?error=plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[Daraz CB] entitlement check failed", {}, toLogError(e));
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
        platform: "daraz",
        externalShopId: sellerId,
        marketplaceId: region,
      },
      {
        teamId: teamOid,
        name: shopName,
        platform: "daraz",
        externalShopId: sellerId,
        marketplaceId: region,
        currency: regionDef.currency,
        accessToken: encrypt(tokens.accessToken),
        refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        tokenExpiresAt: tokens.expiresIn
          ? new Date(Date.now() + tokens.expiresIn * 1000)
          : undefined,
        metadata: {
          darazRegion: region,
          brand: regionDef.brand,
          account: tokens.account,
          shortCode,
        },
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
          description: `Connected ${regionDef.label} shop: ${shopName}`,
          resourceType: "Store",
          resourceId: storeId,
        });
      }
    } catch (auditErr) {
      logger.warn("[Daraz CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
    }
  } catch (dbErr) {
    logger.error("[Daraz CB] DB upsert failed", toLogError(dbErr));
    return redirect("/onboarding?error=db_error");
  }

  // ── Initial backfill sync in the background ──────────────────────
  after(async () => {
    try {
      await syncDarazStore(storeId, teamId);
    } catch (e) {
      logger.error("[Daraz CB] background initial sync failed", toLogError(e), {
        storeId,
      });
    }
  });

  return redirect(
    `/onboarding?connected=daraz&shop=${encodeURIComponent(shopName)}`
  );
}
