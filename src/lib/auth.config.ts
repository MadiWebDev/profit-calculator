import type { NextAuthConfig } from "next-auth";
import { SESSION_ABSOLUTE_MAX_AGE_SEC, SESSION_UPDATE_AGE_SEC } from "@/lib/session-policy";
import { sanitizeCallbackUrl } from "@/lib/post-login-redirect";
import { verifyTwoFactorClearProof } from "@/lib/two-factor-clear-proof";

/**
 * Edge-safe auth config — NO Node.js imports allowed here.
 * Used by middleware.ts which runs on the Edge Runtime.
 *
 * Only contains JWT/session callbacks and page routes.
 * Providers and DB calls live in auth.ts (Node.js runtime only).
 */
export const authConfig: NextAuthConfig = {
  secret: process.env.AUTH_SECRET,
  // Single source of truth: middleware and the Node handlers both build
  // from this config, so secret/cookie behaviour can never diverge.
  // trustHost is explicit (not left to Vercel env auto-detection) so the
  // canonical host getprofitcalc.com is honoured behind Vercel's proxy
  // and callback/cookie URLs are always built for the real domain.
  // Cookie attributes stay Auth.js defaults, verified live 2026-12-16:
  // __Secure-authjs.session-token, HttpOnly, Secure, SameSite=Lax, Path=/,
  // host-only (no Domain attribute) — correct for the apex domain, and
  // www 307-redirects to apex so no www/apex cookie split can occur.
  trustHost: true,
  // Session lifetimes (see session-policy.ts): tokens refresh on daily
  // activity (updateAge) but never live past the 30-day absolute cap, and
  // 7 days of inactivity ends the session (enforced in auth.ts jwt()).
  session: { strategy: "jwt", maxAge: SESSION_ABSOLUTE_MAX_AGE_SEC, updateAge: SESSION_UPDATE_AGE_SEC },

  pages: {
    signIn: "/auth/login",
    error: "/auth/error",
    newUser: "/onboarding",
  },

  providers: [], // providers are added in auth.ts

  callbacks: {
    /**
     * Only same-origin destinations after sign-in/sign-out (OAuth and
     * form posts included). Anything else falls back to the dashboard —
     * never an open redirect to a caller-supplied external URL.
     */
    async redirect({ url, baseUrl }) {
      const safe = sanitizeCallbackUrl(url, baseUrl, { allowAuthPages: true });
      return safe ? `${baseUrl}${safe}` : `${baseUrl}/dashboard`;
    },

    /**
     * Controls access via the middleware.
     * Runs on Edge — must not import mongoose / bcrypt / crypto-js.
     */
    authorized({ auth, request: { nextUrl } }) {
      const isLoggedIn = !!auth?.user;
      const pathname = nextUrl.pathname;

      const PROTECTED = [
        "/dashboard",
        "/onboarding",
        "/admin",
        "/api/stores",
        "/api/orders",
        "/api/products",
        "/api/sync",
        "/api/goals",
        "/api/ai-insights",
        "/api/team",
        "/api/reports",
        "/api/admin",
      ];
      const AUTH_PAGES = ["/auth/login", "/auth/register", "/auth/error", "/auth/forgot-password", "/auth/reset-password"];

      const isProtected = PROTECTED.some((p) => pathname.startsWith(p));
      const isAuthPage  = AUTH_PAGES.some((p) => pathname.startsWith(p));
      const isAdminPage = pathname.startsWith("/admin");

      if (isProtected && !isLoggedIn) {
        const loginUrl = new URL("/auth/login", nextUrl);
        loginUrl.searchParams.set("callbackUrl", pathname);
        return Response.redirect(loginUrl);
      }

      if (isAuthPage && isLoggedIn) {
        return Response.redirect(new URL("/dashboard", nextUrl));
      }

      // Protect admin panel — superAdmin role, or the verified
      // OWNER_EMAIL account (isAdmin flag computed server-side in
      // auth.ts against the DB; see owner-admin.ts). The flag rides
      // the signed JWT so this edge check needs no DB; API routes
      // and the admin layout re-check live, so a stale flag alone
      // never grants data access.
      if (isAdminPage && isLoggedIn) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const u = (auth as any)?.user;
        if (u?.role !== "superAdmin" && u?.isAdmin !== true) {
          return Response.redirect(new URL("/dashboard", nextUrl));
        }
      }

      return true;
    },

    /**
     * Edge-safe: pure token copy only — NO database access here.
     * The Node.js runtime (auth.ts) extends this with DB-backed refresh
     * (teamId/teamRole backfill, password-change session invalidation).
     */
    async jwt({ token, user, trigger, session }) {
      // Session update() from the 2FA verify/setup pages clears the
      // pending flags — but ONLY with a server-issued clear proof
      // (two-factor-clear-proof.ts) minted after a real code/trusted/
      // enable check. A bare { twoFactorPending: false } update clears
      // nothing: honouring the client's word alone let a password-only
      // pending session bypass 2FA with a crafted session update.
      // Scope "pending" clears twoFactorPending only; scope "setup"
      // (enable completion) may also clear twoFactorSetupRequired.
      // Enforced in the BASE callback so every runtime that re-encodes
      // the cookie (middleware included) agrees: a valid clear cannot
      // be resurrected by a middleware re-encode, and no runtime can
      // clear without proof. Verification is Web Crypto — edge-safe,
      // fail-closed (missing secret/malformed/expired/wrong user or
      // scope clears nothing and never throws).
      if (trigger === "update") {
        const su = (session as { user?: { twoFactorPending?: boolean; twoFactorSetupRequired?: boolean; twoFactorClearProof?: unknown } } | undefined)?.user;
        if (su?.twoFactorPending === false || su?.twoFactorSetupRequired === false) {
          const scope = await verifyTwoFactorClearProof(su.twoFactorClearProof, token.id);
          if (scope && su.twoFactorPending === false) token.twoFactorPending = false;
          if (scope === "setup" && su.twoFactorSetupRequired === false) {
            token.twoFactorSetupRequired = false;
          }
        }
      }
      // On initial sign-in, copy all custom fields from the user object into the token
      if (user) {
        token.id       = user.id;
        token.teamId   = (user as Record<string, unknown>).teamId as string | undefined;
        token.plan     = (user as Record<string, unknown>).plan as string;
        token.role     = (user as Record<string, unknown>).role as string;
        token.teamRole = (user as Record<string, unknown>).teamRole as string | undefined;
        token.displayCurrency = (user as Record<string, unknown>).displayCurrency as string | null | undefined;
        token.timezone = (user as Record<string, unknown>).timezone as string | null | undefined;
        token.onboardingCompleted = (user as Record<string, unknown>).onboardingCompleted as boolean | undefined;
        // S1: session revocation version + 2FA pending flag (see auth.ts).
        token.sessionVersion = (user as Record<string, unknown>).sessionVersion as number | undefined;
        // Owner-admin flag (OWNER_EMAIL bootstrap): set only by the
        // Node authorize/signIn paths after a DB emailVerified check,
        // refreshed in auth.ts jwt(). Copied verbatim here so edge
        // re-encodes preserve it; never settable via session update.
        token.isAdmin = (user as Record<string, unknown>).isAdmin === true;
        token.twoFactorPending = (user as Record<string, unknown>).twoFactorPending as boolean | undefined;
        token.twoFactorSetupRequired = (user as Record<string, unknown>).twoFactorSetupRequired as boolean | undefined;
      }
      return token;
    },

    session({ session, token }) {
      if (token && session.user) {
        session.user.id = token.id as string;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const u = session.user as any;
        u.teamId   = token.teamId;
        u.plan     = token.plan;
        u.role     = token.role;
        u.teamRole = token.teamRole;
        u.displayCurrency = token.displayCurrency ?? null;
        u.timezone = token.timezone ?? null;
        u.onboardingCompleted = token.onboardingCompleted ?? false;
        u.sessionVersion = token.sessionVersion;
        u.isAdmin = token.isAdmin === true || token.role === "superAdmin";
        u.twoFactorPending = token.twoFactorPending;
        u.twoFactorSetupRequired = token.twoFactorSetupRequired;
      }
      return session;
    },
  },
};
