import NextAuth, { CredentialsSignin, type NextAuthConfig } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";
import bcrypt from "bcryptjs";
import { connectDB } from "@/lib/db";
import UserModel from "@/models/User";
import { authConfig } from "@/lib/auth.config";
import { EMAIL_NOT_VERIFIED_CODE } from "@/lib/email-verification";
import { hasAdminAccess } from "@/lib/owner-admin";

/**
 * Distinct credentials-sign-in failure for a registered-but-unverified
 * account. Auth.js appends `code=email_not_verified` to the sign-in
 * redirect URL (and next-auth/react returns it as `res.code`), which is
 * how the login page tells this apart from a wrong password. A plain
 * Error thrown here is wrapped as `error=Configuration` and the signal
 * is lost — that was why unverified sign-ins showed "Invalid email or
 * password". The throw site is AFTER password validation, so the code
 * can never be used to probe whether an address is registered.
 */
class EmailNotVerifiedError extends CredentialsSignin {
  code = EMAIL_NOT_VERIFIED_CODE;
}

/**
 * Full auth config — Node.js runtime only.
 * Extends the edge-safe authConfig with providers that use bcrypt and mongoose.
 * DO NOT import this file from middleware.ts.
 */
/**
 * Node.js runtime only — extends the edge-safe base jwt() from
 * auth.config.ts with DB-backed refresh. Never runs on Edge.
 * Exported (named) so tests can prove the Node callback honours the
 * same clear-proof rules as the edge base.
 */
