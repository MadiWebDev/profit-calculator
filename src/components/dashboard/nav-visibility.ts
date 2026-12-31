/**
 * Pure dashboard-nav visibility + search logic (unit-testable, no React).
 *
 * Two different role systems exist and must never be confused:
 *   - platform role (JWT `role`): "user" | "superAdmin" — who operates
 *     the site. A normal workspace owner is platform role "user".
 *   - team role (Team.members[].role): "owner" | "admin" | "member" |
 *     "viewer" — what the caller may do inside their workspace.
 *
 * Nav items that manage the workspace (Team, API keys, Billing, Audit
 * Log, Jobs) are gated on the TEAM role, mirroring src/lib/permissions.ts:
 *   manage:team / manage:apikeys / view:audit → owner + admin
 *   manage:billing                            → owner only
 * Gating them on the platform role hid them from every normal owner
 * (platform role is never "owner"), which is the bug this replaces.
 */

export type NavTeamRole = "owner" | "admin" | "member" | "viewer";

export interface NavVisibilityItem {
  label: string;
  /**
   * Minimum team role that sees this item: "admin" = owner+admin,
   * "owner" = owner only. Undefined = every active member.
   */
  minTeamRole?: "admin" | "owner";
  /** Site-operator only (superAdmin role or verified OWNER_EMAIL). */
  adminOnly?: boolean;
  /** Extra search terms beyond the label (e.g. "invite" → Team). */
  keywords?: string[];
}

export interface NavViewer {
  /** Platform role from the JWT: "user" | "superAdmin" (legacy: "owner"). */
  platformRole?: string | null;
  /** Team membership role, resolved fresh from the DB by the layout. */
  teamRole?: NavTeamRole | null;
  /** Server-computed admin flag (superAdmin or verified OWNER_EMAIL). */
  isAdmin?: boolean;
}

export function isNavItemVisible(item: NavVisibilityItem, viewer: NavViewer): boolean {
  if (item.adminOnly) {
    return viewer.isAdmin === true || viewer.platformRole === "superAdmin";
  }
  if (!item.minTeamRole) return true;
  // The site operator keeps access to workspace-management pages.
  if (viewer.platformRole === "superAdmin") return true;
  if (item.minTeamRole === "owner") return viewer.teamRole === "owner";
  return viewer.teamRole === "owner" || viewer.teamRole === "admin";
}

/**
 * Sidebar search match: every whitespace-separated token of the query
 * must appear in the label or the item's keywords, so "team",
 * "invite", "members" and "team members" all find the Team page.
 */
export function navItemMatchesQuery(item: NavVisibilityItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [item.label, ...(item.keywords ?? [])].join(" ").toLowerCase();
  return q.split(/\s+/).every((token) => haystack.includes(token));
}
