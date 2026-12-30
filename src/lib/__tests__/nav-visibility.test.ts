/**
 * Dashboard nav visibility + search.
 *
 * Regression: Team / API & Webhooks / Billing / Audit Log / Jobs were
 * gated on the PLATFORM role being "owner", but a normal workspace
 * owner's JWT platform role is "user" — so the items were hidden from
 * everyone and sidebar search for "team"/"invite" found nothing.
 * Visibility must key off the TEAM role (permissions.ts):
 *   Team/API/Audit/Jobs → owner+admin, Billing → owner only.
 */
import { describe, it, expect } from "vitest";
import {
  isNavItemVisible,
  navItemMatchesQuery,
  type NavVisibilityItem,
} from "@/components/dashboard/nav-visibility";

const team: NavVisibilityItem = {
  label: "Team",
  minTeamRole: "admin",
  keywords: ["invite", "members", "teammates", "seats", "roles"],
};
const billing: NavVisibilityItem = {
  label: "Billing",
  minTeamRole: "owner",
  keywords: ["plan", "subscription", "upgrade", "payment", "invoice"],
};
const dashboard: NavVisibilityItem = { label: "Dashboard" };

describe("isNavItemVisible — team role, not platform role", () => {
  it("workspace owner (platform role 'user') sees Team and Billing", () => {
    const viewer = { platformRole: "user", teamRole: "owner" as const };
    expect(isNavItemVisible(team, viewer)).toBe(true);
    expect(isNavItemVisible(billing, viewer)).toBe(true);
  });

  it("admin sees Team but not Billing (manage:billing is owner-only)", () => {
    const viewer = { platformRole: "user", teamRole: "admin" as const };
    expect(isNavItemVisible(team, viewer)).toBe(true);
    expect(isNavItemVisible(billing, viewer)).toBe(false);
  });

  it("member and viewer see neither Team nor Billing", () => {
    for (const teamRole of ["member", "viewer"] as const) {
      const viewer = { platformRole: "user", teamRole };
      expect(isNavItemVisible(team, viewer)).toBe(false);
      expect(isNavItemVisible(billing, viewer)).toBe(false);
    }
  });

  it("removed / unknown member (teamRole null) sees neither", () => {
    const viewer = { platformRole: "user", teamRole: null };
    expect(isNavItemVisible(team, viewer)).toBe(false);
    expect(isNavItemVisible(billing, viewer)).toBe(false);
  });

  it("superAdmin platform role keeps access", () => {
    const viewer = { platformRole: "superAdmin", teamRole: null };
    expect(isNavItemVisible(team, viewer)).toBe(true);
    expect(isNavItemVisible(billing, viewer)).toBe(true);
  });

  it("ungated items are visible to every member", () => {
    expect(isNavItemVisible(dashboard, { platformRole: "user", teamRole: "viewer" })).toBe(true);
    expect(isNavItemVisible(dashboard, { platformRole: "user", teamRole: null })).toBe(true);
  });
});

describe("navItemMatchesQuery — sidebar search", () => {
  it("'team', 'invite' and 'members' all match the Team page", () => {
    for (const q of ["team", "invite", "members", "Team", "  invite  "]) {
      expect(navItemMatchesQuery(team, q)).toBe(true);
    }
  });

  it("multi-token queries match across label + keywords", () => {
    expect(navItemMatchesQuery(team, "team members")).toBe(true);
    expect(navItemMatchesQuery(team, "invite teammate")).toBe(true);
    expect(navItemMatchesQuery(team, "team billing")).toBe(false);
  });

  it("billing synonyms match Billing, not Team", () => {
    expect(navItemMatchesQuery(billing, "upgrade")).toBe(true);
    expect(navItemMatchesQuery(billing, "subscription")).toBe(true);
    expect(navItemMatchesQuery(team, "billing")).toBe(false);
  });

  it("empty query matches everything", () => {
    expect(navItemMatchesQuery(team, "")).toBe(true);
    expect(navItemMatchesQuery(team, "   ")).toBe(true);
  });
});
