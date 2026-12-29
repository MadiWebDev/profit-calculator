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
  ALIEXPRESS_NONCE_COOKIE,
  AliExpressApiError,
  exchangeAliExpressCode,
} from "@/lib/aliexpress";
import { syncAliExpressStore } from "@/lib/sync/aliexpress";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

/**
 * GET /api/stores/aliexpress/callback
 *
 * AliExpress redirects here after the seller authorises (or declines)
 * with a short-lived `code` (~30 min) and our `state`. Excluded from
 * the auth middleware matcher — we validate the HMAC-signed state +
 * nonce cookie ourselves.
 *
 * Flow:
 *  1. Provider error / missing code+state → /onboarding?error=<code>.
 *  2. Verify state HMAC + nonce cookie (oauth-state.ts, single-use).
 *  3. Exchange code for tokens via the signed
 *     /rest/auth/token/create call (both tokens stored encrypted;
 *     expiry honours the returned expires_in).
 *  4. Seller identity comes from the token response
 *     (account_id / user_id). No verified shop-info method name is
 *     wired yet, so the store name falls back to the account label
 *     and currency is left unset (orders carry their own currency) —
 *     never invented.
 *  5. Entitlement (stores.connect) for NEW shops only — reconnecting
 *     the same shop is never blocked by the plan cap.
 *  6. Upsert Store { platform: aliexpress, externalShopId, encrypted
 *     tokens + expiry }, audit store.connected.
 *  7. after(): initial backfill sync (365d) in the background.
 *  8. Redirect /onboarding?connected=aliexpress&shop=<name>.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const providerError = searchParams.get("error");

  if (providerError) {
    logger.warn("[AliExpress CB] provider returned error", { providerError });
    return redirect(
      `/onboarding?error=${providerError === "access_denied" ? "aliexpress_denied" : "aliexpress_oauth_failed"}`
    );
  }
  if (!code || !state) {
    logger.warn("[AliExpress CB] missing code/state");
    return redirect("/onboarding?error=invalid_callback");
  }
  if (!platformConfigured("aliexpress")) {
    logger.error("[AliExpress CB] ALIEXPRESS_APP_KEY/SECRET not configured");
    return redirect("/onboarding?error=not_configured");
  }

  // ── Verify HMAC-signed state + nonce cookie ──────────────────────
  const decoded = await verifyOAuthState<{ teamId?: string; platform?: string }>(
    ALIEXPRESS_NONCE_COOKIE,
    state
  );
  const teamId = decoded?.teamId ?? "";
  if (!decoded || !teamId || !mongoose.Types.ObjectId.isValid(teamId)) {
    logger.warn("[AliExpress CB] invalid state");
    return redirect("/onboarding?error=invalid_state");
  }

  // ── Exchange code for tokens (signed /auth/token/create) ─────────
  let tokens;
  try {
    tokens = await exchangeAliExpressCode(code);
  } catch (e) {
    if (e instanceof AliExpressApiError) {
      logger.error("[AliExpress CB] token exchange failed", {
        code: e.code,
        providerCode: e.providerCode,
      });
    } else {
      logger.error("[AliExpress CB] token exchange threw", toLogError(e));
    }
    return redirect("/onboarding?error=token_exchange_failed");
  }

  // ── Seller identity from the token response ──────────────────────
  const shopId = tokens.accountId ?? tokens.userId;
  if (!shopId) {
    logger.warn("[AliExpress CB] token response carried no seller identity");
    return redirect("/onboarding?error=no_aliexpress_shop");
  }
  const shopName = tokens.account ?? `AliExpress shop ${shopId}`;

  // ── Entitlement for new shops (reconnect exempt) ─────────────────
  try {
    await connectDB();
    const existing = await StoreModel.findOne({
      teamId: new mongoose.Types.ObjectId(teamId),
      platform: "aliexpress",
      externalShopId: shopId,
      isActive: true,
    })
      .select("_id")
      .lean();
    if (!existing) {
      const { checkEntitlement } = await import("@/lib/entitlements");
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) {
        logger.warn("[AliExpress CB] store limit reached");
        return redirect("/onboarding?error=plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[AliExpress CB] entitlement check failed", {}, toLogError(e));
    return redirect("/onboarding?error=plan_limit");
  }

  // ── Upsert Store with encrypted tokens ───────────────────────────
  let storeId: string;
  try {
    await connectDB();
    const teamOid = new mongoose.Types.ObjectId(teamId);
    const store = await StoreModel.findOneAndUpdate(
      { teamId: teamOid, platform: "aliexpress", externalShopId: shopId },
      {
        teamId: teamOid,
        name: shopName,
        platform: "aliexpress",
        externalShopId: shopId,
        // Currency intentionally unset: no verified shop-info call is
        // wired, and each order carries its own currency. A silent
        // "USD" would mislabel non-USD shops (see models/Store.ts).
        accessToken: encrypt(tokens.accessToken),
        refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        tokenExpiresAt: tokens.expiresIn
          ? new Date(Date.now() + tokens.expiresIn * 1000)
          : undefined,
        metadata: {
          aliexpressAccountId: tokens.accountId,
          aliexpressUserId: tokens.userId,
          // Non-secret: when the refresh window ends the seller must
          // re-authorize (refresh does not extend it).
          refreshTokenExpiresAt: tokens.refreshExpiresIn
            ? new Date(Date.now() + tokens.refreshExpiresIn * 1000).toISOString()
            : undefined,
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
          description: `Connected AliExpress shop: ${shopName}`,
          resourceType: "Store",
          resourceId: storeId,
        });
      }
    } catch (auditErr) {
      logger.warn("[AliExpress CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
    }
  } catch (dbErr) {
    logger.error("[AliExpress CB] DB upsert failed", toLogError(dbErr));
    return redirect("/onboarding?error=db_error");
  }

  // ── Initial backfill sync in the background ──────────────────────
  after(async () => {
    try {
      await syncAliExpressStore(storeId, teamId);
    } catch (e) {
      logger.error("[AliExpress CB] background initial sync failed", toLogError(e), {
        storeId,
      });
    }
  });

  return redirect(
    `/onboarding?connected=aliexpress&shop=${encodeURIComponent(shopName)}`
  );
}
