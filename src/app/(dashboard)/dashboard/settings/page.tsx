import mongoose from "mongoose";
import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { connectDB } from "@/lib/db";
import SubscriptionModel from "@/models/Subscription";
import TeamModel from "@/models/Team";
import StoreModel from "@/models/Store";
import UserModel from "@/models/User";
import AdAccountModel from "@/models/AdAccount";
import { SettingsClient } from "./SettingsClient";
import { getAccountStatus } from "@/lib/trial";
import type { UserRole, UserPlan } from "@/components/dashboard/RoleContext";

async function getSettingsData(teamId: string, userId: string) {
  await connectDB();

  // Same subscription lookup as entitlements/trial (string-or-ObjectId
  // teamId, newest first) — Settings must never show a different
  // subscription row than the one enforcement resolved.
  const teamOid = mongoose.Types.ObjectId.isValid(teamId)
    ? new mongoose.Types.ObjectId(teamId)
    : teamId;
  const [team, sub, stores, user, adAccounts] = await Promise.all([
    TeamModel.findById(teamId).lean(),
    SubscriptionModel.findOne({ $or: [{ teamId }, { teamId: teamOid }] })
      .sort({ updatedAt: -1 })
      .lean(),
    StoreModel.find({ teamId, isActive: true }).lean(),
    UserModel.findById(userId).select("name email image phone displayCurrency timezone onboardingCompleted").lean(),
    AdAccountModel.find({ teamId, isActive: true }).lean(),
  ]);

  return {
    team: team
      ? {
          name:             team.name,
          plan:             team.plan,
          currency:         team.currency,
          timezone:         team.timezone,
          paddleCustomerId: team.paddleCustomerId,
          // The 7-day trial lives on the team, not on a Subscription —
          // an account that never paid has no Subscription row, so
          // Billing must read the trial from here (same source the
          // dashboard layout's getAccountStatus uses).
          trialEndsAt:      (team as { trialEndsAt?: Date }).trialEndsAt?.toISOString(),
        }
      : null,
    subscription: sub
      ? {
          plan:              sub.plan,
          status:            sub.status,
          interval:          sub.interval,
          currentPeriodEnd:  sub.currentPeriodEnd?.toISOString(),
          cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
          amount:            sub.amount,
          // Whether a real Paddle subscription backs this record. Legacy
          // rows can hold a transaction id; the cancel API recovers or
          // ends those locally, and the UI explains instead of offering
          // a button that used to error.
          hasPaddleSubscription: /^sub_[a-z0-9]+$/i.test(sub.externalId ?? ""),
          currency:          sub.currency,
          trialEndsAt:       (sub as { trialEndsAt?: Date }).trialEndsAt?.toISOString(),
          scheduledChangeAction: sub.scheduledChangeAction,
          scheduledChangeAt: sub.scheduledChangeAt?.toISOString(),
        }
      : null,
    stores: stores.map((s) => ({
      id:          s._id.toString(),
      name:        s.name,
      platform:    s.platform,
      syncStatus:  s.syncStatus,
      syncError:   s.syncError,
      lastSyncAt:  s.lastSyncAt ? new Date(s.lastSyncAt).toISOString() : undefined,
      ordersCount: s.ordersCount,
      domain:      s.domain,
    })),
    adAccounts: adAccounts.map((a) => ({
      id:          a._id.toString(),
      platform:    a.platform,
      accountId:   a.accountId,
      accountName: a.accountName,
      currency:    a.currency,
      syncStatus:  a.syncStatus,
      syncError:   a.syncError,
      lastSyncAt:  a.lastSyncAt ? new Date(a.lastSyncAt).toISOString() : undefined,
    })),
    user: {
      name:  (user as { name?: string }  | null)?.name  ?? "User",
      email: (user as { email?: string } | null)?.email ?? "",
      image: (user as { image?: string } | null)?.image,
      phone: (user as { phone?: string } | null)?.phone ?? "",
      displayCurrency: (user as { displayCurrency?: string | null } | null)?.displayCurrency ?? null,
      timezone: (user as { timezone?: string | null } | null)?.timezone ?? null,
      onboardingCompleted: (user as { onboardingCompleted?: boolean } | null)?.onboardingCompleted ?? false,
    },
  };
}

export default async function SettingsPage() {
  const session = await auth();
  if (!session?.user) redirect("/auth/login");

  const user = session.user as {
    id?: string;
    teamId?: string;
    plan?: UserPlan;
    role?: UserRole;
  };
  if (!user.teamId) redirect("/onboarding");

  const [data, accountStatus] = await Promise.all([
    getSettingsData(user.teamId, user.id ?? ""),
    getAccountStatus(user.teamId),
  ]);
  // Authoritative live plan (subscription-access rule) over stale JWT /
  // raw subscription plan — a cancelled subscription is Free, not Starter.
  const effectivePlan = accountStatus.plan as UserPlan;

  return (
    <SettingsClient
      data={data}
      userPlan={effectivePlan}
      accountStatus={{
        status: accountStatus.status,
        graceEndsAt: accountStatus.graceEndsAt?.toISOString() ?? null,
        scheduledCancelAt: accountStatus.scheduledCancelAt?.toISOString() ?? null,
        previousPlan: accountStatus.previousPlan ?? null,
      }}
      userEmail={session.user.email ?? undefined}
      teamId={user.teamId ?? undefined}
      paddleCustomerId={data.team?.paddleCustomerId}
    />
  );
}
