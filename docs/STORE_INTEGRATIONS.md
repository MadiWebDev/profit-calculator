# Store integrations — owner setup

Store connectors on top of Shopify — Phase 1: **Amazon, Etsy, eBay and
WooCommerce**; Phase 2: **Walmart Marketplace, TikTok Shop, AliExpress,
Daraz / Lazada, Mercado Libre and BigCommerce** — plus CSV import. Merchants connect from onboarding
(Settings → Connected Stores → Add Store lands there too); cron and the
manual "Sync now" button share one dispatch
(`src/lib/sync/dispatch.ts`), and the platform registry of record is
`src/lib/store-platforms.ts` (labels, auth type, env vars, scopes,
connect/callback paths). Until a platform's env vars are set, its
connect step honestly reports "not configured" and lists what's missing —
nothing fake-syncs, and no connect button dead-ends.

## Overview

| Platform | Auth | App env vars needed | Order updates | Fees into `transactionFees` |
|---|---|---|---|---|
| Shopify | OAuth | `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | Webhooks + sync | None yet (order payloads carry no gateway fee) |
| Amazon | Seller Central consent (Login with Amazon), per marketplace | `AMAZON_SP_API_APP_ID`, `AMAZON_SP_API_CLIENT_ID`, `AMAZON_SP_API_CLIENT_SECRET` (+ optional `AMAZON_SP_API_APP_VERSION=beta` while the app is draft) | Polling sync (no webhooks in Phase 1) | Referral/FBA/closing fees + refunds via Finances API, trailing 45-day window, partial-merged |
| Etsy | OAuth2 + PKCE | `ETSY_CLIENT_ID`, `ETSY_CLIENT_SECRET` | Polling sync (Etsy has no webhooks) | Payment-account ledger entries, linked only when a receipt reference is present — unlinked fees are logged, never allocated |
| eBay | OAuth2 (RuName redirect), marketplace chosen at connect | `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`, `EBAY_RUNAME` (+ `EBAY_VERIFICATION_TOKEN` for the mandatory account-deletion webhook) | Polling sync; account-deletion webhook only | Marketplace fees/refunds via Sell Finances API (managed-payments sellers), trailing 45-day window |
| WooCommerce | Per-store REST API consumer key/secret (no app credentials) | None | Auto-registered order webhooks (Read/Write keys) + sync | Order `fee_lines` only — gateway fees live in plugins, usually 0 |
| Walmart Marketplace | Solution-provider OAuth 2.0, market chosen at connect (US/CA/MX) | `WALMART_CLIENT_ID`, `WALMART_CLIENT_SECRET` (+ optional `WALMART_CONSUMER_CHANNEL_TYPE`) | Polling sync | Referral commission from reconciliation reports (US only), partial-merged; CA/MX fees stay unknown |
| TikTok Shop | Partner Center OAuth (public-app `service_id` or custom-app `app_key`) | `TIKTOK_SHOP_APP_KEY`, `TIKTOK_SHOP_APP_SECRET` (+ optional `TIKTOK_SHOP_SERVICE_ID`) | Order-status webhook + sync | Settlement fees from Finance statements (`fee_tax_amount`), partial-merged |
| AliExpress | IOP OAuth (approval-gated) | `ALIEXPRESS_APP_KEY`, `ALIEXPRESS_APP_SECRET` | Polling sync | Commission/fee fields only when present on the order payload; never estimated |
| Daraz / Lazada | Open Platform OAuth, country chosen at connect (11 countries) | `DARAZ_APP_KEY`, `DARAZ_APP_SECRET` | Polling sync | Commission/payment/shipping fees from finance transaction details, partial-merged |
| Mercado Libre | OAuth, country/site chosen at connect (12 sites) | `MERCADOLIBRE_CLIENT_ID`, `MERCADOLIBRE_CLIENT_SECRET` | Notifications (orders_v2/payments, re-fetched) + sync | `order_items[].sale_fee` per line |
| BigCommerce | Single-click app OAuth (semi-permanent token) | `BIGCOMMERCE_CLIENT_ID`, `BIGCOMMERCE_CLIENT_SECRET` | Auto-registered order webhook + sync | None yet (order payloads carry no gateway fee) |
| CSV / Manual | File upload | None | Manual import | From the imported file only |

Shared behaviour: first sync backfills 365 days (bounded per run; a
truncated run does not advance the watermark), plan store limits are
enforced at connect (`stores.connect`; reconnecting the same store is
exempt), tokens/keys are AES-encrypted on the Store document, and
disconnect clears credentials locally (WooCommerce also deletes the
webhooks it registered, best-effort).

## Env checklist (owner)

Exactly the store variables registered in `src/lib/env.ts` /
`.env.example` — set the ones for the platforms you want live, then
redeploy:

- [ ] `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`
- [ ] `AMAZON_SP_API_APP_ID`, `AMAZON_SP_API_CLIENT_ID`,
      `AMAZON_SP_API_CLIENT_SECRET` (optional:
      `AMAZON_SP_API_APP_VERSION=beta` while the SP-API app is draft)
- [ ] `ETSY_CLIENT_ID`, `ETSY_CLIENT_SECRET`
- [ ] `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`, `EBAY_RUNAME`,
      `EBAY_VERIFICATION_TOKEN`
- [ ] WooCommerce: nothing — merchants paste per-store keys.
- [ ] `WALMART_CLIENT_ID`, `WALMART_CLIENT_SECRET` (optional:
      `WALMART_CONSUMER_CHANNEL_TYPE`, issued at Solution Provider
      onboarding)
- [ ] `TIKTOK_SHOP_APP_KEY`, `TIKTOK_SHOP_APP_SECRET` (optional:
      `TIKTOK_SHOP_SERVICE_ID` for a public app's authorize URL)
- [ ] `ALIEXPRESS_APP_KEY`, `ALIEXPRESS_APP_SECRET`
- [ ] `DARAZ_APP_KEY`, `DARAZ_APP_SECRET`
- [ ] `MERCADOLIBRE_CLIENT_ID`, `MERCADOLIBRE_CLIENT_SECRET`
- [ ] `BIGCOMMERCE_CLIENT_ID`, `BIGCOMMERCE_CLIENT_SECRET`

Platform approvals that gate *other* merchants connecting (owner's own
store works sooner): Amazon SP-API app review, Etsy Commercial Access,
eBay production keyset + account-deletion endpoint, Walmart approved
Solution Provider onboarding, TikTok Shop Partner Center app review,
AliExpress developer + app-category + permission-group approval, Daraz /
Lazada app approval per country, BigCommerce marketplace approval.
Details and honest limits per platform below.

<!-- BEGIN amazon -->
## Amazon (Selling Partner API)

Connects a Seller Central account per marketplace: orders + line items
(Orders API) and referral/FBA/closing fees + refunds (Finances API).
Code: `src/lib/amazon.ts`, `src/lib/sync/amazon.ts`,
`src/app/api/stores/amazon/{auth,callback}/route.ts`.

### Owner setup (one-time, before any seller can connect)

1. **SP-API developer registration.** In Seller Central (the account that
   will own the app): **Apps & Services → Develop Apps**. If prompted,
   complete the developer profile / registration first — Amazon reviews
   developer profiles, and this can take days. A Professional selling
   plan is required.
2. **Create the app.** Add a new app client: API type **SP-API**, and
   request only the roles this connector uses:
   - **Orders** (read orders + order items),
   - **Finances** (read financial events for fees/refunds),
   - **Seller Partner Insights / Selling Partner Insights** is *not*
     needed; the Sellers marketplace-participations check rides on the
     base authorisation. Do not request PII roles (buyer name/address) —
     the connector never reads them, and PII access triggers Amazon's
     strictest review + data-protection requirements.
3. **Redirect URI.** Register exactly:
   `https://getprofitcalc.com/api/stores/amazon/callback`
   (for local testing, add your tunnel/localhost callback as an
   additional login redirect URI and set `NEXT_PUBLIC_SITE_URL` to match).
