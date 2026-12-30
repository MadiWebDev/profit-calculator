import { NextResponse } from "next/server";
import { z } from "zod";
import { createHash } from "crypto";
import { connectDB } from "@/lib/db";
import TeamModel, { type ITeamMember } from "@/models/Team";
import UserModel from "@/models/User";
import { auth } from "@/lib/auth";
import { parseBody, fail, toObjectId } from "@/lib/validation";
import { logAudit } from "@/lib/audit";
import { logger, toLogError } from "@/lib/logger";
import { assertCan, EntitlementError, entitlementResponse } from "@/lib/entitlements";
import { assessWorkspaceForJoin, detachFromWorkspace } from "@/lib/team-join";
import mongoose from "mongoose";

const AcceptBodySchema = z
  .object({ token: z.string().min(32).max(256) })
  .strict();

/**
 * POST /api/team/accept-invite — accept a team invite.
 *
 * The presented token is hashed (SHA-256) and matched against the stored
 * hash — the raw token never touches the DB query. Single-use: the hash is
 * cleared on accept. 72h expiry enforced.
 *
 * The invitee joins with the invited role. The user's platform role is
 * untouched (platform role ≠ team role).
 *
 * Registration creates a personal workspace, so an invitee who just
 * registered already "belongs to a team". If that workspace is empty
 * (no stores/orders/subscription/teammates) they switch to the
 * inviting team; if it holds real data the accept is refused with a
 * plain-language error instead of silently orphaning that data.
 */
export async function POST(req: Request) {
  const parsed = await parseBody(req, AcceptBodySchema);
  if ("response" in parsed) return parsed.response;
  const { token } = parsed.data;

  const tokenHash = createHash("sha256").update(token).digest("hex");

  await connectDB();

  const team = await TeamModel.findOne({ "members.inviteTokenHash": tokenHash }).select(
    "+members.inviteTokenHash"
  );
  if (!team) return fail("Invite not found or already used", 404, "INVITE_NOT_FOUND");

  const memberIdx = team.members.findIndex(
    (m: ITeamMember) => m.inviteTokenHash === tokenHash
  );
  if (memberIdx === -1) return fail("Invite not found or already used", 404, "INVITE_NOT_FOUND");
  const member = team.members[memberIdx];

  if (member.status !== "pending") {
    return fail("Invite has already been used", 410, "INVITE_USED");
  }
  if (member.inviteExpires && new Date() > new Date(member.inviteExpires)) {
    return fail("Invite expired — ask for a new one", 410, "INVITE_EXPIRED");
  }

  // The invitee must be signed in. The accept page sends signed-out
  // visitors to login/register with the invite link preserved as the
  // callback, so they land back here authenticated. (Previously an
  // unauthenticated request silently accepted as whichever account
  // owned the invited email — possession of the link alone should
  // never act as that account.)
  const session = await auth();
  const userId = (session?.user as { id?: string } | undefined)?.id;

  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return NextResponse.json(
      { error: "Sign in or create an account first", requiresAuth: true, email: member.inviteEmail },
      { status: 401 }
    );
  }

  const dbUser = await UserModel.findById(userId).select("teamId").lean();
  const currentTeamId = dbUser?.teamId?.toString();
  let switchFromTeamId: string | null = null;
  if (currentTeamId && currentTeamId !== team._id.toString()) {
    const assessment = await assessWorkspaceForJoin(currentTeamId, userId);
    if (!assessment.empty) {
      return fail(
        `You can't join ${team.name} with this account yet: your current workspace already has ${assessment.blockers.join(", ")}. ` +
          "Joining would leave that behind, so nothing was changed. " +
          "Ask the person who invited you to invite a different email address, " +
          "or remove the data/subscription from your current workspace first, then open the invite link again.",
        409,
        "ALREADY_ON_TEAM"
      );
    }
    switchFromTeamId = currentTeamId;
  }

  // Plan re-check at accept time: an invite issued on a paid plan must
  // not activate after a downgrade/trial-end left the team over its
  // seat limit. The pending invite already counts toward usage
  // (getUsage counts unexpired pending invites), and activation does
  // not change the seat count, so this asserts used <= limit with
  // count 0 — the invite being accepted is never double-counted.
  try {
    await assertCan(team._id.toString(), "team.invite", { count: 0 });
  } catch (e) {
    if (e instanceof EntitlementError) {
      const r = entitlementResponse(e);
      return NextResponse.json(
        {
          ...r.body,
          error:
            "This invite can no longer be accepted — the workspace is over its plan's team-member limit. Ask the workspace owner to upgrade their plan or free a seat, then try again.",
        },
        { status: r.status }
      );
    }
    throw e;
  }

  // Accept: activate membership, clear the single-use token
  team.members[memberIdx].status = "active";
  team.members[memberIdx].userId = toObjectId(userId);
  team.members[memberIdx].joinedAt = new Date();
  team.members[memberIdx].inviteTokenHash = undefined;
  team.members[memberIdx].inviteExpires = undefined;
  await team.save();

  if (switchFromTeamId) {
    await detachFromWorkspace(switchFromTeamId, userId);
  }
  await UserModel.findByIdAndUpdate(userId, { teamId: team._id });

  try {
    await logAudit({
      teamId: team._id as mongoose.Types.ObjectId,
      userId: toObjectId(userId),
      action: "user.invite_accepted",
      description: `Accepted invite as ${member.role}`,
      resourceType: "Team",
      resourceId: team._id.toString(),
      metadata: { role: member.role },
    });
  } catch (e) {
    logger.warn("audit log failed (non-fatal)", {}, toLogError(e));
  }

  return NextResponse.json({ success: true, teamName: team.name, role: member.role });
}
