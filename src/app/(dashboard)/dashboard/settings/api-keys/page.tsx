import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { connectDB } from "@/lib/db";
import ApiKeyModel from "@/models/ApiKey";
import { ApiKeysClient } from "./ApiKeysClient";
import type { UserRole, UserPlan } from "@/components/dashboard/RoleContext";
import { getAccountStatus } from "@/lib/trial";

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
 
  // Hard gate: owner only
  if (!user.teamId) redirect("/onboarding");

  const [keys, accountStatus] = await Promise.all([
    getApiKeys(user.teamId),
    getAccountStatus(user.teamId),
  ]);

  // Fresh effective plan, not the JWT claim (stale after cancellation).
  return <ApiKeysClient keys={keys} plan={accountStatus.plan as UserPlan} />;
}