4. **Env vars** (from the app's detail page in Develop Apps):
   - `AMAZON_SP_API_APP_ID` — the SP-API application id (used in the
     Seller Central consent URL; *not* the LWA client id),
   - `AMAZON_SP_API_CLIENT_ID` / `AMAZON_SP_API_CLIENT_SECRET` — the
     Login with Amazon credentials shown for the app.
   Restart/redeploy after setting them; the onboarding Amazon step lists
   any that are still missing.
5. **Draft vs public app.** A new app starts as **draft**: only the
   owning seller account can authorise it, and the consent URL needs
   `version=beta` — set `AMAZON_SP_API_APP_VERSION=beta` while testing
   with your own seller account. To let *other* sellers connect, submit
   the app for Amazon's **app review** (use-case, data-handling and
   security questionnaire; expect questions about token storage —
   tokens here are AES-encrypted at rest, refresh tokens never leave the
   server). After approval, remove `AMAZON_SP_API_APP_VERSION` (public
   apps must not send `version=beta`).

### How connecting works

Seller picks region (North America / Europe / Far East) + marketplace in
onboarding → Seller Central consent → callback exchanges the code
(Login with Amazon), verifies the seller actually participates in the
chosen marketplace (Sellers API), stores encrypted tokens, and runs an
initial sync in the background: **365 days of orders** (SP-API retains
~2 years; a year bounds the first run) plus the trailing **45 days of
financial events**. One connection = one marketplace; a seller in US +
CA connects twice. Incremental syncs use `LastUpdatedAfter` with a
1-hour overlap; cron + manual sync go through the shared dispatch.

