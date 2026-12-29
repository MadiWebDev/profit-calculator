import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { encodeOAuthState, issueOAuthNonce } from "@/lib/oauth-state";
import { platformConfigured } from "@/lib/store-platforms";
import {
  BIGCOMMERCE_NONCE_COOKIE,
  bigCommerceCredentials,
  bigCommerceMissingEnvVars,
  bigCommerceRedirectUri,
  buildBigCommerceAuthUrl,
} from "@/lib/bigcommerce";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/**
 * GET /api/stores/bigcommerce/auth
 * Configuration probe for the onboarding UI: honest not-configured
 * state (with the exact missing env vars) before the merchant clicks.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    configured: platformConfigured("bigcommerce"),
    missingEnvVars: bigCommerceMissingEnvVars(),
  });
}

/**
 * POST /api/stores/bigcommerce/auth
 *
 * Starts the BigCommerce single-click app OAuth flow from
 * GetProfitCalc (direct installation link):
 *  1. Session + teamId required.
 *  2. Honest 503 when BIGCOMMERCE_CLIENT_ID / _SECRET are unset,
 *     listing the missing vars (no fake connect).
 *  3. Issues the state nonce cookie (oauth-state.ts); state is
 *     HMAC-signed and carries the teamId, because a
 *     marketplace-initiated install arrives with no team binding.
 *  4. Returns the BigCommerce authorize URL (read-only scopes).
 * Plan entitlement (stores.connect) is pre-checked here and
 * re-checked authoritatively at the callback.
 */
export async function POST() {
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

  const creds = bigCommerceCredentials();
  if (!creds || !platformConfigured("bigcommerce")) {
    const missing = bigCommerceMissingEnvVars();
    return NextResponse.json(
      {
        error:
          "BigCommerce integration is not configured on this server yet. " +
          `Missing environment variables: ${missing.join(", ")}.`,
        missingEnvVars: missing,
      },
      { status: 503 }
    );
  }

  // Plan-limit pre-check (Wave B2): block BEFORE sending the merchant
  // to the provider when the store cap is already reached — unless
  // they already have an active bigcommerce store, in which case this may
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
          platform: "bigcommerce",
          isActive: true,
        })
      : null;
    if (!hasActivePlatformStore) {
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) return ent.response;
    }
  }

  const nonce = await issueOAuthNonce(BIGCOMMERCE_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "bigcommerce" }, nonce);

  const oauthUrl = buildBigCommerceAuthUrl({
    clientId: creds.clientId,
    redirectUri: bigCommerceRedirectUri(SITE_URL),
    state,
  });

  return NextResponse.json({ oauthUrl });
}
