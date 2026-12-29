/**
 * Scheduled job implementations — pure server logic, no HTTP.
 * Invoked by /api/cron/* routes (via runCronJob) and the admin jobs UI.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import AdAccountModel from "@/models/AdAccount";
import OrderModel from "@/models/Order";
import AdSpendDailyModel from "@/models/AdSpendDaily";
import ProfitGoalModel from "@/models/ProfitGoal";
import TeamModel from "@/models/Team";
import UserModel from "@/models/User";
import { SYNCABLE_PLATFORMS, getStoreSyncer } from "@/lib/sync/dispatch";
import { syncMetaAdSpend } from "@/lib/sync/meta-ads";
import { syncTikTokAdSpend } from "@/lib/sync/tiktok-ads";
import { syncGoogleAdSpend } from "@/lib/sync/google-ads";
import { syncPinterestAdSpend } from "@/lib/sync/pinterest-ads";
import { syncSnapchatAdSpend } from "@/lib/sync/snapchat-ads";
import {
  getEffectivePlan,
  getStoreSyncAllowance,
  getAdSyncAllowance,
  type EffectivePlan,
  type StoreSyncAllowance,
  type AdSyncAllowance,
} from "@/lib/entitlements";
import { dispatchNotification } from "@/lib/notify";
import { safeDecrypt } from "@/lib/encryption";
import { sendGoalAlertEmail, sendDunningEmail, sendProfitReportEmail } from "@/lib/email";
import { calcDashboardMetrics } from "@/lib/profit-extended";
import { logger, toLogError } from "@/lib/logger";
import DailyRollupModel from "@/models/DailyRollup";
import AlertRuleModel from "@/models/AlertRule";
import { runAlertRulesForTeam } from "@/lib/alerts-server";
import { aggregateDayOrders, dayKey } from "@/lib/rollups";
import {
  convertAmount,
  getReportBaseCurrency,
  getReportRates,
} from "@/lib/report-currency";
import SubscriptionModel from "@/models/Subscription";
import ApiKeyModel from "@/models/ApiKey";
import ProductModel from "@/models/Product";
import type { CronJobResult } from "@/lib/cron-runner";

// Registry-syncable platforms that have a sync loader (src/lib/sync/dispatch.ts).
// Connector phases add one loader entry and cron picks the platform up here.
const SYNC_PLATFORMS = SYNCABLE_PLATFORMS;

async function syncOneStore(
  store: {
    _id: mongoose.Types.ObjectId;
    platform: string;
    teamId: mongoose.Types.ObjectId;
    syncStatus?: string;
  },
  planCache: Map<string, Promise<EffectivePlan>>,
  allowanceCache: Map<string, Promise<StoreSyncAllowance>>
): Promise<{ ok: boolean; orders: number; pausedByPlan?: boolean }> {
  const storeId = store._id.toString();
  const teamId = store.teamId.toString();
  try {
    // Downgrade allowance: stores beyond the plan's store limit are
    // paused-by-plan — skipped here and stamped paused_plan so the UI
    // can say why. Data is untouched; upgrading (or disconnecting an
    // earlier store) un-pauses on the next run.
    let allowanceP = allowanceCache.get(teamId);
    if (!allowanceP) {
      allowanceP = getStoreSyncAllowance(teamId);
      allowanceCache.set(teamId, allowanceP);
    }
    const allowance = await allowanceP;
    if (allowance.pausedStoreIds.has(storeId)) {
      if (store.syncStatus !== "paused_plan") {
        await StoreModel.updateOne({ _id: store._id }, { $set: { syncStatus: "paused_plan" } });
      }
      logger.info("cron sync skipped — store paused by plan allowance", { storeId, teamId });
      return { ok: true, orders: 0, pausedByPlan: true };
    }
    if (store.syncStatus === "paused_plan") {
      // Back within the allowance (upgrade / earlier store removed):
      // clear the paused stamp; the syncer sets its own status.
      await StoreModel.updateOne({ _id: store._id }, { $set: { syncStatus: "idle" } });
    }

    const syncer = await getStoreSyncer(store.platform);
    if (!syncer) {
      // No loader for this platform yet — not an error, never fake-sync.
      logger.info("cron sync skipped — no sync loader for platform", { storeId, platform: store.platform });
      return { ok: true, orders: 0 };
    }
    // Pass the plan's monthly order cap; sync modules self-cap new
    // imports at it (updates to existing orders still flow).
    let planP = planCache.get(teamId);
    if (!planP) {
      planP = getEffectivePlan(teamId);
      planCache.set(teamId, planP);
    }
    const effective = await planP;
    const r = await syncer(storeId, teamId, { orderCap: effective.limits.ordersPerMonth });
    return { ok: true, orders: r.synced ?? 0 };
  } catch (err) {
    logger.error("cron store sync failed", toLogError(err), { storeId, teamId });
    return { ok: false, orders: 0 };
  }
}

/**
 * Sync orders for every active, connected store.
 * Per-store failures are isolated — one bad store never aborts the job.
 */