### Honest limits

- **Fee lag.** Referral/FBA fees and refunds are not on the order — they
  post via the Finances API days later (often at shipment/settlement).
  Every sync re-reads a trailing 45-day fee window, so recent orders
  show provisional profit until Amazon posts their fees. A refund
  landing more than 45 days after the original fee can understate fees
  (fee credits without the original charge, clamped at 0) and split
  refunds more than 45 days apart understate the refund total.
- **Rate limits are slow.** SP-API usage plans: getOrders ≈1 req/min
  sustained (burst 20), getOrderItems 0.5 req/s (burst 30). A large
  first backfill (up to 4,000 orders per run) can take a long time; if
  a run truncates at the page cap it says so on the store and re-reads
  the same window next run instead of skipping orders.
- **No PII.** Without Amazon's restricted-data approval the Orders API
  returns no buyer name/email/address, so Amazon orders carry no
  customer details. That is deliberate (see roles above).
- **No catalogue sync (Phase 1).** Products/COGS derive from order line
  items (ASIN + SellerSKU). Merchant COGS set on products by SKU/ASIN
  are picked up; unknown items report COGS 0 until set.
- **Pending orders** have no `OrderTotal` yet; revenue is computed from
  line items and corrected on later syncs.
- **Disconnect** clears our encrypted tokens locally (Login with Amazon
  has no simple revoke call in scope). Sellers can also revoke access
  themselves in Seller Central → Apps & Services → Manage Your Apps.
- **Existing deployments:** the Store unique index gained
  `marketplaceId` (one seller, several marketplaces). If the old
  `{teamId, platform, externalShopId}` unique index exists in MongoDB,
  drop it manually once — Mongoose does not replace existing indexes,
  and the old index would reject a seller's second marketplace.
<!-- END amazon -->

<!-- BEGIN etsy -->
## Etsy

Connects a merchant's Etsy shop via the Etsy Open API v3
(OAuth2 authorization code + PKCE) and syncs receipts (orders) into
the profit engine.

### Developer app registration (one-time, owner)

1. Sign in at <https://www.etsy.com/developers> with the Etsy
   account that will own the app and create a new app
   ("Create a New App"). Describe it accurately as a profit-analytics
   tool that reads shop orders/receipts.
2. The app page shows a **keystring** and a **shared secret**.
   - Keystring → env `ETSY_CLIENT_ID`
   - Shared secret → env `ETSY_CLIENT_SECRET`
   Every API request sends both as
   `x-api-key: <keystring>:<shared_secret>` alongside the merchant's
   Bearer access token; the keystring is also the OAuth `client_id`.
3. Register the redirect URI exactly:
   `https://getprofitcalc.com/api/stores/etsy/callback`
   (local development needs its own registered URI / app, since Etsy
   matches redirect URIs exactly).
4. Set the two env vars on the deployment and redeploy. Until they
   are set, the onboarding Etsy step shows an honest not-configured
   state listing the missing variables, and the auth route returns
   503 — no merchant can start a connection that cannot finish.

