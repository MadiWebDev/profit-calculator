/**
 * Joining an invited team when the invitee already has an account.
 *
 * Registration always creates a personal workspace, so the normal
 * invite path (click link → register → accept) used to dead-end with
 * ALREADY_ON_TEAM. The rule now:
 *   - Personal workspace EMPTY (no stores, no orders, no subscription,
 *     nobody else in it) → the invitee may switch to the inviting
 *     team; their account is kept, only the workspace link changes.
 *   - Personal workspace has real data → refuse with a plain-language
 *     explanation. We never silently merge or orphan business data,
 *     teammates, pending invites, or a paid subscription.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import TeamModel from "@/models/Team";
import StoreModel from "@/models/Store";
import OrderModel from "@/models/Order";
import SubscriptionModel from "@/models/Subscription";

export interface WorkspaceAssessment {
  empty: boolean;
  /** Plain-language blockers, e.g. "connected stores". Empty when empty. */
  blockers: string[];
}

export async function assessWorkspaceForJoin(
  teamId: string,
  userId: string
): Promise<WorkspaceAssessment> {
  await connectDB();
  const teamOid = new mongoose.Types.ObjectId(teamId);

  const [team, stores, orders, subscription] = await Promise.all([
    TeamModel.findById(teamOid).select("members.userId members.status").lean(),
    StoreModel.countDocuments({ teamId: teamOid }),
    OrderModel.countDocuments({ teamId: teamOid }),
    SubscriptionModel.countDocuments({ teamId: teamOid }),
  ]);

  const blockers: string[] = [];
  if (stores > 0) blockers.push("connected stores");
  if (orders > 0) blockers.push("orders");
  if (subscription > 0) blockers.push("a subscription");
  const others = (team?.members ?? []).filter(
    (m: { userId?: unknown }) => m.userId?.toString() !== userId
  );
  if (others.length > 0) blockers.push("other team members or pending invites");

  return { empty: blockers.length === 0, blockers };
}

/**
 * Remove the user from their old (empty) workspace's member list before
 * switching. The empty team row itself is kept — deleting workspaces is
 * a separate, explicit operation, and an empty shell holds no data.
 */
export async function detachFromWorkspace(teamId: string, userId: string): Promise<void> {
  await connectDB();
  await TeamModel.updateOne(
    { _id: new mongoose.Types.ObjectId(teamId) },
    { $pull: { members: { userId: new mongoose.Types.ObjectId(userId) } } }
  );
}
