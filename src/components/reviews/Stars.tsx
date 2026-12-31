import { Star } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Read-only star row. The whole row is one image for screen readers:
 * "Rated X out of 5" (X may be a decimal average).
 */
export function Stars({
  rating,
  className,
  starClassName = "h-4 w-4",
}: {
  rating: number;
  className?: string;
  starClassName?: string;
}) {
  const label = `Rated ${Number.isInteger(rating) ? rating : rating.toFixed(1)} out of 5`;
  return (
    <span role="img" aria-label={label} className={cn("inline-flex items-center gap-0.5", className)}>
      {[1, 2, 3, 4, 5].map((star) => (
        <Star
          key={star}
          aria-hidden="true"
          className={cn(
            starClassName,
            star <= Math.round(rating)
              ? "fill-amber-400 text-amber-400"
              : "fill-transparent text-[var(--color-border)]",
          )}
        />
      ))}
    </span>
  );
}