### Commercial Access approval (important)

A new Etsy developer app is a **Seller App**: it can only access
**your own shop**. To let other sellers connect their shops, the app
needs Etsy's **Commercial Access** approval (apply from the app page
in the developer portal; Etsy reviews the use case, privacy policy
and data handling). Until approval lands:

- The owner can connect their own shop end-to-end (good for testing).
- Other merchants' authorizations will fail at Etsy, not in our code.
- Rate limits are also much lower for unapproved apps
  (per-second and per-day quotas; the client honours `Retry-After`
  and the `x-remaining-*` headers, but a small daily quota bounds
  backfill size per day).

Apply for Commercial Access before marketing Etsy support publicly.

### OAuth flow as implemented

- Auth URL: `https://www.etsy.com/oauth/connect` with
  `response_type=code`, the redirect URI above, scopes
  `shops_r transactions_r listings_r` (read-only), an HMAC-signed
  `state` (nonce in an HttpOnly cookie), and a PKCE S256
  `code_challenge`. The PKCE verifier lives in a separate HttpOnly
  cookie (`etsy_pkce_verifier`, 10 min, SameSite=lax) and is deleted
  at the callback.
- Token exchange: `POST https://openapi.etsy.com/v3/public/oauth/token`
  with `grant_type=authorization_code` + `code_verifier`.
- Access tokens live **1 hour**; refresh tokens live **90 days and
  rotate on every refresh**. The sync refreshes when expired (or
  within 60 s) and persists the new refresh token *before* using the
  access token — the old one is spent immediately. If a shop is not
  synced for 90+ days the refresh token expires and the merchant
  must reconnect.
- Tokens are stored AES-encrypted on the Store document
  (`accessToken` / `refreshToken` / `tokenExpiresAt`); the shop is
  keyed by `externalShopId` (Etsy `shop_id` from `GET /users/me`,
  name/currency from `GET /shops/{shop_id}`).
- Plan entitlement (`stores.connect`) is checked at the callback for
  new shops; reconnecting the same shop is never blocked by the cap.

### Sync behaviour

- **No webhooks on Etsy.** Updates arrive only by polling: cron
  dispatch and the manual sync route run `syncEtsyStore`
  (`src/lib/sync/etsy.ts`); the OAuth callback runs one initial
  backfill in the background (`after()`).
- First sync backfills receipts with `min_created` = 365 days ago,
  bounded to 40 pages × 100 receipts. Later syncs are incremental
  via `min_last_modified` from `Store.lastSyncAt`. The watermark is
  the sync start time and only advances when the scan completes —
  a page-bounded (truncated) scan leaves `lastSyncAt` untouched so
  unseen receipts are re-scanned, not skipped.
- Receipt → order mapping follows the money contract
  (`src/lib/profit-engine.ts`): `grossRevenue` = grandtotal −
  sales tax − VAT (tax-exclusive, discount-net, shipping included);
  discounts and shipping charged are memos; taxes pass through.
  Status: paid → `fulfilled` (shipped/unshipped kept in
  `fulfillmentStatus`), unpaid → `pending`, canceled → `cancelled`,
  fully refunded → `refunded`. Line items carry
  `productId = listing_id` and SKU; COGS comes from merchant-entered
  product costs by SKU/listing, else 0 (never invented).

### Fees — honest limits

Receipts carry **no fee fields**. Etsy fees (6.5% transaction fee,
payment processing, regulatory operating fee) are in the
payment-account ledger
(`GET /shops/{shop_id}/payment-account/ledger-entries`). Ledger
entries do not reliably carry a receipt reference in the documented
shape, so the sync links a fee entry to a receipt **only** when a
reference is actually present (a `receipt_id` / `reference_id` /
`order_id` field, or an explicit "order/receipt #<id>" in the
description). Consequences, stated plainly:

- Linked fees land in `transactionFees`, including a late-fee pass
  that partial-merges fees for orders synced before the ledger
  posted them.
- **Unlinked fee entries are counted and logged, never allocated or
  estimated.** If Etsy's ledger descriptions in production carry no
  order reference, per-order `transactionFees` will stay 0 and Etsy
  profit will be overstated by the fee amount until a reliable
  linkage (or a shop-level fee expense) is built. Do not market
  "exact Etsy fees per order" until this is verified against a real
  shop's ledger.
