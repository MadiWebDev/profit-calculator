import NextAuth from "next-auth";
import { authConfig } from "@/lib/auth.config";

/**
 * Middleware runs on the Edge Runtime — must only use edge-safe imports.
 * authConfig contains NO Node.js dependencies (no mongoose, bcrypt, crypto-js).
 * The `authorized` callback in authConfig handles all redirect logic.
 */
export const { auth: middleware } = NextAuth(authConfig);

export default middleware;

export const config = {
  matcher: [
    /*
     * Match all routes except:
     * - _next/static  (static files)
     * - _next/image   (image optimisation)
     * - getprofitcalc.png
     * - public files (ads.txt, images, etc.)
     * - api/auth — the Auth.js handler itself. Running the auth
     *   middleware in front of it made every /api/auth/* response carry
     *   duplicate csrf/callback Set-Cookie headers (verified live
     *   2026-12-16) and risks the middleware response overwriting the
     *   session cookie the handler sets on sign-in. The handler does
     *   its own CSRF/session work; it must never be intercepted.
     * - sw.js / manifest.json — PWA assets must not get session cookies
     * - API routes that must remain public (og image, billing webhooks)
     * - Shopify OAuth callback — Shopify redirects back here; the browser
     *   carries the session cookie so the user IS authenticated, but the
     *   middleware running before the route handler can sometimes fail to
     *   read the cookie on the Edge when the redirect has no cookie header.
     *   We validate the session inside the route handler instead.
     *   the browser back after OAuth and the session cookie may not be
     *   forwarded through the Edge middleware on the initial redirect hop.
     * - TikTok Ads OAuth callback — same reason; TikTok redirects the browser
     *   back after OAuth and the session cookie may not be present on the Edge.
     * - Shopify webhooks — verified by HMAC-SHA256 of the raw body inside the
     *   route handler (never by session cookie). Same for eBay/WooCommerce
     *   webhooks and the Amazon/Etsy/eBay/WooCommerce/TikTok Shop store OAuth callbacks
     *   (Phase 1 foundation): providers redirect/post without our session
     *   cookie; each route handler validates state/signature itself.
     */
    "/((?!_next/static|_next/image|getprofitcalc.png|sw\\.js|manifest\\.json|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|csv)$|api/auth|api/og|api/billing/webhook|api/webhooks/shopify|api/webhooks/ebay|api/webhooks/woocommerce|api/webhooks/tiktokshop|api/webhooks/mercadolibre|api/webhooks/bigcommerce|api/stores/shopify/callback|api/stores/amazon/callback|api/stores/etsy/callback|api/stores/ebay/callback|api/stores/woocommerce/callback|api/stores/walmart/callback|api/stores/tiktokshop/callback|api/stores/aliexpress/callback|api/stores/daraz/callback|api/stores/mercadolibre/callback|api/stores/bigcommerce/callback|api/ad-accounts/tiktok/callback).*)",
  ],
};
