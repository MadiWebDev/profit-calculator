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
  BIGCOMMERCE_NONCE_COOKIE,
  BigCommerceApiError,
  bigCommerceRedirectUri,
  exchangeBigCommerceCode,
  getBigCommerceStoreInfo,
  registerBigCommerceWebhooks,
} from "@/lib/bigcommerce";
import { syncBigCommerceStore } from "@/lib/sync/bigcommerce";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

/**
 * GET /api/stores/bigcommerce/callback
 *
 * BigCommerce redirects here after the merchant approves the app
 * install (this URL is also the app's registered Auth Callback).
 * Excluded from the auth middleware matcher — we validate the
 * HMAC-signed state + nonce cookie ourselves.
 *
 * Flow:
 *  1. Provider error / missing code → /onboarding?error=<code>.
 *     Missing state means a marketplace-initiated install: there is
 *     no GetProfitCalc team to attach the store to, so we say so
 *     honestly (error=bigcommerce_install_from_app) instead of
 *     exchanging the code into an orphan token. The merchant
 *     reconnects from GetProfitCalc onboarding/settings.
 *  2. Verify state HMAC + nonce cookie (oauth-state.ts, single-use).
 *  3. Exchange code (+ scope/context echoed from the callback) for
 *     the semi-permanent access token; parse stores/{store_hash}.
 *  4. GET /v2/store → name/currency/domain.
 *  5. Entitlement (stores.connect) for NEW stores only —
 *     reconnecting the same store is never blocked by the plan cap.
 *  6. Upsert Store { platform: bigcommerce, externalShopId:
 *     storeHash, encrypted token, no refresh/expiry }, audit
 *     store.connected, register the order webhook best-effort
 *     (ids in metadata for disconnect cleanup).
 *  7. after(): initial backfill sync (365d) in the background.
 *  8. Redirect /onboarding?connected=bigcommerce&shop=<name>.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const scope = searchParams.get("scope");
  const context = searchParams.get("context");
  const providerError = searchParams.get("error");

  if (providerError) {
    logger.warn("[BigCommerce CB] provider returned error", { providerError });
    return redirect(
      `/onboarding?error=${providerError === "access_denied" ? "bigcommerce_denied" : "bigcommerce_oauth_failed"}`
    );
  }
  if (!code) {
    logger.warn("[BigCommerce CB] missing code");
    return redirect("/onboarding?error=invalid_callback");
  }
  if (!state) {
    // Marketplace/control-panel install: no team binding in state.
    logger.warn("[BigCommerce CB] install without state (marketplace-initiated)");
    return redirect("/onboarding?error=bigcommerce_install_from_app");
  }
  if (!platformConfigured("bigcommerce")) {
    logger.error("[BigCommerce CB] BIGCOMMERCE_CLIENT_ID/SECRET not configured");
    return redirect("/onboarding?error=not_configured");
  }

  // ── Verify HMAC-signed state + nonce cookie ──────────────────────
  const decoded = await verifyOAuthState<{ teamId?: string; platform?: string }>(
    BIGCOMMERCE_NONCE_COOKIE,
    state
  );
  const teamId = decoded?.teamId ?? "";
  if (!decoded || !teamId || !mongoose.Types.ObjectId.isValid(teamId)) {
    logger.warn("[BigCommerce CB] invalid state");
    return redirect("/onboarding?error=invalid_state");
  }

  // ── Exchange code for the semi-permanent token ───────────────────
  let token;
  try {
    token = await exchangeBigCommerceCode({
      code,
      redirectUri: bigCommerceRedirectUri(SITE_URL),
      scope,
      context,
    });
  } catch (e) {
    logger.error("[BigCommerce CB] token exchange failed", toLogError(e));
    return redirect("/onboarding?error=token_exchange_failed");
  }

  // ── Resolve store identity ───────────────────────────────────────
  let shopName = `BigCommerce store ${token.storeHash}`;
  let currency = "USD";
  let domain: string | undefined;
  let secureUrl: string | undefined;
  try {
    const info = await getBigCommerceStoreInfo(token.storeHash, token.accessToken);
    if (info.name) shopName = info.name;
    if (info.currency) currency = info.currency.toUpperCase();
    domain = info.domain || undefined;
    secureUrl = info.secure_url || undefined;
  } catch (e) {
    if (e instanceof BigCommerceApiError) {
      logger.error("[BigCommerce CB] store lookup failed", { status: e.status, code: e.code });
    } else {
      logger.error("[BigCommerce CB] store lookup threw", toLogError(e));
    }
    return redirect("/onboarding?error=shop_lookup_failed");
  }

  // ── Entitlement for new stores (reconnect exempt) ────────────────
  let existingMetadata: Record<string, unknown> = {};
  try {
    await connectDB();
    const existing = await StoreModel.findOne({
      teamId: new mongoose.Types.ObjectId(teamId),
      platform: "bigcommerce",
      externalShopId: token.storeHash,
      isActive: true,
    })
      .select("_id metadata")
      .lean();
    if (existing) {
      existingMetadata = (existing.metadata ?? {}) as Record<string, unknown>;
    } else {
      const { checkEntitlement } = await import("@/lib/entitlements");
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) {
        logger.warn("[BigCommerce CB] store limit reached");
        return redirect("/onboarding?error=plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[BigCommerce CB] entitlement check failed", {}, toLogError(e));
    return redirect("/onboarding?error=plan_limit");
  }

  // ── Upsert Store with encrypted token ────────────────────────────
  let storeId: string;
  try {
    await connectDB();
    const teamOid = new mongoose.Types.ObjectId(teamId);
    const store = await StoreModel.findOneAndUpdate(
      { teamId: teamOid, platform: "bigcommerce", externalShopId: token.storeHash },
      {
        teamId: teamOid,
        name: shopName,
        platform: "bigcommerce",
        externalShopId: token.storeHash,
        domain,
        currency,
        accessToken: encrypt(token.accessToken),
        // Semi-permanent token: no refresh token, no expiry. Clear
        // both explicitly so a reconnect never leaves stale values.
        refreshToken: null,
        tokenExpiresAt: null,
        metadata: {
          ...existingMetadata,
          storeHash: token.storeHash,
          context: token.context,
          accountUuid: token.accountUuid,
          scope: token.scope ?? scope ?? undefined,
          secureUrl,
          bigcommerceUserId: token.userId,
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
          description: `Connected BigCommerce store: ${shopName}`,
          resourceType: "Store",
          resourceId: storeId,
        });
      }
    } catch (auditErr) {
      logger.warn("[BigCommerce CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
    }
  } catch (dbErr) {
    logger.error("[BigCommerce CB] DB upsert failed", toLogError(dbErr));
    return redirect("/onboarding?error=db_error");
  }

  // ── Register order webhook (best-effort; polling covers failure) ─
  const webhookIds = await registerBigCommerceWebhooks(
    token.storeHash,
    token.accessToken,
    storeId,
    SITE_URL
  ).catch(() => [] as number[]);
  if (webhookIds.length > 0) {
    await StoreModel.findByIdAndUpdate(storeId, {
      "metadata.webhookIds": webhookIds,
    }).catch((e) =>
      logger.warn("[BigCommerce CB] webhook id save failed (non-fatal)", { storeId }, toLogError(e))
    );
  }

  // ── Initial backfill sync in the background ──────────────────────
  after(async () => {
    try {
      await syncBigCommerceStore(storeId, teamId);
    } catch (e) {
      logger.error("[BigCommerce CB] background initial sync failed", toLogError(e), {
        storeId,
      });
    }
  });

  return redirect(
    `/onboarding?connected=bigcommerce&shop=${encodeURIComponent(shopName)}`
  );
}
