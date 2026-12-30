import { NextResponse } from "next/server";
import { withRateLimit } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/api-helpers";
import { checkEntitlement, monthWindow } from "@/lib/entitlements";
import { OrderCapTracker } from "@/lib/order-cap";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import TeamModel from "@/models/Team";
import OrderModel from "@/models/Order";
import { normalizeCurrencyCode, resolveOrderCurrency } from "@/lib/money-currency";
import { calcOrderProfit } from "@/lib/profit-engine";
import { logAudit } from "@/lib/audit";
import { logger, toLogError } from "@/lib/logger";
import Papa from "papaparse";
import mongoose from "mongoose";

function parseNum(v: unknown): number {
  const n = parseFloat(String(v ?? "0").replace(/[^0-9.-]/g, ""));
  return isNaN(n) ? 0 : n;
}

export async function POST(req: Request) {
  const rl = await withRateLimit(req, "strict", "orders-import");
  if (rl) return rl;

  // Requires write:data — a viewer (read-only) gets 403, like POST /api/orders.
  const authed = await requireAuth(req, { permission: "write:data" });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const storeName = (formData.get("storeName") as string) || "CSV Import";

    if (!file) return NextResponse.json({ error: "No file uploaded" }, { status: 400 });

    const text = await file.text();
    const { data, errors: parseErrors } = Papa.parse<Record<string, string>>(text, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => h.trim().toLowerCase().replace(/\s+/g, "_"),
    });
    if (parseErrors.length > 0) {
      logger.warn("CSV import: parse errors detected", {
        teamId: session.teamId,
        count: parseErrors.length,
        first: parseErrors[0]?.message,
      });
    }

    if (!data.length) return NextResponse.json({ error: "CSV is empty or malformed" }, { status: 400 });
    if (data.length > 50_000) return NextResponse.json({ error: "CSV exceeds 50,000 rows" }, { status: 413 });

    await connectDB();

    // Plan gates (Wave B2): csv.import is the boolean feature gate.
    // The monthly order cap is NOT an all-or-nothing row-count check:
    // each NEW row charges its own orderDate month via OrderCapTracker
    // and rows that fit import (partial import, reported honestly).
    const csvEnt = await checkEntitlement(session.teamId, "csv.import");
    if ("response" in csvEnt) return csvEnt.response;
    const tracker = await OrderCapTracker.forTeam(
      session.teamId,
      csvEnt.effective.limits.ordersPerMonth
    );

    // Team currency is a derivation source for rows without a currency
    // column (user display > team > store — see src/lib/money-currency.ts).
    const team = await TeamModel.findById(session.teamId).select("currency").lean();
    // The CSV store has no currency of its own: give it the currency the
    // user was working in, so it never silently becomes USD (and never
    // votes USD in the derivation's store step).
    const storeCurrency = resolveOrderCurrency({
      user: session.displayCurrency,
      team: team?.currency,
    });

    // Find or create the CSV store
    let store = await StoreModel.findOne({ teamId: session.teamId, platform: "csv_manual", name: storeName });
    if (!store) {
      // csv_manual stores are exempt from stores.connect (never counted
      // against the store cap) — create freely even at the limit.
      store = await StoreModel.create({
        teamId: session.teamId,
        name: storeName,
        platform: "csv_manual",
        ...(storeCurrency ? { currency: storeCurrency } : {}),
        syncStatus: "idle",
        isActive: true,
      });
    } else {
      // Reactivate freely (cap-exempt); stamp a usable currency on
      // pre-default-removal rows.
      let dirty = false;
      if (!store.isActive) {
        store.isActive = true;
        dirty = true;
      }
      if (storeCurrency && !normalizeCurrencyCode(store.currency)) {
        store.currency = storeCurrency;
        dirty = true;
      }
      if (dirty) await store.save();
    }

    let imported = 0;
    let skipped = 0;
    let planLimitSkipped = 0;
    // First 10 skipped rows with plain reasons, so the seller can fix
    // their file instead of guessing from a bare count.
    const rowErrors: { row: number; reason: string }[] = [];
    const skipRow = (row: number, reason: string) => {
      skipped++;
      if (rowErrors.length < 10) rowErrors.push({ row, reason });
    };
    const teamOid = new mongoose.Types.ObjectId(session.teamId);

    for (const [rowIndex, row] of data.entries()) {
      const rowNumber = rowIndex + 2; // header is row 1
      try {
        const externalId = String(row.order_id ?? row.id ?? row.order_number ?? "").trim();
        if (!externalId) { skipRow(rowNumber, "missing order_id"); continue; }

        const orderDate = new Date(row.order_date ?? row.date ?? Date.now());
        if (isNaN(orderDate.getTime())) { skipRow(rowNumber, "order_date is not a valid date"); continue; }

        const grossRevenue    = parseNum(row.gross_revenue ?? row.revenue ?? row.sale_price);
        const discounts       = parseNum(row.discounts ?? row.discount);
        const shippingRevenue = parseNum(row.shipping_revenue ?? row.shipping_charged);
        const shippingCost    = parseNum(row.shipping_cost ?? row.fulfillment_cost);
        const totalCogs       = parseNum(row.cogs ?? row.cost_of_goods ?? row.product_cost);
        const transactionFees = parseNum(row.transaction_fees ?? row.fees ?? row.payment_fees);
        const taxes           = parseNum(row.taxes ?? row.tax);
        const refundAmount    = parseNum(row.refund_amount ?? row.refund);
        const chargebackAmount = parseNum(row.chargeback_amount ?? row.chargeback);
        const adSpendAllocated = parseNum(row.ad_spend_allocated ?? row.ad_spend);

        const profit = calcOrderProfit({
          grossRevenue, discounts, shippingRevenue, shippingCost,
          totalCogs, transactionFees, taxes, refundAmount,
          chargebackAmount, adSpendAllocated,
        });

        // No money without an explicit currency: a row's own currency
        // column wins, else the session derivation (user display > team
        // > store). A row with no usable currency anywhere is skipped,
        // never stored as USD.
        const currency = resolveOrderCurrency({
          sent: row.currency,
          user: session.displayCurrency,
          team: team?.currency,
          store: store.currency,
        });
        if (!currency) { skipRow(rowNumber, "no currency for this order — add a currency column"); continue; }

        const status = (["fulfilled","pending","refunded","cancelled"].includes(
          (row.status ?? "").trim().toLowerCase()
        )
          ? (row.status as string).trim().toLowerCase()
          : "fulfilled") as "fulfilled" | "pending" | "refunded" | "cancelled";

        // Partial import (Wave B2) + flip charge: a row counts against
        // its orderDate month's cap when it is NEW and non-cancelled,
        // when an existing CANCELLED order flips to a live status, or
        // when a counted order moves month — mirroring the orders/[id]
        // PATCH rule. Without the flip charge, importing unlimited
        // cancelled rows then re-importing them fulfilled bypassed the
        // cap entirely. Same-month updates of counted orders and
        // cancelled rows never charge.
        const existing = await OrderModel.findOne({
          teamId: teamOid,
          storeId: store._id,
          externalId,
        })
          .select("status orderDate")
          .lean();
        const wasCounted = !!existing && existing.status !== "cancelled";
        const willCount = status !== "cancelled";
        const monthChanges =
          !!existing &&
          monthWindow(orderDate).key !==
            monthWindow(new Date(existing.orderDate)).key;
        if (willCount && (!wasCounted || monthChanges)) {
          if (!tracker.tryConsume(orderDate, false)) {
            planLimitSkipped++;
            skipRow(rowNumber, "over your plan's monthly order limit for that month");
            continue;
          }
        }
        // Free the old slot when a counted order is cancelled or moves
        // month, so later rows in this same file see the true count.
        if (wasCounted && existing && (!willCount || monthChanges)) {
          tracker.release(new Date(existing.orderDate));
        }

        await OrderModel.findOneAndUpdate(
          { teamId: teamOid, storeId: store._id, externalId },
          {
            $set: {
              storeId: store._id,
              teamId: new mongoose.Types.ObjectId(session.teamId),
              externalId,
              orderNumber: row.order_number ?? externalId,
              orderDate,
              currency,
              grossRevenue, discounts,
              netRevenue: profit.netRevenue,
              totalCogs, shippingCost, shippingRevenue,
              transactionFees, taxes, refundAmount, chargebackAmount, adSpendAllocated,
              netProfit: profit.netProfit,
              profitMargin: profit.netMargin,
              customerEmail: row.customer_email ?? row.email ?? undefined,
              status,
              importedFrom: "csv",
            },
          },
          { upsert: true, new: true }
        );
        imported++;
      } catch {
        skipRow(rowNumber, "could not be imported — check this row's values");
      }
    }

    // Update store order count
    await StoreModel.findByIdAndUpdate(store._id, { $inc: { ordersCount: imported }, syncStatus: "idle", lastSyncAt: new Date() });

    await logAudit({
      teamId: new mongoose.Types.ObjectId(session.teamId),
      userId: new mongoose.Types.ObjectId(session.userId),
      action: "order.imported",
      description: `Imported ${imported} orders via CSV into store "${storeName}"`,
      metadata: { imported, skipped, planLimitSkipped },
    });

    return NextResponse.json({
      imported,
      // `errors` kept for existing clients; `skipped` is the same total.
      errors: skipped,
      skipped,
      planLimitSkipped,
      rowErrors,
      ...(planLimitSkipped > 0
        ? {
            message:
              `${imported} orders imported. ${planLimitSkipped} skipped: ` +
              `your plan's monthly order limit (${tracker.limit}/month) was ` +
              `reached for those orders' months. Upgrade to import the rest.`,
          }
        : {}),
    });
  } catch (err) {
    logger.error("CSV import failed", toLogError(err), { teamId: session.teamId });
    return NextResponse.json({ error: "Import failed" }, { status: 500 });
  }
}
