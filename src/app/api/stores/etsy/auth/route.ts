import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { auth } from "@/lib/auth";
import { encodeOAuthState, issueOAuthNonce } from "@/lib/oauth-state";
import { platformConfigured } from "@/lib/store-platforms";
import {
  ETSY_NONCE_COOKIE,
  ETSY_PKCE_COOKIE,
  buildEtsyAuthUrl,
  etsyCredentials,
  etsyMissingEnvVars,
  etsyRedirectUri,
  generatePkce,
} from "@/lib/etsy";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/**
 * GET /api/stores/etsy/auth
 * Configuration probe for the onboarding UI: honest not-configured
 * state (with the exact missing env vars) before the merchant clicks.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    configured: platformConfigured("etsy"),
    missingEnvVars: etsyMissingEnvVars(),
  });
}

/**
 * POST /api/stores/etsy/auth
 *
 * Starts the Etsy OAuth2 + PKCE flow:
 *  1. Session + teamId required.
 *  2. Honest 503 when ETSY_CLIENT_ID / ETSY_CLIENT_SECRET are unset,
 *     listing the missing vars (no fake connect).
 *  3. Issues the state nonce cookie (oauth-state.ts) and the PKCE
 *     verifier cookie (HttpOnly, lax, 10 min); state is HMAC-signed.
 *  4. Returns the Etsy authorization URL (S256 challenge).
 * Plan entitlement (stores.connect) is enforced at the callback,
 * where the shop identity is known and reconnects can be exempted.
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

  const creds = etsyCredentials();
  if (!creds || !platformConfigured("etsy")) {
    const missing = etsyMissingEnvVars();
    return NextResponse.json(
      {
        error:
          "Etsy integration is not configured on this server yet. " +
          `Missing environment variables: ${missing.join(", ")}.`,
        missingEnvVars: missing,
      },
      { status: 503 }
    );
  }

  const nonce = await issueOAuthNonce(ETSY_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "etsy" }, nonce);

  const { verifier, challenge } = generatePkce();
  const cookieStore = await cookies();
  cookieStore.set(ETSY_PKCE_COOKIE, verifier, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 600, // 10 minutes, same window as the nonce
  });

  const oauthUrl = buildEtsyAuthUrl({
    clientId: creds.clientId,
    redirectUri: etsyRedirectUri(SITE_URL),
    state,
    codeChallenge: challenge,
  });

  return NextResponse.json({ oauthUrl });
}
