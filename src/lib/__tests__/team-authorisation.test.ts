/**
 * Team authorisation.
 *
 * Regressions covered:
 *   - Billing cancel/portal/checkout used bare auth(): any member,
 *     viewer, or removed member (stale JWT) could cancel the plan.
 *     Now manage:billing (owner only).
 *   - requireAuth only rechecked membership when a permission was
 *     passed, so removed members kept access for the JWT's lifetime.
 *     Now active membership is always verified fresh.
 *   - Viewer could mutate via permission-less routes (gateways,
 *     monthly-expenses, other-fees, workspace settings, scheduled
 *     reports, store create incl. token overwrite by domain).
 *     Now write:data.
 *   - AI insights bypassed requireAuth. Now it goes through it.
 *
 * DB-backed (mongodb-memory-server); only auth is mocked — the JWT
 * claims deliberately stay stale to prove the DB is what counts.
 */
import "./setup-env";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { setupTestDb, teardownTestDb, clearDb } from "./setup-db";

const holder = vi.hoisted(() => ({
  authUser: null as null | {
    id: string; teamId: string; email: string; role: string; teamRole: string; plan: string;
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => (holder.authUser ? { user: holder.authUser } : null),
}));

import TeamModel from "@/models/Team";
import UserModel from "@/models/User";
import { POST as billingCancel } from "@/app/api/billing/cancel/route";
import { POST as billingPortal } from "@/app/api/billing/portal/route";
import { POST as billingCheckout } from "@/app/api/billing/checkout/route";
import { GET as listStores, POST as createStore } from "@/app/api/stores/route";
import { POST as createExpense } from "@/app/api/monthly-expenses/route";
import { POST as createGateway } from "@/app/api/gateways/route";
import { POST as createOtherFee } from "@/app/api/other-fees/route";
import { PATCH as patchWorkspace } from "@/app/api/settings/workspace/route";
import { POST as createScheduled } from "@/app/api/scheduled-reports/route";
import { POST as aiInsights } from "@/app/api/ai-insights/route";
import { GET as listMembers } from "@/app/api/team/members/route";
import { GET as listSessions } from "@/app/api/auth/sessions/route";

beforeAll(async () => { await setupTestDb(); }, 60000);
afterAll(async () => { await teardownTestDb(); });
beforeEach(async () => {
  await clearDb();
  holder.authUser = null;
});

let seq = 0;
let ipSeq = 0;
function req(url: string, body?: unknown, method = "POST") {
  ipSeq++;
  return new Request(url, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.0.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

type Role = "owner" | "admin" | "member" | "viewer";
async function makeTeamWith(role: Role) {
  seq++;
  const owner = await UserModel.create({ name: "Owner", email: `o${seq}@test.dev` });
  const actor = role === "owner"
    ? owner
    : await UserModel.create({ name: "Actor", email: `a${seq}@test.dev` });
  const team = await TeamModel.create({
    name: "Acme",
    slug: `acme-authz-${Date.now()}-${seq}`,
    ownerId: owner._id,
    members: [
      { userId: owner._id, role: "owner", status: "active", invitedAt: new Date() },
      ...(role === "owner"
        ? []
        : [{ userId: actor._id, role, status: "active", invitedAt: new Date() }]),
    ],
    plan: "growth",
    trialEndsAt: new Date(Date.now() + 7 * 86400000),
  });
  await UserModel.findByIdAndUpdate(owner._id, { teamId: team._id });
  if (role !== "owner") await UserModel.findByIdAndUpdate(actor._id, { teamId: team._id });
  holder.authUser = {
    id: actor._id.toString(),
    teamId: team._id.toString(),
    email: actor.email,
    role: "user",
    teamRole: role,
    plan: "growth",
  };
  return { team, owner, actor };
}

describe("billing routes require manage:billing (owner only)", () => {
  for (const role of ["admin", "member", "viewer"] as Role[]) {
    it(`${role} cannot cancel, open portal, or check out`, async () => {
      await makeTeamWith(role);
      const cancel = await billingCancel(req("http://x/api/billing/cancel", {}));
      expect(cancel.status).toBe(403);
      const portal = await billingPortal(req("http://x/api/billing/portal", {}));
      expect(portal.status).toBe(403);
      const checkout = await billingCheckout(
        req("http://x/api/billing/checkout", { plan: "pro", interval: "monthly" })
      );
      expect(checkout.status).toBe(403);
    });
  }

  it("owner passes the permission gate (reaches the no-subscription answer)", async () => {
    await makeTeamWith("owner");
    const cancel = await billingCancel(req("http://x/api/billing/cancel", {}));
    expect(cancel.status).toBe(404);
    expect((await cancel.json()).error).toMatch(/No subscription found/);
    const portal = await billingPortal(req("http://x/api/billing/portal", {}));
    expect(portal.status).toBe(404);
    expect((await portal.json()).error).toMatch(/No Paddle customer/);
  });
});

describe("removed member loses access immediately", () => {
  it("stale JWT (still claims member) is rejected by requireAuth routes", async () => {
    const { team, actor } = await makeTeamWith("member");
    // Owner removes them: member row spliced, user.teamId unset.
    await TeamModel.updateOne({ _id: team._id }, { $pull: { members: { userId: actor._id } } });
    await UserModel.findByIdAndUpdate(actor._id, { $unset: { teamId: "" } });
    // holder.authUser still carries the old teamId/teamRole (stale JWT).

    const members = await listMembers(req("http://x/api/team/members", undefined, "GET"));
    expect(members.status).toBe(403);
    expect((await members.json()).code).toBe("NOT_A_MEMBER");

    const stores = await listStores(req("http://x/api/stores", undefined, "GET"));
    expect(stores.status).toBe(403);

    const cancel = await billingCancel(req("http://x/api/billing/cancel", {}));
    expect(cancel.status).toBe(403);

    const ai = await aiInsights(req("http://x/api/ai-insights", {}));
    expect(ai.status).toBe(403);

    // …but account security stays available: they can still see/revoke
    // their own sessions (allowNonMember, never workspace data).
    const sessions = await listSessions(req("http://x/api/auth/sessions", undefined, "GET"));
    expect(sessions.status).toBe(200);
  });
});

describe("viewer is read-only on mutating routes", () => {
  it("viewer mutations are 403 across the previously permission-less routes", async () => {
    await makeTeamWith("viewer");
    const cases: Array<[string, Promise<Response>]> = [
      ["monthly-expenses", createExpense(req("http://x/api/monthly-expenses", {
        name: "Rent", category: "rent", amount: 100, currency: "USD",
        startDate: "2026-12-01",
      }))],
      ["gateways", createGateway(req("http://x/api/gateways", {
        name: "Stripe", percent: 2.9, fixed: 0.3, currency: "USD",
        effectiveFrom: "2026-12-01",
      }))],
      ["other-fees", createOtherFee(req("http://x/api/other-fees", {
        name: "Fee", type: "fixed", value: 5, currency: "USD",
        effectiveFrom: "2026-12-01",
      }))],
      ["workspace-settings", patchWorkspace(req("http://x/api/settings/workspace", {
        businessName: "Hacked",
      }, "PATCH"))],
      ["scheduled-reports", createScheduled(req("http://x/api/scheduled-reports", {
        name: "Weekly", report: "pnl", format: "csv", frequency: "weekly",
        channel: "email", recipient: "a@test.dev",
      }))],
      ["stores-create", createStore(req("http://x/api/stores", {
        platform: "shopify", name: "Evil", domain: "evil.example.com",
        accessToken: "shpat_evil",
      }))],
    ];
    for (const [name, promise] of cases) {
      const res = await promise;
      expect(res.status, name).toBe(403);
    }
  });

  it("member can still write (write:data is not owner-only)", async () => {
    await makeTeamWith("member");
    const res = await createScheduled(req("http://x/api/scheduled-reports", {
      name: "Weekly", report: "pnl", format: "csv", frequency: "weekly",
      channel: "email", recipient: "a@test.dev",
    }));
    expect(res.status).toBe(201);
  });

  it("viewer can still read (members list)", async () => {
    await makeTeamWith("viewer");
    const res = await listMembers(req("http://x/api/team/members", undefined, "GET"));
    expect(res.status).toBe(200);
    expect((await res.json()).currentRole).toBe("viewer");
  });
});
