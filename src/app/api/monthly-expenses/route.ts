/**
 * Monthly Expenses — CRUD for recurring/one-off operating costs.
 * GET also returns the amount allocated into the requested period
 * (monthly amount prorated per calendar month, converted into the
 * report base currency — see parity-reports.ts) and profit before/
 * after operating expenses for that period. The same allocation is
 * deducted as an operating expense in P&L, so the two surfaces agree.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth } from "@/lib/api-helpers";
import { parseBody, fail, toObjectId } from "@/lib/validation";
import { connectDB } from "@/lib/db";
import { getReportContext, loadReportOrders } from "@/lib/report-server";
import { summarizeOrders } from "@/lib/parity-reports";
import { getAllocatedMonthlyExpenses } from "@/lib/monthly-expenses-server";
import MonthlyExpenseModel from "@/models/MonthlyExpense";
import { deriveMoneyCurrency } from "@/lib/money-currency-server";

const CreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(100),
  amount: z.number().min(0).max(1_000_000_000),
  // No silent USD default: when the client sends no currency, derive
  // it from the session (user display currency > team > store). The
  // write is rejected instead of stamped USD when nothing derives.
  currency: z.string().length(3).toUpperCase().optional(),
  startDate: z.string(),
  endDate: z.string().optional().nullable(),
  isRecurring: z.boolean().default(false),
  taxInclusive: z.boolean().default(false),
  allocation: z.enum(["per_day", "per_order", "by_revenue"]).default("per_day"),
  notes: z.string().max(500).optional(),
}).strict();

export async function GET(req: Request) {
  const ctxRes = await getReportContext(req, "monthly-expenses");
  if ("response" in ctxRes) return ctxRes.response;
  const ctx = ctxRes.ctx;
  await connectDB();
  const expenses = await MonthlyExpenseModel.find({ teamId: toObjectId(ctx.session.teamId), isActive: true }).sort({ startDate: -1 }).lean();
  // Allocated in the report base currency, prorated per calendar
  // month (a recurring expense no longer decays with age) and
  // converted from each expense's own currency — the same helper
  // P&L uses, so both surfaces agree.
  const { allocated } = await getAllocatedMonthlyExpenses(ctx);
  const orders = await loadReportOrders(ctx);
  const totals = summarizeOrders(orders);
  return NextResponse.json({
    expenses: expenses.map((e) => ({ ...e, id: e._id.toString() })),
    allocated,
    profitBeforeOpex: totals.netProfit,
    profitAfterOpex: Math.round((totals.netProfit - allocated) * 100) / 100,
    totals,
  });
}

export async function POST(req: Request) {
  const authed = await requireAuth(req, { rateLimitKey: "monthly-expenses-post", permission: "write:data" });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;
  const parsed = await parseBody(req, CreateSchema);
  if ("response" in parsed) return parsed.response;
  const b = parsed.data;
  await connectDB();
  const currency = b.currency ?? (await deriveMoneyCurrency({ userId: session.userId, teamId: session.teamId }));
  if (!currency) {
    return fail("Currency is required — set a display currency, a team currency, or connect a store", 400, "CURRENCY_REQUIRED");
  }
  const doc = await MonthlyExpenseModel.create({
    teamId: toObjectId(session.teamId),
    name: b.name, category: b.category, amount: b.amount, currency,
    startDate: new Date(b.startDate), endDate: b.endDate ? new Date(b.endDate) : null,
    isRecurring: b.isRecurring, taxInclusive: b.taxInclusive, allocation: b.allocation, notes: b.notes,
  });
  return NextResponse.json({ id: doc._id.toString() }, { status: 201 });
}
