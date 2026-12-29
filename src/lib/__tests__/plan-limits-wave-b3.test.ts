/**
 * Wave B3 feature gates: team invite/accept seat counting, AI insights
 * frequency (Growth weekly cache vs Pro real-time), PDF reports gate
 * (scheduled create + cron CSV fallback + on-demand route), Slack
 * alerts gate (settings, test send, dispatch), outbound webhook
 * delivery gate + ungated DELETE.
 *
 * DB-backed (mongodb-memory-server) with auth/email/AI-provider mocks.
 */
import "./setup-env";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { createHash } from "crypto";
import { setupTestDb, teardownTestDb, clearDb } from "./setup-db";

// ── Mocks ────────────────────────────────────────────────────────────────────
const holder = vi.hoisted(() => ({
  session: null as null | { userId: string; teamId: string; plan: string; role: string; teamRole: string; email: string; displayCurrency: null },
  authUser: null as null | { id: string; teamId: string },
  aiGenerate: vi.fn(async () => ({ text: "{}", model: "m", provider: "groq", tokensUsed: 1 })),
  sendTeamInviteEmail: vi.fn(async () => ({})),
  sendScheduledReportEmail: vi.fn(async () => ({})),
  sendGoalAlertEmail: vi.fn(async () => ({})),
}));

vi.mock("@/lib/api-helpers", () => ({
  requireAuth: async () =>
    holder.session ? { session: holder.session } : new Response("unauth", { status: 401 }),
  checkSubscription: async () => null,
}));
vi.mock("@/lib/auth", () => ({
  auth: async () => (holder.authUser ? { user: holder.authUser } : null),
}));
vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: async () => null,
  rateLimit: async () => ({ ok: true, remaining: 19, resetAt: Date.now() + 3600_000, limit: 20 }),
}));
vi.mock("@/lib/email", () => ({
  sendTeamInviteEmail: holder.sendTeamInviteEmail,
  sendScheduledReportEmail: holder.sendScheduledReportEmail,
  sendGoalAlertEmail: holder.sendGoalAlertEmail,
  sendDunningEmail: vi.fn(async () => ({})),
  sendProfitReportEmail: vi.fn(async () => ({})),
}));
vi.mock("@/lib/ai-providers", () => ({
  resolveAiProviders: () => [{ name: "groq" }],
  generateAiCompletion: holder.aiGenerate,
  parseInsights: () => [{ type: "info", title: "T", body: "B" }],
}));

import TeamModel from "@/models/Team";
import SubscriptionModel from "@/models/Subscription";
import UserModel from "@/models/User";
import InsightModel from "@/models/Insight";
import ScheduledReportModel from "@/models/ScheduledReport";
import { WebhookSubscriptionModel } from "@/models/WebhookSubscription";
import NotificationModel from "@/models/Notification";
import { encrypt } from "@/lib/encryption";
import { emitOutboundWebhook } from "@/lib/outbound-webhooks";
import { dispatchNotification } from "@/lib/notify";
import { sendAlert } from "@/lib/alert-channels";
import { POST as acceptInvite } from "@/app/api/team/accept-invite/route";
import { POST as invite } from "@/app/api/team/invite/route";
import { POST as aiInsights } from "@/app/api/ai-insights/route";
import { POST as createScheduled } from "@/app/api/scheduled-reports/route";
import { GET as cronScheduled } from "@/app/api/cron/scheduled-reports/route";
import { GET as pdfReport } from "@/app/api/reports/pdf/route";
import { PATCH as patchNotifPrefs } from "@/app/api/settings/notifications/route";
import { POST as slackTest } from "@/app/api/notifications/slack-test/route";
import { DELETE as deleteWebhook } from "@/app/api/webhooks/[id]/route";
import ProfitGoalModel from "@/models/ProfitGoal";
import { jobGoalAlerts } from "@/lib/jobs";

