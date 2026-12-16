import { describe, it, expect } from "vitest";
import { authConfig } from "@/lib/auth.config";

// Middleware decisions + redirect sanitization, exercised through the
// exact callbacks NextAuth runs (edge-safe config, no DB).
const authorized = authConfig.callbacks!.authorized!;
const redirect = authConfig.callbacks!.redirect!;

function req(path: string) {
  return { nextUrl: new URL(`https://getprofitcalc.com${path}`) } as never;
}

describe("authConfig", () => {
  it("trusts the host explicitly (Vercel custom domain)", () => {
    expect(authConfig.trustHost).toBe(true);
  });

  it("bounces signed-out users from /dashboard to login with callbackUrl", async () => {
    const res = await authorized({ auth: null, request: req("/dashboard") } as never);
    expect(res).toBeInstanceOf(Response);
    const loc = (res as Response).headers.get("location") ?? "";
    expect(loc).toContain("/auth/login");
    expect(loc).toContain("callbackUrl=%2Fdashboard");
  });

  it("bounces signed-in users away from /auth/login", async () => {
    const res = await authorized({
      auth: { user: { id: "1", role: "owner" } },
      request: req("/auth/login"),
    } as never);
    expect((res as Response).headers.get("location")).toContain("/dashboard");
  });

  it("lets signed-in users reach /dashboard and signed-out users reach login", async () => {
    expect(await authorized({ auth: { user: { id: "1" } }, request: req("/dashboard") } as never)).toBe(true);
    expect(await authorized({ auth: null, request: req("/auth/login") } as never)).toBe(true);
  });

  it("redirect callback only allows same-origin destinations", async () => {
    const baseUrl = "https://getprofitcalc.com";
    expect(await redirect({ url: "/dashboard", baseUrl })).toBe(`${baseUrl}/dashboard`);
    expect(await redirect({ url: "/auth/login", baseUrl })).toBe(`${baseUrl}/auth/login`);
    expect(await redirect({ url: "https://evil.example/phish", baseUrl })).toBe(`${baseUrl}/dashboard`);
    expect(await redirect({ url: "//evil.example/phish", baseUrl })).toBe(`${baseUrl}/dashboard`);
  });
});