export async function jobSyncStores(): Promise<CronJobResult> {
  await connectDB();
  const stores = await StoreModel.find({
    isActive: true,
    platform: { $in: SYNC_PLATFORMS },
    syncStatus: { $ne: "disconnected" },
  })
    .select("_id platform teamId syncStatus")
    .lean();

  let succeeded = 0;
  let failed = 0;
  let orders = 0;
  let pausedByPlan = 0;
  const errors: string[] = [];
  const planCache = new Map<string, Promise<EffectivePlan>>();
  const allowanceCache = new Map<string, Promise<StoreSyncAllowance>>();

  for (const store of stores) {
    const r = await syncOneStore(store, planCache, allowanceCache);
    if (r.ok) {
      succeeded++;
      orders += r.orders;
      if (r.pausedByPlan) pausedByPlan++;
    } else {
      failed++;
      errors.push(store._id.toString());
    }
  }

  return {
    status: failed > 0 ? "partial" : "succeeded",
    stats: { stores: stores.length, succeeded, failed, orders, pausedByPlan },
    ...(failed > 0 ? { error: `${failed} store(s) failed: ${errors.slice(0, 5).join(", ")}` } : {}),
  };
}

/**
 * Refresh ad spend for every active ad account.
 * Dispatches to the platform sync lib; unknown/future platforms are
 * counted as skipped rather than failing the job.
 */
export async function jobRefreshAdSpend(): Promise<CronJobResult> {
  await connectDB();
  const accounts = await AdAccountModel.find({ isActive: true })
    .select("_id platform teamId")
    .lean();

  const syncers: Record<string, (accountId: string, teamId: string, opts: object) => Promise<unknown>> = {
    meta: syncMetaAdSpend,
    tiktok: syncTikTokAdSpend,
    google: syncGoogleAdSpend,
    pinterest: syncPinterestAdSpend,
    snapchat: syncSnapchatAdSpend,
  };

  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  let pausedByPlan = 0;
  const allowanceCache = new Map<string, Promise<AdSyncAllowance>>();

  for (const acct of accounts) {
    const accountId = acct._id.toString();
    const teamId = acct.teamId.toString();
    const sync = syncers[acct.platform];
    if (!sync) {
      skipped++;
      continue;
    }
    // Downgrade allowance: only the plan's first N ad platforms keep
    // refreshing; paused platforms are skipped and logged.
    let allowanceP = allowanceCache.get(teamId);
    if (!allowanceP) {
      allowanceP = getAdSyncAllowance(teamId);
      allowanceCache.set(teamId, allowanceP);
    }
    const allowance = await allowanceP;
    if (allowance.pausedPlatforms.has(acct.platform)) {
      pausedByPlan++;
      skipped++;
      logger.info("cron ad-spend refresh skipped — platform paused by plan allowance", {
        accountId,
        teamId,
        platform: acct.platform,
      });
      continue;
    }
    try {
      await sync(accountId, teamId, {});
      succeeded++;
    } catch (err) {
      failed++;
      logger.error("cron ad-spend refresh failed", toLogError(err), { accountId, teamId });
    }
  }

  return {
    status: failed > 0 ? "partial" : "succeeded",
    stats: { accounts: accounts.length, succeeded, failed, skipped, pausedByPlan },
  };
}

/**
 * Recompute goal progress for the current month and send goal-behind
 * alerts: email (email_goal_behind pref, default on) and/or Slack +
 * in-app (slack_goal_behind pref + webhook; plan-checked at dispatch).
 * Alerts have a 24h cooldown per goal (lastAlertSentAt), stamped only
 * on an actual dispatch.
 */
