# Cancel subscription fix — 2026-12-16

## What was wrong (plain language)

Clicking **Cancel Subscription** in Settings showed "Failed to cancel
subscription" and did nothing.

The cancel code took whatever ID was stored on the account's subscription
record and sent it straight to Paddle, and turned *every* Paddle error into
that one generic message. On the affected account the record is a $0.00
Starter record with no renewal date — the fingerprint of a record created by
the checkout-sync path, which had a fallback that stored the **transaction
ID** (`txn_…`) as if it were the subscription ID (`sub_…`) whenever Paddle
had not linked a subscription yet. Paddle can only answer "not found" to a
cancel request for a transaction ID, so cancel failed forever. The
subscription webhook could not repair the record either: it upserts by
subscription ID, which collided with the unique team index on the bad row.

The same generic error also hid every other known state: already canceled,
already scheduled to cancel (e.g. via the Paddle portal), a paused
subscription (Paddle only allows immediate cancel for those), and any
live/sandbox environment mismatch. Nothing in the code wrote the plan amount
either, which is why Settings showed "$0.00/mo · Renews" with a blank date.

## What changed

- **`src/lib/cancel-subscription.ts` (new)** — the cancel decision flow,
  unit-tested without a database:
  - Already scheduled / already canceled → success with a clear message
    (idempotent; repeat clicks are safe).
  - Stored ID is not a `sub_…` ID, or Paddle says "not found" → look up the
    customer's real subscription at Paddle, repair the stored ID, and cancel
    that. If Paddle confirms there is no live subscription, the plan is
    ended locally with an honest message ("nothing to cancel at Paddle, no
    charges will be made, plan set to Free") — never a 500.
  - A real paid subscription is always canceled at Paddle first
    (`effective_from: next_billing_period`; paused subscriptions cancel
    immediately, as Paddle requires).
  - Paddle auth/config failures return a specific 502 and leave local state
    untouched; the Paddle status + error code are logged server-side.
- **`src/lib/billing.ts`** — typed `PaddleApiError` (status + code preserved);
  environment derived from the API key prefix (`pdl_live_…` → live,
  `pdl_sdbx_…` → sandbox) so one mismatched env var can no longer send
  server calls to the wrong Paddle environment; cancel refuses non-`sub_`
  IDs before calling Paddle; customer-subscription lookup added.
- **`src/app/api/billing/cancel/route.ts`** — thin route over the flow;
  persists the outcome, downgrades team/users to Free when the subscription
  has ended, keeps rate limit, auth, and audit logging.
- **`src/app/api/billing/sync/route.ts`** — the transaction-ID fallback is
  gone: if Paddle has not linked a subscription yet it returns 202 pending
  and lets the webhook provision the real row. Upsert is keyed by team so a
  legacy bad row is repaired in place; amount and billing period are stored.
- **`src/lib/paddle-webhooks.ts`** — subscription upsert repairs the team's
  existing row (instead of colliding with it) and stores the plan amount.
- **`src/app/api/billing/portal/route.ts` / `src/lib/paddle.ts`** — shared
  Paddle request helper and environment resolution; portal deep-link only
  with a real `sub_…` ID.
- **Settings UI** — no "$0.00" price or blank "Renews" date (segments are
  omitted until Paddle sync provides them); no Cancel button on an ended
  subscription; an explanation when no paid Paddle subscription is linked;
  the API's exact outcome message is shown and state refreshes in place.
- **`.env.example`** — documents that `NEXT_PUBLIC_PADDLE_ENV` must match the
  API key environment.
- **`src/lib/__tests__/cancel-subscription.test.ts`** — 20 tests: real cancel,
  already scheduled/canceled, portal-scheduled reconciliation, paused,
  transaction-ID record with nothing at Paddle, ID repair by customer
  lookup, wrong-environment 404 recovery, auth failure, renewal lock,
  request shape, environment derivation.

## Verification

- `tsc --noEmit`: clean.
- Production build: exit 0 (dummy local env, deleted after).
- New tests: 20/20. Billing-adjacent suites (paddle-init, paddle-pricing,
  paddle-ip): 41/41.
- Full suite: 983 passed, 137 skipped; 2 failed tests (pre-existing
  `oauth-state`, unrelated) and 15 DB test files failing on
  `mongodb-memory-server` binary parsing in this VM (pre-existing).
- Lint could not run: the repo ESLint config crashes on TypeScript 7
  (pre-existing, unrelated). Not claimed as verified.
- The live cancel endpoint was deliberately **not** called during the fix —
  that would cancel a real subscription.

## Owner checklist (Vercel)

No change is required for this fix to work. Worth confirming once:

1. `PADDLE_API_KEY` is the **live** key (`pdl_live_apikey_…`) and
   `NEXT_PUBLIC_PADDLE_ENV=production`. (Server calls now derive the
   environment from the key, but browser checkout still uses the env var.)
2. `NEXT_PUBLIC_PADDLE_CLIENT_TOKEN` is the live token (`live_…`).
3. Paddle dashboard → Notifications: the webhook destination points at
   `https://getprofitcalc.com/api/billing/webhook` and recent deliveries
   show success. If `subscription.created` deliveries have been failing,
   this fix also unblocks them for accounts with a legacy bad row.

## After deploy — how to verify

1. Open **Settings → Billing & Plan** on the affected account. The plan card
   should no longer show "$0.00/mo · Renews" with a blank date; if no paid
   Paddle subscription is linked, a short explanation appears under the
   buttons.
2. Click **Cancel Subscription** and confirm. Expected: a clear success
   message — either "Subscription cancelled. You keep access until <date>"
   (real Paddle subscription found and canceled at period end) or "No active
   paid subscription was found… Your plan has been set to Free." The page
   refreshes to the new state without a reload. Clicking again (if the
   button is still shown) is safe and reports the already-canceled state.
3. For a real paid test, use a Paddle **sandbox** account/checkout first if
   available, rather than canceling a live paid subscription blindly. The
   owner's own click on the affected account is the final proof for that
   account.

## Cancel immediately (no scheduling)

Cancelling now offers two choices in **Settings → Billing & Plan**:

- **At end of billing period (recommended)** — the original behaviour.
  Access continues until the period ends, then the plan moves to Free.
- **Immediately** — access ends right now and the plan moves to Free at
  once. Paddle gives no refund or credit for unused time, and any unpaid
  transactions are cancelled.

If a cancellation is already scheduled, the plan card shows an
**"End now instead"** button that converts it to an immediate cancel
(after a confirmation that spells out access ends now, no refund, and it
cannot be undone). Behind the scenes, if Paddle locks the subscription
because of the pending scheduled change, the app clears that scheduled
change and retries the immediate cancel once — the user just sees the
result: "Subscription cancelled immediately. Your access has ended and
no further charges will be made."

The API is `POST /api/billing/cancel` with an optional JSON body
`{"effectiveFrom": "immediately"}` or `{"effectiveFrom": "next_billing_period"}`.
No body means period-end, as before; an invalid value returns a clear 400.

## Plan access after cancellation (2026-12-16)

Rule: when a subscription is cancelled, paid-plan access stops.
Scheduled cancellation keeps access until the scheduled date (that
period was paid for); immediate cancellation ends access now.

Before this fix, an immediate cancel left `currentPeriodEnd` at the
old future period end, and plan resolution granted the paid plan
until that date — the dashboard, sidebar, usage limits and settings
kept showing Starter after an immediate cancellation.

Now `src/lib/subscription-access.ts` is the single access rule used by
entitlements (limits) and account status (sidebar/usage labels,
dashboard gating): cancelled with no scheduled end = Free now,
regardless of any stale future period-end date on the record (so
existing records are fixed without DB edits). Ended cancellations
land on the Free plan — dashboard, data, settings and billing stay
reachable with Free limits. Cancel/webhook writes also stamp the
period end truthfully (now) on ended subscriptions.
