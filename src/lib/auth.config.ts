import type { NextAuthConfig } from "next-auth";
import { SESSION_ABSOLUTE_MAX_AGE_SEC, SESSION_UPDATE_AGE_SEC } from "@/lib/session-policy";
import { sanitizeCallbackUrl } from "@/lib/post-login-redirect";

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

      // Protect admin panel — superAdmin only
      if (isAdminPage && isLoggedIn) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const role = (auth as any)?.user?.role;
        if (role !== "superAdmin") {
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
      // pending flags after a verified code (or trusted device).
      // Honoured in the BASE callback so every runtime that re-encodes
      // the cookie (middleware included) agrees on the cleared state —
      // previously only auth.ts honoured it, so a middleware/session
      // response built from the base config could re-issue a cookie
      // still carrying twoFactorPending and bounce the user back.
      if (trigger === "update") {
        const su = (session as { user?: { twoFactorPending?: boolean; twoFactorSetupRequired?: boolean } } | undefined)?.user;
        if (su?.twoFactorPending === false) token.twoFactorPending = false;
        if (su?.twoFactorSetupRequired === false) token.twoFactorSetupRequired = false;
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
        u.twoFactorPending = token.twoFactorPending;
        u.twoFactorSetupRequired = token.twoFactorSetupRequired;
      }
      return session;
    },
  },
};
