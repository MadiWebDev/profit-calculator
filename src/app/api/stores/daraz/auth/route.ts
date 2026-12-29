import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { encodeOAuthState, issueOAuthNonce } from "@/lib/oauth-state";
import { platformConfigured } from "@/lib/store-platforms";
import {
  DARAZ_NONCE_COOKIE,
  DARAZ_REGION_CODES,
  DARAZ_REGIONS,
  buildDarazAuthUrl,
  darazCredentials,
  darazMissingEnvVars,
  darazRedirectUri,
  isDarazRegion,
} from "@/lib/daraz";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/**
 * GET /api/stores/daraz/auth
 * Configuration probe for the onboarding UI: honest not-configured
 * state (with the exact missing env vars) plus the country choices
 * for the region selector, before the merchant clicks.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    configured: platformConfigured("daraz"),
    missingEnvVars: darazMissingEnvVars(),
    regions: DARAZ_REGION_CODES.map((code) => ({
      code,
      label: DARAZ_REGIONS[code].label,
      brand: DARAZ_REGIONS[code].brand,
      currency: DARAZ_REGIONS[code].currency,
    })),
  });
}

/**
 * POST /api/stores/daraz/auth  { region }
 *
 * Starts the Daraz/Lazada seller OAuth flow for one country:
 *  1. Session + teamId required.
 *  2. Honest 503 when DARAZ_APP_KEY / DARAZ_APP_SECRET are unset,
 *     listing the missing vars (no fake connect).
 *  3. Region validated against the registry (PK/BD/LK/NP/MM Daraz,
 *     SG/MY/TH/VN/PH/ID Lazada); state carries { teamId, region }
 *     HMAC-signed via oauth-state + nonce cookie.
 *  4. Returns the venture authorization URL.
 * Plan entitlement (stores.connect) is pre-checked here and
 * re-checked authoritatively at the callback.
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

  const creds = darazCredentials();
  if (!creds || !platformConfigured("daraz")) {
    const missing = darazMissingEnvVars();
    return NextResponse.json(
      {
        error:
          "Daraz integration is not configured on this server yet. " +
          `Missing environment variables: ${missing.join(", ")}.`,
        missingEnvVars: missing,
      },
      { status: 503 }
    );
  }

  const body = (await req.json().catch(() => ({}))) as { region?: unknown };
  if (!isDarazRegion(body.region)) {
    return NextResponse.json(
      { error: "Pick a valid Daraz/Lazada country." },
      { status: 400 }
    );
  }
  const region = body.region;

  // Plan-limit pre-check (Wave B2): block BEFORE sending the merchant
  // to the provider when the store cap is already reached — unless
  // they already have an active daraz store, in which case this may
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
          platform: "daraz",
          isActive: true,
        })
      : null;
    if (!hasActivePlatformStore) {
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) return ent.response;
    }
  }

  const nonce = await issueOAuthNonce(DARAZ_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "daraz", region }, nonce);

  const oauthUrl = buildDarazAuthUrl({
    region,
    appKey: creds.appKey,
    redirectUri: darazRedirectUri(SITE_URL),
    state,
  });

  return NextResponse.json({ oauthUrl });
}
