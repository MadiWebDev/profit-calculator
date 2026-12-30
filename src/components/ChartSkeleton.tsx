/**
 * ChartSkeleton — shape-only placeholder while a dynamically imported
 * chart chunk loads. No numbers, no fake data: just bars/axes shapes
 * at the chart's height so layout does not shift.
 */
export function ChartSkeleton({ height = 240 }: { height?: number }) {
  return (
    <div
      aria-hidden="true"
      className="w-full animate-pulse rounded-lg bg-[var(--color-muted)]/60"
      style={{ height }}
    >
      <div className="flex h-full items-end gap-2 p-4">
        {[38, 55, 42, 68, 50, 76, 60, 84, 66, 92].map((h, i) => (
          <div
            key={i}
            className="flex-1 rounded-t bg-[var(--color-muted-foreground)]/20"
            style={{ height: `${h}%` }}
          />
        ))}
      </div>
    </div>
  );
}
