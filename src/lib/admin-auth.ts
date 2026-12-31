/**
 * Shared admin guard for /api/admin/* routes and the /admin pages.
 * Returns the session when the signed-in user has admin access,
 * otherwise null (callers answer 403 / redirect).
 *
 * Admin access = platformRole "superAdmin" in the DB, OR the verified
 * account email exactly matching the OWNER_EMAIL env var (owner
 * bootstrap — see src/lib/owner-admin.ts). The owner-email path is
 * checked LIVE against the DB on every call (email + emailVerified),
 * so removing OWNER_EMAIL revokes API access immediately and an
 * unverified account that registered the address gets nothing.
 * Every admin route must use this guard — no local role checks.
 */
import { auth } from "@/lib/auth";
import { connectDB } from "@/lib/db";
import UserModel from "@/models/User";
import mongoose from "mongoose";
import { hasAdminAccess, isOwnerAdminEmail } from "@/lib/owner-admin";

type SessionLike = {
  user?: { id?: string; role?: string; email?: string | null } | null;
} | null;

/**
 * Live admin check for an already-resolved session (admin layout and
 * routes that fetched the session themselves for 401 handling).
 */
export async function isAdminSession(session: SessionLike): Promise<boolean> {
  const user = session?.user;
  if (!user) return false;
  if (user.role === "superAdmin") return true;
  // Fast reject before any DB work: only the exact owner email can pass.
  if (!isOwnerAdminEmail(user.email)) return false;
  if (!user.id || !mongoose.Types.ObjectId.isValid(user.id)) return false;
  try {
    await connectDB();
    const dbUser = await UserModel.findById(user.id)
      .select("email emailVerified platformRole role")
      .lean() as {
        email?: string;
        emailVerified?: Date;
        platformRole?: string;
        role?: string;
      } | null;
    if (!dbUser) return false;
    return hasAdminAccess({
      role: dbUser.platformRole ?? dbUser.role,
      email: dbUser.email,
      emailVerified: dbUser.emailVerified,
    });
  } catch {
    return false; // fail closed
  }
}

export async function requireSuperAdmin() {
  const session = await auth();
  if (!session?.user) return null;
  return (await isAdminSession(session)) ? session : null;
}

/**
 * Resolve the admin's teamId for audit-log entries (AuditLog.teamId is
 * required). Prefers the teamId on the session, falls back to the User
 * document. Returns null when the admin has no team — logAdminAudit()
 * in src/lib/audit.ts scopes the entry to the admin's own user id in
 * that case, so the entry is never silently skipped.
 */
export async function resolveAdminTeamId(
  session: Awaited<ReturnType<typeof requireSuperAdmin>>
): Promise<mongoose.Types.ObjectId | null> {
  if (!session) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fromSession = (session.user as any)?.teamId as string | undefined;
  if (fromSession && mongoose.Types.ObjectId.isValid(fromSession)) {
    return new mongoose.Types.ObjectId(fromSession);
  }
  try {
    await connectDB();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = (session.user as any)?.id as string | undefined;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) return null;
    const user = await UserModel.findById(userId).select("teamId").lean();
    return user?.teamId ?? null;
  } catch {
    return null;
  }
}
