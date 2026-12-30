/**
 * Public API v1 — COGS endpoint
 *
 * GET    /api/v1/cogs                   List COGS rules for the team
 * POST   /api/v1/cogs                   Upsert a single COGS rule
 * PATCH  /api/v1/cogs                   Bulk-update COGS values by rule ID
 *
 * Auth: Authorization: Bearer pc_live_xxx
 * Required scope: write:cogs  (GET also accepts write:cogs — single scope covers all)
 */
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { requireV1Access } from "@/lib/api-key-auth";
import { connectDB } from "@/lib/db";
import CogsRuleModel from "@/models/CogsRule";
import mongoose from "mongoose";
import { logger } from "@/lib/logger";
import { getIdempotentResponse, storeIdempotentResponse } from "@/lib/idempotency";
import { deriveMoneyCurrency } from "@/lib/money-currency-server";
import { applyCogsRuleSave } from "@/lib/cogs";

// ─── Auth helper ────────────────────────────────────────────────────────────
// API key → scope → subscription → plan entitlement (Pro feature).

async function auth(req: NextRequest) {
  const result = await requireV1Access(req, "write:cogs");
  if (result instanceof NextResponse) return { session: null, err: result };
  return { session: result.session, err: null };
}

// ─── GET /api/v1/cogs ────────────────────────────────────────────────────────
//
// Query params:
//   storeId   (optional) filter by store ObjectId
//   page      (optional, default 1)
//   limit     (optional, default 50, max 200)