export async function jobGoalAlerts(): Promise<CronJobResult> {
  await connectDB();
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const goals = await ProfitGoalModel.find({ month }).lean();
  let updated = 0;
  let alertsSent = 0;
  let failed = 0;

  for (const goal of goals) {
    try {
      const match: Record<string, unknown> = {
        teamId: goal.teamId,
        orderDate: { $gte: monthStart },
        status: { $ne: "cancelled" },
      };
      if (goal.storeId) match.storeId = goal.storeId;

      // Goal progress sums net profit/revenue across orders; convert
      // each order into the goal's base currency first (a Mongo $sum
      // cannot convert, and multi-currency teams were counted 1:1).
      const goalOrders = await OrderModel.find(match)
        .select("currency netProfit netRevenue")
        .lean();
      const goalBase = await getReportBaseCurrency(goal.teamId, goal.storeId);
      const goalRates = await getReportRates(goalBase, goal.teamId);
      let currentProfit = 0;
      let currentRevenue = 0;
      for (const o of goalOrders) {
        currentProfit += convertAmount(o.netProfit ?? 0, o.currency, goalBase, goalRates);
        currentRevenue += convertAmount(o.netRevenue ?? 0, o.currency, goalBase, goalRates);
      }
      // progressPercent must compare like with like: the stored
      // current is in the report base, the target in the goal's own
      // currency — convert current into the goal currency first
      // (no-op when the two are the same currency).
      const goalCurrency = (goal.currency ?? "").toUpperCase().trim() || goalBase;
      const currentProfitInGoal = convertAmount(currentProfit, goalBase, goalCurrency, goalRates);
      const progressPercent = goal.targetProfit > 0
        ? Math.min(100, Math.round((currentProfitInGoal / goal.targetProfit) * 100))
        : 0;

      await ProfitGoalModel.updateOne(
        { _id: goal._id },
        { $set: { currentProfit, currentRevenue, progressPercent } }
      );
      updated++;

      // Alert: below threshold, alerts enabled, 24h cooldown
      const threshold = goal.alerts?.profitBelowPercent ?? 70;
      const cooldownOk = !goal.lastAlertSentAt ||
        Date.now() - new Date(goal.lastAlertSentAt).getTime() > 24 * 3600 * 1000;
      if (
        goal.alerts?.enabled !== false &&
        goal.targetProfit > 0 &&
        progressPercent < threshold &&
        cooldownOk
      ) {
        const team = await TeamModel.findById(goal.teamId).lean();
        const ownerIds = ((team as unknown as {
          members?: Array<{ userId: mongoose.Types.ObjectId; role: string }>;
        } | null)?.members ?? [])
          .filter((m) => m.role === "owner")
          .map((m) => m.userId);
        const owner = ownerIds.length > 0
          ? await UserModel.findOne({ _id: { $in: ownerIds } })
              .select("email name")
              .lean()
          : null;

        const recipient = owner as { email?: string; name?: string } | null;

        // Notification preferences (Team.notifPrefs, set via
        // /api/settings/notifications): email_goal_behind defaults on,
        // slack_goal_behind defaults off. The Slack fan-out is
        // plan-checked again inside dispatchNotification (alerts.slack),
        // so a downgraded team keeps the in-app alert only.
        // margin-drop / sync-error preferences have no sender yet —
        // they are stored but nothing sends on them (not faked here).
        const prefs = ((team as unknown as {
          notifPrefs?: {
            email_goal_behind?: boolean;
            slack_goal_behind?: boolean;
            slackWebhookUrlEncrypted?: string;
          };
        } | null)?.notifPrefs ?? {});
        const emailEnabled = prefs.email_goal_behind ?? true;
        const slackWebhookUrl =
          prefs.slack_goal_behind === true
            ? safeDecrypt(prefs.slackWebhookUrlEncrypted) ?? undefined
            : undefined;

        let alertDispatched = false;

        if (emailEnabled && recipient?.email) {
          try {
            await sendGoalAlertEmail(
              recipient.email,
              recipient.name ?? "there",
              month,
              currentProfit,
              goal.targetProfit,
              progressPercent
            );
            alertDispatched = true;
          } catch (err) {
            logger.error("goal alert email failed", toLogError(err), {
              goalId: goal._id.toString(),
            });
          }
        } else if (!emailEnabled) {
          logger.info("goal alert email suppressed by notification preference", {
            goalId: goal._id.toString(),
          });
        }

        if (slackWebhookUrl) {
          try {
            const fmt = new Intl.NumberFormat("en-US", {
              style: "decimal",
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            });
            await dispatchNotification({
              teamId: goal.teamId.toString(),
              type: "goal_behind",
              title: `Profit goal alert — ${month}`,
              body: `You're at ${progressPercent.toFixed(0)}% of your ${month} profit goal. Current: ${fmt.format(currentProfit)} / Target: ${fmt.format(goal.targetProfit)}.`,
              severity: progressPercent < 50 ? "error" : "warning",
              actionUrl: "/dashboard/goals",
              actionLabel: "View Goals",
              slackWebhookUrl,
              channels: ["in_app", "slack"],
              metadata: { month, currentProfit, targetProfit: goal.targetProfit, progressPercent },
            });
            alertDispatched = true;
          } catch (err) {
            logger.error("goal alert Slack dispatch failed", toLogError(err), {
              goalId: goal._id.toString(),
            });
          }
        }

        // Cooldown is stamped only when an alert actually went out —
        // a preference-suppressed alert must not look delivered.
        if (alertDispatched) {
          alertsSent++;
          await ProfitGoalModel.updateOne(
            { _id: goal._id },
            { $set: { lastAlertSentAt: new Date() } }
          );
        }
      }
    } catch (err) {
      failed++;
      logger.error("cron goal recompute failed", toLogError(err), {
        goalId: goal._id.toString(),
      });
    }
  }

  return {
    status: failed > 0 ? "partial" : "succeeded",
    stats: { goals: goals.length, updated, alertsSent, failed },
  };
}


