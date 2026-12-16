import { describe, it, expect } from "vitest";
import { resolvePostLoginRedirect, sanitizeCallbackUrl } from "@/lib/post-login-redirect";

describe("resolvePostLoginRedirect", () => {
  it("sends a superAdmin to /admin when no callbackUrl is given", () => {
    expect(resolvePostLoginRedirect({ role: "superAdmin" })).toBe("/admin");
  });

  it("sends a regular user to /dashboard when no callbackUrl is given", () => {
    expect(resolvePostLoginRedirect({ role: "owner" })).toBe("/dashboard");
  });

  it("defaults to /dashboard when the role is missing or unknown", () => {
    expect(resolvePostLoginRedirect({})).toBe("/dashboard");
    expect(resolvePostLoginRedirect({ role: null })).toBe("/dashboard");
    expect(resolvePostLoginRedirect({ role: undefined })).toBe("/dashboard");
    expect(resolvePostLoginRedirect({ role: "admin" })).toBe("/dashboard");
    expect(resolvePostLoginRedirect({ role: "user" })).toBe("/dashboard");
  });

  it("honors an explicit callbackUrl for a regular user", () => {
    expect(
      resolvePostLoginRedirect({
        role: "owner",
        callbackUrl: "/auth/accept-invite?token=abc",
        hasExplicitCallbackUrl: true,
      })
    ).toBe("/auth/accept-invite?token=abc");
  });

  it("honors an explicit callbackUrl for a superAdmin too", () => {
    expect(
      resolvePostLoginRedirect({
        role: "superAdmin",
        callbackUrl: "/billing",
        hasExplicitCallbackUrl: true,
      })
    ).toBe("/billing");
  });

  it("falls back to the role default when the explicit callbackUrl is empty", () => {
    expect(
      resolvePostLoginRedirect({
        role: "superAdmin",
        callbackUrl: "",
        hasExplicitCallbackUrl: true,
      })
    ).toBe("/admin");
    expect(
      resolvePostLoginRedirect({
        role: "owner",
        callbackUrl: "",
        hasExplicitCallbackUrl: true,
      })
    ).toBe("/dashboard");
  });

  it("ignores a callbackUrl that was not explicitly present", () => {
    expect(
      resolvePostLoginRedirect({
        role: "superAdmin",
        callbackUrl: "/dashboard",
        hasExplicitCallbackUrl: false,
      })
    ).toBe("/admin");
  });
});

describe("sanitizeCallbackUrl (open-redirect guard)", () => {
  const origin = "https://getprofitcalc.com";
  it("accepts same-origin paths and absolute same-origin URLs", () => {
    expect(sanitizeCallbackUrl("/dashboard", origin)).toBe("/dashboard");
    expect(sanitizeCallbackUrl("https://getprofitcalc.com/billing?x=1", origin)).toBe("/billing?x=1");
  });
  it("rejects external, protocol-relative and backslash URLs", () => {
    expect(sanitizeCallbackUrl("https://evil.example/phish", origin)).toBeNull();
    expect(sanitizeCallbackUrl("//evil.example/phish", origin)).toBeNull();
    expect(sanitizeCallbackUrl("/\\evil.example", origin)).toBeNull();
    expect(sanitizeCallbackUrl("javascript:alert(1)", origin)).toBeNull();
  });
  it("rejects auth pages post-login but allows them for sign-out", () => {
    expect(sanitizeCallbackUrl("/auth/login", origin)).toBeNull();
    expect(sanitizeCallbackUrl("/auth/login", origin, { allowAuthPages: true })).toBe("/auth/login");
  });
  it("resolvePostLoginRedirect falls back instead of honoring an external callbackUrl", () => {
    expect(resolvePostLoginRedirect({ role: "owner", callbackUrl: "https://evil.example", hasExplicitCallbackUrl: true, origin })).toBe("/dashboard");
  });
});
