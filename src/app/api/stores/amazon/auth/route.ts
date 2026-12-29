import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { issueOAuthNonce, encodeOAuthState } from "@/lib/oauth-state";
import { missingEnvVars } from "@/lib/store-platforms";
import {
  AMAZON_MARKETPLACES,
  buildAmazonConsentUrl,
  isAmazonRegion,
  isValidAmazonMarketplace,
} from "@/lib/amazon";

/**
 * GET /api/stores/amazon/auth
 *
 * Connect-flow status for the onboarding UI: whether the SP-API app
 * credentials are configured (and exactly which env vars are missing when
 * they are not), plus the region/marketplace choices from the registry.
 * Authenticated — env var names are not secret, but there is no reason to
 * publish deployment configuration anonymously.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const missing = missingEnvVars("amazon");
  return NextResponse.json({
    configured: missing.length === 0,
    missingEnvVars: missing,
    regions: ["na", "eu", "fe"],
    marketplaces: AMAZON_MARKETPLACES,
  });
}

/**
 * POST /api/stores/amazon/auth  { region, marketplaceId }
 *
 * Starts the Seller Central consent flow. The seller picks region +
 * marketplace first (SP-API data is regional; one connection = one
 * marketplace), both validated against the registry. State carries
 * { teamId, region, marketplaceId } HMAC-signed via oauth-state.
 * Returns { oauthUrl } for the client to redirect to, or an honest 503
 * listing the missing env vars when the app is not configured.
 */
export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const teamId = (session.user as { teamId?: string }).teamId;
  if (!teamId) {
    return NextResponse.json(
      { error: "Your account has no workspace. Please complete registration." },
      { status: 400 }
    );
  }

  const missing = missingEnvVars("amazon");
  if (missing.length > 0) {
    return NextResponse.json(
      {
        error:
          `Amazon integration is not configured on this server. ` +
          `Missing: ${missing.join(", ")}. See docs/STORE_INTEGRATIONS.md.`,
        code: "not_configured",
        missingEnvVars: missing,
      },
      { status: 503 }
    );
  }

  const body = (await req.json().catch(() => ({}))) as {
    region?: unknown;
    marketplaceId?: unknown;
  };
  const { region, marketplaceId } = body;
  if (!isAmazonRegion(region) || !isValidAmazonMarketplace(region, marketplaceId)) {
    return NextResponse.json(
      { error: "Pick a valid Amazon region and a marketplace in that region." },
      { status: 400 }
    );
  }

  // Plan-limit pre-check (Wave B2): block BEFORE sending the merchant
  // to the provider when the store cap is already reached — unless
  // they already have an active amazon store, in which case this may
  // be a reconnect/token refresh of that store (the auth route cannot
  // know which shop they will pick). The callback, which knows the
  // shop identity, remains authoritative and re-checks. These POST
  // routes return JSON for the onboarding UI, so the block is the 402
  // entitlement body (json.error is displayed), not a redirect a
  // fetch() would silently follow to HTML.
  {
    const { checkEntitlement } = await import("@/lib/entitlements");
    const { connectDB } = await import("@/lib/db");
    const { default: StoreModel } = await import("@/models/Store");
    const mongoose = (await import("mongoose")).default;
    await connectDB();
    const hasActivePlatformStore = mongoose.Types.ObjectId.isValid(teamId)
      ? await StoreModel.exists({
          teamId: new mongoose.Types.ObjectId(teamId),
          platform: "amazon",
          isActive: true,
        })
      : null;
    if (!hasActivePlatformStore) {
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) return ent.response;
    }
  }

  const nonce = await issueOAuthNonce("amazon_oauth_nonce");
  const state = encodeOAuthState({ teamId, region, marketplaceId }, nonce);

  const oauthUrl = buildAmazonConsentUrl({
    region,
    applicationId: process.env.AMAZON_SP_API_APP_ID as string,
    state,
    // Draft apps (pre-review) need version=beta; public apps must omit it.
    version: process.env.AMAZON_SP_API_APP_VERSION,
  });

  return NextResponse.json({ oauthUrl });
}
