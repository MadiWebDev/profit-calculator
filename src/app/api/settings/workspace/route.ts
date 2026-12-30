/**
 * Workspace settings — GET returns the team's WorkspaceSettings
 * (defaults when none saved yet); PATCH upserts them. One document
 * per team, always team-scoped. Covers: fiscal month start, default
 * date range, profit-definition toggles, tax/VAT mode + rates,
 * reverse charge, reporting currency, display currency, FX source
 * + manual overrides.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth } from "@/lib/api-helpers";
import { parseBody, toObjectId } from "@/lib/validation";
import { connectDB } from "@/lib/db";
import WorkspaceSettingsModel from "@/models/WorkspaceSettings";
import { getReportBaseCurrency } from "@/lib/report-currency";

const PatchSchema = z.object({
  fiscalMonthStartDay: z.number().int().min(1).max(28).optional(),
  defaultDateRangeDays: z.number().int().min(7).max(365).optional(),
  includeShippingRevenueInProfit: z.boolean().optional(),
  includeTaxesInProfit: z.boolean().optional(),
  includeAdSpendInProfit: z.boolean().optional(),
  taxMode: z.enum(["exclusive", "inclusive"]).optional(),
  reverseCharge: z.boolean().optional(),
  vatRates: z.array(z.object({ country: z.string().max(100), rate: z.number().min(0).max(100) })).max(100).optional(),
  reportingCurrency: z.string().length(3).optional(),
  // Display currency (header switcher): what money figures are shown
  // in. Upper-cased on write; the client falls back to reportingCurrency
  // for documents saved before this field existed.
  displayCurrency: z.string().trim().length(3).regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase()).optional(),
  fxSource: z.string().max(200).optional(),
  fxOverrides: z.array(z.object({ currency: z.string().length(3), rate: z.number().min(0), effectiveFrom: z.string() })).max(50).optional(),
}).strict();

export async function GET(req: Request) {
  const authed = await requireAuth(req, { rateLimitKey: "workspace-settings-get" });
  if (authed instanceof NextResponse) return authed;
  await connectDB();
  const doc = await WorkspaceSettingsModel.findOne({ teamId: toObjectId(authed.session.teamId) }).lean();
  // A team with no saved workspace settings has no saved reporting
  // currency either: default it to the team's report base currency
  // (most common store currency, else the team's own currency)
  // instead of a hardcoded USD.
  const defaults = {
    fiscalMonthStartDay: 1, defaultDateRangeDays: 30,
    includeShippingRevenueInProfit: true, includeTaxesInProfit: false, includeAdSpendInProfit: true,
    taxMode: "exclusive", reverseCharge: false, vatRates: [], reportingCurrency: await getReportBaseCurrency(authed.session.teamId),
    fxSource: "currencyapi.net", fxOverrides: [],
  };
  if (!doc) return NextResponse.json({ settings: { ...defaults, displayCurrency: null } });
  // displayCurrency is returned RAW — null when the team never chose
  // one. Do NOT default it to USD or fall back to reportingCurrency
  // here: a defaulted value would look like an explicit team choice
  // and block location auto-detect (CurrencyContext) for teams that
  // never picked a currency. The display precedence falls back to
  // the reporting currency itself (below geo), so nothing is lost —
  // and teams that DID set a display currency (doc has the field)
  // keep seeing exactly that value.
  const d = doc as { reportingCurrency?: string; reportingCurrencyExplicit?: boolean; displayCurrency?: string };
  // reportingCurrency in the response is the EFFECTIVE base: the
  // explicitly saved value when the team chose one on the Currency
  // page, otherwise the computed report base (most-common store
  // currency). A legacy stamped "USD" on a doc whose
  // reportingCurrencyExplicit is false must never surface here —
  // it was a schema default, not a choice.
  const effectiveReporting =
    d.reportingCurrencyExplicit === true && typeof d.reportingCurrency === "string" && /^[A-Z]{3}$/.test(d.reportingCurrency.trim())
      ? d.reportingCurrency.trim().toUpperCase()
      : defaults.reportingCurrency;
  return NextResponse.json({
    settings: {
      ...defaults,
      ...doc,
      reportingCurrency: effectiveReporting,
      displayCurrency: d.displayCurrency ?? null,
    },
  });
}

export async function PATCH(req: Request) {
  const authed = await requireAuth(req, { rateLimitKey: "workspace-settings-patch", permission: "write:data" });
  if (authed instanceof NextResponse) return authed;
  const parsed = await parseBody(req, PatchSchema);
  if ("response" in parsed) return parsed.response;
  const b = parsed.data;
  await connectDB();
  const update: Record<string, unknown> = { ...b };
  if (b.reportingCurrency) {
    // Only the Currency page sends reportingCurrency (General/Tax
    // never do): a present value is an explicit choice, so it governs
    // report aggregation from now on (see getReportBaseCurrency).
    update.reportingCurrency = b.reportingCurrency.toUpperCase();
    update.reportingCurrencyExplicit = true;
  }
  if (b.fxOverrides) {
    update.fxOverrides = b.fxOverrides.map((o) => ({ ...o, effectiveFrom: new Date(o.effectiveFrom) }));
  }
  const doc = await WorkspaceSettingsModel.findOneAndUpdate(
    { teamId: toObjectId(authed.session.teamId) },
    { $set: { teamId: toObjectId(authed.session.teamId), ...update } },
    { upsert: true, new: true },
  );
  return NextResponse.json({ settings: doc });
}
