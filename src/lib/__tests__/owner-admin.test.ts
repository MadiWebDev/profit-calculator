import { describe, expect, it } from "vitest";
import { hasAdminAccess, isOwnerAdminEmail } from "@/lib/owner-admin";
import { isNavItemVisible } from "@/components/dashboard/nav-visibility";

const ENV = { OWNER_EMAIL: "Owner@Example.com" };
const VERIFIED = new Date("2026-01-01T00:00:00Z");

describe("isOwnerAdminEmail", () => {
  it("matches exactly, case-insensitively, ignoring surrounding whitespace", () => {
    expect(isOwnerAdminEmail("owner@example.com", ENV)).toBe(true);
    expect(isOwnerAdminEmail("  OWNER@EXAMPLE.COM  ", ENV)).toBe(true);
    expect(isOwnerAdminEmail("owner@example.com", { OWNER_EMAIL: " owner@example.com " })).toBe(true);
  });

  it("denies non-matching, lookalike, and subdomain addresses", () => {
    expect(isOwnerAdminEmail("other@example.com", ENV)).toBe(false);
    expect(isOwnerAdminEmail("owner+admin@example.com", ENV)).toBe(false);
    expect(isOwnerAdminEmail("owner@sub.example.com", ENV)).toBe(false);
    expect(isOwnerAdminEmail("owner@example.com.evil.com", ENV)).toBe(false);
  });

  it("matches any entry in a comma-separated list, exact per entry", () => {
    const list = { OWNER_EMAIL: "first@example.com, Second@Example.com ,third@example.com" };
    expect(isOwnerAdminEmail("first@example.com", list)).toBe(true);
    expect(isOwnerAdminEmail("second@example.com", list)).toBe(true);
    expect(isOwnerAdminEmail("THIRD@EXAMPLE.COM", list)).toBe(true);
    expect(isOwnerAdminEmail("fourth@example.com", list)).toBe(false);
    expect(isOwnerAdminEmail("first@example.com,second@example.com", list)).toBe(false);
    expect(isOwnerAdminEmail("first@example.com", { OWNER_EMAIL: ",,first@example.com,," })).toBe(true);
    expect(isOwnerAdminEmail("first@example.com", { OWNER_EMAIL: "," })).toBe(false);
  });

  it("denies when OWNER_EMAIL is unset or blank, and for blank candidates", () => {
    expect(isOwnerAdminEmail("owner@example.com", {})).toBe(false);
    expect(isOwnerAdminEmail("owner@example.com", { OWNER_EMAIL: "" })).toBe(false);
    expect(isOwnerAdminEmail("owner@example.com", { OWNER_EMAIL: "   " })).toBe(false);
    expect(isOwnerAdminEmail("", ENV)).toBe(false);
    expect(isOwnerAdminEmail(null, ENV)).toBe(false);
    expect(isOwnerAdminEmail(undefined, ENV)).toBe(false);
  });
});

describe("hasAdminAccess", () => {
  it("grants the verified owner-email account", () => {
    expect(
      hasAdminAccess({ role: "user", email: "owner@example.com", emailVerified: VERIFIED, env: ENV }),
    ).toBe(true);
  });

  it("denies the owner email when the account email is unverified", () => {
    expect(
      hasAdminAccess({ role: "user", email: "owner@example.com", emailVerified: null, env: ENV }),
    ).toBe(false);
    expect(
      hasAdminAccess({ role: "user", email: "owner@example.com", emailVerified: undefined, env: ENV }),
    ).toBe(false);
  });

  it("denies verified non-owner accounts and unset env", () => {
    expect(
      hasAdminAccess({ role: "user", email: "seller@example.com", emailVerified: VERIFIED, env: ENV }),
    ).toBe(false);
    expect(
      hasAdminAccess({ role: "owner", email: "owner@example.com", emailVerified: VERIFIED, env: {} }),
    ).toBe(false);
  });

  it("existing superAdmin role still grants regardless of env/verification", () => {
    expect(hasAdminAccess({ role: "superAdmin", email: "a@b.com", emailVerified: null, env: {} })).toBe(true);
    expect(hasAdminAccess({ role: "superAdmin" })).toBe(true);
  });
});

describe("admin nav visibility", () => {
  const item = { label: "Admin Panel", adminOnly: true };
  it("shows only to admins, never to team owners/admins alone", () => {
    expect(isNavItemVisible(item, { isAdmin: true, teamRole: "owner" })).toBe(true);
    expect(isNavItemVisible(item, { platformRole: "superAdmin" })).toBe(true);
    expect(isNavItemVisible(item, { teamRole: "owner" })).toBe(false);
    expect(isNavItemVisible(item, { teamRole: "admin", isAdmin: false })).toBe(false);
    expect(isNavItemVisible(item, {})).toBe(false);
  });
});
