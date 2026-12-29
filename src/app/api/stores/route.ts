import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth } from "@/lib/api-helpers";
import { parseBody, fail, toObjectId } from "@/lib/validation";
import { checkEntitlement } from "@/lib/entitlements";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { encrypt } from "@/lib/encryption";
import { logAudit } from "@/lib/audit";
import { logger, toLogError } from "@/lib/logger";
import { STORE_PLATFORM_IDS } from "@/lib/store-platforms";

const CreateStoreSchema = z
  .object({
    platform: z.enum(STORE_PLATFORM_IDS),
    name: z.string().trim().min(1).max(120),
    domain: z.string().trim().max(255).optional(),
    accessToken: z.string().max(2048).optional(),
    refreshToken: z.string().max(2048).optional(),
  })
  .strict();

export async function GET() {
  const { auth } = await import("@/lib/auth");
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const teamId = (session.user as { teamId?: string }).teamId;
  if (!teamId) return NextResponse.json({ stores: [] });

  const { checkSubscription } = await import("@/lib/api-helpers");
  const block = await checkSubscription(teamId);
  if (block) return block;

  await connectDB();
  const stores = await StoreModel.find({ teamId: toObjectId(teamId), isActive: true })
    .select("-accessToken -refreshToken")
    .lean();

  return NextResponse.json({ stores: stores.map((s) => ({ ...s, id: s._id.toString() })) });
}

export async function POST(req: Request) {
  const authed = await requireAuth(req, { rateLimitKey: "stores-create" });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  const parsed = await parseBody(req, CreateStoreSchema);
  if ("response" in parsed) return parsed.response;
  const { platform, name, domain, accessToken, refreshToken } = parsed.data;

  try {
    await connectDB();
    const teamOid = toObjectId(session.teamId);

    // Dedupe / reconnect semantics (Wave B2): the same team + platform
    // + domain (or name, when no domain is given — e.g. csv_manual
    // stores) is the SAME store, never a second row. An active match
    // is updated in place and consumes no new slot; an inactive match
    // is reactivated and does consume one. csv_manual is exempt from
    // the store cap entirely (never counted, see entitlements.ts).
    const normalize = (v: string | undefined) => v?.trim().toLowerCase() ?? "";
    const candidates = await StoreModel.find({ teamId: teamOid, platform })
      .select("_id name domain isActive")
      .lean();
    const existing = candidates.find((c) =>
      domain
        ? normalize(c.domain) === normalize(domain) && normalize(domain) !== ""
        : normalize(c.name) === normalize(name)
    );

    if (!existing?.isActive && platform !== "csv_manual") {
      // Plan limit: connected stores (new or reactivated row only)
      const ent = await checkEntitlement(session.teamId, "stores.connect");
      if ("response" in ent) return ent.response;
    }

    const set: Record<string, unknown> = {
      teamId: teamOid,
      name,
      platform,
      ...(domain ? { domain } : {}),
      ...(accessToken ? { accessToken: encrypt(accessToken) } : {}),
      ...(refreshToken ? { refreshToken: encrypt(refreshToken) } : {}),
      isActive: true,
    };
    const store = existing
      ? await StoreModel.findByIdAndUpdate(
          existing._id,
          { $set: set },
          { new: true }
        )
      : await StoreModel.create({ ...set, syncStatus: "never" });
    if (!store) return fail("Failed to create store", 500, "STORE_CREATE_FAILED");

    try {
      await logAudit({
        teamId: toObjectId(session.teamId),
        userId: toObjectId(session.userId),
        action: "store.connected",
        description: `Connected ${platform} store: ${name}`,
        resourceType: "Store",
        resourceId: store._id.toString(),
      });
    } catch (e) {
      logger.warn("audit log failed (non-fatal)", {}, toLogError(e));
    }

    return NextResponse.json(
      { id: store._id.toString(), name: store.name, platform: store.platform },
      // 200 for a deduped reconnect/reactivation, 201 for a new row.
      { status: existing ? 200 : 201 }
    );
  } catch (err) {
    logger.error("store create failed", toLogError(err), { teamId: session.teamId });
    return fail("Failed to create store", 500, "STORE_CREATE_FAILED");
  }
}
