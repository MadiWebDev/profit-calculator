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
 * Plan entitlement (stores.connect) is enforced at the callback,
 * where the store identity is known and reconnects can be exempted.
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

  const nonce = await issueOAuthNonce(BIGCOMMERCE_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "bigcommerce" }, nonce);

  const oauthUrl = buildBigCommerceAuthUrl({
    clientId: creds.clientId,
    redirectUri: bigCommerceRedirectUri(SITE_URL),
    state,
  });

  return NextResponse.json({ oauthUrl });
}
