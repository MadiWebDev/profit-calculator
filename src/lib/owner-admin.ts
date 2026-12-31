/**
 * Owner admin bootstrap via the OWNER_EMAIL environment variable.
 *
 * The site operator's account may not carry platformRole "superAdmin"
 * in the DB (there is no promote script), which locked the owner out
 * of /admin entirely. Setting OWNER_EMAIL to the operator's account
 * email grants full admin access to that account — and only that
 * account:
 *
 *   - exact match after trim + lowercase (no wildcards, no domain
 *     matching; comma-separated list allowed for multiple operator
 *     accounts, e.g. "a@example.com,b@example.com");
 *   - the DB user must have a verified email (emailVerified set) —
 *     an unverified account that merely registered the address gets
 *     nothing;
 *   - the DB role is never mutated: the env var is the source of
 *     truth, so removing it revokes access (API guards check live;
 *     the session isAdmin flag refreshes within one JWT check cycle).
 *
 * Pure and edge-safe (string compare only) so middleware, the Node
 * auth callbacks, and API guards all share one decision function.
 */

function normalizeEmail(email: string | null | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

/**
 * True only when `email` exactly matches one of the configured
 * OWNER_EMAIL entries (comma-separated list; single email works too).
 * Unset/blank OWNER_EMAIL (or a blank candidate) always returns false.
 * Empty list entries are ignored; matching stays exact per entry.
 */
export function isOwnerAdminEmail(
  email: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const candidate = normalizeEmail(email);
  if (!candidate) return false;
  return (env.OWNER_EMAIL ?? "")
    .split(",")
    .map(normalizeEmail)
    .filter(Boolean)
    .includes(candidate);
}

export interface AdminAccessInput {
  /** Platform role from the session/DB: "superAdmin" | "user" | legacy. */
  role?: string | null;
  /** Account email (session or DB). */
  email?: string | null;
  /** DB emailVerified timestamp/value — truthy means verified. */
  emailVerified?: Date | string | boolean | null;
  /** Override for tests; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

/**
 * The single admin-access decision used by every guard:
 * existing superAdmin role, OR verified owner-email match.
 */
export function hasAdminAccess(input: AdminAccessInput): boolean {
  if (input.role === "superAdmin") return true;
  if (!input.emailVerified) return false;
  return isOwnerAdminEmail(input.email, input.env ?? process.env);
}
