/**
 * Post-login landing-page decision.
 *
 * A superAdmin lands straight on the admin panel (/admin); everyone else
 * lands on the dashboard (/dashboard). An explicit callbackUrl deep link
 * (e.g. invite links) always wins over the role default.
 *
 * The role MUST come from the server-issued session (JWT callback in
 * src/lib/auth.ts reads it from the DB on every sign-in / refresh) — never
 * from a client-supplied value. /admin is additionally gated server-side
 * (src/app/admin/layout.tsx redirects non-superAdmins to /dashboard), so a
 * wrong destination here is a UX bug, not a security hole.
 */
/**
 * Sanitize a user-supplied callbackUrl to a same-origin path.
 * Returns null for anything unsafe: absolute URLs to another origin,
 * protocol-relative //host, backslash tricks, control characters, and
 * the auth pages themselves (redirecting a just-signed-in user back to
 * /auth/login loops). A same-origin absolute URL is reduced to its path.
 */
export function sanitizeCallbackUrl(
  raw?: string | null,
  origin?: string | null,
  opts?: { allowAuthPages?: boolean }
): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  let path: string;
  if (value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) {
    path = value;
  } else if (origin) {
    try {
      const url = new URL(value);
      if (url.origin !== origin) return null;
      path = url.pathname + url.search + url.hash;
    } catch {
      return null;
    }
  } else {
    return null;
  }
  const pathname = path.split(/[?#]/)[0];
  if (!opts?.allowAuthPages && (pathname === "/auth/login" || pathname === "/auth/register")) return null;
  return path;
}

export function resolvePostLoginRedirect(args: {
  /** Role from the server-issued session (`session.user.role`). */
  role?: string | null;
  /** The raw `callbackUrl` search param, if one was present. */
  callbackUrl?: string | null;
  /** True only when the `callbackUrl` param was explicitly present. */
  hasExplicitCallbackUrl?: boolean;
  /** Current origin, so same-origin absolute callbackUrls are accepted. */
  origin?: string | null;
}): string {
  const { role, callbackUrl, hasExplicitCallbackUrl, origin } = args;
  if (hasExplicitCallbackUrl) {
    const safe = sanitizeCallbackUrl(callbackUrl, origin);
    if (safe) return safe;
  }
  if (role === "superAdmin") return "/admin";
  return "/dashboard";
}