- Listing/renewal fees, Etsy Ads, shipping labels and refunds are
  excluded from per-order fees by design (they are not per-order
  transaction fees).

### Address / PII restrictions

Etsy restricts buyer personal data: full shipping addresses and
emails are only available with the appropriate access level and
scopes, and must be handled per Etsy's API terms (use only to fulfil
the order / provide the service, never for marketing). The sync
stores only what the receipt payload returns (buyer name, city,
postal code, country, email when present) and nothing is requested
beyond the read-only scopes above. If Commercial Access review
imposes narrower handling, trim the stored fields in
`mapEtsyReceipt` accordingly.

### Error codes (onboarding redirects)

`/onboarding?connected=etsy&shop=<name>` on success;
`/onboarding?error=<code>` otherwise: `etsy_denied` (merchant
declined), `etsy_oauth_failed`, `invalid_callback`, `invalid_state`,
`pkce_missing` (verifier cookie expired — restart the connect),
`not_configured`, `token_exchange_failed`, `no_etsy_shop` (account
owns no shop), `shop_lookup_failed`, `plan_limit`, `db_error`.

<!-- END etsy -->

<!-- BEGIN ebay -->
## eBay

### What it does

- OAuth2 authorization-code grant; orders from the Sell Fulfillment API
  (incremental on `lastmodifieddate`, first sync backfills 365 days of
  `creationdate`), marketplace fees/refunds from the Sell Finances API
  (trailing 45-day window each sync, partial-merged into
  `transactionFees`).
- Access tokens (~2h) refresh automatically; refresh tokens last
  ~18 months. Tokens are stored AES-encrypted on the Store document.
- Marketplace is chosen at connect time (EBAY_US default; GB/DE/AU/CA/
  FR/IT/ES also offered) and sets the store currency.

### Developer account setup (owner, one time)

1. Create an eBay developer account at https://developer.ebay.com and
   create a **production keyset** (App ID = client id, Cert ID = client
   secret) under *My Account → Application Keys*.
2. Under the keyset's **User Tokens / OAuth** settings, create a
   **RuName** (Redirect URL name). eBay OAuth sends the RuName as
   `redirect_uri`, not a raw URL. Set:
   - **Auth Accepted URL:** `https://getprofitcalc.com/api/stores/ebay/callback`
   - Auth Declined URL: same host, e.g. `https://getprofitcalc.com/onboarding`
   - Privacy policy URL: the site's privacy page.
3. **Marketplace account deletion (mandatory for production apps):**
   in the developer portal's *Alerts & Notifications / Marketplace
   Account Deletion* section, register the endpoint
   `https://getprofitcalc.com/api/webhooks/ebay/account-deletion`
   and choose a verification token. eBay sends a `challenge_code` GET;
   the endpoint answers `SHA256(challengeCode + verificationToken +
   endpointUrl)` hex. Without this, eBay disables the production
   keyset. Deletion notifications deactivate the store and erase its
   tokens/username (historical orders are retained, as with a manual
   disconnect).
4. Set env vars (see `.env.example`):
   - `EBAY_CLIENT_ID` — production App ID
   - `EBAY_CLIENT_SECRET` — production Cert ID
   - `EBAY_RUNAME` — the RuName value from step 2
   - `EBAY_VERIFICATION_TOKEN` — the token chosen in step 3

   Until all three OAuth vars are set, the connect route answers 503
   listing the missing vars and the onboarding UI shows that honestly.

### Scopes requested

- `https://api.ebay.com/oauth/api_scope` (identity — userId/username)
- `https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly` (orders)
- `https://api.ebay.com/oauth/api_scope/sell.finances` (fees/refunds)

### Honest limits

- **Finances is opt-in / managed-payments only.** Sellers not on eBay
  managed payments, or who don't grant the finances scope, get a 403
  from the Finances API. Sync then still imports orders; fees stay at
  their previous value (never invented) and the store shows a
  "fees unavailable" note until a sync succeeds with the scope.
