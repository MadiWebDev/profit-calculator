import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac } from "crypto";
import {
  signTwoFactorClearProof,
  verifyTwoFactorClearProof,
} from "@/lib/two-factor-clear-proof";
import { authConfig } from "@/lib/auth.config";

// auth.ts instantiates NextAuth + providers + mongoose models at
// import time; none of that is under test here (the clear paths never
// touch the DB), so stub the module boundary and test the real
// nodeJwtCallback code.
vi.mock("next-auth", () => ({
  default: () => ({ handlers: {}, auth: async () => null, signIn: async () => {}, signOut: async () => {} }),
  CredentialsSignin: class CredentialsSignin extends Error {},
}));
vi.mock("next-auth/providers/credentials", () => ({ default: () => ({}) }));
vi.mock("next-auth/providers/google", () => ({ default: () => ({}) }));
vi.mock("bcryptjs", () => ({ default: { compare: async () => false } }));
vi.mock("@/lib/db", () => ({ connectDB: async () => {} }));
vi.mock("@/models/User", () => ({ default: {} }));
import { nodeJwtCallback } from "@/lib/auth";

// Regression suite for the 2FA pending-flag bypass: previously a bare
// session update { user: { twoFactorPending: false } } cleared the
// flags in BOTH jwt callbacks on the client's word alone, so anyone
// with the password (pending session, no code) could skip 2FA.
// Clearing now requires a short-lived server-signed proof minted
// after a real verify / trusted-check / enable.

const TEST_SECRET = "test-secret-for-clear-proof-only";
const savedAuth = process.env.AUTH_SECRET;
const savedNext = process.env.NEXTAUTH_SECRET;

