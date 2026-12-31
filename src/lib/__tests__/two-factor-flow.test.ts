import { describe, it, expect } from "vitest";
import {
  createOnceGuard,
  decideAfterTrustedSkip,
  twoFactorPendingCleared,
  twoFactorSetupCleared,
} from "@/lib/two-factor-flow";
import { authConfig } from "@/lib/auth.config";
import { signTwoFactorClearProof } from "@/lib/two-factor-clear-proof";

// Regression suite for the 2026-12-31 2FA login redirect loop:
// trusted-check effect re-fired on every session update, checking
// never cleared, code form never rendered.
describe("two-factor login loop guard", () => {
  it("once guard allows exactly one trusted-check attempt per mount", () => {
    const guard = createOnceGuard();
    expect(guard.tryAcquire()).toBe(true);
    // Effect re-runs from update/status/destination identity changes:
    expect(guard.tryAcquire()).toBe(false);
    expect(guard.tryAcquire()).toBe(false);
  });

  it("navigates only when trusted AND update provably cleared pending", () => {
    expect(
      decideAfterTrustedSkip({
        trusted: true,
        updatedSession: { user: { twoFactorPending: false } },
      }),
    ).toBe("navigate");
  });

  it("falls through to code form when update did not clear pending", () => {
    // update() no-ops (returns undefined) while session is loading:
    expect(decideAfterTrustedSkip({ trusted: true, updatedSession: undefined })).toBe("show-form");
    expect(decideAfterTrustedSkip({ trusted: true, updatedSession: null })).toBe("show-form");
    expect(
      decideAfterTrustedSkip({
        trusted: true,
        updatedSession: { user: { twoFactorPending: true } },
      }),
    ).toBe("show-form");
    expect(decideAfterTrustedSkip({ trusted: false, updatedSession: undefined })).toBe("show-form");
  });

  it("pending/setup cleared checks are strict", () => {
    expect(twoFactorPendingCleared({ user: { twoFactorPending: false } })).toBe(true);
    expect(twoFactorPendingCleared({ user: {} })).toBe(false);
    expect(twoFactorPendingCleared(null)).toBe(false);
    expect(
      twoFactorSetupCleared({
        user: { twoFactorPending: false, twoFactorSetupRequired: false },
      }),
    ).toBe(true);
    expect(
      twoFactorSetupCleared({
        user: { twoFactorPending: false, twoFactorSetupRequired: true },
      }),
    ).toBe(false);
  });
});

describe("authConfig jwt update clearing", () => {
  const jwt = authConfig.callbacks!.jwt!;

  it("bare session update without a clear proof clears nothing", async () => {
    process.env.AUTH_SECRET = "test-secret-for-clear-proof-only";
    const token = await jwt({
      token: { id: "1", twoFactorPending: true, twoFactorSetupRequired: true },
      trigger: "update",
      session: { user: { twoFactorPending: false, twoFactorSetupRequired: false } },
    } as never);
    expect((token as { twoFactorPending?: boolean }).twoFactorPending).toBe(true);
    expect((token as { twoFactorSetupRequired?: boolean }).twoFactorSetupRequired).toBe(true);
  });

  it("session update with a pending-scope proof clears twoFactorPending only", async () => {
    process.env.AUTH_SECRET = "test-secret-for-clear-proof-only";
    const proof = await signTwoFactorClearProof("1", "pending");
    const token = await jwt({
      token: { id: "1", twoFactorPending: true, twoFactorSetupRequired: true },
      trigger: "update",
      session: {
        user: { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
      },
    } as never);
    expect((token as { twoFactorPending?: boolean }).twoFactorPending).toBe(false);
    expect((token as { twoFactorSetupRequired?: boolean }).twoFactorSetupRequired).toBe(true);
  });

  it("session update with a setup-scope proof clears both flags", async () => {
    process.env.AUTH_SECRET = "test-secret-for-clear-proof-only";
    const proof = await signTwoFactorClearProof("1", "setup");
    const token = await jwt({
      token: { id: "1", twoFactorPending: true, twoFactorSetupRequired: true },
      trigger: "update",
      session: {
        user: { twoFactorPending: false, twoFactorSetupRequired: false, twoFactorClearProof: proof },
      },
    } as never);
    expect((token as { twoFactorPending?: boolean }).twoFactorPending).toBe(false);
    expect((token as { twoFactorSetupRequired?: boolean }).twoFactorSetupRequired).toBe(false);
  });

  it("non-update jwt calls never clear the flags", async () => {
    const token = await jwt({
      token: { id: "1", twoFactorPending: true },
      session: { user: { twoFactorPending: false } },
    } as never);
    expect((token as { twoFactorPending?: boolean }).twoFactorPending).toBe(true);
  });
});
