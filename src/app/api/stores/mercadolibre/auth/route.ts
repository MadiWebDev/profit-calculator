import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { encodeOAuthState, issueOAuthNonce } from "@/lib/oauth-state";
import { platformConfigured } from "@/lib/store-platforms";
import {
  DEFAULT_MERCADOLIBRE_SITE,
  MERCADOLIBRE_NONCE_COOKIE,
  MERCADOLIBRE_SITES,
  buildMercadoLibreAuthUrl,
  isValidMercadoLibreSite,
  mercadoLibreCredentials,
  mercadoLibreMissingEnvVars,
  mercadoLibreRedirectUri,
} from "@/lib/mercadolibre";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/**
 * GET /api/stores/mercadolibre/auth
 * Configuration probe for the onboarding UI: honest not-configured
 * state (with the exact missing env vars) before the merchant clicks,
 * plus the site list for the country selector.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    configured: platformConfigured("mercadolibre"),
    missingEnvVars: mercadoLibreMissingEnvVars(),
    sites: MERCADOLIBRE_SITES.map((s) => ({ id: s.id, label: s.label })),
    defaultSite: DEFAULT_MERCADOLIBRE_SITE,
  });
}

/**
 * POST /api/stores/mercadolibre/auth
 *
 * Starts the Mercado Libre OAuth flow. Body: { site?: "MLA" | … }
 * (also accepts marketplaceId; validated against the site list,
 * default MLA). Consent happens on the site's country auth host.
 *
 *  1. Session + teamId required.
 *  2. Honest 503 when MERCADOLIBRE_CLIENT_ID / _SECRET are unset,
 *     listing the missing vars (no fake connect).
 *  3. Issues the state nonce cookie (oauth-state.ts); state is
 *     HMAC-signed and carries teamId + chosen site.
 *  4. Returns the authorization URL for that site's auth host.
 * Plan entitlement (stores.connect) is enforced at the callback,
 * where the seller identity is known and reconnects can be exempted.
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
    site?: unknown;
    marketplaceId?: unknown;
  };
  const requested = body.site ?? body.marketplaceId;
  if (requested !== undefined && !isValidMercadoLibreSite(requested)) {
    return NextResponse.json(
      { error: `Unknown Mercado Libre site: ${String(requested)}` },
      { status: 400 }
    );
  }
  const site = isValidMercadoLibreSite(requested)
    ? requested.toUpperCase()
    : DEFAULT_MERCADOLIBRE_SITE;

  const creds = mercadoLibreCredentials();
  if (!creds || !platformConfigured("mercadolibre")) {
    const missing = mercadoLibreMissingEnvVars();
    return NextResponse.json(
      {
        error:
          "Mercado Libre integration is not configured on this server yet. " +
          `Missing environment variables: ${missing.join(", ")}.`,
        missingEnvVars: missing,
      },
      { status: 503 }
    );
  }

  const nonce = await issueOAuthNonce(MERCADOLIBRE_NONCE_COOKIE);
  const state = encodeOAuthState({ teamId, platform: "mercadolibre", site }, nonce);

  const oauthUrl = buildMercadoLibreAuthUrl({
    siteId: site,
    clientId: creds.clientId,
    redirectUri: mercadoLibreRedirectUri(SITE_URL),
    state,
  });

  return NextResponse.json({ oauthUrl, site });
}
