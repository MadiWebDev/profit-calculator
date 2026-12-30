import { NextResponse } from "next/server";
import { z } from "zod";
import mongoose from "mongoose";
import { auth } from "@/lib/auth";
import { checkSubscription } from "@/lib/api-helpers";
import { connectDB } from "@/lib/db";
import ProductModel from "@/models/Product";
import { logAudit } from "@/lib/audit";
import { backfillProductCogs } from "@/lib/cogs";
import { recordProductEvent } from "@/lib/product-events";

/**
 * PATCH /api/products/bulk-cogs — set defaultCogs for many products
 * in ONE request. The COGS Hub bulk apply used to fire a sequential
 * PATCH per product (each with its own auth + backfill round trip);
 * this validates team ownership once, bulk-writes, then backfills
 * each product's orders with bounded concurrency.
 */
const BodySchema = z
  .object({
    updates: z
      .array(
        z.object({
          id: z.string().regex(/^[a-f0-9]{24}$/i),
          defaultCogs: z.number().finite().min(0),
        }),
      )
      .min(1)
      .max(500),
  })
  .strict();

export async function PATCH(req: Request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = session.user as { id?: string; teamId?: string };
  if (!user.teamId) return NextResponse.json({ error: "No team" }, { status: 400 });

  const block = await checkSubscription(user.teamId);
  if (block) return block;

  const parsed = BodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid updates", code: "BAD_REQUEST" }, { status: 400 });
  }
  const { updates } = parsed.data;

  await connectDB();
  const products = await ProductModel.find({
    _id: { $in: updates.map((u) => u.id) },
    teamId: user.teamId,
  })
    .select("storeId externalId sku currency defaultCogs")
    .lean();
  const byId = new Map(products.map((p) => [p._id.toString(), p]));

  const applicable = updates.filter((u) => byId.has(u.id));
  const failed = updates.length - applicable.length;

  if (applicable.length > 0) {
    await ProductModel.bulkWrite(
      applicable.map((u) => ({
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(u.id), teamId: new mongoose.Types.ObjectId(user.teamId!) },
          update: { $set: { defaultCogs: u.defaultCogs } },
        },
      })),
    );
  }

  // Backfill each product's orders, bounded concurrency so a big
  // catalog does not stampede the DB.
  let ordersUpdated = 0;
  const queue = [...applicable];
  async function worker() {
    for (;;) {
      const u = queue.shift();
      if (!u) return;
      const product = byId.get(u.id)!;
      if (!product.currency) continue;
      const storeId = product.storeId?.toString();
      const backfill = await backfillProductCogs({
        teamId: user.teamId!,
        storeId: storeId && storeId !== "000000000000000000000000" ? storeId : null,
        productId: product.externalId ?? null,
        sku: product.sku ?? null,
        cogs: u.defaultCogs,
        currency: product.currency,
      });
      ordersUpdated += backfill.ordersUpdated;
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker));

  if (applicable.some((u) => u.defaultCogs > 0)) {
    await recordProductEvent(user.teamId, "cogs_saved", user.id);
  }

  await logAudit({
    teamId: new mongoose.Types.ObjectId(user.teamId),
    userId: new mongoose.Types.ObjectId(user.id!),
    action: "product.cogs_updated",
    description: `Bulk COGS update: ${applicable.length} products`,
    metadata: { updatedCount: applicable.length, failed },
  }).catch(() => {});

  return NextResponse.json({ applied: applicable.length, failed, ordersUpdated });
}
