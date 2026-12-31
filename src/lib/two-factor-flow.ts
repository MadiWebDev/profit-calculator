/**
 * Loop guards for the 2FA login/setup pages.
 *
 * Root cause of the 2026-12-31 login loop: next-auth's `update`
 * function changes identity whenever session/loading state changes
 * (its useMemo deps are [session, loading]), and update() itself
 * flips loading. An effect depending on `update` therefore re-fires
 * after every update() call. On /auth/2fa-verify that re-ran the
 * trusted-device check forever, `checking` never cleared in the
 * trusted branch, the code form never rendered, and each cycle
 * soft-navigated to /dashboard — whose layout bounced the still-
 * pending session straight back. Blank page, endless bounce.
 *
 * The trusted-device skip is an optimization, never a trap: attempt
 * it at most once per mount, verify the returned session actually
 * cleared the pending flag, and otherwise fall through to the code
 * form (which also accepts recovery codes).
 */

/** One-shot guard: first tryAcquire() wins, later calls return false. */
export function createOnceGuard(): { tryAcquire: () => boolean } {
  let used = false;
  return {
    tryAcquire() {
      if (used) return false;
      used = true;
      return true;
    },
  };
}

// The app Session type does not declare the 2FA flags, so accept any
// session-shaped value and read the flags defensively.
type SessionLike = unknown;

function flags(session: SessionLike): {
  twoFactorPending?: boolean;
  twoFactorSetupRequired?: boolean;
} {
  const user = (session as { user?: Record<string, unknown> } | null | undefined)?.user;
  return {
    twoFactorPending: user?.twoFactorPending as boolean | undefined,
    twoFactorSetupRequired: user?.twoFactorSetupRequired as boolean | undefined,
  };
}

/** True only when the session returned by update() proves the flag cleared. */
export function twoFactorPendingCleared(session: SessionLike): boolean {
  return flags(session).twoFactorPending === false;
}

/** Setup page: both flags must be proven cleared before navigating. */
export function twoFactorSetupCleared(session: SessionLike): boolean {
  const f = flags(session);
  return f.twoFactorPending === false && f.twoFactorSetupRequired === false;
}

/**
 * After a trusted-device hit + session update: navigate only when the
 * update provably cleared the flag; anything else (update no-oped
 * while loading, returned undefined, flag still true) shows the form.
 */
export function decideAfterTrustedSkip(args: {
  trusted: boolean;
  updatedSession: SessionLike;
}): "navigate" | "show-form" {
  if (!args.trusted) return "show-form";
  return twoFactorPendingCleared(args.updatedSession) ? "navigate" : "show-form";
}
