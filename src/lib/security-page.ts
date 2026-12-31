/**
 * Pure helpers for the dashboard security page: human-readable event
 * labels, friendly device names from user-agent strings, and relative
 * time. Kept out of the component so they are unit-testable (the repo
 * has no component-test setup).
 */
import type { SecurityEventType } from "@/models/SecurityEvent";

export const SECURITY_EVENT_LABELS: Record<SecurityEventType, string> = {
  login_success: "Signed in",
  login_failure: "Failed sign-in attempt",
  login_lockout: "Sign-in locked after repeated failures",
  two_factor_enabled: "Two-factor authentication turned on",
  two_factor_disabled: "Two-factor authentication turned off",
  two_factor_failed: "Wrong two-factor code entered",
  recovery_code_used: "Recovery code used",
  session_revoked: "Session signed out",
  sessions_revoked_all: "All sessions signed out",
  password_changed: "Password changed",
  api_key_created: "API key created",
  api_key_revoked: "API key revoked",
  api_key_anomaly: "Unusual API key activity",
  permission_denied: "Access denied (permission check)",
  webhook_signature_failed: "Webhook signature check failed",
  token_refresh_failed: "Session token refresh failed",
  mass_export: "Large data export",
  data_export_requested: "Data export requested",
  data_deletion_requested: "Data deletion requested",
  data_deletion_completed: "Data deletion completed",
  new_device_login: "Sign-in from a new device",
  impossible_travel_flag: "Sign-ins from far-apart places in a short time",
  invite_created: "Team invite sent",
  invite_accepted: "Team invite accepted",
  member_removed: "Team member removed",
  owner_transferred: "Workspace ownership transferred",
  gdpr_request: "Privacy (GDPR) request",
  review_moderated: "Review moderated by an admin",
  review_deleted: "Review deleted by an admin",
};

/** Label for any event type string; unknown types are prettified, never raw. */
export function securityEventLabel(type: string): string {
  const known = SECURITY_EVENT_LABELS[type as SecurityEventType];
  if (known) return known;
  const words = type.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Security event";
}

export interface DeviceDescription {
  browser: string;
  os: string;
  label: string; // "Chrome on Windows"
  isMobile: boolean;
}

/** Friendly browser/OS from a user-agent string. Order matters: Edge and
 * Opera UAs also contain "Chrome", Chrome UAs also contain "Safari". */
export function describeDevice(userAgent?: string | null): DeviceDescription {
  const ua = userAgent ?? "";
  const browser =
    /Edg\//.test(ua) ? "Edge" :
    /OPR\/|Opera/.test(ua) ? "Opera" :
    /SamsungBrowser/.test(ua) ? "Samsung Internet" :
    /Firefox\/|FxiOS/.test(ua) ? "Firefox" :
    /CriOS|Chrome\//.test(ua) ? "Chrome" :
    /Safari\//.test(ua) ? "Safari" :
    "Unknown browser";
  const os =
    /iPhone/.test(ua) ? "iPhone" :
    /iPad/.test(ua) ? "iPad" :
    /Android/.test(ua) ? "Android" :
    /Windows/.test(ua) ? "Windows" :
    /Mac OS X|Macintosh/.test(ua) ? "Mac" :
    /Linux/.test(ua) ? "Linux" :
    "unknown device";
  const isMobile = /iPhone|iPad|Android|Mobile/.test(ua);
  const label =
    browser === "Unknown browser" && os === "unknown device"
      ? "Unknown device"
      : `${browser} on ${os}`;
  return { browser, os, label, isMobile };
}

/** "just now", "5 minutes ago", "3 days ago" — falls back to a date. */
export function relativeTime(iso: string, nowMs: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const diffSec = Math.floor((nowMs - then) / 1000);
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return mins === 1 ? "1 minute ago" : `${mins} minutes ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return days === 1 ? "1 day ago" : `${days} days ago`;
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric", month: "short", year: "numeric",
  });
}
