/**
 * On-demand profit-summary PDF — GET /api/reports/pdf?days=30
 *                              POST /api/reports/pdf { days?: number }
 *
 * Plan gate: pdf.reports (Growth/Pro; trials on Growth limits pass).
 * Auth required. The PDF carries the same profit summary the
 * scheduled report sends (revenue, net profit, margin, orders, AOV),
 * converted into the team's base currency. The jsPDF layout mirrors
 * sendScheduledReportEmail in src/lib/email.ts (duplicated minimal —
 * email.ts is outside this change's ownership; keep the two in sync).
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth } from "@/lib/api-helpers";
import { checkEntitlement } from "@/lib/entitlements";
import { connectDB } from "@/lib/db";
import { parseBody, toObjectId } from "@/lib/validation";
import OrderModel from "@/models/Order";
import { summarizeOrders } from "@/lib/parity-reports";
import {
  convertAmount,
  getReportBaseCurrency,
  getReportRates,
} from "@/lib/report-currency";

const DaysSchema = z.number().int().min(1).max(366).default(30);
const PostSchema = z.object({ days: DaysSchema.optional() }).strict();

async function buildPdf(req: Request, days: number): Promise<Response> {
  const authed = await requireAuth(req, { rateLimitKey: "reports-pdf" });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  const ent = await checkEntitlement(session.teamId, "pdf.reports");
  if ("response" in ent) return ent.response;

  await connectDB();
  const to = new Date();
  const from = new Date(to.getTime() - days * 864e5);
  const docs = await OrderModel.find({
    teamId: toObjectId(session.teamId),
    orderDate: { $gte: from, $lte: to },
    status: { $ne: "cancelled" },
  }).lean();

  // Convert each order into the team base currency before totalling —
  // never sum mixed currencies 1:1 (same rule as scheduled reports).
  const base = await getReportBaseCurrency(session.teamId);
  const rates = await getReportRates(base);
  const totals = summarizeOrders(
    docs.map((o) => {
      const conv = (v?: number) => convertAmount(v ?? 0, o.currency, base, rates);
      return {
        currency: base,
        grossRevenue: conv(o.grossRevenue), discounts: conv(o.discounts), shippingRevenue: conv(o.shippingRevenue),
        shippingCost: conv(o.shippingCost), totalCogs: conv(o.totalCogs), transactionFees: conv(o.transactionFees),
        taxes: conv(o.taxes), refundAmount: conv(o.refundAmount), chargebackAmount: conv(o.chargebackAmount),
        adSpendAllocated: conv(o.adSpendAllocated), otherCosts: conv(o.otherCosts), packagingCost: conv(o.packagingCost),
        codFee: conv(o.codFee), subscriptionShare: conv(o.subscriptionShare), rtoLoss: conv(o.rtoLoss),
        expenseAllocation: conv(o.expenseAllocation), orderDate: o.orderDate, status: o.status,
      };
    })
  );

  const periodLabel = `${from.toISOString().slice(0, 10)}-to-${to.toISOString().slice(0, 10)}`;
  const f = (n: number) =>
    n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF();
  doc.setFontSize(16);
  doc.text("GetProfitCalc — Profit Report", 14, 20);
  doc.setFontSize(11);
  doc.text(`Period: ${periodLabel}`, 14, 30);
  doc.text(`Currency: ${base}`, 14, 38);
  doc.text(`Revenue: ${f(totals.revenue)}`, 14, 48);
  doc.text(`Net profit: ${f(totals.netProfit)}`, 14, 58);
  doc.text(`Net margin: ${totals.netMargin}%`, 14, 68);
  doc.text(`Orders: ${totals.orderCount}`, 14, 78);
  doc.text(`AOV: ${f(totals.aov)}`, 14, 88);
  const pdf = doc.output("arraybuffer");

  return new Response(pdf, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="profit-report-${periodLabel}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(req: Request) {
  const raw = new URL(req.url).searchParams.get("days");
  const parsed = DaysSchema.safeParse(raw === null ? undefined : Number(raw));
  if (!parsed.success) {
    return NextResponse.json({ error: "days must be an integer between 1 and 366" }, { status: 422 });
  }
  return buildPdf(req, parsed.data);
}

export async function POST(req: Request) {
  // Body is optional: an empty POST means the default 30-day report.
  const text = await req.clone().text().catch(() => "");
  if (!text.trim()) return buildPdf(req, 30);
  const parsed = await parseBody(req, PostSchema);
  if ("response" in parsed) return parsed.response;
  return buildPdf(req, parsed.data.days ?? 30);
}
