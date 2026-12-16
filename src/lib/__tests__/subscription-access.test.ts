import { describe, it, expect } from "vitest";
import { subscriptionAccess } from "@/lib/subscription-access";

const now = new Date("2026-12-16T12:00:00Z");
const future = new Date("2027-01-15T00:00:00Z"); // user's stale period end
const past = new Date("2026-12-01T00:00:00Z");

describe("subscriptionAccess — cancellation revokes paid access", () => {
  it("immediate cancel: cancelled + future currentPeriodEnd + cancelAtPeriodEnd=false → ended (user's exact row)", () => {
    const a = subscriptionAccess(
      { status: "cancelled", cancelAtPeriodEnd: false, currentPeriodEnd: future },
      now
    );
    expect(a.grantsPaidAccess).toBe(false);
    expect(a.state).toBe("ended");
  });

  it("legacy scheduled: cancelled + cancelAtPeriodEnd=true + future end → access until then", () => {
    const a = subscriptionAccess(
      { status: "cancelled", cancelAtPeriodEnd: true, currentPeriodEnd: future },
      now
    );
    expect(a.grantsPaidAccess).toBe(true);
    expect(a.state).toBe("scheduled-cancel");
    expect(a.accessEndsAt).toEqual(future);
  });

  it("cancelled + period end past → ended", () => {
    expect(
      subscriptionAccess({ status: "cancelled", cancelAtPeriodEnd: true, currentPeriodEnd: past }, now)
        .grantsPaidAccess
    ).toBe(false);
  });

  it("scheduled active → access until scheduled date", () => {
    const a = subscriptionAccess(
      { status: "active", cancelAtPeriodEnd: true, scheduledChangeAction: "cancel", scheduledChangeAt: future, currentPeriodEnd: future },
      now
    );
    expect(a.grantsPaidAccess).toBe(true);
    expect(a.state).toBe("scheduled-cancel");
  });

  it("scheduled active but date passed (missed webhook) → ended", () => {
    expect(
      subscriptionAccess({ status: "active", cancelAtPeriodEnd: true, currentPeriodEnd: past }, now)
        .grantsPaidAccess
    ).toBe(false);
  });

  it("active, no schedule → access", () => {
    expect(subscriptionAccess({ status: "active", currentPeriodEnd: past }, now).grantsPaidAccess).toBe(true);
  });

  it("past_due + scheduled future end → access until that date even beyond grace", () => {
    const a = subscriptionAccess(
      { status: "past_due", cancelAtPeriodEnd: true, currentPeriodEnd: future, updatedAt: past },
      now
    );
    expect(a.grantsPaidAccess).toBe(true);
    expect(a.accessEndsAt).toEqual(future);
  });

  it("past_due + scheduled end passed → ended (grace does not extend beyond)", () => {
    expect(
      subscriptionAccess(
        { status: "past_due", cancelAtPeriodEnd: true, currentPeriodEnd: past, updatedAt: now },
        now
      ).grantsPaidAccess
    ).toBe(false);
  });

  it("past_due within grace → access; beyond grace → ended", () => {
    expect(subscriptionAccess({ status: "past_due", updatedAt: now }, now).state).toBe("past-due-grace");
    expect(
      subscriptionAccess({ status: "past_due", updatedAt: new Date(now.getTime() - 8 * 86400000) }, now)
        .grantsPaidAccess
    ).toBe(false);
  });

  it("paused / unknown → no access", () => {
    expect(subscriptionAccess({ status: "paused", currentPeriodEnd: future }, now).grantsPaidAccess).toBe(false);
    expect(subscriptionAccess({ status: "whatever" }, now).grantsPaidAccess).toBe(false);
  });
});
