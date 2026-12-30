/**
 * GET  /api/settings/notifications — load team notification preferences
 * PATCH /api/settings/notifications — save team notification preferences
 *
 * Preferences live on Team.notifPrefs. notifPrefs is not declared in
 * the Team schema, so writes go through the native collection
 * (Mongoose strict mode would strip the unknown paths from a $set).
 * Slack webhook URL is stored AES-encrypted using the same encryption key.
 *
 * Plan gate: alerts.slack (Growth/Pro; trials on Growth limits pass)
 * is checked when Slack is newly enabled or a new webhook is set.
 * Re-saving unchanged Slack values, disabling Slack, clearing the
 * webhook, and email-only preference changes stay ungated so a
 * downgraded team can still manage/clean up its settings.
 */
import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/api-helpers";
import { connectDB } from "@/lib/db";
import TeamModel from "@/models/Team";
import { logAudit } from "@/lib/audit";
import { encrypt, decrypt } from "@/lib/encryption";
import mongoose from "mongoose";
import { checkEntitlement } from "@/lib/entitlements";
import { z } from "zod";

const PrefsSchema = z.object({
  email_goal_behind:  z.boolean().optional(),
  email_margin_drop:  z.boolean().optional(),
  email_sync_error:   z.boolean().optional(),
  slack_goal_behind:  z.boolean().optional(),
  slack_margin_drop:  z.boolean().optional(),
  slackWebhookUrl:    z.string().url("Invalid Slack webhook URL").optional().or(z.literal("")),
});

export async function GET(req: Request) {
  const result = await requireAuth(req);
  if (result instanceof Response) return result;
  const { session } = result;

  await connectDB();
  const team = await TeamModel.findById(session.teamId).select("notifPrefs").lean();
  if (!team) return NextResponse.json({ error: "Team not found" }, { status: 404 });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = (team as any).notifPrefs ?? {};

  // Decrypt webhook URL for display (show only if present)
  let slackWebhookUrl = "";
  if (raw.slackWebhookUrlEncrypted) {
    try { slackWebhookUrl = decrypt(raw.slackWebhookUrlEncrypted); } catch { /* ignore */ }
  }

  return NextResponse.json({
    email_goal_behind: raw.email_goal_behind ?? true,
    email_margin_drop: raw.email_margin_drop ?? true,
    email_sync_error:  raw.email_sync_error  ?? true,
    slack_goal_behind: raw.slack_goal_behind ?? false,
    slack_margin_drop: raw.slack_margin_drop ?? false,
    slackWebhookUrl,
  });
}

export async function PATCH(req: Request) {
  // Team-wide preferences (incl. the Slack webhook) — viewers are read-only.
  const result = await requireAuth(req, { permission: "write:data" });
  if (result instanceof Response) return result;
  const { session } = result;

  let body: unknown;
  try { body = await req.json(); }
  catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }

  const parsed = PrefsSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 422 });
  }

  const { slackWebhookUrl, ...boolPrefs } = parsed.data;

  await connectDB();
  const current = await TeamModel.findById(session.teamId).select("notifPrefs").lean();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawCurrent = (current as any)?.notifPrefs ?? {};
  let currentWebhook = "";
  if (rawCurrent.slackWebhookUrlEncrypted) {
    try { currentWebhook = decrypt(rawCurrent.slackWebhookUrlEncrypted); } catch { /* ignore */ }
  }
  const enablingSlack =
    (boolPrefs.slack_goal_behind === true && rawCurrent.slack_goal_behind !== true) ||
    (boolPrefs.slack_margin_drop === true && rawCurrent.slack_margin_drop !== true) ||
    (!!slackWebhookUrl && slackWebhookUrl !== currentWebhook);
  if (enablingSlack) {
    const ent = await checkEntitlement(session.teamId, "alerts.slack");
    if ("response" in ent) return ent.response;
  }

  // Build the update — encrypt webhook URL if provided
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const update: Record<string, any> = {};
  for (const [k, v] of Object.entries(boolPrefs)) {
    if (v !== undefined) update[`notifPrefs.${k}`] = v;
  }
  if (slackWebhookUrl !== undefined) {
    update["notifPrefs.slackWebhookUrlEncrypted"] =
      slackWebhookUrl ? encrypt(slackWebhookUrl) : "";
  }

  if (Object.keys(update).length > 0) {
    await TeamModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(session.teamId) },
      { $set: update }
    );
  }

  await logAudit({
    teamId:       new mongoose.Types.ObjectId(session.teamId),
    userId:       new mongoose.Types.ObjectId(session.userId),
    action:       "settings.updated",
    description:  "Updated notification preferences",
    resourceType: "Team",
    resourceId:   session.teamId,
  });

  return NextResponse.json({ success: true });
}