- **Order retention ~2 years** on eBay's side; first sync imports the
  trailing 365 days. Older history cannot be recovered via the API.
- **COGS** comes from merchant-entered SKU costs only; eBay reports no
  cost data, so unknown SKUs honestly report 0 until costs are set.
- **Account-deletion signature** (`x-ebay-signature`, ECDSA) is not
  verified yet; notifications are deduped and only ever deactivate a
  matching store + erase credentials. Verifying the signature via the
  Notification API public-key endpoint is a tracked follow-up.
- Rate limits: eBay Sell APIs are quota'd per app/day; the client
  backs off on 429/5xx (honouring `Retry-After`).

<!-- END ebay -->

<!-- BEGIN woocommerce -->
## WooCommerce

Connect from onboarding (or Settings) with the store URL plus a REST API
consumer key/secret. No app-level credentials are needed — keys are
per-store, stored encrypted (consumer key in `Store.accessToken`,
consumer secret in `Store.refreshToken`).

### Creating keys

1. WordPress admin → **WooCommerce → Settings → Advanced → REST API**.
2. **Add key**: description e.g. "GetProfitCalc", user = a shop manager
   or admin, permissions **Read/Write** (Read-only works for syncing but
   cannot register webhooks, so order updates then arrive only on the
   scheduled sync).
3. Copy the consumer key (`ck_…`) and consumer secret (`cs_…`) — the
   secret is shown once.
4. Paste them with the store URL (`https://yourstore.com`; subdirectory
   installs like `https://example.com/shop` work too).

### Requirements and honest limits

- **HTTPS is required.** Keys are sent as HTTP Basic auth on every
  request, so `http://` store URLs (including localhost) are rejected.
  The store must also be publicly reachable — private/loopback/
  link-local addresses are blocked (SSRF guard), and redirects to such
  addresses are refused.
- **Permalinks must not be "Plain"** (Settings → Permalinks), otherwise
  `/wp-json/wc/v3/…` 404s and connect reports "REST API not found".
- **Webhooks are auto-registered** on connect (`order.created`,
  `order.updated` → `https://getprofitcalc.com/api/webhooks/woocommerce?storeId=…`)
  when the key is Read/Write. The signing secret is derived per store
  (HMAC of the store id under `ENCRYPTION_KEY`) and never stored;
  rotating `ENCRYPTION_KEY` means reconnecting WooCommerce stores so
  webhooks re-register with the new secret. Disconnect deletes the
  webhooks we created (best-effort).
- **Gateway fees are not in WooCommerce core.** Stripe/PayPal/etc. fees
  live in gateway plugins, so `transactionFees` is exactly the sum of
  the order's `fee_lines` — usually 0. Profit for Woo orders therefore
  excludes gateway fees until a fee source is wired; we never estimate
  them.
- **Host/WAF interference:** some hosts and security plugins strip the
  `Authorization` header (common on CGI/FastCGI setups) or block
  `/wp-json/` for non-browser agents. Symptom: valid keys rejected with
  401 at connect. Fixes on the store side: allow the Authorization
  header through (e.g. `RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]`
  in `.htaccess`, or the host's equivalent), and whitelist
  `/wp-json/wc/v3/` in the WAF/security plugin.
- **Catalogue sync** upserts parent products (name/SKU/image) each run
  without overwriting merchant-entered COGS; variations are not synced.
  Order COGS comes from the merchant's product costs (SKU match first,
  then product id), else 0.
- **Sync window:** first sync backfills 365 days; later syncs are
  incremental (`modified_after` with a 1-hour overlap). Each run is
  bounded (4,000 orders); if a run is truncated or plan-capped the
  watermark does not advance, so the next run re-scans the same window
  rather than skipping orders.
<!-- END woocommerce -->

## Walmart Marketplace

### Owner setup (one-time, before any seller can connect)

Walmart requires third-party integrations to be an **approved Solution
Provider** using OAuth 2.0 — Delegated Access (per-seller keys) is closed
to new partners, and client-credentials only reaches your own account, so
neither is offered.

1. Apply / register at developer.walmart.com (Marketplace Solution
   Provider onboarding) and create the app.
