import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/api-helpers";
import { sendSlackNotification } from "@/lib/notify";
import { checkEntitlement } from "@/lib/entitlements";

export async function POST(req: Request) {
  const result = await requireAuth(req);
  if (result instanceof Response) return result;
  const { session } = result;

  // Slack alerts are a Growth/Pro feature — the test send is gated too.
  const ent = await checkEntitlement(session.teamId, "alerts.slack");
  if ("response" in ent) return ent.response;

  const { webhookUrl } = await req.json();
  if (!webhookUrl) return NextResponse.json({ error: "webhookUrl required" }, { status: 400 });

  try {
    await sendSlackNotification(
      webhookUrl,
      "GetProfitCalc connected ✅",
      "Slack notifications are working. You'll receive profit alerts here.",
      "success",
      "/dashboard"
    );
    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ error: "Failed to send test message" }, { status: 500 });
  }
}
