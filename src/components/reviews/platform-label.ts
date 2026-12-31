import { STORE_PLATFORM_IDS, STORE_PLATFORMS } from "@/lib/store-platforms";

/**
 * Platforms a reviewer can pick: every store platform + other/none.
 * Mirrors REVIEW_PLATFORMS in src/lib/reviews.ts — duplicated here so
 * client bundles never pull in that module's zod schemas.
 */
export const REVIEW_PLATFORM_OPTIONS: { id: string; label: string }[] = [
  ...STORE_PLATFORM_IDS.map((id) => ({ id, label: STORE_PLATFORMS[id].label })),
  { id: "other", label: "Another platform" },
  { id: "none", label: "No store yet" },
];

export function reviewPlatformLabel(id: string): string {
  return REVIEW_PLATFORM_OPTIONS.find((p) => p.id === id)?.label ?? id;
}
