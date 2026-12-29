# Plan limits — how they work

Plain-language reference. The numbers live in `src/lib/plans.ts`
(`PLAN_LIMITS`); all pricing/settings/help copy is generated from it
(`src/lib/plan-copy.ts`), and enforcement is in `src/lib/entitlements.ts`.
If this file and the code ever disagree, the code wins and this file is a bug.

## The plans

| | Free | Starter ($3) | Growth ($18) | Pro ($29) |
|---|---|---|---|---|
| Orders per month | 50 | 100 | 1,000 | Unlimited |
| Connected stores | 1 | 1 | 2 | Unlimited |
| Ad platforms | 0 | 1 | 3 | Unlimited |
| Team | Owner only | Owner only | Owner + 1 | Owner + 5 |
| AI Profit Insights | — | — | Weekly | Real-time |
| PDF reports | — | — | Yes | Yes |
| Slack alerts | — | — | Yes | Yes |
| Public API + webhooks | — | — | — | Yes |
| CSV import | Yes | Yes | Yes | Yes |
| Support | Email | Email | Email | Priority email |

Prices are monthly; quarterly/semiannual/annual billing discounts are
10%/15%/20%. The Free plan is where a cancelled paid subscription lands —
data stays readable, nothing is deleted.

**Trial:** new accounts get a 7-day free trial with **Growth limits**
(no card required). The public API is not included in the trial. If the
trial ends without subscribing, the account is archived (read-only wall;
settings/billing and data export stay reachable). Subscribing does not
start or restart a trial.

## What counts toward each limit

- **Orders:** an order counts against the cap of its own order-date
  calendar month (UTC month boundaries). Cancelled orders never count.
  Updates to an already-imported order (status, refunds, fees) always
  apply and never consume quota. Historical backfill is therefore fair:
  importing last year's orders uses last year's monthly allowances, not
  this month's — and cannot bypass the cap, because every month is capped.
  When a sync/import hits a month's cap, the extra orders wait
  (store shows "paused by plan" with the count) and import automatically
  after an upgrade; the sync watermark is held so nothing is lost.
  CSV import is partial: rows that fit import, the rest are reported.
- **Stores:** active connected stores, excluding CSV/manual stores
  (they never consume a slot). Disconnecting frees the slot.
  Reconnecting an already-active store never consumes a new slot;
  reactivating a disconnected store does.
- **Ad platforms:** distinct platforms with an active account
  (Meta/Google/TikTok/Pinterest/Snapchat). Multiple ad accounts on one
  platform count once.
- **Team:** active members **plus pending unexpired invites** (an invite
  reserves its seat). Accepting an invite re-checks the limit, so invites
  issued before a downgrade cannot overfill the team.
- **AI:** Growth generates one digest per ISO week (cached in between);
  Pro generates fresh on each request (rate-guarded per team).
- **PDF / Slack / API:** feature gates, re-checked at use/delivery time,
  not just when configured. A scheduled PDF report on a downgraded
  account falls back to CSV; Slack fan-out is skipped (in-app kept);
  API keys and outbound webhooks stop working until Pro is restored
  (keys/webhooks can still be revoked/deleted).

## Downgrade behaviour

Nothing is deleted or hidden. When usage exceeds the new plan:

- Existing data (orders, stores, ad accounts, members) stays readable.
- The oldest stores/ad platforms up to the allowance keep syncing;
  the excess are **paused by plan** (visible state, not an error) and
  resume automatically on upgrade or after disconnecting another store.
- New connections/invites/imports beyond the limit are blocked with a
  clear message and an upgrade path naming the cheapest plan that fixes it.
- Order sync keeps applying updates and importing into months that
  still have allowance.

**Past due:** paid limits continue during a 7-day grace period (banner
shows the date); after grace the account drops to Free limits with a
clear payment-failed state. **Scheduled cancellation:** paid limits run
until the period end. **Immediate cancellation:** Free limits now.
**Paused subscription:** archived wall (settings/billing/export reachable).

## Known limits of the enforcement itself

- Checks are check-then-act: two simultaneous connects/imports can
  briefly exceed a limit by a small margin. The allowance/paused-state
  reconciliation then pauses the excess — it cannot grow unboundedly.
- Month boundaries are UTC, not the store's timezone.
- An order that arrives cancelled and later flips to live is an update
  to an existing order and is allowed even at cap.
- Margin-drop and sync-error alert preferences exist in settings but
  have no sender yet; goal-behind email/Slack alerts are real.
