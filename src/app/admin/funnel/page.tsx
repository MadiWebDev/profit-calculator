import { connectDB } from "@/lib/db";
import UserModel from "@/models/User";
import StoreModel from "@/models/Store";
import CogsRuleModel from "@/models/CogsRule";
import ProductModel from "@/models/Product";
import SubscriptionModel from "@/models/Subscription";
import ProductEventModel from "@/models/ProductEvent";
import {
  firstPerTeam,
  stageDuration,
  weeklyFunnel,
  type StageEvent,
} from "@/lib/funnel";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

/** Always fresh from the database — never statically prerendered. */
export const dynamic = "force-dynamic";

type FirstRow = { _id: unknown; firstAt: Date };

async function firstPerTeamAgg(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: any,
  match: Record<string, unknown>,
  dateField = "createdAt",
): Promise<Map<string, Date>> {
  const rows = (await model.aggregate([
    { $match: match },
    { $group: { _id: "$teamId", firstAt: { $min: `$${dateField}` } } },
  ])) as FirstRow[];
  return new Map(
    rows
      .filter((r) => r._id && r.firstAt)
      .map((r) => [String(r._id), new Date(r.firstAt)]),
  );
}

function mergeEarliest(
  ...maps: Map<string, Date>[]
): Map<string, Date> {
  const events: StageEvent[] = [];
  for (const m of maps) {
    for (const [teamId, at] of m) events.push({ teamId, at });
  }
  return firstPerTeam(events);
}

async function getFunnel() {
  await connectDB();
  const [users, stores, cogsRules, productsWithCosts, subs, events] =
    await Promise.all([
      UserModel.find().select("teamId createdAt").lean(),
      firstPerTeamAgg(StoreModel, {}),
      firstPerTeamAgg(CogsRuleModel, { cogs: { $gt: 0 } }),
      // Products whose costs were set outside the COGS Hub have no
      // rule/event; their last update is the only timestamp available
      // (approximate — noted in the UI).
      firstPerTeamAgg(
        ProductModel,
        { $or: [{ defaultCogs: { $gt: 0 } }, { "variantCogs.cogs": { $gt: 0 } }] },
        "updatedAt",
      ),
      firstPerTeamAgg(SubscriptionModel, {}),
      ProductEventModel.find().select("teamId type createdAt").lean(),
    ]);

  const signups = users.map((u) => new Date(u.createdAt as Date));
  const signupByTeam = firstPerTeam(
    users
      .filter((u) => u.teamId)
      .map((u) => ({ teamId: String(u.teamId), at: new Date(u.createdAt as Date) })),
  );

  const cogsSaved = firstPerTeam(
    events
      .filter((e) => e.type === "cogs_saved")
      .map((e) => ({ teamId: String(e.teamId), at: new Date(e.createdAt as Date) })),
  );
  const profitViewed = firstPerTeam(
    events
      .filter((e) => e.type === "first_profit_viewed")
      .map((e) => ({ teamId: String(e.teamId), at: new Date(e.createdAt as Date) })),
  );

  const cogsEntered = mergeEarliest(cogsRules, cogsSaved, productsWithCosts);

  const weeks = weeklyFunnel(
    signups,
    {
      store_connected: stores,
      cogs_entered: cogsEntered,
      first_profit_viewed: profitViewed,
      paid: subs,
    },
    new Date(),
    8,
  );

  return {
    weeks,
    totals: {
      signup: signups.length,
      store_connected: stores.size,
      cogs_entered: cogsEntered.size,
      first_profit_viewed: profitViewed.size,
      paid: subs.size,
    },
    durations: {
      signupToStore: stageDuration(signupByTeam, stores),
      storeToCogs: stageDuration(stores, cogsEntered),
      signupToCogs: stageDuration(signupByTeam, cogsEntered),
      signupToPaid: stageDuration(signupByTeam, subs),
    },
  };
}

function fmtHours(hours: number | null): string {
  if (hours === null) return "—";
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (hours < 48) return `${hours.toFixed(1)} h`;
  return `${(hours / 24).toFixed(1)} days`;
}

const STAGE_LABELS: Record<string, string> = {
  signup: "Signups",
  store_connected: "Store connected",
  cogs_entered: "COGS entered",
  first_profit_viewed: "First profit viewed",
  paid: "Paid",
};

export default async function AdminFunnelPage() {
  const { weeks, totals, durations } = await getFunnel();
  const stages = Object.keys(STAGE_LABELS);

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-bold text-[var(--color-foreground)]">
          Activation Funnel
        </h1>
        <p className="text-sm text-[var(--color-muted-foreground)] mt-1">
          First-party counts only. Signup = user created, store = first
          store per team, COGS = first cost rule / saved cost / product
          with costs, profit viewed = first Overview open with orders,
          paid = first subscription. Weekly cells count teams reaching
          the stage that week (signups count users).
        </p>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        {stages.map((stage) => (
          <Card key={stage}>
            <CardHeader className="pb-1">
              <CardTitle className="text-xs font-medium text-[var(--color-muted-foreground)]">
                {STAGE_LABELS[stage]} (all time)
              </CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold tabular-nums">
                {totals[stage as keyof typeof totals].toLocaleString()}
              </p>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Weekly counts (last 8 weeks)</CardTitle>
        </CardHeader>
        <CardContent className="p-0 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[var(--color-border)] text-left text-xs text-[var(--color-muted-foreground)]">
                <th className="px-4 py-2.5 font-semibold">Week of</th>
                {stages.map((stage) => (
                  <th key={stage} className="px-4 py-2.5 font-semibold">
                    {STAGE_LABELS[stage]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {weeks.map((w) => (
                <tr key={w.week} className="border-b border-[var(--color-border)]/50">
                  <td className="px-4 py-2.5 tabular-nums">{w.week}</td>
                  {stages.map((stage) => (
                    <td key={stage} className="px-4 py-2.5 tabular-nums">
                      {w.counts[stage as keyof typeof w.counts]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Median time between stages</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {[
            ["Signup → store connected", durations.signupToStore],
            ["Store connected → COGS entered", durations.storeToCogs],
            ["Signup → COGS entered", durations.signupToCogs],
            ["Signup → paid", durations.signupToPaid],
          ].map(([label, d]) => {
            const dur = d as { medianHours: number | null; teams: number };
            return (
              <div key={label as string} className="flex items-center justify-between gap-4">
                <span className="text-[var(--color-muted-foreground)]">{label as string}</span>
                <span className="font-semibold tabular-nums">
                  {fmtHours(dur.medianHours)}
                  <span className="ml-2 text-xs font-normal text-[var(--color-muted-foreground)]">
                    ({dur.teams} teams)
                  </span>
                </span>
              </div>
            );
          })}
          <p className="pt-2 text-xs text-[var(--color-muted-foreground)]">
            Note: teams whose only costs live on products (no COGS rule)
            use the product&apos;s last-update time, so COGS timing for
            those teams is approximate. Profit-viewed counting starts
            from when event recording shipped.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