beforeEach(() => {
  process.env.AUTH_SECRET = TEST_SECRET;
  delete process.env.NEXTAUTH_SECRET;
});
afterEach(() => {
  if (savedAuth === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = savedAuth;
  if (savedNext === undefined) delete process.env.NEXTAUTH_SECRET;
  else process.env.NEXTAUTH_SECRET = savedNext;
});

const baseJwt = authConfig.callbacks!.jwt!;

type Flags = { twoFactorPending?: boolean; twoFactorSetupRequired?: boolean };

async function callBase(token: Flags & { id: string }, sessionUser: Record<string, unknown>) {
  return (await baseJwt({
    token: { ...token },
    trigger: "update",
    session: { user: sessionUser },
  } as never)) as Flags;
}

async function callNode(token: Flags & { id: string }, sessionUser: Record<string, unknown>) {
  return (await nodeJwtCallback({
    token: { ...token },
    trigger: "update",
    session: { user: sessionUser },
  } as never)) as Flags;
}

describe("clear proof signing/verification", () => {
  it("valid pending proof verifies as pending scope for its user", async () => {
    const proof = await signTwoFactorClearProof("user-1", "pending");
    expect(await verifyTwoFactorClearProof(proof, "user-1")).toBe("pending");
  });

  it("valid setup proof verifies as setup scope", async () => {
    const proof = await signTwoFactorClearProof("user-1", "setup");
    expect(await verifyTwoFactorClearProof(proof, "user-1")).toBe("setup");
  });

  it("rejects wrong user", async () => {
    const proof = await signTwoFactorClearProof("user-1", "pending");
    expect(await verifyTwoFactorClearProof(proof, "user-2")).toBeNull();
  });

  it("rejects expired proof", async () => {
    const proof = await signTwoFactorClearProof("user-1", "pending", -1000);
    expect(await verifyTwoFactorClearProof(proof, "user-1")).toBeNull();
  });

  it("rejects tampered scope (pending upgraded to setup)", async () => {
    const proof = await signTwoFactorClearProof("user-1", "pending");
    const decoded = Buffer.from(proof, "base64url").toString("utf8");
    const forged = Buffer.from(decoded.replace(":pending:", ":setup:")).toString("base64url");
    expect(await verifyTwoFactorClearProof(forged, "user-1")).toBeNull();
  });

  it("rejects tampered signature and garbage", async () => {
    const proof = await signTwoFactorClearProof("user-1", "pending");
    const decoded = Buffer.from(proof, "base64url").toString("utf8");
    const forged = Buffer.from(decoded.slice(0, -1) + (decoded.endsWith("0") ? "1" : "0")).toString(
      "base64url",
    );
    expect(await verifyTwoFactorClearProof(forged, "user-1")).toBeNull();
    expect(await verifyTwoFactorClearProof("garbage", "user-1")).toBeNull();
    expect(await verifyTwoFactorClearProof("", "user-1")).toBeNull();
    expect(await verifyTwoFactorClearProof(undefined, "user-1")).toBeNull();
    expect(await verifyTwoFactorClearProof(proof, undefined)).toBeNull();
    expect(await verifyTwoFactorClearProof(proof, "")).toBeNull();
  });

  it("fails closed with no secret configured (sign throws, verify null)", async () => {
    const proof = await signTwoFactorClearProof("user-1", "pending");
    delete process.env.AUTH_SECRET;
    delete process.env.NEXTAUTH_SECRET;
    expect(await verifyTwoFactorClearProof(proof, "user-1")).toBeNull();
    await expect(signTwoFactorClearProof("user-1", "pending")).rejects.toThrow();
  });

  it("falls back to NEXTAUTH_SECRET when AUTH_SECRET is unset", async () => {
    delete process.env.AUTH_SECRET;
    process.env.NEXTAUTH_SECRET = TEST_SECRET;
    const proof = await signTwoFactorClearProof("user-1", "pending");
    expect(await verifyTwoFactorClearProof(proof, "user-1")).toBe("pending");
  });

  it("interop: Node createHmac hex signature verifies via Web Crypto path", async () => {
    // Construct a proof exactly as Node crypto would (trusted-device
    // style) and verify with the edge-safe verifier.
    const exp = Date.now() + 60_000;
    const payload = `2faclear:user-1:pending:${exp}`;
    const sig = createHmac("sha256", TEST_SECRET).update(payload).digest("hex");
    const proof = Buffer.from(`${payload}:${sig}`).toString("base64url");
    expect(await verifyTwoFactorClearProof(proof, "user-1")).toBe("pending");
  });

  it("interop: Web Crypto signature matches Node createHmac hex", async () => {
    const proof = await signTwoFactorClearProof("user-1", "setup");
    const decoded = Buffer.from(proof, "base64url").toString("utf8");
    const payload = decoded.slice(0, decoded.lastIndexOf(":"));
    const sig = decoded.slice(decoded.lastIndexOf(":") + 1);
    expect(sig).toBe(createHmac("sha256", TEST_SECRET).update(payload).digest("hex"));
  });

  it("rejects a correctly-signed proof expiring too far in the future", async () => {
    const exp = Date.now() + 60 * 60 * 1000;
    const payload = `2faclear:user-1:setup:${exp}`;
    const sig = createHmac("sha256", TEST_SECRET).update(payload).digest("hex");
    const proof = Buffer.from(`${payload}:${sig}`).toString("base64url");
    expect(await verifyTwoFactorClearProof(proof, "user-1")).toBeNull();
  });
});

describe("base (edge) jwt callback clear rules", () => {
  it("bare clear without proof is rejected", async () => {
    const token = await callBase(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorSetupRequired: false },
    );
    expect(token.twoFactorPending).toBe(true);
    expect(token.twoFactorSetupRequired).toBe(true);
  });

  it("valid pending proof clears pending only, never setupRequired", async () => {
    const proof = await signTwoFactorClearProof("user-1", "pending");
    const token = await callBase(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
    );
    expect(token.twoFactorPending).toBe(false);
    expect(token.twoFactorSetupRequired).toBe(true);
  });

  it("valid setup proof clears both flags", async () => {
    const proof = await signTwoFactorClearProof("user-1", "setup");
    const token = await callBase(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
    );
    expect(token.twoFactorPending).toBe(false);
    expect(token.twoFactorSetupRequired).toBe(false);
  });

  it("setup proof does not clear a flag the client did not ask to clear", async () => {
    const proof = await signTwoFactorClearProof("user-1", "setup");
    const token = await callBase(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorClearProof: proof },
    );
    expect(token.twoFactorPending).toBe(false);
    expect(token.twoFactorSetupRequired).toBe(true);
  });

  it("expired / wrong-user / garbage proofs clear nothing", async () => {
    const expired = await signTwoFactorClearProof("user-1", "setup", -1000);
    const wrongUser = await signTwoFactorClearProof("user-2", "setup");
    for (const proof of [expired, wrongUser, "garbage", 12345]) {
      const token = await callBase(
        { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
        { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
      );
      expect(token.twoFactorPending).toBe(true);
      expect(token.twoFactorSetupRequired).toBe(true);
    }
  });

  it("missing secret clears nothing and does not throw", async () => {
    const proof = await signTwoFactorClearProof("user-1", "setup");
    delete process.env.AUTH_SECRET;
    delete process.env.NEXTAUTH_SECRET;
    const token = await callBase(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
    );
    expect(token.twoFactorPending).toBe(true);
    expect(token.twoFactorSetupRequired).toBe(true);
  });

  it("unrelated session updates (onboarding) leave flags untouched", async () => {
    const token = await callBase(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: false },
      { name: "A", onboardingCompleted: true },
    );
    expect(token.twoFactorPending).toBe(true);
    expect(token.twoFactorSetupRequired).toBe(false);
  });

  it("proof presented without update trigger clears nothing", async () => {
    const proof = await signTwoFactorClearProof("user-1", "setup");
    const token = (await baseJwt({
      token: { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      session: {
        user: { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
      },
    } as never)) as Flags;
    expect(token.twoFactorPending).toBe(true);
    expect(token.twoFactorSetupRequired).toBe(true);
  });
});

describe("Node jwt callback clear rules (must agree with edge base)", () => {
  it("bare clear without proof is rejected", async () => {
    const token = await callNode(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorSetupRequired: false },
    );
    expect(token.twoFactorPending).toBe(true);
    expect(token.twoFactorSetupRequired).toBe(true);
  });

  it("valid pending proof clears pending only", async () => {
    const proof = await signTwoFactorClearProof("user-1", "pending");
    const token = await callNode(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
    );
    expect(token.twoFactorPending).toBe(false);
    expect(token.twoFactorSetupRequired).toBe(true);
  });

  it("valid setup proof clears both flags", async () => {
    const proof = await signTwoFactorClearProof("user-1", "setup");
    const token = await callNode(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
    );
    expect(token.twoFactorPending).toBe(false);
    expect(token.twoFactorSetupRequired).toBe(false);
  });

  it("wrong-user proof clears nothing", async () => {
    const proof = await signTwoFactorClearProof("user-2", "setup");
    const token = await callNode(
      { id: "user-1", twoFactorPending: true, twoFactorSetupRequired: true },
      { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
    );
    expect(token.twoFactorPending).toBe(true);
    expect(token.twoFactorSetupRequired).toBe(true);
  });
});