2. Set **Auth Callback URL** to
   `https://getprofitcalc.com/api/stores/walmart/callback` and the
   **App Log-in URL** to `https://getprofitcalc.com/onboarding`
   (Seller-Center-initiated installs forward `walmartCallbackUri` /
   `clientType`, which onboarding passes through).
3. Set `WALMART_CLIENT_ID` / `WALMART_CLIENT_SECRET` in Vercel (plus
   `WALMART_CONSUMER_CHANNEL_TYPE` if Walmart issued one), redeploy.

Merchants pick US/CA/MX at connect and authorise in Seller Center;
access tokens last 15 minutes, refresh tokens 1 year (stored encrypted).

### Honest limits

- Orders are only available for the last **180 days** (API limit);
  incremental sync re-scans 45 days because there is no modified-since
  filter.
- Referral commission comes from reconciliation reports and is **US
  only** — CA/MX order fees stay unknown (never estimated), and US fees
  appear only after settlement posts.
- No shop-name API in this flow; stores are named
  `Walmart seller <sellerId>`. Disconnect is local; sellers revoke in
  Seller Center → Apps.

## TikTok Shop

### Owner setup (one-time)

1. Create the app in TikTok Shop **Partner Center**
   (partner.tiktokshop.com), Connector category, with **order** and
   **finance information** permissions; pass app review before arbitrary
   sellers can authorise (your own shop works sooner, like Amazon).
2. Register redirect URI
   `https://getprofitcalc.com/api/stores/tiktokshop/callback` and
   webhook URL `https://getprofitcalc.com/api/webhooks/tiktokshop`
   subscribed to **ORDER_STATUS_CHANGE** only.
3. Set `TIKTOK_SHOP_APP_KEY` / `TIKTOK_SHOP_APP_SECRET` in Vercel. For a
   public app also set `TIKTOK_SHOP_SERVICE_ID` (uses the
   `services.tiktokshop.com/open/authorize` flow; US sellers pick
   "United States" at connect). Without it, the custom-app `app_key`
   authorize URL is used. Redeploy.

One authorisation can cover several shops — each becomes its own Store
(shop cipher + region stored per store). Access tokens last ~7 days;
refresh tokens rotate and are persisted before use.

### Honest limits

- Settlement `fee_tax_amount` bundles fee-related taxes and is reported
  whole as the real settled deduction. Net settled shipping cost is not
  written to merchant-owned shipping cost.
- Tax-inclusive markets without a reported tax split keep embedded tax
  in gross revenue; platform-funded discount reimbursement is not added.
- Deauthorization notices are acknowledged/logged, not acted on —
  disconnect from Settings.

## AliExpress

### Owner setup (one-time, approval-gated like Amazon)

1. Register as a developer at openservice.aliexpress.com and pass
   developer-profile review.
2. Create the app in the right category — **Seller-inhouse Developer**
   for your own shop, **ISV/ERP** for third-party shops (self-developed
   apps may bind only legally-related, whitelisted shops) — and activate
   the seller-order API permission groups.
3. Register redirect URI
   `https://getprofitcalc.com/api/stores/aliexpress/callback` (exact
   match), set `ALIEXPRESS_APP_KEY` / `ALIEXPRESS_APP_SECRET` in Vercel,
   redeploy.

Env vars alone do **not** enable seller orders: until the permission
groups are active, sync surfaces a typed permission error, never a fake
success.

### Honest limits

- Commission/platform fees are taken only when present on the order
  payload; the settlement-period finance API is the documented late-fee
  source and is **not wired yet** (needs its own permission group), so
  fees often stay unknown.
- Incremental sync re-scans 45 days by creation date; status changes on
  older orders are not re-scanned. Refresh does not extend the refresh
  window — at its end the seller re-authorises.
- Store currency is left unset at connect (orders carry their own).

## Daraz / Lazada

### Owner setup (one-time)

1. Create the app on the Daraz / Lazada Open Platform
   (open.lazada.com) and get it approved for the countries you want live:
   Daraz PK/BD/LK/NP/MM and Lazada SG/MY/TH/VN/PH/ID.
2. Register redirect URI
   `https://getprofitcalc.com/api/stores/daraz/callback`.
3. Set `DARAZ_APP_KEY` / `DARAZ_APP_SECRET` in Vercel and redeploy. One
   key pair is read for all countries — if separate apps are issued per
   venture, the pair must belong to an app approved for the countries
   merchants connect.

