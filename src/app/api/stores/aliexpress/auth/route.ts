import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { encodeOAuthState, issueOAuthNonce } from "@/lib/oauth-state";
import { platformConfigured } from "@/lib/store-platforms";
import {
  ALIEXPRESS_NONCE_COOKIE,
  aliexpressCredentials,
  aliexpressMissingEnvVars,
  aliexpressRedirectUri,
  buildAliExpressAuthUrl,
} from "@/lib/aliexpress";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/**
 * GET /api/stores/aliexpress/auth
 * Configuration probe for the onboarding UI: honest not-configured
 * state (with the exact missing env vars) before the merchant clicks.
 * Note: env vars present only means an app key/secret exist — seller
 * API access additionally needs AliExpress developer/app-category
 * approval and active API permission groups (see src/lib/aliexpress.ts).
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    configured: platformConfigured("aliexpress"),
    missingEnvVars: aliexpressMissingEnvVars(),
  });
}

/**
 * POST /api/stores/aliexpress/auth
 *
 * Starts the AliExpress OAuth authorization-code flow:
 *  1. Session + teamId required.
 *  2. Honest 503 when ALIEXPRESS_APP_KEY / ALIEXPRESS_APP_SECRET are
 *     unset, listing the missing vars (no fake connect).
 *  3. Issues the state nonce cookie (oauth-state.ts); state is
 *     HMAC-signed. AliExpress has no PKCE.
 *  4. Returns the AliExpress authorization URL
 *     (api-sg.aliexpress.com/oauth/authorize, force_auth=true).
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

  const creds = aliexpressCredentials();
  if (!creds || !platformConfigured("aliexpress")) {
    const missing = aliexpressMissingEnvVars();
    return NextResponse.json(
      {
        error:
          "AliExpress integration is not configured on this server yet. " +
          `Missing environment variables: ${missing.join(", ")}.`,
        missingEnvVars: missing,
      },
      { status: 503 }
    );
  }

  // Plan-limit pre-check (Wave B2): block BEFORE sending the merchant
  // to the provider when the store cap is already reached — unless
  // they already have an active aliexpress store, in which case this may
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
          platform: "aliexpress",
          isActive: true,
        })
      : null;
    if (!hasActivePlatformStore) {
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) return ent.response;
    }
  }

  const nonce = await issueOAuthNonce(ALIEXPRESS_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "aliexpress" }, nonce);

  const oauthUrl = buildAliExpressAuthUrl({
    appKey: creds.appKey,
    redirectUri: aliexpressRedirectUri(SITE_URL),
    state,
  });

  return NextResponse.json({ oauthUrl });
}
