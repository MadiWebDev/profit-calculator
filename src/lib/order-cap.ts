/**
 * Order-cap accounting for imports and store syncs.
 *
 * Rule (Wave A decision): an order counts against the cap of its OWN
 * orderDate calendar month, using UTC month boundaries (team-timezone
 * months are future work). Cancelled orders never count. Updates to
 * existing orders are always allowed and consume nothing. A NEW order
 * in month M is allowed iff the team's existing non-cancelled count
 * in M is below the plan limit (limit -1 = unlimited).
 *
 * Why per-orderDate-month: backfilling history is fair (up to the
 * limit for each historical month, not one giant current-month
 * bill), and it is non-bypassable — re-dating or splitting an import
 * cannot manufacture extra allowance in any month.
 *
 * Usage in a sync/import loop:
 *
 *   const tracker = await OrderCapTracker.forTeam(teamId, limits.ordersPerMonth);
 *   for (const incoming of orders) {
 *     const existing = await findExisting(incoming);
 *     if (!existing && incoming.status !== "cancelled" &&
 *         !tracker.tryConsume(incoming.orderDate, false)) {
 *       continue; // over cap for that month — counted in tracker.skipped
 *     }
 *     await upsert(incoming);
 *   }
 *
 * Caller rules:
 *  - Only NEW, non-cancelled orders consume cap. Pass isExisting=true
 *    (or skip the tracker) for updates and for cancelled inserts —
 *    cancelled orders never count, so they are never blocked.
 *    Flips: merchant-controlled paths (CSV import, order PATCH) charge
 *    the cap when a cancelled order flips to a live status or a counted
 *    order moves month, and release() the old slot. Platform sync paths
 *    treat existing orders as updates (statuses there are not
 *    merchant-controlled).
 *  - A new order with an unparseable orderDate is refused (counted
 *    as skipped): it cannot be assigned to a month, and letting it
 *    through would be a cap bypass.
 */
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import OrderModel from "@/models/Order";
import { monthWindow } from "@/lib/entitlements";

export class OrderCapTracker {
  /** Plan orders-per-month limit (-1 = unlimited). */
  readonly limit: number;
  /** Non-cancelled counts per UTC month key ("YYYY-MM"), incl. this run. */
  private readonly counts: Map<string, number>;
  private skippedCount = 0;
  private acceptedCount = 0;

  /**
   * Pure constructor (unit-testable without a DB): seed with existing
   * per-month non-cancelled counts keyed "YYYY-MM" (UTC).
   */
  constructor(limit: number, counts: ReadonlyMap<string, number> = new Map()) {
    this.limit = limit;
    this.counts = new Map(counts);
  }

  /**
   * Load a team's existing per-month counts (non-cancelled orders,
   * grouped by orderDate year-month in UTC) and build a tracker.
   * A malformed teamId loads zero counts instead of throwing.
   */
  static async forTeam(teamId: string, limit: number): Promise<OrderCapTracker> {
    if (!mongoose.Types.ObjectId.isValid(teamId)) {
      return new OrderCapTracker(limit);
    }
    await connectDB();
    const rows = await OrderModel.aggregate<{
      _id: { year: number; month: number };
      count: number;
    }>([
      {
        $match: {
          teamId: new mongoose.Types.ObjectId(teamId),
          status: { $ne: "cancelled" },
        },
      },
      {
        $group: {
          _id: {
            year: { $year: { date: "$orderDate", timezone: "UTC" } },
            month: { $month: { date: "$orderDate", timezone: "UTC" } },
          },
          count: { $sum: 1 },
        },
      },
    ]);
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = `${row._id.year}-${String(row._id.month).padStart(2, "0")}`;
      counts.set(key, row.count);
    }
    return new OrderCapTracker(limit, counts);
  }

  /** New orders refused this run because their month was at cap. */
  get skipped(): number {
    return this.skippedCount;
  }

  /** New orders accepted (cap consumed) this run. */
  get accepted(): number {
    return this.acceptedCount;
  }

  /** Current non-cancelled count for a month (Date or "YYYY-MM" key). */
  countFor(month: Date | string): number {
    const key = typeof month === "string" ? month : monthWindow(month).key;
    return this.counts.get(key) ?? 0;
  }

  /** Remaining allowance for a month (Infinity when unlimited). */
  remainingFor(month: Date | string): number {
    if (this.limit === -1) return Infinity;
    return Math.max(0, this.limit - this.countFor(month));
  }

  /**
   * Try to admit one order. Existing-order updates always return
   * true and consume nothing. A new order consumes one unit of its
   * orderDate month iff that month is below the limit; otherwise it
   * is refused and `skipped` increments.
   */
  tryConsume(orderDate: Date, isExisting: boolean): boolean {
    if (isExisting) return true;
    if (!(orderDate instanceof Date) || Number.isNaN(orderDate.getTime())) {
      this.skippedCount += 1;
      return false;
    }
    const { key } = monthWindow(orderDate);
    const count = this.counts.get(key) ?? 0;
    if (this.limit !== -1 && count >= this.limit) {
      this.skippedCount += 1;
      return false;
    }
    this.counts.set(key, count + 1);
    this.acceptedCount += 1;
    return true;
  }

  /**
   * Give back one slot in an orderDate month (a counted order was
   * cancelled or moved to another month during this run). Floors at 0;
   * never makes counts negative.
   */
  release(orderDate: Date): void {
    if (!(orderDate instanceof Date) || Number.isNaN(orderDate.getTime())) return;
    const { key } = monthWindow(orderDate);
    const count = this.counts.get(key) ?? 0;
    if (count > 0) this.counts.set(key, count - 1);
  }
}
