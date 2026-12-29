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
import { missingEnvVars, STORE_PLATFORMS } from "@/lib/store-platforms";
import {
  AmazonClient,
  exchangeAmazonCode,
  findAmazonMarketplace,
  getAmazonMarketplaceParticipations,
  isAmazonRegion,
  isValidAmazonMarketplace,
} from "@/lib/amazon";
import { syncAmazonStore } from "@/lib/sync/amazon";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function redirect(path: string) {
  return NextResponse.redirect(new URL(path, SITE_URL));
}

function errorRedirect(code: string) {
  return redirect(`/onboarding?error=${code}&platform=amazon`);
}

interface AmazonOAuthState extends Record<string, unknown> {
  teamId?: string;
  region?: string;
  marketplaceId?: string;
}

/**
 * GET /api/stores/amazon/callback
 *
 * Seller Central redirects here after consent with `spapi_oauth_code`,
 * `selling_partner_id` and our `state`. Excluded from the auth middleware
 * matcher (foundation) — we validate the HMAC state + nonce ourselves.
 *
 * Flow: verify state → entitlement (reconnect of the same seller +
 * marketplace exempt) → LWA code exchange → Sellers API participation
 * check for the chosen marketplace (also yields store name + currency) →
 * upsert Store with encrypted tokens → audit → after() initial sync →
 * redirect /onboarding?connected=amazon&shop=<name>.
 * Error codes mirror Shopify's (invalid_callback, invalid_state,
 * csrf_mismatch via state verification, plan_limit,
 * token_exchange_failed, not_configured, db_error) plus
 * marketplace_not_participating.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("spapi_oauth_code");
  const sellingPartnerId = searchParams.get("selling_partner_id");
  const state = searchParams.get("state");

  if (!code || !sellingPartnerId || !state) {
    logger.warn("[Amazon CB] missing params");
    return errorRedirect("invalid_callback");
  }

  const decoded = await verifyOAuthState<AmazonOAuthState>(
    "amazon_oauth_nonce",
    state
  );
  if (!decoded) {
    logger.warn("[Amazon CB] state verification failed");
    return errorRedirect("invalid_state");
  }
  const { teamId, region, marketplaceId } = decoded;
  if (
    !teamId ||
    !mongoose.Types.ObjectId.isValid(teamId) ||
    !isAmazonRegion(region) ||
    !isValidAmazonMarketplace(region, marketplaceId)
  ) {
    logger.warn("[Amazon CB] incomplete/invalid state payload");
    return errorRedirect("invalid_state");
  }

  if (missingEnvVars("amazon").length > 0) {
    logger.error("[Amazon CB] Amazon SP-API env vars not configured");
    return errorRedirect("not_configured");
  }

  // ── Plan limit: connected stores (same seller+marketplace reconnect exempt)
  try {
    await connectDB();
    const existing = await StoreModel.findOne({
      teamId: new mongoose.Types.ObjectId(teamId),
      platform: "amazon",
      externalShopId: sellingPartnerId,
      marketplaceId,
      isActive: true,
    })
      .select("_id")
      .lean();
    if (!existing) {
      const { checkEntitlement } = await import("@/lib/entitlements");
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) {
        logger.warn("[Amazon CB] store limit reached");
        return errorRedirect("plan_limit");
      }
    }
  } catch (e) {
    // Fail closed (Wave B2): a broken entitlement read must not
    // wave a connect past the plan cap. The merchant can retry;
    // plan_limit is the honest, UI-known outcome.
    logger.warn("[Amazon CB] entitlement check failed", {}, toLogError(e));
    return errorRedirect("plan_limit");
  }

  // ── LWA code exchange ───────────────────────────────────────────────────
  const redirectUri = `${SITE_URL}${STORE_PLATFORMS.amazon.callbackPath}`;
  let tokens;
  try {
    tokens = await exchangeAmazonCode(code, redirectUri);
  } catch (e) {
    logger.error("[Amazon CB] token exchange failed", toLogError(e));
    return errorRedirect("token_exchange_failed");
  }
  if (!tokens.refreshToken) {
    // Without a refresh token the connection dies in an hour — treat as a
    // failed exchange rather than storing a doomed connection.
    logger.error("[Amazon CB] no refresh_token in LWA response");
    return errorRedirect("token_exchange_failed");
  }

  // ── Validate marketplace participation; get store name + currency ──────
  const marketplace = findAmazonMarketplace(marketplaceId);
  let storeName = marketplace?.label ?? "Amazon";
  let currency = marketplace?.currency ?? "USD";
  try {
    const client = new AmazonClient(region, tokens.accessToken);
    const participations = await getAmazonMarketplaceParticipations(client);
    const match = (participations.payload ?? []).find(
      (p) => p.marketplace?.id === marketplaceId
    );
    if (!match || match.participation?.isParticipating === false) {
      logger.warn("[Amazon CB] seller not participating in chosen marketplace", {
        marketplaceId,
      });
      return errorRedirect("marketplace_not_participating");
    }
    if (match.storeName) storeName = match.storeName;
    if (match.marketplace?.defaultCurrencyCode) {
      currency = match.marketplace.defaultCurrencyCode;
    }
  } catch (e) {
    logger.error("[Amazon CB] marketplace participations check failed", toLogError(e));
    return errorRedirect("token_exchange_failed");
  }

  // ── Upsert Store ────────────────────────────────────────────────────────
  let storeId: string;
  try {
    await connectDB();
    const teamOid = new mongoose.Types.ObjectId(teamId);
    const store = await StoreModel.findOneAndUpdate(
      {
        teamId: teamOid,
        platform: "amazon",
        externalShopId: sellingPartnerId,
        marketplaceId,
      },
      {
        teamId: teamOid,
        name: storeName,
        platform: "amazon",
        externalShopId: sellingPartnerId,
        marketplaceId,
        region,
        accessToken: encrypt(tokens.accessToken),
        refreshToken: encrypt(tokens.refreshToken),
        tokenExpiresAt: new Date(Date.now() + tokens.expiresIn * 1000),
        currency,
        metadata: {
          marketplaceLabel: marketplace?.label,
          storeName,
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
          description: `Connected Amazon store: ${storeName} (${marketplace?.label ?? marketplaceId})`,
          resourceType: "Store",
          resourceId: storeId,
        });
      }
    } catch (auditErr) {
      logger.warn("[Amazon CB] audit log failed (non-fatal)", {}, toLogError(auditErr));
    }
  } catch (dbErr) {
    logger.error("[Amazon CB] DB upsert failed", toLogError(dbErr));
    return errorRedirect("db_error");
  }

  // ── Initial sync in the background (365d backfill + fee window) ────────
  after(async () => {
    try {
      await syncAmazonStore(storeId, teamId);
    } catch (e) {
      logger.error("[Amazon CB] background initial sync failed", toLogError(e), { storeId });
    }
  });

  return redirect(
    `/onboarding?connected=amazon&shop=${encodeURIComponent(storeName)}`
  );
}
