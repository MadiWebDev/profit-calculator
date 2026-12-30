import { NextResponse } from "next/server";
import { withRateLimit, rateLimit } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/api-helpers";
import { connectDB } from "@/lib/db";
import OrderModel from "@/models/Order";
import AdSpendDailyModel from "@/models/AdSpendDaily";
import InsightModel from "@/models/Insight";
import { normalizeReportOrders } from "@/lib/reporting";
import { extendedOtherCosts } from "@/lib/profit-extended";
import { detectAnomalies, forecastSeries, type DailyPoint } from "@/lib/analytics";
import { logger } from "@/lib/logger";
import { fail } from "@/lib/validation";
import { resolveAiProviders, generateAiCompletion, parseInsights } from "@/lib/ai-providers";

/**
 * AI Profit Insights frequency by plan (limits.aiInsightsFrequency):
 *   - "weekly"   (Growth, and trials on Growth limits): one generation
 *     per ISO week; later requests that week serve the cached insight
 *     (Insight kind "weekly", period "YYYY-Www").
 *   - "realtime" (Pro): fresh generation on every request — no cache
 *     read or write. A per-team guard of 20 generations/hour (the
 *     shared rate-limit util) bounds LLM spend from a runaway client;
 *     the route-level per-IP "strict" limit still applies on top.
 *   - "none"     (Free/Starter): upgrade nudge, no generation.
 */