/**
 * Daily profit report (Phase 3): for every team with orders yesterday,
 * email the team owner yesterday's true-profit metrics. Teams with no
 * orders and teams whose owner has no email are skipped (counted, not
 * failed) so one bad team never blocks the rest. Runs via
 * GET /api/cron/profit-report (CRON_SECRET).
 */
export async function jobProfitReport(): Promise<CronJobResult> {
  await connectDB();
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  const start = new Date(end.getTime() - 864e5);
  const teams = await TeamModel.find({}).select("_id name ownerId").lean();
  let sent = 0;
  let skipped = 0;
  const errors: string[] = [];
  for (const team of teams) {
    try {
      const orders = await OrderModel.find({
        teamId: team._id,
        orderDate: { $gte: start, $lt: end },
      }).lean();
      if (orders.length === 0) { skipped++; continue; }
      const owner = team.ownerId ? await UserModel.findById(team.ownerId).select("email name").lean() : null;
      if (!owner?.email) { skipped++; continue; }
      // Daily profit email sums the same order money; convert each
      // order into the team base currency first.
      const emailBase = await getReportBaseCurrency(team._id);
      const emailRates = await getReportRates(emailBase);
      const metrics = calcDashboardMetrics(
        orders.map((o) => {
          const r = o as unknown as Record<string, unknown>;
          const n = (k: string) => convertAmount(
            typeof r[k] === "number" ? (r[k] as number) : 0,
            typeof r.currency === "string" ? r.currency : undefined,
            emailBase,
            emailRates,
          );
          return {
            grossRevenue: n("grossRevenue"), discounts: n("discounts"), shippingRevenue: n("shippingRevenue"),
            shippingCost: n("shippingCost"), totalCogs: n("totalCogs"), transactionFees: n("transactionFees"),
            taxes: n("taxes"), refundAmount: n("refundAmount"), chargebackAmount: n("chargebackAmount"),
            adSpendAllocated: n("adSpendAllocated"), packagingCost: n("packagingCost"), codFee: n("codFee"),
            subscriptionShare: n("subscriptionShare"), rtoLoss: n("rtoLoss"), expenseAllocation: n("expenseAllocation"),
            otherCosts: n("otherCosts"), status: r.status as string | undefined,
            customerKey: (r.customerId as string | undefined) ?? (r.customerEmail as string | undefined),
            isFirstOrder: r.isFirstOrder === true,
          };
        })
      );
      await sendProfitReportEmail(owner.email, team.name, start.toISOString().slice(0, 10), metrics);
      sent++;
    } catch (e) {
      errors.push(`${team._id}: ${e instanceof Error ? e.message.slice(0, 120) : "failed"}`);
    }
  }
  return {
    status: errors.length === 0 ? "succeeded" : "partial",
    stats: { teams: teams.length, sent, skipped, failed: errors.length },
    ...(errors.length > 0 ? { error: errors.slice(0, 5).join("; ") } : {}),
  };
}

/**
 * Daily profit rollups (Phase 8): for every team with orders in the
 * last 7 days, upsert one rollup row per UTC day. The 7-day window
 * re-computes recent days so late refunds/cancellations correct
 * history; older days are stable and skipped by the window. One bad
 * team never blocks the rest (counted as failed, not thrown).
 * Runs via GET /api/cron/rollup-daily (CRON_SECRET).
 */
