/**
 * Team invite accept flow.
 *
 * Regression: registration always creates a personal workspace, so an
 * invitee who registered from the invite link then hit ALREADY_ON_TEAM
 * and could never join. Now: empty personal workspace → switch to the
 * inviting team; workspace with real data → plain-language refusal,
 * nothing changed. Also: unauthenticated accept no longer acts as the
 * invited account, expired invites report INVITE_EXPIRED, and a failed
 * invite email is surfaced (emailSent: false), never "Invite sent".
 *
 * DB-backed (mongodb-memory-server); only auth + email are mocked.
 */
import "./setup-env";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { createHash } from "crypto";
import { setupTestDb, teardownTestDb, clearDb } from "./setup-db";

const holder = vi.hoisted(() => ({
  authUser: null as null | { id: string; teamId?: string; email?: string },
  sendTeamInviteEmail: vi.fn(async () => ({})),
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => (holder.authUser ? { user: holder.authUser } : null),
}));
vi.mock("@/lib/email", () => ({
  sendTeamInviteEmail: holder.sendTeamInviteEmail,
}));

import TeamModel from "@/models/Team";
import UserModel from "@/models/User";
import StoreModel from "@/models/Store";
import SubscriptionModel from "@/models/Subscription";
import { POST as acceptInvite } from "@/app/api/team/accept-invite/route";
import { POST as invite } from "@/app/api/team/invite/route";

beforeAll(async () => { await setupTestDb(); }, 60000);
afterAll(async () => { await teardownTestDb(); });
beforeEach(async () => {
  await clearDb();
  holder.authUser = null;
  holder.sendTeamInviteEmail.mockReset();
  holder.sendTeamInviteEmail.mockResolvedValue({});
});

let seq = 0;
function req(url: string, body: unknown) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function makeInvitingTeam(rawToken: string, inviteEmail: string, expiresInMs = 72 * 3600_000) {
  seq++;
  const owner = await UserModel.create({ name: "Owner", email: `owner${seq}@test.dev` });
  const team = await TeamModel.create({
    name: "Acme",
    slug: `acme-${Date.now()}-${seq}`,
    ownerId: owner._id,
    members: [
      { userId: owner._id, role: "owner", status: "active", invitedAt: new Date() },
      {
        userId: new mongoose.Types.ObjectId(),
        role: "member",
        status: "pending",
        invitedAt: new Date(),
        inviteEmail,
        inviteTokenHash: createHash("sha256").update(rawToken).digest("hex"),
        inviteExpires: new Date(Date.now() + expiresInMs),
      },
    ],
    plan: "growth",
  });
  await SubscriptionModel.create({
    teamId: team._id, gateway: "paddle", externalId: `sub_inv_${seq}`,
    customerId: "cus", plan: "growth", interval: "monthly", status: "active",
    currentPeriodStart: new Date(Date.now() - 86400000),
    currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
    priceId: "pri",
  });
  await UserModel.findByIdAndUpdate(owner._id, { teamId: team._id });
  return { team, owner };
}

/** Invitee exactly as registration leaves them: account + empty personal workspace. */
async function makeInviteeWithPersonalWorkspace(email: string) {
  seq++;
  const user = await UserModel.create({ name: "Invitee", email });
  const personal = await TeamModel.create({
    name: "Invitee's workspace",
    slug: `personal-${Date.now()}-${seq}`,
    ownerId: user._id,
    members: [{ userId: user._id, role: "owner", status: "active", invitedAt: new Date() }],
    plan: "free",
    trialEndsAt: new Date(Date.now() + 7 * 86400000),
  });
  await UserModel.findByIdAndUpdate(user._id, { teamId: personal._id });
  return { user, personal };
}

