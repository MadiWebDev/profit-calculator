import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { encodeOAuthState, issueOAuthNonce } from "@/lib/oauth-state";
import { platformConfigured } from "@/lib/store-platforms";
import {
  TIKTOK_SHOP_NONCE_COOKIE,
  buildTikTokShopAuthUrl,
  tiktokShopCredentials,
  tiktokShopMissingEnvVars,
} from "@/lib/tiktokshop";

/**
 * GET /api/stores/tiktokshop/auth
 * Configuration probe for the onboarding UI: honest not-configured
 * state (with the exact missing env vars) before the merchant clicks.
 * `authFlow` tells the UI which authorize URL shape will be used:
 * "service_id" (public app) or "app_key" (custom app).
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const creds = tiktokShopCredentials();
  return NextResponse.json({
    configured: platformConfigured("tiktokshop"),
    missingEnvVars: tiktokShopMissingEnvVars(),
    authFlow: creds?.serviceId ? "service_id" : "app_key",
  });
}

/**
 * POST /api/stores/tiktokshop/auth
 *
 * Starts the TikTok Shop seller authorization flow:
 *  1. Session + teamId required.
 *  2. Honest 503 when TIKTOK_SHOP_APP_KEY / TIKTOK_SHOP_APP_SECRET
 *     are unset, listing the missing vars (no fake connect).
 *  3. Issues the state nonce cookie (oauth-state.ts); state is
 *     HMAC-signed.
 *  4. Returns the TikTok authorization URL. Optional JSON body
 *     { region: "US" } selects the US consent host for public
 *     (service_id) apps; other regions use the ROW host. The
 *     custom-app app_key URL is region-agnostic.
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

  const creds = tiktokShopCredentials();
  if (!creds || !platformConfigured("tiktokshop")) {
    const missing = tiktokShopMissingEnvVars();
    return NextResponse.json(
      {
        error:
          "TikTok Shop integration is not configured on this server yet. " +
          `Missing environment variables: ${missing.join(", ")}.`,
        missingEnvVars: missing,
      },
      { status: 503 }
    );
  }

  let region: string | undefined;
  try {
    const body = (await req.json()) as { region?: unknown };
    if (typeof body?.region === "string") region = body.region;
  } catch {
    // No/invalid JSON body — region hint is optional.
  }

  // Plan-limit pre-check (Wave B2): block BEFORE sending the merchant
  // to the provider when the store cap is already reached — unless
  // they already have an active tiktokshop store, in which case this may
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
          platform: "tiktokshop",
          isActive: true,
        })
      : null;
    if (!hasActivePlatformStore) {
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) return ent.response;
    }
  }

  const nonce = await issueOAuthNonce(TIKTOK_SHOP_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "tiktokshop" }, nonce);

  const oauthUrl = buildTikTokShopAuthUrl({ state, region, credentials: creds });

  return NextResponse.json({ oauthUrl });
}