export async function jobRollupDaily(): Promise<CronJobResult> {
  await connectDB();
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  // 45-day recompute window (was 7): marketplace fees/refunds land late —
  // Amazon Finances events can arrive weeks after the order — and a 7-day
  // window froze those days' rollups with pre-fee profit. Recomputing 45
  // days of already-aggregated orders per team is cheap (one indexed
  // query + per-day upserts) and keeps late-fee corrections visible.
  const start = new Date(end.getTime() - 45 * 864e5);
  const teamIds = await OrderModel.distinct("teamId", {
    orderDate: { $gte: start, $lt: end },
  });
  let rows = 0;
  let failed = 0;
  for (const teamId of teamIds) {
    try {
      const orders = await OrderModel.find({
        teamId,
        orderDate: { $gte: start, $lt: end },
      })
        .select("currency orderDate grossRevenue netProfit refundAmount totalCogs shippingCost transactionFees status")
        .lean();
      // Rollup rows sum order money per day; convert each order into
      // the team base currency first. Note: the 45-day window re-computes
      // only recent days, so pre-existing rollup rows for multi-currency
      // teams stay 1:1 until they age out of the window's range — only
      // rows from this run forward are converted.
      const rollupBase = await getReportBaseCurrency(teamId);
      const rollupRates = await getReportRates(rollupBase);
      const byDay = new Map<string, typeof orders>();
      for (const o of orders) {
        const key = dayKey(new Date(o.orderDate));
        const list = byDay.get(key) ?? [];
        list.push(o);
        byDay.set(key, list);
      }
      for (const [key, dayOrders] of byDay) {
        const agg = aggregateDayOrders(
          dayOrders.map((o) => ({
            grossRevenue: convertAmount(o.grossRevenue ?? 0, o.currency, rollupBase, rollupRates),
            netProfit: convertAmount(o.netProfit ?? 0, o.currency, rollupBase, rollupRates),
            refundAmount: convertAmount(o.refundAmount ?? 0, o.currency, rollupBase, rollupRates),
            totalCogs: convertAmount(o.totalCogs ?? 0, o.currency, rollupBase, rollupRates),
            shippingCost: convertAmount(o.shippingCost ?? 0, o.currency, rollupBase, rollupRates),
            transactionFees: convertAmount(o.transactionFees ?? 0, o.currency, rollupBase, rollupRates),
            status: o.status,
          }))
        );
        await DailyRollupModel.findOneAndUpdate(
          { teamId, date: new Date(`${key}T00:00:00.000Z`) },
          { teamId, date: new Date(`${key}T00:00:00.000Z`), ...agg },
          { upsert: true, new: true }
        );
        rows++;
      }
    } catch (e) {
      failed++;
      logger.error("rollup daily failed for team", toLogError(e), { teamId: String(teamId) });
    }
  }
  return {
    status: failed > 0 ? "partial" : "succeeded",
    stats: { teams: teamIds.length, rows, failed },
  };
}

/**
 * Guardrail alerts (advanced alerts slice): for every team with at
 * least one enabled AlertRule, evaluate the rules over their windows
 * and create at most one in-app Notification per rule per 24h when a
 * rule breaches. One bad team never blocks the rest.
 * Runs via GET /api/cron/alerts (CRON_SECRET).
 */
export async function jobGuardrailAlerts(): Promise<CronJobResult> {
  await connectDB();
  const teamIds = await AlertRuleModel.distinct("teamId", { enabled: true });
  let triggered = 0;
  let notified = 0;
  let failed = 0;
  for (const teamId of teamIds) {
    try {
      const r = await runAlertRulesForTeam(String(teamId));
      triggered += r.triggered;
      notified += r.notified;
    } catch (e) {
      failed++;
      logger.error("guardrail alerts failed for team", toLogError(e), { teamId: String(teamId) });
    }
  }
  return {
    status: failed > 0 ? "partial" : "succeeded",
    stats: { teams: teamIds.length, triggered, notified, failed },
  };
}

/** Registry of runnable jobs — used by cron routes and the admin UI. */
/**
 * Purge job (cron version of scripts/purge-deleted-accounts.ts, which
 * stays as the manual/dry-run tool). Hard-deletes accounts whose 14-day
 * grace period has expired. Order matters: tokens are wiped first so a
 * partial failure cannot leave a usable credential, then orders →
 * products → stores → team → user.
 */
