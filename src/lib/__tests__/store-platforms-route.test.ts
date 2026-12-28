/**
 * GET /api/stores/platforms — all-platforms configured status for the
 * onboarding "Upcoming" badges. Booleans only: env values/names must
 * never appear in the response, and anonymous callers get 401.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const authMock = vi.fn();
vi.mock("@/lib/auth", () => ({ auth: () => authMock() }));

import { GET } from "@/app/api/stores/platforms/route";
import { STORE_PLATFORM_IDS, STORE_PLATFORMS } from "@/lib/store-platforms";

const ALL_ENV_VARS = [
  ...new Set(STORE_PLATFORM_IDS.flatMap((id) => STORE_PLATFORMS[id].envVars)),
];

describe("GET /api/stores/platforms", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    authMock.mockReset();
    for (const key of ALL_ENV_VARS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ALL_ENV_VARS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("401s anonymous callers", async () => {
    authMock.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("returns booleans for every platform; woo/csv true with no env set", async () => {
    authMock.mockResolvedValue({ user: { id: "u1" } });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const json = await res.json();
    expect(Object.keys(json.platforms).sort()).toEqual(
      [...STORE_PLATFORM_IDS].sort()
    );
    for (const id of STORE_PLATFORM_IDS) {
      expect(json.platforms[id]).toBe(
        id === "woocommerce" || id === "csv_manual"
      );
    }
  });

  it("flips a platform true only when all its env vars are set, leaking nothing", async () => {
    authMock.mockResolvedValue({ user: { id: "u1" } });
    process.env.SHOPIFY_CLIENT_ID = "shopify-id-sentinel";
    let json = await (await GET()).json();
    expect(json.platforms.shopify).toBe(false);

    process.env.SHOPIFY_CLIENT_SECRET = "shopify-secret-sentinel";
    const res = await GET();
    const text = await res.text();
    json = JSON.parse(text);
    expect(json.platforms.shopify).toBe(true);
    expect(json.platforms.amazon).toBe(false);
    // Neither values nor env var names leave the server.
    expect(text).not.toContain("shopify-secret-sentinel");
    expect(text).not.toContain("shopify-id-sentinel");
    expect(text).not.toContain("SHOPIFY_CLIENT_SECRET");
    expect(text).not.toContain("AMAZON_SP_API");
  });
});
