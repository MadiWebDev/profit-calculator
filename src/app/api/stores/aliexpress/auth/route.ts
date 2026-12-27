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
 * Plan entitlement (stores.connect) is enforced at the callback,
 * where the seller identity is known and reconnects can be exempted.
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

  const nonce = await issueOAuthNonce(ALIEXPRESS_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "aliexpress" }, nonce);

  const oauthUrl = buildAliExpressAuthUrl({
    appKey: creds.appKey,
    redirectUri: aliexpressRedirectUri(SITE_URL),
    state,
  });

  return NextResponse.json({ oauthUrl });
}