export const nodeJwtCallback: NonNullable<NonNullable<NextAuthConfig["callbacks"]>["jwt"]> =
  async (args) => {
    // S1: session update() from the 2FA verify/setup pages asks to
    // clear the pending / setup-required flags. The BASE callback is
    // the single place that decides: it clears only with a valid
    // server-issued clear proof (see auth.config.ts /
    // two-factor-clear-proof.ts) — a bare flag-clearing update from
    // a password-only pending session clears nothing. Delegating
    // here (and returning early, as before, so the DB backfill below
    // cannot freeze/resurrect flag state) keeps Node and middleware
    // in exact agreement.
    if (args.trigger === "update") {
      const su = (args.session as { user?: { twoFactorPending?: boolean; twoFactorSetupRequired?: boolean } } | undefined)?.user;
      if (su?.twoFactorPending === false || su?.twoFactorSetupRequired === false) {
        const base0 = authConfig.callbacks?.jwt;
        return base0 ? await base0(args) : args.token;
      }
    }
    // Edge-safe base: copies user fields into the token on sign-in
    const base = authConfig.callbacks?.jwt;
    const token = base ? await base(args) : args.token;
    if (!token) return token;
    const { trigger } = args;

    // Backfill teamId / teamRole when missing (stale JWT, Google OAuth
    // first-login race, or pre-team-creation accounts). The team-level
    // role is refreshed alongside so permission checks stay current.
    if (token.id && (trigger === "update" || (trigger !== "signIn" && (!token.teamId || !token.teamRole)))) {
      try {
        await connectDB();
        const dbUser = await UserModel.findById(token.id)
          .select("teamId plan platformRole role displayCurrency timezone onboardingCompleted")
          .lean() as {
            teamId?: unknown; plan?: string; platformRole?: string; role?: string;
            displayCurrency?: string | null; timezone?: string | null;
            onboardingCompleted?: boolean;
          } | null;
        if (dbUser) {
          if (dbUser.teamId) token.teamId = String(dbUser.teamId);
          else { token.teamId = undefined; token.teamRole = undefined; }
          if (dbUser.plan)   token.plan   = dbUser.plan;
          // platformRole is the source of truth; fall back to legacy role
          token.role = dbUser.platformRole ?? (dbUser.role === "superAdmin" ? "superAdmin" : "user");
          // Personal display currency: assign unconditionally (null
          // clears a previously saved value) so a save/reset in
          // Settings takes effect on the next session refresh.
          token.displayCurrency = dbUser.displayCurrency ?? null;
          // Onboarding lock fields: same unconditional rule, so the
          // modal save (currency + timezone + flag) propagates to the
          // session on the next update() and the modal unmounts.
          token.timezone = dbUser.timezone ?? null;
          token.onboardingCompleted = dbUser.onboardingCompleted ?? false;

          const { default: TeamModel } = await import("@/models/Team");
          const team = await TeamModel.findById(dbUser.teamId)
            .select("members.userId members.role members.status")
            .lean() as {
              members?: { userId?: unknown; role?: string; status?: string }[];
            } | null;
          const member = team?.members?.find(
            (m) => m.userId?.toString() === String(token.id) && m.status === "active"
          );
          if (member?.role) token.teamRole = member.role;
        }
      } catch {
        // Non-fatal — token stays as-is; the user can sign out and back in.
      }
    }

    // Session invalidation on password change AND on sessionVersion
    // bump (revoke-all, S1.2): if either happened after this token was
    // issued, drop the session (forces re-login). Checked at most once
    // every 5 minutes per session to bound DB load. The same check
    // enforces the session policy (absolute 30-day cap, 7-day idle
    // timeout) and records activity (lastSeenAt).
    const nowSec = Math.floor(Date.now() / 1000);
    const lastCheck = typeof token.lastPwdCheck === "number" ? token.lastPwdCheck : 0;
    if (token.id && token.iat && nowSec - lastCheck > 300) {
      try {
        await connectDB();
        const dbUser = await UserModel.findById(token.id)
          .select("passwordChangedAt sessionVersion lastSeenAt twoFactorEnabled plan teamId displayCurrency timezone onboardingCompleted email emailVerified platformRole role")
          .lean() as { passwordChangedAt?: Date; sessionVersion?: number; lastSeenAt?: Date; twoFactorEnabled?: boolean; plan?: string; teamId?: unknown; displayCurrency?: string | null; timezone?: string | null; onboardingCompleted?: boolean; email?: string; emailVerified?: Date; platformRole?: string; role?: string } | null;
        if (dbUser?.plan) token.plan = dbUser.plan;
        // Owner-admin flag refresh: setting OWNER_EMAIL grants within
        // one check cycle, removing it revokes the same way. Only
        // recomputed when the DB row was actually read.
        if (dbUser) {
          token.isAdmin = hasAdminAccess({
            role: dbUser.platformRole ?? dbUser.role,
            email: dbUser.email,
            emailVerified: dbUser.emailVerified,
          });
        }
        // Personal display currency refresh (same rule as the backfill
        // above: unconditional, so a clear in Settings propagates).
        if (dbUser) token.displayCurrency = dbUser.displayCurrency ?? null;
        if (dbUser) token.timezone = dbUser.timezone ?? null;
        if (dbUser) token.onboardingCompleted = dbUser.onboardingCompleted ?? false;
        token.lastPwdCheck = nowSec;
        const pwdChangedAt = dbUser?.passwordChangedAt;
        if (pwdChangedAt && token.iat * 1000 < new Date(pwdChangedAt).getTime() - 5000) {
          return null; // password changed since issue → session invalid
        }
        if (
          typeof dbUser?.sessionVersion === "number" &&
          typeof token.sessionVersion === "number" &&
          dbUser.sessionVersion !== token.sessionVersion
        ) {
          return null; // sessions revoked since issue → session invalid
        }
        const { isSessionExpired, requiresTwoFactorSetup } = await import("@/lib/session-policy");
        const lastSeenMs = dbUser?.lastSeenAt ? new Date(dbUser.lastSeenAt).getTime() : null;
        if (isSessionExpired({ iatSec: token.iat, lastSeenMs, nowMs: Date.now() })) {
          return null; // absolute lifetime or idle timeout reached
        }
        // Team-enforced 2FA for OAuth logins (password logins are
        // caught in authorize()). Checked here, so at most one check
        // cycle after login; the dashboard layout then redirects the
        // member to /auth/2fa-setup until enrolment completes.
        if (token.teamId && token.teamRole && !token.twoFactorSetupRequired) {
          const { default: TeamModel } = await import("@/models/Team");
          const team = await TeamModel.findById(token.teamId)
            .select("twoFactorRequiredForAdmins")
            .lean() as { twoFactorRequiredForAdmins?: boolean } | null;
          if (requiresTwoFactorSetup({
            twoFactorRequiredForAdmins: team?.twoFactorRequiredForAdmins,
            teamRole: token.teamRole as string,
            twoFactorEnabled: dbUser?.twoFactorEnabled,
          })) {
            token.twoFactorPending = true;
            token.twoFactorSetupRequired = true;
          }
        }
        await UserModel.findByIdAndUpdate(token.id, { lastSeenAt: new Date() }).exec();
      } catch {
        // Non-fatal — keep the session on DB errors
      }
    }

    return token;
};

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,

  providers: [
    // Google sign-in (F13) — enabled only when both env vars are configured.
    // Account linking is by verified email only (see signIn callback below).
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? [
          Google({
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
            // Request the verified email; linking below requires it
            authorization: { params: { scope: "openid email profile" } },
          }),
        ]
      : []),

    Credentials({
      name: "credentials",
      credentials: {
        email:    { label: "Email",    type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) return null;

        await connectDB();
        const user = await UserModel.findOne({
          email: (credentials.email as string).toLowerCase().trim(),
        }).select("+password +failedLoginAttempts +lockoutUntil");

        if (!user || !user.password) return null;

        // Temporary lockout after repeated failures
        if (user.lockoutUntil && new Date(user.lockoutUntil) > new Date()) {
          return null;
        }

        const valid = await bcrypt.compare(
          credentials.password as string,
          user.password
        );
        if (!valid) {
          // Throttle: 5 failures → 15-minute lockout (non-blocking update)
          const attempts = (user.failedLoginAttempts ?? 0) + 1;
          const update: Record<string, unknown> = { failedLoginAttempts: attempts };
          if (attempts >= 5) {
            update.lockoutUntil = new Date(Date.now() + 15 * 60 * 1000);
            update.failedLoginAttempts = 0; // reset counter when lockout starts
          }
          await UserModel.findByIdAndUpdate(user._id, update).exec();
          return null;
        }

        // Success — clear any throttle state and stamp activity NOW.
        // lastSeenAt drives the 7-day idle timeout; without stamping it
        // at sign-in, a user returning after >7 days away was expired by
        // the very first session check (toast showed, dashboard bounced
        // straight back to login). See session-policy.ts.
        await UserModel.findByIdAndUpdate(user._id, {
          failedLoginAttempts: 0,
          lastSeenAt: new Date(),
          $unset: { lockoutUntil: "" },
        }).exec();

        // Email verification gate — checked AFTER password validation so an
        // attacker can't probe which addresses are registered-but-unverified.
        // In development, skip the gate so you can log in without email setup.
        // Thrown as a CredentialsSignin with a distinct `code` (see
        // EmailNotVerifiedError above) so the login page can tell this
        // apart from a wrong password.
        if (!user.emailVerified && process.env.NODE_ENV !== "development") {
          throw new EmailNotVerifiedError();
        }

        // Resolve the team-level role for permission checks
        let teamRole: string | undefined;
        let twoFactorRequiredForAdmins = false;
        if (user.teamId) {
          const { default: TeamModel } = await import("@/models/Team");
          const team = await TeamModel.findById(user.teamId)
            .select("members.userId members.role members.status twoFactorRequiredForAdmins")
            .lean();
          const member = team?.members?.find(
            (m: { userId?: unknown; status?: string }) =>
              m.userId?.toString() === user._id.toString() && m.status === "active"
          ) as { role?: string } | undefined;
          teamRole = member?.role;
          twoFactorRequiredForAdmins = !!(team as { twoFactorRequiredForAdmins?: boolean } | null)?.twoFactorRequiredForAdmins;
        }

        // Team-enforced 2FA (previously a field only, never enforced):
        // owner/admin members of a team that requires 2FA must enrol
        // before using the dashboard. They land on /auth/2fa-setup via
        // the dashboard layout redirect (pending sessions are blocked
        // from APIs and dashboard pages until enrolment completes).
        const { requiresTwoFactorSetup } = await import("@/lib/session-policy");
        const twoFactorSetupRequired = requiresTwoFactorSetup({
          twoFactorRequiredForAdmins,
          teamRole,
          twoFactorEnabled: user.twoFactorEnabled,
        });

        return {
          id:     user._id.toString(),
          email:  user.email,
          name:   user.name,
          image:  user.image,
          teamId: user.teamId?.toString(),
          plan:   user.plan,
          role:   user.platformRole ?? (user.role === "superAdmin" ? "superAdmin" : "user"),
          // Owner-admin bootstrap: verified OWNER_EMAIL match (or an
          // existing superAdmin role). DB role is never mutated.
          isAdmin: hasAdminAccess({
            role: user.platformRole ?? user.role,
            email: user.email,
            emailVerified: user.emailVerified,
          }),
          teamRole,
          // Personal display currency (per-user saved preference). Copied
          // into the JWT by the base jwt() in auth.config.ts so the client
          // can read it from the session; refreshed by the jwt() backfill
          // below whenever it changes. timezone + onboardingCompleted
          // follow the same path (onboarding lock).
          displayCurrency: user.displayCurrency ?? null,
          timezone: user.timezone ?? null,
          onboardingCompleted: user.onboardingCompleted ?? false,
          // S1: session revocation + 2FA. twoFactorPending is cleared only
          // by a session update carrying a server-issued clear proof
          // (minted after a verified code/trusted check/enable);
          // requireAuth rejects
          // pending sessions for all API routes.
          sessionVersion: user.sessionVersion ?? 0,
          twoFactorPending: !!user.twoFactorEnabled || twoFactorSetupRequired,
          twoFactorSetupRequired,
        };
      },
    }),
  ],

  callbacks: {
    ...authConfig.callbacks,

    jwt: nodeJwtCallback,

    async signIn({ user, account, profile }) {
      // Handle Google OAuth — create user on first sign-in.
      // Account linking is by VERIFIED email only: if Google hasn't verified
      // the email, we refuse to link/create (prevents account takeover via
      // unverified emails).
      if (account?.provider === "google" && user.email) {
        const emailVerified =
          (profile as { email_verified?: boolean } | undefined)?.email_verified === true;
        if (!emailVerified) return false;

        await connectDB();
        const existing = await UserModel.findOne({ email: user.email.toLowerCase() });
        if (existing) {
          // The JWT must carry OUR user id, not Google's subject id —
          // every DB lookup in jwt()/requireAuth keys off token.id.
          user.id = existing._id.toString();
          // Owner-admin bootstrap (verified OWNER_EMAIL match).
          (user as Record<string, unknown>).isAdmin = hasAdminAccess({
            role: existing.platformRole ?? existing.role,
            email: existing.email,
            emailVerified: existing.emailVerified,
          });
          await UserModel.findByIdAndUpdate(existing._id, { lastSeenAt: new Date() }).exec();
        }
        if (!existing) {
          const newUser = await UserModel.create({
            name:               user.name ?? "User",
            email:              user.email,
            image:              user.image,
            emailVerified:      new Date(),
            onboardingCompleted: false,
            plan:               "free",
            role:               "owner",
            trialEndsAt:        new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          });

          // Create personal team for Google OAuth users
          const { default: TeamModel } = await import("@/models/Team");
          const slug =
            (user.name ?? "user")
              .toLowerCase()
              .replace(/[^a-z0-9]/g, "-")
              .replace(/-+/g, "-")
              .slice(0, 40) +
            "-" +
            Math.random().toString(36).slice(2, 6);
          const team = await TeamModel.create({
            name:      `${user.name ?? "User"}'s Workspace`,
            slug,
            ownerId:   newUser._id,
            members:   [{ userId: newUser._id, role: "owner", status: "active", invitedAt: new Date() }],
            plan:      "free",
          trialEndsAt: newUser.trialEndsAt,
          });
          await UserModel.findByIdAndUpdate(newUser._id, { teamId: team._id, lastSeenAt: new Date() });
          user.id = newUser._id.toString();
          // Google-verified email; owner-admin bootstrap applies.
          (user as Record<string, unknown>).isAdmin = hasAdminAccess({
            role: newUser.platformRole ?? newUser.role,
            email: newUser.email,
            emailVerified: newUser.emailVerified,
          });
        }
      }
      return true;
    },
  },
});

export { auth as getServerSession };
