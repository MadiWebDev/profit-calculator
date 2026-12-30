import { describe, expect, it } from "vitest";
import {
  firstPerTeam,
  median,
  stageDuration,
  weekKey,
  weeklyFunnel,
} from "@/lib/funnel";

const d = (s: string) => new Date(s);

describe("funnel aggregation", () => {
  it("weekKey returns the Monday (UTC) of the week", () => {
    expect(weekKey(d("2026-12-30T15:00:00Z"))).toBe("2026-12-28"); // Wed -> Mon
    expect(weekKey(d("2026-12-28T00:00:00Z"))).toBe("2026-12-28");
    expect(weekKey(d("2027-01-03T23:59:00Z"))).toBe("2026-12-28"); // Sunday
  });

  it("firstPerTeam keeps the earliest event", () => {
    const map = firstPerTeam([
      { teamId: "a", at: d("2026-12-10T00:00:00Z") },
      { teamId: "a", at: d("2026-12-01T00:00:00Z") },
      { teamId: "b", at: d("2026-12-05T00:00:00Z") },
    ]);
    expect(map.get("a")?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(map.size).toBe(2);
  });

  it("weeklyFunnel buckets signups and first-stage events", () => {
    const weeks = weeklyFunnel(
      [d("2026-12-29T10:00:00Z"), d("2026-12-30T10:00:00Z"), d("2026-12-01T10:00:00Z")],
      {
        store_connected: new Map([["a", d("2026-12-30T12:00:00Z")]]),
        paid: new Map([["a", d("2026-12-31T12:00:00Z")]]),
      },
      d("2026-12-30T15:00:00Z"),
      2,
    );
    expect(weeks).toHaveLength(2);
    expect(weeks[1].week).toBe("2026-12-28");
    expect(weeks[1].counts).toMatchObject({ signup: 2, store_connected: 1, paid: 1, cogs_entered: 0 });
    expect(weeks[0].counts.signup).toBe(0); // Dec 1 is outside the 2-week window
  });

  it("median and stageDuration handle empty and out-of-order teams", () => {
    expect(median([])).toBeNull();
    expect(median([1, 3, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    const a = new Map([
      ["t1", d("2026-12-01T00:00:00Z")],
      ["t2", d("2026-12-01T00:00:00Z")],
      ["t3", d("2026-12-01T00:00:00Z")],
    ]);
    const b = new Map([
      ["t1", d("2026-12-02T00:00:00Z")], // 24h
      ["t2", d("2026-12-03T00:00:00Z")], // 48h
      ["t3", d("2026-11-30T00:00:00Z")], // before A — excluded
    ]);
    expect(stageDuration(a, b)).toEqual({ medianHours: 36, teams: 2 });
    expect(stageDuration(a, new Map())).toEqual({ medianHours: null, teams: 0 });
  });
});
