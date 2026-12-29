import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { requireAuth, checkSubscription } from "@/lib/api-helpers";
import { connectDB } from "@/lib/db";
import OrderModel from "@/models/Order";
import { calcOrderProfit } from "@/lib/profit-engine";
import { normalizeCurrencyCode } from "@/lib/money-currency";
import { formatCurrency } from "@/lib/utils";
import { logAudit } from "@/lib/audit";
import {
  EntitlementError,
  entitlementResponse,
  getEffectivePlan,
  monthWindow,
  suggestUpgrade,
} from "@/lib/entitlements";
import { OrderCapTracker } from "@/lib/order-cap";
import mongoose from "mongoose";

// ── GET /api/orders/[id] ──────────────────────────────────────────────────────
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = session.user as { teamId?: string };
  if (!user.teamId) return NextResponse.json({ error: "No team" }, { status: 400 });

  const block = await checkSubscription(user.teamId);
  if (block) return block;

  const { id } = await params;

  await connectDB();
  const order = await OrderModel.findOne({ _id: id, teamId: user.teamId }).lean();
  if (!order) return NextResponse.json({ error: "Not found" }, { status: 404 });

  return NextResponse.json({
    order: {
      id: order._id.toString(),
      externalId: order.externalId,
      orderNumber: order.orderNumber,
      orderDate: order.orderDate.toISOString(),
      currency: order.currency,
      status: order.status,
      grossRevenue: order.grossRevenue,
      discounts: order.discounts,
      netRevenue: order.netRevenue,
      totalCogs: order.totalCogs,
      shippingCost: order.shippingCost,
      shippingRevenue: order.shippingRevenue,
      transactionFees: order.transactionFees,
      taxes: order.taxes,
      refundAmount: order.refundAmount,
      chargebackAmount: order.chargebackAmount,
      adSpendAllocated: order.adSpendAllocated,
      netProfit: order.netProfit,
      profitMargin: order.profitMargin,
      customerEmail: order.customerEmail,
      itemCount: order.lineItems?.length ?? 0,
    },
  });
}