describe("accept-invite — empty personal workspace joins", () => {
  it("switches the invitee to the inviting team and detaches the empty workspace", async () => {
    const raw = "e".repeat(64);
    const { team } = await makeInvitingTeam(raw, "join@test.dev");
    const { user, personal } = await makeInviteeWithPersonalWorkspace("join@test.dev");
    holder.authUser = { id: user._id.toString(), teamId: personal._id.toString(), email: "join@test.dev" };

    const res = await acceptInvite(req("http://x/api/team/accept-invite", { token: raw }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.teamName).toBe("Acme");

    const afterUser = await UserModel.findById(user._id).lean();
    expect(afterUser?.teamId?.toString()).toBe(team._id.toString());

    const afterTeam = await TeamModel.findById(team._id).lean();
    const joined = afterTeam?.members.find(
      (m: { userId?: unknown }) => m.userId?.toString() === user._id.toString()
    );
    expect(joined?.status).toBe("active");
    expect(joined?.role).toBe("member");

    const afterPersonal = await TeamModel.findById(personal._id).lean();
    expect(afterPersonal?.members).toHaveLength(0);
  });

  it("refuses with a plain-language error when the current workspace has a store", async () => {
    const raw = "f".repeat(64);
    const { team } = await makeInvitingTeam(raw, "busy@test.dev");
    const { user, personal } = await makeInviteeWithPersonalWorkspace("busy@test.dev");
    await StoreModel.create({
      teamId: personal._id, platform: "shopify", name: "My Store", domain: "busy.example.com",
    });
    holder.authUser = { id: user._id.toString(), teamId: personal._id.toString(), email: "busy@test.dev" };

    const res = await acceptInvite(req("http://x/api/team/accept-invite", { token: raw }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("ALREADY_ON_TEAM");
    expect(body.error).toMatch(/connected stores/);
    expect(body.error).toMatch(/nothing was changed/);

    // Nothing changed: still on the personal workspace, invite still pending.
    const afterUser = await UserModel.findById(user._id).lean();
    expect(afterUser?.teamId?.toString()).toBe(personal._id.toString());
    const afterTeam = await TeamModel.findById(team._id).lean();
    expect(afterTeam?.members.some((m: { status?: string }) => m.status === "pending")).toBe(true);
  });

  it("unauthenticated accept is 401, never acts as the invited account", async () => {
    const raw = "1".repeat(64);
    await makeInvitingTeam(raw, "join@test.dev");
    await makeInviteeWithPersonalWorkspace("join@test.dev");
    holder.authUser = null;

    const res = await acceptInvite(req("http://x/api/team/accept-invite", { token: raw }));
    expect(res.status).toBe(401);
    expect((await res.json()).requiresAuth).toBe(true);
  });

  it("expired invite reports INVITE_EXPIRED", async () => {
    const raw = "2".repeat(64);
    await makeInvitingTeam(raw, "join@test.dev", -3600_000);
    const { user, personal } = await makeInviteeWithPersonalWorkspace("join@test.dev");
    holder.authUser = { id: user._id.toString(), teamId: personal._id.toString() };

    const res = await acceptInvite(req("http://x/api/team/accept-invite", { token: raw }));
    expect(res.status).toBe(410);
    expect((await res.json()).code).toBe("INVITE_EXPIRED");
  });
});

describe("invite — email failure surfaces", () => {
  it("returns emailSent:false with a warning when the email throws", async () => {
    const raw = "3".repeat(64);
    const { team, owner } = await makeInvitingTeam(raw, "pending@test.dev");
    // Free the seat: revoke the seeded pending invite in the DB.
    await TeamModel.updateOne(
      { _id: team._id },
      { $pull: { members: { status: "pending" } } }
    );
    holder.authUser = { id: owner._id.toString(), teamId: team._id.toString(), email: owner.email };
    holder.sendTeamInviteEmail.mockRejectedValueOnce(new Error("resend down"));

    const res = await invite(req("http://x/api/team/invite", { email: "new@test.dev", role: "member" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.emailSent).toBe(false);
    expect(body.warning).toMatch(/email could not be sent/);

    // The pending invite still exists so Resend can be used.
    const after = await TeamModel.findById(team._id).lean();
    expect(
      after?.members.some(
        (m: { inviteEmail?: string; status?: string }) =>
          m.inviteEmail === "new@test.dev" && m.status === "pending"
      )
    ).toBe(true);
  });

  it("returns emailSent:true when the email is accepted", async () => {
    const raw = "4".repeat(64);
    const { team, owner } = await makeInvitingTeam(raw, "pending@test.dev");
    await TeamModel.updateOne({ _id: team._id }, { $pull: { members: { status: "pending" } } });
    holder.authUser = { id: owner._id.toString(), teamId: team._id.toString(), email: owner.email };

    const res = await invite(req("http://x/api/team/invite", { email: "new@test.dev", role: "member" }));
    expect(res.status).toBe(200);
    expect((await res.json()).emailSent).toBe(true);
  });
});