export async function jobPurgeDeletedAccounts(): Promise<CronJobResult> {
  await connectDB();
  const due = await UserModel.find({ deletionScheduledAt: { $lt: new Date() } }).lean();
  let purged = 0;
  for (const user of due) {
    const teamId = user.teamId;
    if (teamId) {
      await StoreModel.updateMany({ teamId }, { $unset: { accessToken: "", refreshToken: "" } });
      await OrderModel.deleteMany({ teamId });
      await ProductModel.deleteMany({ teamId });
      await StoreModel.deleteMany({ teamId });
      await TeamModel.deleteOne({ _id: teamId });
    }
    await UserModel.deleteOne({ _id: user._id });
    purged++;
  }
  logger.info("purge-deleted-accounts finished", { due: due.length, purged });
  return { status: "succeeded", stats: { due: due.length, purged } };
}

/**
 * ApiKey counter reset. recentUseCount is a rolling-window counter
 * (used for abuse detection); without a reset it grows forever and
 * stops meaning anything. Monthly reset keeps the window honest.
 */
export async function jobApiKeyReset(): Promise<CronJobResult> {
  await connectDB();
  const res = await ApiKeyModel.updateMany({}, { $set: { recentUseCount: 0 } });
  const keys = (res as { modifiedCount?: number }).modifiedCount ?? 0;
  logger.info("apikey-reset finished", { keys });
  return { status: "succeeded", stats: { keys } };
}

export const CRON_JOBS: Record<
  string,
  { run: () => Promise<CronJobResult>; description: string; schedule: string }
> = {
  "sync-stores": {
    run: jobSyncStores,
    description: "Sync orders for all active stores",
    schedule: "hourly",
  },
  "refresh-ad-spend": {
    run: jobRefreshAdSpend,
    description: "Refresh ad spend for all active ad accounts",
    schedule: "every 6 hours",
  },
  "goal-alerts": {
    run: jobGoalAlerts,
    description: "Recompute goal progress and send threshold alerts",
    schedule: "daily",
  },
  dunning: {
    run: jobDunning,
    description: "Send escalating payment-failure reminders for past-due subscriptions",
    schedule: "daily",
  },
  "anomaly-scan": {
    run: jobAnomalyScan,
    description: "Detect profit/revenue anomalies and notify teams",
    schedule: "daily",
  },
  "backfill-cogs": {
    run: jobBackfillCogs,
    description: "Apply COGS rules to orders missing cost data",
    schedule: "weekly",
  },
  "rollup-daily": {
    run: jobRollupDaily,
    description: "Pre-compute daily profit rollups for the last 45 days (covers late marketplace fees)",
    schedule: "daily",
  },
  "profit-report": {
    run: jobProfitReport,
    description: "Email yesterday's true-profit report to team owners",
    schedule: "daily",
  },
  "purge-deleted-accounts": {
    run: jobPurgeDeletedAccounts,
    description: "Hard-delete accounts past the 14-day deletion grace period",
    schedule: "daily",
  },
  "apikey-reset": {
    run: jobApiKeyReset,
    description: "Reset ApiKey.recentUseCount counters (monthly window)",
    schedule: "monthly",
  },
  "guardrail-alerts": {
    run: jobGuardrailAlerts,
    description: "Evaluate user guardrail rules and notify on breaches",
    schedule: "daily",
  },
};

/**
 * Dunning lifecycle — escalating reminders for past_due subscriptions.
 *
 * Attempt 1 is sent immediately by the Paddle webhook on
 * transaction.payment_failed. This job sends attempt 2 (≥3 days past_due)
 * and attempt 3 (≥7 days past_due). Each attempt has a 24h cooldown via
 * dunningLastSentAt. Stops at 3 attempts — further action is manual.
 */
export async function jobDunning(): Promise<CronJobResult> {
  await connectDB();

  const now = Date.now();
  const subs = await SubscriptionModel.find({
    status: "past_due",
    dunningCount: { $lt: 3 },
  })
    .select("teamId plan dunningCount dunningLastSentAt updatedAt")
    .lean();

  let sent = 0;
  let failed = 0;

  for (const sub of subs) {
    const attempt = (sub.dunningCount ?? 0) + 1;
    const daysPastDue = (now - new Date(sub.updatedAt).getTime()) / (24 * 3600 * 1000);
    const cooldownOk =
      !sub.dunningLastSentAt ||
      now - new Date(sub.dunningLastSentAt).getTime() > 24 * 3600 * 1000;
    // Escalation windows: attempt 2 at ≥3 days, attempt 3 at ≥7 days
    const windowOk = attempt === 1 || (attempt === 2 && daysPastDue >= 3) || (attempt >= 3 && daysPastDue >= 7);

    if (!cooldownOk || !windowOk) continue;

    const owner = await findTeamOwner(sub.teamId);
    if (!owner?.email) {
      failed++;
      continue;
    }

    try {
      await sendDunningEmail(owner.email, owner.name ?? "there", sub.plan, attempt);
      await SubscriptionModel.updateOne(
        { _id: sub._id },
        { $set: { dunningLastSentAt: new Date(), dunningCount: attempt } }
      );
      sent++;
    } catch (err) {
      failed++;
      logger.error(
        "dunning: email failed",
        err instanceof Error ? err : new Error("unknown"),
        { subscriptionId: String(sub._id), attempt }
      );
    }
  }

  return {
    status: failed > 0 ? "partial" : "succeeded",
    stats: { pastDue: subs.length, sent, failed },
  };
}

