import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { connectDB } from "@/lib/db";
import ApiKeyModel from "@/models/ApiKey";
import { ApiKeysClient } from "./ApiKeysClient";
import type { UserRole, UserPlan } from "@/components/dashboard/RoleContext";
import { getAccountStatus } from "@/lib/trial";
import { getTeamRole } from "@/lib/permissions";

async function getApiKeys(teamId: string) {
  await connectDB();
  const keys = await ApiKeyModel.find({ teamId, isActive: true })
    .select("-keyHash")
    .sort({ createdAt: -1 })
    .lean();

  return keys.map((k) => ({
    id: k._id.toString(),
    name: k.name,
    keyPrefix: k.keyPrefix,
    scopes: k.scopes,
    lastUsedAt: k.lastUsedAt ? new Date(k.lastUsedAt).toISOString() : null,
    usageCount: k.usageCount,
    expiresAt: k.expiresAt ? new Date(k.expiresAt).toISOString() : null,
    createdAt: k.createdAt ? new Date(k.createdAt).toISOString() : new Date().toISOString(),
  }));
}

export default async function ApiKeysPage() {
  const session = await auth();
  if (!session?.user) redirect("/auth/login");

  const user = session.user as { id?: string; teamId?: string; plan?: UserPlan; role?: UserRole };
 
  if (!user.teamId) redirect("/onboarding");
  // Hard gate: manage:apikeys is owner+admin (src/lib/permissions.ts),
  // checked fresh from the DB — members/viewers never see key metadata.
  const teamRole = user.id ? await getTeamRole(user.teamId, user.id) : null;
  if (user.role !== "superAdmin" && teamRole !== "owner" && teamRole !== "admin") {
    redirect("/dashboard/settings");
  }

  const [keys, accountStatus] = await Promise.all([
    getApiKeys(user.teamId),
    getAccountStatus(user.teamId),
  ]);

  // Fresh effective plan, not the JWT claim (stale after cancellation).
  return <ApiKeysClient keys={keys} plan={accountStatus.plan as UserPlan} />;
}
