import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { encodeOAuthState, issueOAuthNonce } from "@/lib/oauth-state";
import { platformConfigured } from "@/lib/store-platforms";
import {
  WALMART_NONCE_COOKIE,
  buildWalmartAuthUrl,
  isWalmartMarket,
  marketFromClientType,
  walmartCredentials,
  walmartMissingEnvVars,
  walmartRedirectUri,
  type WalmartMarket,
} from "@/lib/walmart";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/**
 * GET /api/stores/walmart/auth
 * Configuration probe for the onboarding UI: honest not-configured
 * state (with the exact missing env vars) before the merchant clicks.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    configured: platformConfigured("walmart"),
    missingEnvVars: walmartMissingEnvVars(),
  });
}

/**
 * POST /api/stores/walmart/auth
 *
 * Starts the Walmart Solution Provider OAuth 2.0 flow (partner-site
 * entry). Body (all optional): { market?: "us"|"ca"|"mx",
 * clientType?: "seller"|"seller-ca"|"seller-mx",
 * walmartCallbackUri?: string } — the last two are what Walmart
 * appends when the seller starts from Seller Center Apps → Connect
 * and lands on our App Log-in URL; walmartCallbackUri is honoured
 * only for https *.wal-mart.com / *.walmart.com hosts.
 *
 *  1. Session + teamId required.
 *  2. Honest 503 when WALMART_CLIENT_ID / WALMART_CLIENT_SECRET are
 *     unset, listing the missing vars (no fake connect).
 *  3. Issues the state nonce cookie (oauth-state.ts); state is
 *     HMAC-signed and carries teamId + market for the callback.
 *  4. Returns the Walmart authorization URL.
 * Plan entitlement (stores.connect) is pre-checked here and
 * re-checked authoritatively at the callback.
 */
export async function POST(req: NextRequest) {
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

  const creds = walmartCredentials();
  if (!creds || !platformConfigured("walmart")) {
    const missing = walmartMissingEnvVars();
    return NextResponse.json(
      {
        error:
          "Walmart integration is not configured on this server yet. " +
          `Missing environment variables: ${missing.join(", ")}.`,
        missingEnvVars: missing,
      },
      { status: 503 }
    );
  }

  const body = (await req.json().catch(() => ({}))) as {
    market?: unknown;
    clientType?: unknown;
    walmartCallbackUri?: unknown;
  };
  const market: WalmartMarket = isWalmartMarket(body.market)
    ? body.market
    : (marketFromClientType(
        typeof body.clientType === "string" ? body.clientType : null
      ) ?? "us");

  // Plan-limit pre-check (Wave B2): block BEFORE sending the merchant
  // to the provider when the store cap is already reached — unless
  // they already have an active walmart store, in which case this may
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
          platform: "walmart",
          isActive: true,
        })
      : null;
    if (!hasActivePlatformStore) {
      const ent = await checkEntitlement(teamId, "stores.connect");
      if ("response" in ent) return ent.response;
    }
  }

  const nonce = await issueOAuthNonce(WALMART_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "walmart", market }, nonce);

  const oauthUrl = buildWalmartAuthUrl({
    clientId: creds.clientId,
    redirectUri: walmartRedirectUri(SITE_URL),
    state,
    market,
    walmartCallbackUri:
      typeof body.walmartCallbackUri === "string"
        ? body.walmartCallbackUri
        : null,
  });

  return NextResponse.json({ oauthUrl, market });
}