async function findTeamOwner(
  teamId: unknown
): Promise<{ email?: string; name?: string } | null> {
  const team = await TeamModel.findById(teamId).lean();
  const members = (team as unknown as {
    members?: Array<{ userId: mongoose.Types.ObjectId; role: string }>;
  } | null)?.members ?? [];
  const ownerIds = members.filter((m) => m.role === "owner").map((m) => m.userId);
  if (ownerIds.length === 0) return null;
  return UserModel.findOne({ _id: { $in: ownerIds } }).select("email name").lean();
}

/**
 * Anomaly scan — daily detection of profit/revenue anomalies per team.
 *
 * For every team with orders in the last 90 days: build the daily net-profit
 * series, run z-score detection, and for anomalies in the last 7 days that
 * haven't been notified yet, create an in-app Notification and fan out the
 * `anomaly.detected` outbound webhook. Notification dedup: one notification
 * per (team, metric, date) — the metadata key prevents repeats.
 */
export async function jobAnomalyScan(): Promise<CronJobResult> {
  await connectDB();
  const { detectAnomalies } = await import("@/lib/analytics");
  const { calcOrderProfit } = await import("@/lib/profit-engine");
  const { emitOutboundWebhook } = await import("@/lib/outbound-webhooks");
  const NotificationModel = (await import("@/models/Notification")).default;
  type DailyPoint = { date: string; value: number };

  const since = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  const teamIds = await OrderModel.distinct("teamId", {
    orderDate: { $gte: since },
  });

  let teamsScanned = 0;
  let anomaliesFound = 0;
  let notified = 0;

  for (const teamId of teamIds) {
    teamsScanned++;
    const [orders, adSpend] = await Promise.all([
      OrderModel.find({ teamId, orderDate: { $gte: since }, status: { $ne: "cancelled" } })
        .select("currency orderDate grossRevenue refundAmount chargebackAmount totalCogs shippingCost transactionFees otherCosts")
        .lean(),
      AdSpendDailyModel.find({ teamId, date: { $gte: since } }).select("currency date spend").lean(),
    ]);
    // Anomaly detection compares daily net profit; convert order money
    // and ad spend into the team base currency first.
    const scanBase = await getReportBaseCurrency(teamId);
    const scanRates = await getReportRates(scanBase);

    const byDay = new Map<string, { net: number; spend: number }>();
    const dayKey = (d: Date) => d.toISOString().slice(0, 10);
    for (let i = 0; i < 90; i++) {
      const d = new Date(Date.now() - (89 - i) * 24 * 3600 * 1000);
      byDay.set(dayKey(d), { net: 0, spend: 0 });
    }
    for (const o of orders) {
      const t = o as {
        orderDate: Date; currency?: string; grossRevenue?: number; refundAmount?: number; chargebackAmount?: number;
        totalCogs?: number; shippingCost?: number; transactionFees?: number; otherCosts?: number;
      };
      const bucket = byDay.get(dayKey(new Date(t.orderDate)));
      if (!bucket) continue;
      const conv = (v?: number) => convertAmount(v ?? 0, t.currency, scanBase, scanRates);
      const profit = calcOrderProfit({
        grossRevenue: conv(t.grossRevenue),
        discounts: 0,
        shippingRevenue: 0,
        shippingCost: conv(t.shippingCost),
        totalCogs: conv(t.totalCogs),
        transactionFees: conv(t.transactionFees),
        taxes: 0,
        refundAmount: conv(t.refundAmount),
        chargebackAmount: conv(t.chargebackAmount),
        adSpendAllocated: 0,
        otherCosts: conv(t.otherCosts),
      });
      bucket.net += profit.netProfit;
    }
    for (const a of adSpend) {
      const t = a as { date: Date; currency?: string; spend?: number };
      const bucket = byDay.get(dayKey(new Date(t.date)));
      if (bucket) bucket.spend += convertAmount(t.spend ?? 0, t.currency, scanBase, scanRates);
    }

    const series: DailyPoint[] = [...byDay.entries()].map(([date, b]) => ({
      date,
      value: Math.round((b.net - b.spend) * 100) / 100,
    }));

    const anomalies = detectAnomalies(series);
    const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const recent = anomalies.filter((a) => a.date >= cutoff);
    anomaliesFound += recent.length;

    for (const a of recent) {
      const dedupeKey = `anomaly:netProfit:${a.date}`;
      const existing = await NotificationModel.findOne({
        teamId,
        type: "anomaly",
        "metadata.dedupeKey": dedupeKey,
      })
        .select("_id")
        .lean();
      if (existing) continue;

      const title = a.direction === "spike"
        ? `Profit spike detected on ${a.date}`
        : `Profit drop detected on ${a.date}`;
      const body =
        `Daily net profit was $${a.value.toLocaleString()} vs an expected $${a.expected.toLocaleString()} ` +
        `(z-score ${a.zScore}). Review orders, refunds and ad spend for ${a.date}.`;

      await NotificationModel.create({
        teamId,
        type: "anomaly",
        title,
        body,
        severity: a.severity === "critical" ? "error" : "warning",
        read: false,
        actionUrl: "/dashboard/pnl",
        actionLabel: "View P&L",
        metadata: { dedupeKey, date: a.date, zScore: a.zScore, direction: a.direction },
        sentVia: ["in_app"],
      });
      notified++;

      await emitOutboundWebhook(teamId, "anomaly.detected", {
        metric: "netProfit",
        date: a.date,
        value: a.value,
        expected: a.expected,
        zScore: a.zScore,
        direction: a.direction,
        severity: a.severity,
      });
    }
  }

  return {
    status: "succeeded",
    stats: { teamsScanned, anomaliesFound, notified },
  };
}