Merchants pick their country at connect (default Pakistan); one
connection = one country, connect each separately. Fees (commission,
payment, shipping-charged) come from finance transaction details and are
partial-merged by order id.

### Honest limits

- Fees are only as complete as the finance window (180-day incremental,
  365-day backfill chunks); older orders' fees stay unknown, never
  estimated.
- Polling only (no push notifications wired). Buyer PII may arrive
  masked under Lazada's encryption rollout and is stored as received.

## Mercado Libre

### Owner setup (one-time)

1. Register the application at developers.mercadolibre.com with **read**
   permissions + **`offline_access`**, and **PKCE off** (confidential
   client flow).
2. Register redirect URI
   `https://getprofitcalc.com/api/stores/mercadolibre/callback` and
   notifications callback `https://getprofitcalc.com/api/webhooks/mercadolibre`
   with topics **orders_v2** and **payments**.
3. Set `MERCADOLIBRE_CLIENT_ID` / `MERCADOLIBRE_CLIENT_SECRET` in
   Vercel, redeploy.

Merchants pick their country (12 sites: MLA/MLB/MLM/MLC/MCO/MLU/MPE/MLV/
MEC/MCR/MPA/MRD); one store per seller + site. Access tokens last 6
hours; refresh tokens are single-use, rotate, and are persisted before
use. Notifications are unsigned, so they are treated as hints only: the
order is re-fetched with the store's token and seller-verified before
anything is written.

### Honest limits

- The seller's own Mercado Envíos shipping cost is not reliably on the
  order payload — shipping cost stays merchant-entered.
- Mercado-Libre-funded vs seller-funded coupons are not distinguished;
  coupons are treated as discounts (buyer-paid basis).
- Tax-inclusive prices with unreported embedded tax cannot be split out.

## BigCommerce

### Owner setup (one-time)

1. Create the app in the BigCommerce Developer Portal with read-only
   scopes: **Orders**, **Products**, **Information & Settings**.
2. Set the Auth Callback URI to
   `https://getprofitcalc.com/api/stores/bigcommerce/callback`.
3. Set `BIGCOMMERCE_CLIENT_ID` / `BIGCOMMERCE_CLIENT_SECRET` in Vercel,
   redeploy. Draft apps install only on your own stores; other merchants
   need BigCommerce marketplace approval.

Merchants connect **from GetProfitCalc onboarding**, not from the
BigCommerce app marketplace (marketplace-initiated installs arrive
without workspace context and are rejected with guidance). Tokens are
semi-permanent (no refresh); a 401 marks the store reconnect-needed.
An order webhook is auto-registered on connect and deleted on
disconnect; cron sync is the safety net.

### Honest limits

- No Load/Uninstall/Remove-User callbacks yet — a marketplace listing
  will need them; uninstall is detected via 401 → reconnect.
- No gateway fees (not in order payloads), no variants, no
  shipping-address geo (sub-resource not fetched). Catalogue sync never
  overwrites merchant-entered COGS.


## Phase 3 candidates (not built)

- **More platforms:** Magento/Adobe Commerce, Squarespace, Wix,
  PrestaShop, Shopee, Zalando, Kaufland, Allegro, Bol.com, Trendyol,
  Noon, Jumia — each is one registry entry, one sync module and one
  dispatch loader by design.
- **Amazon:** catalogue sync, SQS notifications instead of polling,
  restricted-data (PII) approval if a real need appears.
- **Etsy:** shop-level fee expense for unlinked ledger entries once
  real-shop ledger shape is verified; listing-level COGS sync.
- **eBay:** verify the account-deletion `x-ebay-signature` (ECDSA via
  the Notification API public-key endpoint); catalogue sync.
- **WooCommerce:** gateway-fee capture from Stripe/PayPal plugin meta;
  variation-level product sync.
- **Shopify:** gateway/platform fees (Shopify Payments payouts) into
  `transactionFees`.
- **Cross-platform:** Settings-native connect cards (today Add Store
  routes to onboarding), per-store sync history/error surfacing in
  Settings, reconnect prompts when refresh tokens near expiry
  (Etsy 90 days).
