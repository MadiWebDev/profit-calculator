import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { issueOAuthNonce, encodeOAuthState } from "@/lib/oauth-state";
import {
  buildEbayAuthUrl,
  isValidEbayMarketplace,
  missingEbayEnvVars,
  DEFAULT_EBAY_MARKETPLACE,
} from "@/lib/ebay";

/**
 * POST /api/stores/ebay/auth
 *
 * Starts the eBay OAuth flow. Body: { marketplaceId?: "EBAY_US" | … }
 * (validated against the store-platform registry, default EBAY_US).
 * Returns { oauthUrl } — redirect_uri inside it is the RuName, not a
 * URL. When the app credentials are absent this answers 503 listing
 * exactly which EBAY_* vars are missing (honest not-configured state,
 * never a fake connect).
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

  const body = (await req.json().catch(() => ({}))) as {
    marketplaceId?: unknown;
    marketplace?: unknown;
  };
  const requested = body.marketplaceId ?? body.marketplace;
  if (requested !== undefined && !isValidEbayMarketplace(requested)) {
    return NextResponse.json(
      { error: `Unknown eBay marketplace: ${String(requested)}` },
      { status: 400 }
    );
  }
  const marketplaceId = isValidEbayMarketplace(requested)
    ? requested
    : DEFAULT_EBAY_MARKETPLACE;

  const missing = missingEbayEnvVars();
  if (missing.length > 0) {
    return NextResponse.json(
      {
        error:
          `eBay integration is not configured on this server ` +
          `(missing ${missing.join(", ")}).`,
        missing,
      },
      { status: 503 }
    );
  }

  // Plan-limit pre-check (Wave B2): block BEFORE sending the merchant
  // to the provider when the store cap is already reached — unless
  // they already have an active ebay store, in which case this may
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
          platform: "ebay",
          isActive: true,
        })
      : null;
    if (!hasActivePlatformStore) {
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) return ent.response;
    }
  }

  const nonce = await issueOAuthNonce("ebay_oauth_nonce");
  const state = encodeOAuthState({ teamId, marketplaceId }, nonce);
  const oauthUrl = buildEbayAuthUrl({
    clientId: process.env.EBAY_CLIENT_ID!,
    runame: process.env.EBAY_RUNAME!,
    state,
  });
  return NextResponse.json({ oauthUrl, marketplaceId });
}
