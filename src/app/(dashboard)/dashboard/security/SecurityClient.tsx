"use client";

/**
 * Security page — two-factor authentication, sessions/devices, and
 * security events.
 *
 * Backed by existing routes:
 *   POST /api/auth/2fa/setup|enable|disable
 *   GET/POST /api/auth/sessions   (revoke one / revoke all)
 *   GET  /api/admin/security      (owner/admin only — manage:team)
 *
 * The 2FA QR code is generated locally in the browser (lazy-loaded
 * vendored encoder, src/lib/qr-code.ts); the secret never leaves the
 * device. No alert()/confirm() — inline errors and inline confirms.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ShieldCheck,
  ShieldAlert,
  KeyRound,
  MonitorSmartphone,
  Smartphone,
  Monitor,
  History,
  Copy,
  Check,
  Download,
  AlertTriangle,
  CheckCircle2,
  Lock,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ListSkeleton, StatsSkeleton } from "@/components/ui/skeleton";
import {
  securityEventLabel,
  describeDevice,
  relativeTime,
} from "@/lib/security-page";

interface EventRow { type: string; count: number }
interface RecentRow { type: string; at: string; ipTruncated?: string }
interface DeviceRow {
  id: string;
  userAgent?: string;
  ipTruncated?: string;
  country?: string;
  lastSeenAt: string;
  firstSeenAt?: string;
  revokedAt?: string;
  trustedUntil?: string;
  current?: boolean;
}

function errorBanner(message: string) {
  return (
    <div
      role="alert"
      className="flex items-center gap-2 rounded-lg bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-900 px-4 py-3 text-sm text-red-600 dark:text-red-400"
    >
      <AlertTriangle className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
      {message}
    </div>
  );
}

function successBanner(message: string) {
  return (
    <div
      role="status"
      className="flex items-center gap-2 rounded-lg bg-green-50 dark:bg-green-950 border border-green-200 dark:border-green-900 px-4 py-3 text-sm text-green-700 dark:text-green-400"
    >
      <CheckCircle2 className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
      {message}
    </div>
  );
}

export function SecurityClient({ twoFactorEnabled: initialTwoFactor }: { twoFactorEnabled: boolean }) {
  const [twoFactorEnabled, setTwoFactorEnabled] = useState(initialTwoFactor);
  const [byType, setByType] = useState<EventRow[]>([]);
  const [recent, setRecent] = useState<RecentRow[]>([]);
  const [eventsForbidden, setEventsForbidden] = useState(false);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 2FA setup flow
  const [setup, setSetup] = useState<{ otpauthUrl: string; secret: string } | null>(null);
  const [qr, setQr] = useState<boolean[][] | null>(null);
  const [setupCode, setSetupCode] = useState("");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [recoverySaved, setRecoverySaved] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  // Disable 2FA flow
  const [showDisable, setShowDisable] = useState(false);
  const [disablePassword, setDisablePassword] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [disableError, setDisableError] = useState<string | null>(null);

  // Session revoke inline confirms: device id, or "all"
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);

  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [sec, dev] = await Promise.all([
        fetch("/api/admin/security"),
        fetch("/api/auth/sessions"),
      ]);
      if (sec.ok) {
        const j = await sec.json();
        setByType(j.byType ?? []);
        setRecent(j.recent ?? []);
        setEventsForbidden(false);
      } else if (sec.status === 403) {
        // Events are owner/admin-only; members get an honest note
        // instead of a silently empty list.
        setEventsForbidden(true);
      }
      if (dev.ok) {
        const j = await dev.json();
        setDevices(j.devices ?? []);
      } else {
        setLoadError("Could not load your sessions. Please try again.");
      }
    } catch {
      setLoadError("Could not load security data. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  /* eslint-disable react-hooks/set-state-in-effect -- initial data load on mount; no SSR alternative for an authenticated fetch */
  useEffect(() => {
    load();
  }, [load]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // Generate the QR matrix locally once a setup secret exists. The
  // encoder is lazy-loaded so it stays out of the initial bundle.
  useEffect(() => {
    if (!setup?.otpauthUrl) {
      setQr(null);
      return;
    }
    let cancelled = false;
    import("@/lib/qr-code")
      .then((m) => {
        if (!cancelled) setQr(m.qrMatrix(setup.otpauthUrl));
      })
      .catch(() => {
        if (!cancelled) setQr(null);
      });
    return () => {
      cancelled = true;
    };
  }, [setup?.otpauthUrl]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(null), 2000);
    } catch {
      setSetupError("Copy failed — select the text and copy it manually.");
    }
  };

  const startSetup = async () => {
    setBusy("setup");
    setSetupError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/auth/2fa/setup", { method: "POST" });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.otpauthUrl && j.secret) {
        setSetup({ otpauthUrl: j.otpauthUrl, secret: j.secret });
        setSetupCode("");
      } else {
        setSetupError(j.error ?? "Could not start setup. Please try again.");
      }
    } catch {
      setSetupError("Could not start setup. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  };

  const enable = async () => {
    setBusy("enable");
    setSetupError(null);
    try {
      const res = await fetch("/api/auth/2fa/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: setupCode.trim() }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(j.recoveryCodes)) {
        setTwoFactorEnabled(true);
        setRecoveryCodes(j.recoveryCodes);
        setRecoverySaved(false);
        setSetup(null);
        setSetupCode("");
      } else {
        setSetupError(
          j.error === "Invalid code"
            ? "That code didn't match. Check your authenticator app — codes change every 30 seconds — and try the newest one."
            : j.error ?? "Could not turn on two-factor authentication. Please try again.",
        );
      }
    } catch {
      setSetupError("Could not turn on two-factor authentication. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  };

  const disable = async () => {
    setBusy("disable");
    setDisableError(null);
    try {
      const res = await fetch("/api/auth/2fa/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: disablePassword, code: disableCode.trim() }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok) {
        setTwoFactorEnabled(false);
        setShowDisable(false);
        setDisablePassword("");
        setDisableCode("");
        setNotice("Two-factor authentication is now off. Your recovery codes no longer work.");
      } else {
        setDisableError(
          j.error === "Invalid password"
            ? "That password isn't correct."
            : j.error === "Invalid code"
              ? "That code didn't match. Try the newest code from your authenticator app."
              : j.error ?? "Could not turn off two-factor authentication. Please try again.",
        );
      }
    } catch {
      setDisableError("Could not turn off two-factor authentication. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  };

  const downloadRecoveryCodes = () => {
    if (!recoveryCodes) return;
    const text = [
      "GetProfitCalc recovery codes",
      "Each code works once if you lose access to your authenticator app.",
      "Keep this file somewhere safe and private.",
      "",
      ...recoveryCodes,
      "",
    ].join("\n");
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "getprofitcalc-recovery-codes.txt";
    a.click();
    URL.revokeObjectURL(url);
  };

  const revoke = async (deviceId: string) => {
    setBusy(`revoke:${deviceId}`);
    setNotice(null);
    try {
      const res = await fetch("/api/auth/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId }),
      });
      if (res.ok) {
        setDevices((d) =>
          d.map((x) =>
            x.id === deviceId
              ? { ...x, revokedAt: new Date().toISOString(), trustedUntil: undefined, current: false }
              : x,
          ),
        );
        setNotice("That session has been signed out.");
      } else {
        setNotice("Could not sign out that session. Please try again.");
      }
    } catch {
      setNotice("Could not sign out that session. Check your connection and try again.");
    } finally {
      setBusy(null);
      setConfirmRevoke(null);
    }
  };

  const revokeAll = async () => {
    setBusy("revoke-all");
    try {
      const res = await fetch("/api/auth/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revokeAll: true }),
      });
      if (res.ok) {
        setDevices((d) =>
          d.map((x) => ({ ...x, revokedAt: x.revokedAt ?? new Date().toISOString(), current: false })),
        );
        setNotice("All sessions signed out. You'll need to sign in again on every device, including this one.");
      } else {
        setNotice("Could not sign out all sessions. Please try again.");
      }
    } catch {
      setNotice("Could not sign out all sessions. Check your connection and try again.");
    } finally {
      setBusy(null);
      setConfirmRevoke(null);
    }
  };

  const activeDevices = devices.filter((d) => !d.revokedAt);
  const lastEvent = recent[0] ?? null;

  const header = (
    <div className="flex items-center gap-3">
      <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--color-primary)]/10 text-[var(--color-primary)]">
        <ShieldCheck className="h-5 w-5" aria-hidden="true" />
      </span>
      <div>
        <h1 className="text-2xl font-bold text-[var(--color-foreground)]">Security</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Protect your account and see where you&apos;re signed in.
        </p>
      </div>
    </div>
  );

  if (loading) {
    return (
      <div className="space-y-6 max-w-3xl">
        {header}
        <StatsSkeleton count={3} />
        <ListSkeleton rows={4} />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-3xl">
      {header}

      {loadError && (
        <div className="space-y-3">
          {errorBanner(loadError)}
          <Button variant="outline" onClick={load}>Try again</Button>
        </div>
      )}
      {notice && successBanner(notice)}

      {/* Status summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <CardContent className="pt-5 space-y-1">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-[var(--color-muted-foreground)]">
              {twoFactorEnabled ? (
                <ShieldCheck className="h-3.5 w-3.5 text-green-600" aria-hidden="true" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5 text-amber-600" aria-hidden="true" />
              )}
              Two-factor
            </p>
            <p className="text-lg font-semibold text-[var(--color-foreground)]">
              {twoFactorEnabled ? "On" : "Off"}
            </p>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              {twoFactorEnabled
                ? "A code is needed to sign in."
                : "Turn it on for a second layer of protection."}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5 space-y-1">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-[var(--color-muted-foreground)]">
              <MonitorSmartphone className="h-3.5 w-3.5" aria-hidden="true" />
              Active sessions
            </p>
            <p className="text-lg font-semibold text-[var(--color-foreground)]">
              {activeDevices.length}
            </p>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              {devices.length === 0
                ? "No sessions recorded yet."
                : "Devices that can still access your account."}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5 space-y-1">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-[var(--color-muted-foreground)]">
              <History className="h-3.5 w-3.5" aria-hidden="true" />
              Last security event
            </p>
            <p className="text-lg font-semibold text-[var(--color-foreground)]">
              {eventsForbidden ? "—" : lastEvent ? relativeTime(lastEvent.at) : "None"}
            </p>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              {eventsForbidden
                ? "Visible to workspace owners and admins."
                : lastEvent
                  ? securityEventLabel(lastEvent.type)
                  : "Nothing recorded in the last 30 days."}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Two-factor authentication */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <KeyRound className="h-4 w-4" aria-hidden="true" />
            Two-factor authentication
            <Badge variant={twoFactorEnabled ? "default" : "outline"} className="text-xs">
              {twoFactorEnabled ? "On" : "Off"}
            </Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {recoveryCodes ? (
            <div className="space-y-4">
              {successBanner("Two-factor authentication is on.")}
              <div>
                <h3 className="text-sm font-semibold text-[var(--color-foreground)]">
                  Save your recovery codes
                </h3>
                <p className="text-sm text-[var(--color-muted-foreground)] mt-1">
                  If you lose your phone, each code lets you sign in once.
                  They are shown only now — save them somewhere safe and private.
                </p>
              </div>
              <ul
                className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-muted)]/40 p-4 font-mono text-sm text-[var(--color-foreground)]"
                aria-label="Recovery codes"
              >
                {recoveryCodes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => copyText("recovery", recoveryCodes.join("\n"))}
                >
                  {copied === "recovery" ? (
                    <Check className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
                  )}
                  {copied === "recovery" ? "Copied" : "Copy all codes"}
                </Button>
                <Button variant="outline" size="sm" onClick={downloadRecoveryCodes}>
                  <Download className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
                  Download as text file
                </Button>
              </div>
              <label className="flex items-start gap-2 text-sm text-[var(--color-foreground)] cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 accent-[var(--color-primary)]"
                  checked={recoverySaved}
                  onChange={(e) => setRecoverySaved(e.target.checked)}
                />
                I&apos;ve saved these codes somewhere safe.
              </label>
              <Button
                disabled={!recoverySaved}
                onClick={() => {
                  setRecoveryCodes(null);
                  setRecoverySaved(false);
                  setNotice("You're all set — two-factor authentication is protecting your account.");
                }}
              >
                Done
              </Button>
            </div>
          ) : setup ? (
            <div className="space-y-4">
              <ol className="list-decimal pl-5 space-y-1 text-sm text-[var(--color-muted-foreground)]">
                <li>Open your authenticator app (Google Authenticator, Authy, 1Password…).</li>
                <li>Scan the QR code, or type the secret key into the app.</li>
                <li>Enter the 6-digit code the app shows to finish.</li>
              </ol>
              <div className="flex flex-col sm:flex-row gap-5">
                {qr ? (
                  <div className="flex-shrink-0 self-start rounded-lg border border-[var(--color-border)] bg-white p-3">
                    <svg
                      viewBox={`0 0 ${qr.length + 8} ${qr.length + 8}`}
                      className="h-44 w-44"
                      role="img"
                      aria-label="QR code to scan with your authenticator app"
                    >
                      <rect width="100%" height="100%" fill="#ffffff" />
                      {qr.map((row, r) =>
                        row.map((dark, c) =>
                          dark ? (
                            <rect key={`${r}-${c}`} x={c + 4} y={r + 4} width="1" height="1" fill="#000000" />
                          ) : null,
                        ),
                      )}
                    </svg>
                  </div>
                ) : (
                  <p className="text-sm text-[var(--color-muted-foreground)]" role="status">
                    Preparing QR code…
                  </p>
                )}
                <div className="space-y-3 min-w-0">
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-muted-foreground)]">
                      Secret key (if you can&apos;t scan)
                    </p>
                    <div className="mt-1 flex items-center gap-2">
                      <code className="break-all rounded-md bg-[var(--color-muted)]/60 px-2.5 py-1.5 font-mono text-sm text-[var(--color-foreground)]">
                        {setup.secret}
                      </code>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => copyText("secret", setup.secret)}
                        aria-label="Copy secret key"
                      >
                        {copied === "secret" ? (
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span className="ml-1.5">{copied === "secret" ? "Copied" : "Copy"}</span>
                      </Button>
                    </div>
                  </div>
                  <p className="text-sm">
                    <a
                      href={setup.otpauthUrl}
                      className="text-[var(--color-primary)] underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] rounded"
                    >
                      On this phone? Open in authenticator app
                    </a>
                  </p>
                </div>
              </div>
              {setupError && errorBanner(setupError)}
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  enable();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="setup-code">Code from your app</Label>
                  <Input
                    id="setup-code"
                    value={setupCode}
                    onChange={(e) => setSetupCode(e.target.value.replace(/[^\d]/g, "").slice(0, 8))}
                    placeholder="123456"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]*"
                    className="w-36 font-mono tracking-widest"
                    aria-invalid={setupError ? true : undefined}
                  />
                </div>
                <Button type="submit" loading={busy === "enable"} loadingText="Turning on…" disabled={setupCode.length < 6}>
                  Turn on two-factor
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => {
                    setSetup(null);
                    setSetupError(null);
                    setSetupCode("");
                  }}
                >
                  Cancel
                </Button>
              </form>
            </div>
          ) : twoFactorEnabled ? (
            <div className="space-y-4">
              <p className="text-sm text-[var(--color-muted-foreground)]">
                Signing in needs your password <strong className="text-[var(--color-foreground)]">and</strong> a
                code from your authenticator app. Keep your recovery codes somewhere safe — each works once.
              </p>
              {!showDisable ? (
                <Button variant="outline" onClick={() => setShowDisable(true)}>
                  Turn off two-factor authentication
                </Button>
              ) : (
                <form
                  className="space-y-4 rounded-lg border border-red-200 dark:border-red-900 bg-red-50/60 dark:bg-red-950/40 p-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    disable();
                  }}
                >
                  <div className="flex gap-2">
                    <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5 text-red-600" aria-hidden="true" />
                    <p className="text-sm text-[var(--color-foreground)]">
                      Turning this off makes your account easier to break into, and your
                      recovery codes will stop working. Enter your password and a current
                      code to confirm it&apos;s you.
                    </p>
                  </div>
                  {disableError && errorBanner(disableError)}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="disable-password">Password</Label>
                      <Input
                        id="disable-password"
                        type="password"
                        value={disablePassword}
                        onChange={(e) => setDisablePassword(e.target.value)}
                        autoComplete="current-password"
                        aria-invalid={disableError ? true : undefined}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="disable-code">Code from your app</Label>
                      <Input
                        id="disable-code"
                        value={disableCode}
                        onChange={(e) => setDisableCode(e.target.value.replace(/[^\d]/g, "").slice(0, 8))}
                        placeholder="123456"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]*"
                        className="font-mono tracking-widest"
                        aria-invalid={disableError ? true : undefined}
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="submit"
                      variant="destructive"
                      loading={busy === "disable"}
                      loadingText="Turning off…"
                      disabled={!disablePassword || disableCode.length < 6}
                    >
                      Yes, turn it off
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busy !== null}
                      onClick={() => {
                        setShowDisable(false);
                        setDisableError(null);
                        setDisablePassword("");
                        setDisableCode("");
                      }}
                    >
                      Keep it on
                    </Button>
                  </div>
                </form>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-[var(--color-muted-foreground)]">
                Add a second step when you sign in: after your password, you&apos;ll enter a
                6-digit code from an authenticator app on your phone. Even if someone learns
                your password, they can&apos;t get in without your phone.
              </p>
              {setupError && errorBanner(setupError)}
              <Button onClick={startSetup} loading={busy === "setup"} loadingText="Setting up…">
                Set up two-factor authentication
              </Button>
            </div>
          )}
          <p className="text-xs text-[var(--color-muted-foreground)]">
            Passkeys aren&apos;t available yet — authenticator-app codes are the second factor today.
          </p>
        </CardContent>
      </Card>

      {/* Sessions & devices */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <MonitorSmartphone className="h-4 w-4" aria-hidden="true" />
            Sessions &amp; devices
            <Badge variant="outline" className="text-xs">{activeDevices.length} active</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {devices.length === 0 ? (
            <p className="px-5 py-6 text-sm text-[var(--color-muted-foreground)]">
              No sessions recorded yet. Devices appear here after you sign in
              with two-factor authentication.
            </p>
          ) : (
            <div className="divide-y divide-[var(--color-border)]">
              {devices.map((d) => {
                const device = describeDevice(d.userAgent);
                const trusted = !!d.trustedUntil && new Date(d.trustedUntil).getTime() > Date.now();
                return (
                  <div key={d.id} className="flex items-center gap-3 px-5 py-3.5">
                    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--color-primary)]/10 text-[var(--color-primary)] flex-shrink-0">
                      {device.isMobile ? (
                        <Smartphone className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Monitor className="h-4 w-4" aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-[var(--color-foreground)]">
                        {device.label}
                        {d.current && <Badge className="text-xs">This device</Badge>}
                        {trusted && !d.revokedAt && (
                          <Badge variant="secondary" className="text-xs">Trusted</Badge>
                        )}
                        {d.revokedAt && (
                          <Badge variant="outline" className="text-xs">Signed out</Badge>
                        )}
                      </p>
                      <p className="text-xs text-[var(--color-muted-foreground)]">
                        Last seen {relativeTime(d.lastSeenAt)} (
                        {new Date(d.lastSeenAt).toLocaleString()})
                        {d.country ? ` · ${d.country}` : ""}
                        {d.ipTruncated ? ` · IP ${d.ipTruncated}` : ""}
                      </p>
                    </div>
                    {!d.revokedAt &&
                      (confirmRevoke === d.id ? (
                        <span className="flex items-center gap-1.5 flex-shrink-0">
                          <Button
                            variant="destructive"
                            size="sm"
                            loading={busy === `revoke:${d.id}`}
                            loadingText="Signing out…"
                            onClick={() => revoke(d.id)}
                          >
                            Sign out
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => setConfirmRevoke(null)}
                          >
                            Keep
                          </Button>
                        </span>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          className="flex-shrink-0"
                          disabled={busy !== null}
                          onClick={() => setConfirmRevoke(d.id)}
                          aria-label={`Sign out ${device.label}`}
                        >
                          Sign out
                        </Button>
                      ))}
                  </div>
                );
              })}
            </div>
          )}
          <div className="border-t border-[var(--color-border)] px-5 py-4">
            {confirmRevoke === "all" ? (
              <div className="flex flex-wrap items-center gap-3">
                <p className="flex items-center gap-2 text-sm text-[var(--color-foreground)]">
                  <AlertTriangle className="h-4 w-4 text-red-600 flex-shrink-0" aria-hidden="true" />
                  This signs you out on <strong>every</strong> device, including this one.
                </p>
                <Button
                  variant="destructive"
                  size="sm"
                  loading={busy === "revoke-all"}
                  loadingText="Signing out…"
                  onClick={revokeAll}
                >
                  Yes, sign out everywhere
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => setConfirmRevoke(null)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null || activeDevices.length === 0}
                onClick={() => setConfirmRevoke("all")}
              >
                Sign out all sessions
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Security events */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <History className="h-4 w-4" aria-hidden="true" />
            Security events
            <span className="text-xs font-normal text-[var(--color-muted-foreground)]">
              last 30 days
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          {eventsForbidden ? (
            <p className="flex items-center gap-2 text-sm text-[var(--color-muted-foreground)]">
              <Lock className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
              Security events for the whole workspace are visible to workspace
              owners and admins. Ask an owner or admin if you need to review them.
            </p>
          ) : byType.length === 0 && recent.length === 0 ? (
            <p className="text-sm text-[var(--color-muted-foreground)]">
              No security events recorded in the last 30 days. Sign-ins, two-factor
              changes, and session sign-outs will appear here.
            </p>
          ) : (
            <>
              {byType.length > 0 && (
                <ul className="flex flex-wrap gap-2" aria-label="Event counts by type">
                  {byType.map((e) => (
                    <li key={e.type}>
                      <Badge variant="secondary" className="text-xs font-normal">
                        {securityEventLabel(e.type)} · {e.count}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
              {recent.length > 0 && (
                <div>
                  <h3 className="text-sm font-semibold text-[var(--color-foreground)] mb-2">
                    Recent activity
                  </h3>
                  <ul className="divide-y divide-[var(--color-border)]">
                    {recent.slice(0, 20).map((e, i) => (
                      <li
                        key={`${e.type}-${e.at}-${i}`}
                        className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5"
                      >
                        <span className="text-sm text-[var(--color-foreground)]">
                          {securityEventLabel(e.type)}
                          {e.ipTruncated && (
                            <span className="text-xs text-[var(--color-muted-foreground)]">
                              {" "}· IP {e.ipTruncated}
                            </span>
                          )}
                        </span>
                        <span className="text-xs text-[var(--color-muted-foreground)]">
                          {relativeTime(e.at)} · {new Date(e.at).toLocaleString()}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
