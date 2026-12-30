/**
 * Activation funnel aggregation (internal, first-party only).
 *
 * Stages, in order:
 *   signup             — User.createdAt (per user)
 *   store_connected    — first Store.createdAt per team
 *   cogs_entered       — first COGS signal per team (CogsRule,
 *                        ProductEvent cogs_saved, or a product with
 *                        costs; see admin funnel page for sources)
 *   first_profit_viewed— ProductEvent (recorded when a team with
 *                        orders first opens the Overview)
 *   paid               — first Subscription.createdAt per team
 *
 * Weekly counts = stage events occurring in that ISO week (Mon UTC).
 * Medians = time between stages for teams that completed both,
 * all-time. Pure functions over {teamId, at} rows so they are
 * unit-testable without a database.
 */

export interface StageEvent {
  teamId: string;
  at: Date;
}

export const FUNNEL_STAGES = [
  "signup",
  "store_connected",
  "cogs_entered",
  "first_profit_viewed",
  "paid",
] as const;

export type FunnelStage = (typeof FUNNEL_STAGES)[number];

/** Earliest event per team. */
export function firstPerTeam(events: StageEvent[]): Map<string, Date> {
  const map = new Map<string, Date>();
  for (const e of events) {
    const cur = map.get(e.teamId);
    if (!cur || e.at < cur) map.set(e.teamId, e.at);
  }
  return map;
}

/** Monday 00:00 UTC of the week containing `d`, as YYYY-MM-DD. */
export function weekKey(d: Date): string {
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = (utc.getUTCDay() + 6) % 7; // Mon=0
  utc.setUTCDate(utc.getUTCDate() - dow);
  return utc.toISOString().slice(0, 10);
}

export interface FunnelWeek {
  week: string;
  counts: Record<FunnelStage, number>;
}

/**
 * Weekly stage counts for the last `weeks` weeks ending with the
 * week containing `now`. Signup counts users; other stages count
 * teams reaching the stage that week (first occurrence).
 */
export function weeklyFunnel(
  signups: Date[],
  firstByStage: Partial<Record<Exclude<FunnelStage, "signup">, Map<string, Date>>>,
  now: Date,
  weeks = 8,
): FunnelWeek[] {
  const rows: FunnelWeek[] = [];
  const thisWeek = new Date(`${weekKey(now)}T00:00:00Z`);
  for (let i = weeks - 1; i >= 0; i--) {
    const start = new Date(thisWeek.getTime() - i * 7 * 86_400_000);
    rows.push({
      week: start.toISOString().slice(0, 10),
      counts: {
        signup: 0,
        store_connected: 0,
        cogs_entered: 0,
        first_profit_viewed: 0,
        paid: 0,
      },
    });
  }
  const byWeek = new Map(rows.map((r) => [r.week, r]));
  for (const at of signups) {
    const row = byWeek.get(weekKey(at));
    if (row) row.counts.signup += 1;
  }
  for (const stage of FUNNEL_STAGES.slice(1) as Exclude<FunnelStage, "signup">[]) {
    const firsts = firstByStage[stage];
    if (!firsts) continue;
    for (const at of firsts.values()) {
      const row = byWeek.get(weekKey(at));
      if (row) row.counts[stage] += 1;
    }
  }
  return rows;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface StageDuration {
  /** Median hours between the two stages, null when no team completed both. */
  medianHours: number | null;
  teams: number;
}

/** Median time from stage A to stage B across teams that did both (B after A). */
export function stageDuration(
  a: Map<string, Date>,
  b: Map<string, Date>,
): StageDuration {
  const hours: number[] = [];
  for (const [teamId, aAt] of a) {
    const bAt = b.get(teamId);
    if (!bAt || bAt < aAt) continue;
    hours.push((bAt.getTime() - aAt.getTime()) / 3_600_000);
  }
  return { medianHours: median(hours), teams: hours.length };
}