export async function GET(req: NextRequest) {
  const { session, err } = await auth(req);
  if (err) return err;

  const { searchParams } = req.nextUrl;
  const storeId = searchParams.get("storeId");
  const page    = Math.max(1, parseInt(searchParams.get("page")  ?? "1",   10));
  const limit   = Math.min(200, parseInt(searchParams.get("limit") ?? "50", 10));

  const query: Record<string, unknown> = {
    teamId: mongoose.Types.ObjectId.createFromHexString(session!.teamId),
  };
  if (storeId) {
    query.storeId = mongoose.Types.ObjectId.createFromHexString(storeId);
  }

  await connectDB();
  const [rules, total] = await Promise.all([
    CogsRuleModel.find(query)
      .select(
        "storeId productId variantId productName variantTitle sku " +
        "cogs supplierCost shippingToWarehouse importDuties " +
        "packagingCost prepCost otherLandedCost currency applyToNewOrders createdAt updatedAt"
      )
      .sort({ productName: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    CogsRuleModel.countDocuments(query),
  ]);

  return NextResponse.json({
    data: rules,
    meta: { total, page, limit, pages: Math.ceil(total / limit) },
  });
}

// ─── POST /api/v1/cogs ───────────────────────────────────────────────────────
//
// Upsert a COGS rule for a single product/variant.
// Body (JSON):
//   storeId              string  (required)
//   productId            string  (required)
//   productName          string  (required)
//   variantId?           string
//   variantTitle?        string
//   sku?                 string
//   supplierCost?        number  (default 0)
//   shippingToWarehouse? number  (default 0)
//   importDuties?        number  (default 0)
//   packagingCost?       number  (default 0)
//   prepCost?            number  (default 0)
//   otherLandedCost?     number  (default 0)
//   currency?            string  (derived when omitted: team currency, then the store's currency — never silently USD)
//   note?                string

export async function POST(req: NextRequest) {
  const { session, err } = await auth(req);
  if (err) return err;

  // F1.10 idempotency: same Idempotency-Key + team replays the stored
  // response instead of creating a second history entry.
  const idemKey = req.headers.get("Idempotency-Key")?.slice(0, 128);
  if (idemKey) {
    const cached = await getIdempotentResponse(session!.teamId, idemKey);
    if (cached) return NextResponse.json(cached.body, { status: cached.status });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const {
    storeId,
    productId,
    productName,
    variantId,
    variantTitle,
    sku,
    supplierCost      = 0,
    shippingToWarehouse = 0,
    importDuties      = 0,
    packagingCost     = 0,
    prepCost          = 0,
    otherLandedCost   = 0,
    currency,
    note,
  } = body as Record<string, unknown>;

  // Validate required fields
  if (!storeId || typeof storeId !== "string") {
    return NextResponse.json({ error: "storeId is required" }, { status: 400 });
  }
  if (!productId || typeof productId !== "string") {
    return NextResponse.json({ error: "productId is required" }, { status: 400 });
  }
  if (!productName || typeof productName !== "string") {
    return NextResponse.json({ error: "productName is required" }, { status: 400 });
  }

  // Validate cost fields are numbers
  // An explicitly sent currency must be a 3-letter ISO code; when
  // omitted it is derived server-side (never silently USD).
  if (currency !== undefined && (typeof currency !== "string" || !/^[A-Za-z]{3}$/.test(currency.trim()))) {
    return NextResponse.json({ error: "currency must be a 3-letter ISO code", code: "VALIDATION_ERROR" }, { status: 400 });
  }

  const costFields = { supplierCost, shippingToWarehouse, importDuties, packagingCost, prepCost, otherLandedCost };
  for (const [field, value] of Object.entries(costFields)) {
    if (typeof value !== "number" || value < 0) {
      return NextResponse.json({ error: `${field} must be a non-negative number` }, { status: 400 });
    }
  }

  const cogs =
    (supplierCost as number) +
    (shippingToWarehouse as number) +
    (importDuties as number) +
    (packagingCost as number) +
    (prepCost as number) +
    (otherLandedCost as number);

  // Use keyId as the "updatedBy" proxy for API-key-originated changes
  // keyId is the ApiKey document _id — a standard 24-char hex ObjectId
  const updatedBy = new mongoose.Types.ObjectId(session!.keyId);

  await connectDB();

  // No user on an API-key call, so the derivation is team currency >
  // this store's currency. When nothing derives, reject the write
  // instead of silently stamping the rule USD.
  const effectiveCurrency =
    typeof currency === "string"
      ? currency.trim().toUpperCase()
      : await deriveMoneyCurrency({ teamId: session!.teamId, storeId: storeId as string });
  if (!effectiveCurrency) {
    return NextResponse.json(
      { error: "Currency is required — set a team currency or connect a store with a currency", code: "CURRENCY_REQUIRED" },
      { status: 400 }
    );
  }

  try {
    const rule = await CogsRuleModel.findOneAndUpdate(
      {
        teamId:    mongoose.Types.ObjectId.createFromHexString(session!.teamId),
        storeId:   mongoose.Types.ObjectId.createFromHexString(storeId),
        productId,
        variantId: (variantId as string | undefined) ?? null,
      },
      {
        $set: {
          teamId:    mongoose.Types.ObjectId.createFromHexString(session!.teamId),
          storeId:   mongoose.Types.ObjectId.createFromHexString(storeId),
          productId,
          variantId,
          productName,
          variantTitle,
          sku,
          cogs,
          supplierCost,
          shippingToWarehouse,
          importDuties,
          packagingCost,
          prepCost,
          otherLandedCost,
          currency: effectiveCurrency,
          applyToNewOrders: true,
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        $push: { history: { $each: [{ cogs, effectiveFrom: new Date(), updatedBy, note }], $slice: -50 } } as any,
      },
      { upsert: true, new: true }
    );

    const backfill = await applyCogsRuleSave({
      teamId: session!.teamId,
      storeId: storeId as string,
      productId: productId as string,
      variantId: (variantId as string | undefined) ?? null,
      variantTitle: variantTitle as string | undefined,
      sku: sku as string | undefined,
      cogs,
      currency: effectiveCurrency,
    });
    const body = {
      id:   rule._id.toString(),
      cogs,
      productId,
      variantId: variantId ?? null,
      ordersUpdated: backfill.ordersUpdated,
      ordersSkippedCurrency: backfill.ordersSkippedCurrency,
    };
    if (idemKey) await storeIdempotentResponse(session!.teamId, idemKey, 201, body);
    return NextResponse.json(body, { status: 201 });
  } catch (e) {
    logger.error("[v1/cogs POST]", e);
    return NextResponse.json({ error: "Failed to save COGS rule" }, { status: 500 });
  }
}

// ─── PATCH /api/v1/cogs ──────────────────────────────────────────────────────
//
// Bulk-update COGS values by rule ID.
// Body (JSON):
//   rules: Array<{
//     id:    string   (rule _id)
//     cogs:  number   (new total COGS — overrides component breakdown)
//     note?: string
//   }>

export async function PATCH(req: NextRequest) {
  const { session, err } = await auth(req);
  if (err) return err;

  let body: { rules?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { rules } = body;

  if (!Array.isArray(rules) || rules.length === 0) {
    return NextResponse.json({ error: "rules must be a non-empty array" }, { status: 400 });
  }
  if (rules.length > 500) {
    return NextResponse.json({ error: "Maximum 500 rules per request" }, { status: 400 });
  }

  // Validate each entry
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i] as Record<string, unknown>;
    if (!r.id || typeof r.id !== "string") {
      return NextResponse.json({ error: `rules[${i}].id is required` }, { status: 400 });
    }
    if (typeof r.cogs !== "number" || r.cogs < 0) {
      return NextResponse.json({ error: `rules[${i}].cogs must be a non-negative number` }, { status: 400 });
    }
    // Validate ObjectId format
    if (!mongoose.Types.ObjectId.isValid(r.id as string)) {
      return NextResponse.json({ error: `rules[${i}].id is not a valid ID` }, { status: 400 });
    }
  }

  // keyId is the ApiKey document _id — a standard 24-char hex ObjectId
  const updatedBy = new mongoose.Types.ObjectId(session!.keyId);
  const teamOid   = mongoose.Types.ObjectId.createFromHexString(session!.teamId);

  await connectDB();

  try {
    const existingRules = await CogsRuleModel.find({
      _id: { $in: (rules as { id: string }[]).map((r) => new mongoose.Types.ObjectId(r.id)) },
      teamId: teamOid,
    }).lean();
    const ops = (rules as { id: string; cogs: number; note?: string }[]).map(({ id, cogs, note }) => ({
      updateOne: {
        filter: { _id: new mongoose.Types.ObjectId(id), teamId: teamOid },
        update: {
          $set: {
            cogs,
            supplierCost: cogs,
            shippingToWarehouse: 0,
            importDuties: 0,
            packagingCost: 0,
            prepCost: 0,
            otherLandedCost: 0,
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          $push: { history: { $each: [{ cogs, effectiveFrom: new Date(), updatedBy, note }], $slice: -50 } } as any,
        },
      },
    }));

    const result = await CogsRuleModel.bulkWrite(ops);

    let ordersUpdated = 0;
    for (const rule of existingRules) {
      const next = (rules as { id: string; cogs: number }[]).find(
        (r) => r.id === rule._id.toString(),
      );
      if (!next || !rule.currency) continue;
      const backfill = await applyCogsRuleSave({
        teamId: session!.teamId,
        storeId: rule.storeId.toString(),
        productId: rule.productId,
        variantId: rule.variantId,
        variantTitle: rule.variantTitle,
        sku: rule.sku,
        cogs: next.cogs,
        currency: rule.currency,
      });
      ordersUpdated += backfill.ordersUpdated;
    }

    return NextResponse.json({
      updated:   result.modifiedCount,
      matched:   result.matchedCount,
      unchanged: result.matchedCount - result.modifiedCount,
      ordersUpdated,
    });
  } catch (e) {
    logger.error("[v1/cogs PATCH]", e);
    return NextResponse.json({ error: "Bulk update failed" }, { status: 500 });
  }
}