beforeAll(async () => { await setupTestDb(); }, 60000);
afterAll(async () => { await teardownTestDb(); });
beforeEach(async () => {
  await clearDb();
  holder.session = null;
  holder.authUser = null;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

let seq = 0;
async function makeTeam(plan: "free" | "growth" | "pro" = "free", extraMembers: object[] = []) {
  seq++;
  const ownerId = new mongoose.Types.ObjectId();
  const team = await TeamModel.create({
    name: "T",
    slug: `t-${Date.now()}-${seq}`,
    ownerId,
    members: [
      { userId: ownerId, role: "owner", status: "active", invitedAt: new Date() },
      ...extraMembers,
    ],
    plan: "free",
    trialEndsAt: new Date(Date.now() - 86400000),
  });
  if (plan !== "free") {
    await SubscriptionModel.create({
      teamId: team._id, gateway: "paddle", externalId: `sub_${seq}`,
      customerId: "cus", plan, interval: "monthly", status: "active",
      currentPeriodStart: new Date(Date.now() - 86400000),
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
      priceId: "pri",
    });
  }
  holder.session = {
    userId: ownerId.toString(), teamId: team._id.toString(), plan,
    role: "user", teamRole: "owner", email: "owner@test.dev", displayCurrency: null,
  };
  return { team, ownerId };
}

function req(url: string, body?: unknown, method = "POST") {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function pendingMember(email: string, rawToken: string, expiresInMs = 72 * 3600_000) {
  return {
    userId: new mongoose.Types.ObjectId(),
    role: "member", status: "pending", invitedAt: new Date(),
    inviteEmail: email,
    inviteTokenHash: createHash("sha256").update(rawToken).digest("hex"),
    inviteExpires: new Date(Date.now() + expiresInMs),
  };
}

// ── Team seats ───────────────────────────────────────────────────────────────
describe("team invite/accept seat counting", () => {
  it("accept at exactly the limit succeeds (pending invite not double-counted)", async () => {
    const raw = "a".repeat(64);
    // Growth = 2 seats: owner + this pending invite = exactly full.
    const { team } = await makeTeam("growth", [pendingMember("join@test.dev", raw)]);
    const invitee = await UserModel.create({ name: "J", email: "join@test.dev" });
    holder.authUser = { id: invitee._id.toString(), teamId: "" };
    const res = await acceptInvite(req("http://x/api/team/accept-invite", { token: raw }));
    expect(res.status).toBe(200);
    const after = await TeamModel.findById(team._id).lean();
    expect(after?.members.filter((m: { status?: string }) => m.status === "active")).toHaveLength(2);
  });

  it("accept after downgrade is blocked with a clear 402", async () => {
    const raw = "b".repeat(64);
    // Invite issued on Growth, team now Free (1 seat): owner+pending=2 > 1.
    await makeTeam("free", [pendingMember("join2@test.dev", raw)]);
    const invitee = await UserModel.create({ name: "J", email: "join2@test.dev" });
    holder.authUser = { id: invitee._id.toString(), teamId: "" };
    const res = await acceptInvite(req("http://x/api/team/accept-invite", { token: raw }));
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe("PLAN_LIMIT");
    expect(body.error).toMatch(/can no longer be accepted/);
  });

  it("resend of a valid pending invite at the limit does not double-count", async () => {
    await makeTeam("growth", [pendingMember("pend@test.dev", "c".repeat(64))]);
    const res = await invite(req("http://x/api/team/invite", { email: "pend@test.dev", role: "member", resend: true }));
    expect(res.status).toBe(200);
  });

  it("fresh invite at the limit is blocked", async () => {
    await makeTeam("growth", [pendingMember("pend@test.dev", "c".repeat(64))]);
    const res = await invite(req("http://x/api/team/invite", { email: "other@test.dev", role: "member" }));
    expect(res.status).toBe(402);
  });

  it("resend of an EXPIRED invite takes a seat back and is blocked at the limit", async () => {
    // Owner + 1 active = 2/2 on Growth; expired pending is not counted,
    // so resending it would make 3 — must be blocked.
    await makeTeam("growth", [
      { userId: new mongoose.Types.ObjectId(), role: "member", status: "active", invitedAt: new Date() },
      pendingMember("old@test.dev", "d".repeat(64), -3600_000),
    ]);
    const res = await invite(req("http://x/api/team/invite", { email: "old@test.dev", role: "member", resend: true }));
    expect(res.status).toBe(402);
  });
});

// ── AI insights frequency ────────────────────────────────────────────────────
describe("AI insights frequency", () => {
  it("Growth: one generation per ISO week, then cache", async () => {
    const { team } = await makeTeam("growth");
    holder.authUser = { id: holder.session!.userId, teamId: team._id.toString() };
    const r1 = await aiInsights(req("http://x/api/ai-insights", {}));
    expect((await r1.json()).cached).toBe(false);
    const r2 = await aiInsights(req("http://x/api/ai-insights", {}));
    const b2 = await r2.json();
    expect(b2.cached).toBe(true);
    expect(b2.frequency).toBe("weekly");
    expect(holder.aiGenerate).toHaveBeenCalledTimes(1);
    const docs = await InsightModel.find({ teamId: team._id }).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0].kind).toBe("weekly");
    expect(docs[0].period).toMatch(/^\d{4}-W\d{2}$/);
  });

  it("Pro: real-time — fresh generation per request, nothing cached", async () => {
    const { team } = await makeTeam("pro");
    holder.authUser = { id: holder.session!.userId, teamId: team._id.toString() };
    const r1 = await aiInsights(req("http://x/api/ai-insights", {}));
    expect((await r1.json()).frequency).toBe("realtime");
    await aiInsights(req("http://x/api/ai-insights", {}));
    expect(holder.aiGenerate).toHaveBeenCalledTimes(2);
    expect(await InsightModel.countDocuments({ teamId: team._id })).toBe(0);
  });

  it("Free: upgrade nudge with Growth-weekly / Pro-real-time copy, no generation", async () => {
    const { team } = await makeTeam("free");
    holder.authUser = { id: holder.session!.userId, teamId: team._id.toString() };
    const res = await aiInsights(req("http://x/api/ai-insights", {}));
    const body = await res.json();
    expect(body.planLimited).toBe(true);
    expect(body.insights[0].body).toContain("Growth (weekly) and Pro (real-time)");
    expect(holder.aiGenerate).not.toHaveBeenCalled();
  });
});

// ── PDF reports ──────────────────────────────────────────────────────────────
describe("PDF reports gate", () => {
  it("scheduled-report create: pdf blocked on Free, csv allowed, pdf allowed on Growth", async () => {
    await makeTeam("free");
    const base = { name: "R", report: "profit", frequency: "weekly", channel: "email", recipient: "a@test.dev" };
    expect((await createScheduled(req("http://x/api/scheduled-reports", { ...base, format: "pdf" }))).status).toBe(402);
    expect((await createScheduled(req("http://x/api/scheduled-reports", { ...base, format: "csv" }))).status).toBe(201);
    await makeTeam("growth");
    expect((await createScheduled(req("http://x/api/scheduled-reports", { ...base, format: "pdf" }))).status).toBe(201);
  });

  it("on-demand PDF: 402 on Free, real PDF bytes on Growth", async () => {
    await makeTeam("free");
    expect((await pdfReport(req("http://x/api/reports/pdf", undefined, "GET"))).status).toBe(402);
    await makeTeam("growth");
    const res = await pdfReport(req("http://x/api/reports/pdf?days=7", undefined, "GET"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.subarray(0, 4).toString()).toBe("%PDF");
  });

  it("cron delivery: downgraded team's PDF report falls back to CSV", async () => {
    process.env.CRON_SECRET = "test-secret";
    const { team } = await makeTeam("free");
    await ScheduledReportModel.create({
      teamId: team._id, name: "Weekly", report: "profit", format: "pdf",
      frequency: "weekly", channel: "email", recipient: "a@test.dev", isActive: true,
    });
    // Weekly reports are due on Mondays — fake Date only (timers stay
    // real so the Mongo driver is unaffected). 2027-01-04 is a Monday,
    // safely after the team's expired trial.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-04T09:00:00Z"));
    try {
      const res = await cronScheduled(new Request("http://x/api/cron/scheduled-reports", {
        headers: { authorization: "Bearer test-secret" },
      }));
      expect(res.status).toBe(200);
      expect(holder.sendScheduledReportEmail).toHaveBeenCalledWith(
        "a@test.dev", expect.any(String), expect.anything(), "csv"
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Slack gate ───────────────────────────────────────────────────────────────
describe("Slack alerts gate", () => {
  it("settings: enabling Slack blocked on Free, email prefs still save; Growth can enable", async () => {
    const { team } = await makeTeam("free");
    const blocked = await patchNotifPrefs(req("http://x/api/settings/notifications",
      { slack_goal_behind: true }, "PATCH"));
    expect(blocked.status).toBe(402);
    const emailOnly = await patchNotifPrefs(req("http://x/api/settings/notifications",
      { email_goal_behind: false }, "PATCH"));
    expect(emailOnly.status).toBe(200);
    // Preference actually persisted (native-collection write).
    const raw = await TeamModel.collection.findOne({ _id: team._id });
    expect((raw as { notifPrefs?: { email_goal_behind?: boolean } })?.notifPrefs?.email_goal_behind).toBe(false);

    await makeTeam("growth");
    const ok = await patchNotifPrefs(req("http://x/api/settings/notifications",
      { slack_goal_behind: true, slackWebhookUrl: "https://hooks.slack.com/services/T/B/x" }, "PATCH"));
    expect(ok.status).toBe(200);
  });

  it("slack-test: 402 on Free without sending", async () => {
    await makeTeam("free");
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    const res = await slackTest(req("http://x/api/notifications/slack-test",
      { webhookUrl: "https://hooks.slack.com/services/T/B/x" }));
    expect(res.status).toBe(402);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("dispatch: Slack skipped at send time on Free, in-app still created", async () => {
    const { team } = await makeTeam("free");
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    await dispatchNotification({
      teamId: team._id.toString(), type: "goal_behind", title: "t", body: "b",
      channels: ["in_app", "slack"], slackWebhookUrl: "https://hooks.slack.com/services/T/B/x",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    const notes = await NotificationModel.find({ teamId: team._id }).lean();
    expect(notes).toHaveLength(1);
    expect(notes[0].sentVia).not.toContain("slack");
  });

  it("alert-channels: Slack refused without teamId and on Free plan", async () => {
    const { team } = await makeTeam("free");
    const noTeam = await sendAlert(
      { type: "slack", webhookUrl: "https://hooks.slack.com/services/T/B/x" }, "t", "b");
    expect(noTeam.ok).toBe(false);
    const free = await sendAlert(
      { type: "slack", teamId: team._id.toString(), webhookUrl: "https://hooks.slack.com/services/T/B/x" }, "t", "b");
    expect(free.ok).toBe(false);
    expect(free.error).toMatch(/not available on this plan/);
  });
});

// ── Outbound webhooks ────────────────────────────────────────────────────────
describe("outbound webhook gate", () => {
  async function makeSub(teamId: mongoose.Types.ObjectId) {
    return WebhookSubscriptionModel.create({
      teamId, url: "https://example.com/hook", secret: encrypt("s3cret"),
      events: ["anomaly.detected"], active: true,
    });
  }

  it("delivery skipped when apiAccess is off (downgraded), sent on Pro", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    const free = await makeTeam("free");
    await makeSub(free.team._id);
    await emitOutboundWebhook(free.team._id.toString(), "anomaly.detected", { x: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();

    const pro = await makeTeam("pro");
    await makeSub(pro.team._id);
    await emitOutboundWebhook(pro.team._id.toString(), "anomaly.detected", { x: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("DELETE is ungated: downgraded team can remove its subscription", async () => {
    const { team } = await makeTeam("free");
    const sub = await makeSub(team._id);
    const res = await deleteWebhook(
      req(`http://x/api/webhooks/${sub._id}`, undefined, "DELETE"),
      { params: Promise.resolve({ id: sub._id.toString() }) }
    );
    expect(res.status).toBe(200);
    expect(await WebhookSubscriptionModel.countDocuments({ _id: sub._id })).toBe(0);
  });
});

// ── Goal-behind alert prefs (jobs) ───────────────────────────────────────────
describe("goal alert notification prefs", () => {
  async function setupGoal(plan: "free" | "growth", prefs: Record<string, unknown>) {
    const { team, ownerId } = await makeTeam(plan);
    await UserModel.create({ _id: ownerId, name: "O", email: `owner-${seq}@test.dev` });
    await TeamModel.collection.updateOne({ _id: team._id }, { $set: { notifPrefs: prefs } });
    const now = new Date();
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const goal = await ProfitGoalModel.create({
      teamId: team._id, month, targetProfit: 1000,
      alerts: { enabled: true, profitBelowPercent: 70 },
    });
    return { team, goal };
  }

  it("email off + Slack on (Growth): Slack dispatched, no email, cooldown stamped", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    const { team, goal } = await setupGoal("growth", {
      email_goal_behind: false,
      slack_goal_behind: true,
      slackWebhookUrlEncrypted: encrypt("https://hooks.slack.com/services/T/B/x"),
    });
    await jobGoalAlerts();
    expect(holder.sendGoalAlertEmail).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await NotificationModel.countDocuments({ teamId: team._id, type: "goal_behind" })).toBe(1);
    const after = await ProfitGoalModel.findById(goal._id).lean();
    expect(after?.lastAlertSentAt).toBeTruthy();
  });

  it("email off + Slack off: nothing sent, cooldown NOT stamped", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    const { goal } = await setupGoal("growth", { email_goal_behind: false, slack_goal_behind: false });
    await jobGoalAlerts();
    expect(holder.sendGoalAlertEmail).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    const after = await ProfitGoalModel.findById(goal._id).lean();
    expect(after?.lastAlertSentAt).toBeFalsy();
  });
});
