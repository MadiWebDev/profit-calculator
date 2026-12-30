import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";

const isDev = process.env.NODE_ENV === "development";

/**
 * Content-Security-Policy
 * - 'unsafe-eval' and 'unsafe-inline' removed in production
 * - Recharts uses inline styles, so style-src needs 'unsafe-inline'
 * - Next.js image optimisation serves from /_next/image
 */
const cspDirectives = [
  "default-src 'self'",
  // Scripts: allow self + Next.js inline bootstrap in dev only.
  // https://cdn.paddle.com — Paddle.js is loaded from this CDN by @paddle/paddle-js.
  // https://pagead2.googlesyndication.com — the AdSense script loaded
  // in the root layout (ca-pub-4860681021797211). Without it the
  // browser blocks adsbygoogle.js on every page. When the first real
  // ad slot goes live, frame-src and img-src will also need the
  // googleads.g.doubleclick.net / tpc.googlesyndication.com domains
  // (ad iframes and creatives); with no slots today, script-src is
  // the only directive an ad load touches.
  isDev
    ? "script-src 'self' 'unsafe-eval' 'unsafe-inline' https://cdn.paddle.com https://pagead2.googlesyndication.com"
    : "script-src 'self' 'unsafe-inline' https://cdn.paddle.com https://pagead2.googlesyndication.com",
  // Styles: Recharts and Tailwind both inject inline styles
  "style-src 'self' 'unsafe-inline'",
  // Images: self + data URIs + remote CDNs used by the app.
  // *.paddle.com — product images rendered inside the Paddle checkout overlay.
  "img-src 'self' data: blob: https://*.shopify.com https://*.cloudinary.com https://lh3.googleusercontent.com https://*.paddle.com",
  // Fonts
  "font-src 'self' data:",
  // Fetch / XHR: self + external APIs the client calls directly.
  // api.paddle.com / sandbox-api.paddle.com — Paddle.PricePreview() and
  //   Paddle.Checkout.open() make direct API calls from the browser.
  "connect-src 'self' https://api.openai.com https://api.resend.com https://api.paddle.com https://sandbox-api.paddle.com",
  // Iframes: Paddle checkout overlay renders inside an iframe from paddle.com.
  "frame-src https://*.paddle.com",
  // Objects / embeds
  "object-src 'none'",
  // This app is never legitimately framed (Paddle renders ITS checkout in
  // an iframe via frame-src above; nothing embeds our pages).
  "frame-ancestors 'none'",
  // Upgrade insecure requests in production
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
  // Base URI restriction
  "base-uri 'self'",
  // Form actions restricted to self
  "form-action 'self'",
].join("; ");

const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: cspDirectives,
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "X-Frame-Options",
    value: "DENY",
  },
  {
    key: "X-XSS-Protection",
    value: "1; mode=block",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(self)",
  },
  // HSTS — only meaningful in production with HTTPS
  ...(isDev
    ? []
    : [
        {
          key: "Strict-Transport-Security",
          value: "max-age=63072000; includeSubDomains; preload",
        },
      ]),
  {
    key: "Cross-Origin-Opener-Policy",
    value: "same-origin",
  },
  {
    key: "Cross-Origin-Resource-Policy",
    value: "same-origin",
  },
];

const nextConfig: NextConfig = {
  // NOTE: output:"standalone" is for Docker only. Vercel uses its own packaging.
  // Uncomment the line below only when building the Docker image.
  // output: "standalone",
  // reactCompiler disabled — it breaks custom hooks with closures (toggle function)
  // reactCompiler: true,

  // Mongoose and bcryptjs use Node.js internals — must not be bundled by webpack.
  // Required for NextAuth v5 credentials provider + Mongoose to work in server routes.
  serverExternalPackages: ["mongoose", "bcryptjs", "resend"],

  // Allow images from common ecommerce/CDN domains
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "**.shopify.com" },
      { protocol: "https", hostname: "**.cloudinary.com" },
      { protocol: "https", hostname: "lh3.googleusercontent.com" },
    ],
    formats: ["image/avif", "image/webp"],
  },

  // Old / renamed URLs keep working via permanent (308) redirects.
  // These are genuine renames with stable destinations (all verified
  // as real routes, no chains: no destination is another source), so
  // they are permanent — the old temporary (307) form told search
  // engines to keep the dead URL. No internal link points at any
  // source URL (grepped 2026-12-30).
  async redirects() {
    return [
      // SEO Phase 1: the comparison page was renamed from
      // /compare/getprofitcalc — its stale canonical pointed at this
      // dead URL (GSC: Alternate page with proper canonical tag + 404).
      { source: "/compare/getprofitcalc", destination: "/compare/profitcalc-io", permanent: true },
      { source: "/dashboard/true-profit", destination: "/dashboard/profit", permanent: true },
      { source: "/dashboard/order-profitability", destination: "/dashboard/orders", permanent: true },
      { source: "/dashboard/product-profitability", destination: "/dashboard/product-intel", permanent: true },
      { source: "/dashboard/lifetime-value", destination: "/dashboard/ltv", permanent: true },
      { source: "/dashboard/cod-cash-flow", destination: "/dashboard/profit", permanent: true },
      { source: "/dashboard/expenses", destination: "/dashboard/monthly-expenses", permanent: true },
      { source: "/dashboard/fees", destination: "/dashboard/other-fees", permanent: true },
      { source: "/dashboard/advertising", destination: "/dashboard/ad-platforms", permanent: true },
      { source: "/dashboard/ai-copilot", destination: "/dashboard/copilot", permanent: true },
      { source: "/dashboard/mission", destination: "/dashboard/mission-control", permanent: true },
      { source: "/dashboard/guide", destination: "/dashboard/report-guide", permanent: true },
      { source: "/dashboard/settings/general", destination: "/dashboard/general", permanent: true },
      { source: "/dashboard/settings/stores", destination: "/dashboard/stores", permanent: true },
      { source: "/dashboard/settings/gateways", destination: "/dashboard/gateways", permanent: true },
      { source: "/dashboard/settings/currency", destination: "/dashboard/currency", permanent: true },
      { source: "/dashboard/settings/tax", destination: "/dashboard/tax", permanent: true },
    ];
  },

  async headers() {
    return [
      {
        // Apply security headers to all routes
        source: "/(.*)",
        headers: securityHeaders,
      },
      {
        // Private/app paths: X-Robots-Tag as a second layer under the
        // layouts' noindex meta (and the only layer that can ride on a
        // non-HTML response). /auth/* and /welcome stay crawlable in
        // robots.txt so this noindex is actually seen — see robots.ts.
        source: "/(dashboard|admin|auth|portal|shared)/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
      {
        source: "/(onboarding|welcome)",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
      {
        // Billing webhook must stay public — no CSP needed, no framing risk
        source: "/api/billing/webhook",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      {
        // Public images are unversioned filenames (logo, PWA icons), so
        // they get a day of fresh cache + a week of stale-while-
        // revalidate instead of immutable — a logo change still lands
        // within a day, and repeat visits skip the network meanwhile.
        // (/_next/static/* is content-hashed and already immutable.)
        source: "/:path*\\.(png|jpg|jpeg|gif|webp|avif|svg|ico)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        // The service worker and manifest must always revalidate: a
        // cached sw.js would pin users to an old worker (and its old
        // caching rules) long after a fix ships.
        source: "/(sw.js|manifest.json)",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
        ],
      },
    ];
  },
};

export default withSentryConfig(nextConfig, {
  // Only upload source maps when a Sentry org/project is configured
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  silent: true,
});