// ── PATCH /api/orders/[id] ────────────────────────────────────────────────────
// Requires write:data — a viewer (read-only) gets 403, like POST /api/orders.
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const authed = await requireAuth(req, { permission: "write:data" });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  const { id } = await params;
  const body = await req.json();

  await connectDB();
  const order = await OrderModel.findOne({ _id: id, teamId: session.teamId });
  if (!order) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // Plan cap (Wave B2): orders count against their orderDate month, so
  // moving an order into a different month — or un-cancelling it —
  // needs a free slot in the target month. Checked BEFORE mutating;
  // the order's own slot in its current month does not count against
  // the target. Same-month edits and moves of cancelled orders (which
  // never count) are always allowed.
  {
    const nextDate =
      body.orderDate !== undefined && !isNaN(new Date(body.orderDate).getTime())
        ? new Date(body.orderDate)
        : order.orderDate;
    const nextStatus =
      ["pending", "fulfilled", "refunded", "cancelled"].includes(body.status)
        ? body.status
        : order.status;
    const wasCounted = order.status !== "cancelled";
    const willCount = nextStatus !== "cancelled";
    const monthChanges =
      monthWindow(nextDate).key !== monthWindow(order.orderDate).key;
    if (willCount && (monthChanges || !wasCounted)) {
      const effective = await getEffectivePlan(session.teamId);
      const tracker = await OrderCapTracker.forTeam(
        session.teamId,
        effective.limits.ordersPerMonth
      );
      // Already counted in the target month only when the month does
      // not change and it was counted before — excluded above.
      if (!tracker.tryConsume(nextDate, false)) {
        const used = tracker.countFor(nextDate);
        const r = entitlementResponse(
          new EntitlementError({
            code: "PLAN_LIMIT",
            action: "orders.import",
            limit: effective.limits.ordersPerMonth,
            used,
            upgradeTo: suggestUpgrade("ordersPerMonth", used + 1),
            message:
              `You've reached your plan's limit of ${effective.limits.ordersPerMonth} ` +
              `monthly orders for ${monthWindow(nextDate).key} (${used} used), ` +
              `so this order cannot be moved into that month.`,
            plan: effective.plan,
            planSource: effective.source,
          })
        );
        return NextResponse.json(r.body, { status: r.status });
      }
    }
  }

  // Fields that, if changed, require profit recomputation
  const MONETARY_FIELDS = [
    "grossRevenue", "discounts", "shippingRevenue", "shippingCost",
    "totalCogs", "transactionFees", "taxes", "refundAmount",
    "chargebackAmount", "adSpendAllocated",
  ] as const;

  const OTHER_FIELDS = ["orderNumber", "orderDate", "currency", "status", "customerEmail"] as const;

  let needsRecompute = false;

  for (const field of MONETARY_FIELDS) {
    if (body[field] !== undefined) {
      const val = Number(body[field]);
      if (!isNaN(val) && val >= 0) {
        order.set(field, val);
        needsRecompute = true;
      }
    }
  }

  for (const field of OTHER_FIELDS) {
    if (body[field] !== undefined) {
      if (field === "orderDate") {
        const d = new Date(body[field]);
        if (!isNaN(d.getTime())) order.set(field, d);
      } else if (field === "status") {
        const valid = ["pending", "fulfilled", "refunded", "cancelled"];
        if (valid.includes(body[field])) order.set(field, body[field]);
      } else if (field === "currency") {
        // Only a valid 3-letter code is ever stored. When the client
        // sends nothing, the order KEEPS its stored currency — deriving
        // from the session here would rewrite a synced (e.g. USD)
        // order's currency into the editor's display currency.
        const code = normalizeCurrencyCode(body[field]);
        if (code) order.set(field, code);
      } else {
        order.set(field, body[field]);
      }
    }
  }

  if (needsRecompute) {
    const profit = calcOrderProfit({
      grossRevenue: order.grossRevenue,
      discounts: order.discounts,
      shippingRevenue: order.shippingRevenue,
      shippingCost: order.shippingCost,
      totalCogs: order.totalCogs,
      transactionFees: order.transactionFees,
      taxes: order.taxes,
      refundAmount: order.refundAmount,
      chargebackAmount: order.chargebackAmount,
      adSpendAllocated: order.adSpendAllocated,
    });
    order.netRevenue = profit.netRevenue;
    order.netProfit = profit.netProfit;
    order.profitMargin = profit.netMargin;
  }

  await order.save();

  await logAudit({
    teamId: new mongoose.Types.ObjectId(session.teamId),
    userId: new mongoose.Types.ObjectId(session.userId),
    action: "order.updated",
    description: `Updated order ${order.orderNumber ?? order.externalId} — net profit ${order.currency ? formatCurrency(order.netProfit, order.currency) : order.netProfit.toFixed(2)}`,
    resourceType: "Order",
    resourceId: id,
  });

  return NextResponse.json({ success: true });
}

// ── DELETE /api/orders/[id] ───────────────────────────────────────────────────
// Hard-deletes the order. Requires write:data (owner/admin/member) —
// a viewer (read-only) gets 403.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const authed = await requireAuth(req, { permission: "write:data" });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  const { id } = await params;

  await connectDB();
  const order = await OrderModel.findOne({ _id: id, teamId: session.teamId });
  if (!order) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const label = order.orderNumber ?? order.externalId;
  await order.deleteOne();

  await logAudit({
    teamId: new mongoose.Types.ObjectId(session.teamId),
    userId: new mongoose.Types.ObjectId(session.userId),
    action: "order.deleted",
    description: `Deleted order ${label}`,
    resourceType: "Order",
    resourceId: id,
  });

  return NextResponse.json({ success: true });
}
