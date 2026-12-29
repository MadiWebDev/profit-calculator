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
  TIKTOK_SHOP_NONCE_COOKIE,
  TikTokShopApiError,
  exchangeTikTokShopCode,
  getTikTokShopAuthorizedShops,
} from "@/lib/tiktokshop";
import { syncTikTokShopStore } from "@/lib/sync/tiktokshop";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

/**
 * GET /api/stores/tiktokshop/callback
 *
 * TikTok redirects here after the seller authorises (or declines).
 * Excluded from the auth middleware matcher — we validate the
 * HMAC-signed state + nonce cookie ourselves.
 *
 * Flow:
 *  1. Provider error / missing code+state → /onboarding?error=<code>.
 *     (TikTok sends code=null&error=auth_denied on rejection.)
 *  2. Verify state HMAC + nonce cookie (oauth-state.ts, single-use).
 *  3. Exchange code for tokens (access ~7d, refresh rotating — both
 *     stored encrypted).
 *  4. GET /authorization/202309/shops → every shop this authorization
 *     covers (id, name, region, cipher).
 *  5. Entitlement (stores.connect) for NEW shops only — reconnecting
 *     an already-connected shop is never blocked by the plan cap.
 *  6. Upsert one Store per shop { platform: tiktokshop,
 *     externalShopId: shop id, marketplaceId: region, encrypted
 *     tokens + expiry, metadata: { shopCipher, region, openId, … } }.
 *     Region lives in marketplaceId/metadata because Store.region is
 *     the Amazon na/eu/fe enum. All shops of one authorization share
 *     the token pair (metadata.openId groups them for refresh).
 *  7. Audit store.connected per shop.
 *  8. after(): initial backfill sync (365d) per shop, sequentially.
 *  9. Redirect /onboarding?connected=tiktokshop&shop=<name>.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const providerError = searchParams.get("error");

  if (providerError || code === "null") {
    logger.warn("[TikTokShop CB] provider returned error", { providerError });
    return redirect(
      `/onboarding?error=${providerError === "auth_denied" ? "tiktokshop_denied" : "tiktokshop_oauth_failed"}`
    );
  }
  if (!code || !state) {
    logger.warn("[TikTokShop CB] missing code/state");
    return redirect("/onboarding?error=invalid_callback");
  }
  if (!platformConfigured("tiktokshop")) {
    logger.error("[TikTokShop CB] TIKTOK_SHOP_APP_KEY/SECRET not configured");
    return redirect("/onboarding?error=not_configured");
  }

  // ── Verify HMAC-signed state + nonce cookie ──────────────────────
  const decoded = await verifyOAuthState<{ teamId?: string; platform?: string }>(
    TIKTOK_SHOP_NONCE_COOKIE,
    state
  );
  const teamId = decoded?.teamId ?? "";
  if (!decoded || !teamId || !mongoose.Types.ObjectId.isValid(teamId)) {
    logger.warn("[TikTokShop CB] invalid state");
    return redirect("/onboarding?error=invalid_state");
  }

  // ── Exchange code for tokens ─────────────────────────────────────
  let tokens;
  try {
    tokens = await exchangeTikTokShopCode(code);
  } catch (e) {
    logger.error("[TikTokShop CB] token exchange failed", toLogError(e));
    return redirect("/onboarding?error=token_exchange_failed");
  }

  // ── Resolve authorized shops ─────────────────────────────────────
  let shops;
  try {
    shops = await getTikTokShopAuthorizedShops(tokens.accessToken);
  } catch (e) {
    if (e instanceof TikTokShopApiError) {
      logger.error("[TikTokShop CB] authorized-shops lookup failed", { status: e.status });
    } else {
      logger.error("[TikTokShop CB] authorized-shops lookup threw", toLogError(e));
    }
    return redirect("/onboarding?error=shop_lookup_failed");
  }
  if (shops.length === 0) {
    logger.warn("[TikTokShop CB] authorization covers no shops");
    return redirect("/onboarding?error=no_tiktokshop_shop");
  }

  // ── Entitlement for new shops (reconnect exempt) ─────────────────
  const teamOid = new mongoose.Types.ObjectId(teamId);
  try {
    await connectDB();
    const existing = await StoreModel.find({
      teamId: teamOid,
      platform: "tiktokshop",
      externalShopId: { $in: shops.map((s) => s.shopId) },
      isActive: true,
    })
      .select("externalShopId")
      .lean();
    const existingIds = new Set(existing.map((s) => s.externalShopId));
    // One authorization can cover several shops: the cap charge is the
    // number of NEW shops (not already active), not a flat 1 — a
    // 3-shop authorization on a 1-slot plan must not slip through.
    const newShopCount = shops.filter((s) => !existingIds.has(s.shopId)).length;
    if (newShopCount > 0) {
      const { checkEntitlement } = await import("@/lib/entitlements");
      const ent = await checkEntitlement(teamId, "stores.connect", {
        count: newShopCount,
      });
      if ("response" in ent) {
        logger.warn("[TikTokShop CB] store limit reached");
        return redirect("/onboarding?error=plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[TikTokShop CB] entitlement check failed", {}, toLogError(e));
    return redirect("/onboarding?error=plan_limit");
  }

  // ── Upsert one Store per authorized shop ─────────────────────────
  const storeIds: string[] = [];
  try {
    await connectDB();
    for (const shop of shops) {
      const store = await StoreModel.findOneAndUpdate(
        { teamId: teamOid, platform: "tiktokshop", externalShopId: shop.shopId },
        {
          teamId: teamOid,
          name: shop.name,
          platform: "tiktokshop",
          externalShopId: shop.shopId,
          // Region code (US/GB/ID/…) — Store.region is Amazon's
          // na/eu/fe enum, so the market lives here + in metadata.
          marketplaceId: shop.region,
          accessToken: encrypt(tokens.accessToken),
          refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
          tokenExpiresAt: tokens.accessTokenExpiresAt,
          metadata: {
            shopCipher: shop.cipher,
            region: shop.region,
            openId: tokens.openId,
            sellerName: tokens.sellerName,
            sellerBaseRegion: tokens.sellerBaseRegion,
            grantedScopes: tokens.grantedScopes,
          },
          syncStatus: "syncing",
          syncError: null,
          isActive: true,
        },
        { upsert: true, new: true }
      );
      storeIds.push(store._id.toString());

      try {
        const session = await auth();
        const userId = (session?.user as { id?: string } | undefined)?.id;
        if (userId && mongoose.Types.ObjectId.isValid(userId)) {
          await logAudit({
            teamId: teamOid,
            userId: new mongoose.Types.ObjectId(userId),
            action: "store.connected",
            description: `Connected TikTok Shop: ${shop.name}`,
            resourceType: "Store",
            resourceId: store._id.toString(),
          });
        }
      } catch (auditErr) {
        logger.warn("[TikTokShop CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
      }
    }
  } catch (dbErr) {
    logger.error("[TikTokShop CB] DB upsert failed", toLogError(dbErr));
    return redirect("/onboarding?error=db_error");
  }

  // ── Initial backfill sync per shop in the background ─────────────
  after(async () => {
    for (const storeId of storeIds) {
      try {
        await syncTikTokShopStore(storeId, teamId);
      } catch (e) {
        logger.error("[TikTokShop CB] background initial sync failed", toLogError(e), {
          storeId,
        });
      }
    }
  });

  return redirect(
    `/onboarding?connected=tiktokshop&shop=${encodeURIComponent(shops[0].name)}`
  );
}