/**
 * COGS backfill — apply active CogsRules to orders missing cost data.
 *
 * Matches orders with totalCogs == 0 against the team's COGS rules by
 * external product id (line-item level), filling cogs/totalCogs from the
 * rule. Limited to 5,000 orders per run; idempotent (skips orders that
 * already have COGS).
 */
export async function jobBackfillCogs(): Promise<CronJobResult> {
  await connectDB();
  const CogsRuleModel = (await import("@/models/CogsRule")).default;

  const teams = await CogsRuleModel.distinct("teamId", { applyToNewOrders: true });
  let ordersUpdated = 0;
  let teamsProcessed = 0;

  for (const teamId of teams) {
    teamsProcessed++;
    const rules = await CogsRuleModel.find({ teamId, applyToNewOrders: true }).lean();
    const ruleByProduct = new Map<string, number>();
    for (const r of rules) {
      if (r.productId && !ruleByProduct.has(r.productId)) {
        ruleByProduct.set(r.productId, r.cogs ?? 0);
      }
    }
    if (ruleByProduct.size === 0) continue;

    const orders = await OrderModel.find({
      teamId,
      $or: [{ totalCogs: 0 }, { totalCogs: { $exists: false } }],
    })
      .select("lineItems totalCogs")
      .limit(5000)
      .lean();

    const bulk = [];
    for (const o of orders) {
      const items = (o as { lineItems?: Array<{ productId?: string; quantity?: number; cogs?: number }> }).lineItems ?? [];
      let total = 0;
      let matched = false;
      for (const li of items) {
        const ruleCogs = li.productId ? ruleByProduct.get(li.productId) : undefined;
        if (ruleCogs !== undefined && ruleCogs > 0) {
          matched = true;
          total += ruleCogs * (li.quantity ?? 1);
        } else {
          total += (li.cogs ?? 0) * (li.quantity ?? 1);
        }
      }
      if (matched && total > 0) {
        bulk.push({
          updateOne: {
            filter: { _id: o._id },
            update: { $set: { totalCogs: Math.round(total * 100) / 100, cogsBackfilled: true } },
          },
        });
      }
    }
    if (bulk.length > 0) {
      const res = await OrderModel.bulkWrite(bulk, { ordered: false });
      ordersUpdated += res.modifiedCount ?? 0;
    }
  }

  return {
    status: "succeeded",
    stats: { teamsProcessed, ordersUpdated },
  };
}