function isoWeekPeriod(date: Date = new Date()): string {
  // ISO-8601 week: weeks start Monday; week 1 contains the year's
  // first Thursday. Computed in UTC so the cache key is stable.
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7; // Mon=1 … Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - day); // shift to this week's Thursday
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 864e5 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export async function POST(req: Request) {
  const rl = await withRateLimit(req, "strict", "ai-insights");
  if (rl) return rl;

  // Through requireAuth like every other route: active membership is
  // verified fresh (removed members lose access immediately), 2FA and
  // the archived-account gate are enforced, and the effective plan
  // comes from the DB instead of a stale JWT claim.
  const authed = await requireAuth(req, { rateLimitKey: "ai-insights-auth" });
  if (authed instanceof NextResponse) return authed;
  const user = { teamId: authed.session.teamId, plan: authed.session.plan };

  // Plan gate: AI insights are a boolean feature (Growth/Pro, and
  // trials on Growth limits); the plan's aiInsightsFrequency decides
  // weekly-cached vs real-time generation below.
  const { checkEntitlement } = await import("@/lib/entitlements");
  const ent = await checkEntitlement(user.teamId, "ai.insights");
  if ("response" in ent) {
    // Return the upgrade nudge instead of a hard 402 so the UI degrades gracefully
    return NextResponse.json({
      insights: [
        {
          type: "info",
          title: "Upgrade for AI Insights",
          body: "AI Profit Insights are available on Growth (weekly) and Pro (real-time). Upgrade to get proactive insights about your margins, ad spend efficiency, and product performance.",
        },
      ],
      planLimited: true,
    });
  }
  const frequency = ent.effective.limits.aiInsightsFrequency;
  if (frequency === "realtime") {
    // Real-time = fresh generation per request, bounded by a sane
    // per-team hourly guard so a looping client cannot burn LLM spend.
    const guard = await Promise.resolve(
      rateLimit(`ai-insights-realtime:${user.teamId}`, { max: 20, windowMs: 60 * 60 * 1000 })
    );
    if (!guard.ok) {
      return NextResponse.json(
        { error: "Too many AI insight generations this hour — try again later", code: "RATE_LIMITED" },
        { status: 429, headers: { "Retry-After": String(Math.max(1, Math.ceil((guard.resetAt - Date.now()) / 1000))) } }
      );
    }
  }

  try {
    await connectDB();

    const mongoose = (await import("mongoose")).default;
    const teamOid = mongoose.Types.ObjectId.createFromHexString(user.teamId);
    // Weekly plans cache per ISO week; real-time plans never read or
    // write the cache (fresh generation per request, hourly-guarded).
    const weekPeriod = isoWeekPeriod();
    if (frequency === "weekly") {
      const cached = await InsightModel.findOne({
        teamId: teamOid,
        period: weekPeriod,
        kind: "weekly",
      }).lean();
      if (cached && cached.items.length > 0) {
        return NextResponse.json({ insights: cached.items, cached: true, frequency, period: weekPeriod });
      }
    }

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const sixtyDaysAgo  = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);

    // Fetch last 30 days + prior 30 days for comparison
    const [recentOrders, priorOrders, recentAds] = await Promise.all([
      OrderModel.find({ teamId: teamOid, orderDate: { $gte: thirtyDaysAgo }, status: { $ne: "cancelled" } }).lean(),
      OrderModel.find({ teamId: teamOid, orderDate: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo }, status: { $ne: "cancelled" } }).lean(),
      AdSpendDailyModel.aggregate([
        { $match: { teamId: teamOid, date: { $gte: thirtyDaysAgo } } },
        { $group: { _id: "$platform", spend: { $sum: "$spend" }, revenue: { $sum: "$revenueAttributed" }, conversions: { $sum: "$conversions" } } },
      ]),
    ]);

    const toCosts = (orders: typeof recentOrders) => orders.map((o) => ({
      currency: o.currency,
      grossRevenue: o.grossRevenue, discounts: o.discounts, shippingRevenue: o.shippingRevenue,
      shippingCost: o.shippingCost, totalCogs: o.totalCogs, transactionFees: o.transactionFees,
      taxes: o.taxes, refundAmount: o.refundAmount, chargebackAmount: o.chargebackAmount,
      adSpendAllocated: o.adSpendAllocated,
      // Shared breakdown: extended costs fold into otherCosts (parity
      // with Overview/Profit — omitting them overstated profit here).
      otherCosts: extendedOtherCosts(o),
    }));

    // Normalize to the team's base currency before aggregating — never sum
    // mixed currencies 1:1.
    const [recentReport, priorReport] = await Promise.all([
      normalizeReportOrders(toCosts(recentOrders), user.teamId),
      normalizeReportOrders(toCosts(priorOrders), user.teamId),
    ]);
    const recent = recentReport.summary;
    const prior  = priorReport.summary;
    // All normalized totals are expressed in the team's base currency —
    // label prompt amounts with it, never a hardcoded "$" (a PKR team's
    // revenue is not dollars).
    const base = recentReport.baseCurrency;

    // AI v2 context: statistical anomalies + 30-day revenue forecast.
    // dailyNet uses the normalized per-order costs so the series is in one
    // currency too.
    const dailyNet = new Map<string, number>();
    recentOrders.forEach((o, i) => {
      const c = recentReport.normalized[i];
      if (!c) return;
      const k = new Date(o.orderDate).toISOString().slice(0, 10);
      dailyNet.set(k, (dailyNet.get(k) ?? 0) + c.grossRevenue - c.refundAmount - c.chargebackAmount);
    });
    const netSeries: DailyPoint[] = [...dailyNet.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([date, value]) => ({ date, value: Math.round(value * 100) / 100 }));
    const anomalies = detectAnomalies(netSeries).slice(-5);
    const forecast = forecastSeries(netSeries, 30);
    const forecastTotal = forecast.reduce((a, p) => a + p.forecast, 0);

    const anomalyLines = anomalies.length > 0
      ? anomalies.map((a) => `- ${a.date}: ${a.direction} to ${base} ${a.value.toFixed(2)} (expected ${base} ${a.expected.toFixed(2)}, z=${a.zScore}, ${a.severity})`).join("\n")
      : "- No anomalies in the last 30 days";

    const prompt = `
You are an ecommerce profit analyst. Analyse this merchant's last 30 days vs prior 30 days and return exactly 3 JSON insights.

All amounts below are in ${base} unless noted otherwise.

LAST 30 DAYS:
- Revenue: ${base} ${recent.totalRevenue.toFixed(2)}
- Net Profit: ${base} ${recent.netProfit.toFixed(2)}
- Net Margin: ${recent.netMargin.toFixed(1)}%
- Gross Margin: ${recent.grossMargin.toFixed(1)}%
- Total COGS: ${base} ${recent.totalCogs.toFixed(2)}
- Ad Spend: ${base} ${recent.totalAdSpend.toFixed(2)}
- Refunds: ${base} ${recent.totalRefunds.toFixed(2)}
- Orders: ${recent.orderCount}
- Avg Order Value: ${base} ${recent.avgOrderValue.toFixed(2)}

PRIOR 30 DAYS:
- Revenue: ${base} ${prior.totalRevenue.toFixed(2)}
- Net Profit: ${base} ${prior.netProfit.toFixed(2)}
- Net Margin: ${prior.netMargin.toFixed(1)}%
- Ad Spend: ${base} ${prior.totalAdSpend.toFixed(2)}

AD PLATFORM BREAKDOWN (last 30d; amounts in each account's stored currency, not converted to ${base}):
${recentAds.map((a: { _id: string; spend: number; revenue: number; conversions: number }) =>
  `- ${a._id}: spend ${a.spend.toFixed(2)}, revenue ${a.revenue.toFixed(2)}, ROAS ${a.spend > 0 ? (a.revenue / a.spend).toFixed(2) : 0}x, ${a.conversions} conversions`
).join("\n") || "- No ad data available"}

DETECTED ANOMALIES (z-score, trailing 28d baseline):
${anomalyLines}

REVENUE FORECAST (next 30d, damped trend): ${base} ${forecastTotal.toFixed(2)} total

Return ONLY this JSON (no markdown, no explanation):
{
  "insights": [
    { "type": "positive|warning|info", "title": "Short title (5 words max)", "body": "2-3 sentence insight with specific numbers from the data above. Be direct and actionable. Reference anomalies or the forecast when relevant." },
    { ... },
    { ... }
  ]
}
    `.trim();

    // OpenRouter first (or AI_PROVIDER's pick), Groq as fallback — no
    // OpenAI key or SDK anywhere in this path.
    const providers = resolveAiProviders();
    if (!providers) {
      return fail("AI insights are not configured", 503, "AI_NOT_CONFIGURED");
    }

    const completion = await generateAiCompletion(prompt, providers, { maxTokens: 600, temperature: 0.3 });
    const items = parseInsights(completion.text);

    // Weekly plans cache this ISO week's insights (upsert — the unique
    // index prevents duplicates when two requests race). Real-time
    // plans store nothing: every request generates fresh.
    if (items.length > 0 && frequency === "weekly") {
      await InsightModel.findOneAndUpdate(
        { teamId: teamOid, period: weekPeriod, kind: "weekly" },
        {
          $set: {
            items: items.map((i: { type: string; title: string; body: string }) => ({
              type: ["positive", "warning", "info"].includes(i.type) ? i.type : "info",
              title: String(i.title ?? "").slice(0, 120),
              body: String(i.body ?? "").slice(0, 2000),
            })),
            modelName: completion.model,
            provider: completion.provider,
            tokensUsed: completion.tokensUsed,
            inputs: {
              revenue30d: Math.round(recent.totalRevenue * 100) / 100,
              netProfit30d: Math.round(recent.netProfit * 100) / 100,
              anomalies: anomalies.length,
              forecast30d: Math.round(forecastTotal * 100) / 100,
            },
          },
        },
        { upsert: true }
      );
    }

    return NextResponse.json({ insights: items, cached: false, frequency, ...(frequency === "weekly" ? { period: weekPeriod } : {}) });
  } catch (err) {
    logger.error("ai-insights: generation failed", err instanceof Error ? err : new Error("unknown"));
    // Return fallback insights rather than a 500
    return NextResponse.json({
      insights: [
        { type: "info", title: "Insights unavailable", body: "We couldn't generate AI insights right now. Make sure an AI provider key (OPENROUTER_API_KEY or GROQ_API_KEY) is configured and you have order data synced." },
      ],
    });
  }
}
