# Customer Panel — Cloudflare D1 Migration Status

Status checked: 2026-12-02

## Canonical backend

- Shared Worker: `chutki-api`
- Worker URL: `https://chutki-api.nurhussainpramanik15.workers.dev`
- Shared production database: `chutki-production`
- Customer, Store, Rider and Admin must use this same D1 database. Do not create a second database.
- No legacy Firebase records are to be imported.

## Live D1 verification

The connected Cloudflare account was queried read-only. The existing production D1 currently has 34 application tables and 31 indexes. The live schema includes the customer tables and columns needed by migrations 0002–0007, including:

- `customer_profiles`, `customer_auth_tokens`, `customer_favorites`, `refund_requests`, `customer_feedback`
- `customer_checkout_requests` with idempotency and cashback fields
- `wallet_accounts`, `wallet_requests` with `payout_upi_id`, and `wallet_transactions`
- `orders` with batch group, coupon, discount, handling fee, rider tip, pickup and delivery OTP fields

The customer migrations 0002–0007 have been applied additively to the existing production D1. No tables or user records were dropped, and no Firebase data was imported. The checked-in schema snapshot in the Rider D1 repository was refreshed from this live schema.

## Implemented in `customer-worker-api-migration`

- Cloudflare JWT email/password registration, login and current-session lookup.
- Public catalog limited to active, approved, non-suspended stores and approved, available, in-stock products.
- Customer-owned profile read/update.
- Wallet ledger read and deposit/withdrawal request submission.
- Product favorites, refund review requests and customer feedback.
- Customer order history and delivery OTP retrieval.
- Multi-store checkout with server-side price/stock/settings checks, idempotency, atomic order/inventory/wallet writes, UPI UTR uniqueness and wallet cashback.
- Card payment removed from Customer checkout and rejected by the Worker allowlist.
- Firebase Messaging token writes removed; current notifications are local/in-app only.

Validation on the migration branch has passed Worker syntax, TypeScript and Vite production build checks. This does not certify APK or real-device behaviour.

## Production deployment status

The customer Worker source in this branch has **not** been deployed. The currently deployed Worker still lacks the new customer routes. Do not ship the new customer APK against the old Worker.

The latest customer Worker source has been synchronized into `chutki-rider-d1/cloudflare-backend/src/index.js`, which is the current shared Worker source branch. Rider phone login, logout and order-location trail compatibility changes are included there and mirrored back into this repository. Deployment must wait for cross-panel contract checks and Android/API smoke tests.

## Remaining Firebase and feature gaps

The customer frontend is not Firebase-free yet:

- `src/App.tsx` still imports Firebase Realtime Database and retains listeners/writes for `deliveryPartners`, customer favorite stores, wallet balance/ledger, profile updates, order cancellation/status/rating, refunds and account deletion.
- `src/firebase.ts` and the `firebase` package remain until these call sites are migrated.
- Remote push notifications are not configured. The current notification UI is local/in-app only.
- Remaining work includes favorite-store persistence, customer cancellation, customer ratings/tips, referral reward handling, server-side account deletion/retention and remote notification delivery.

## Environment limitations

- The production Worker currently has `DB`, `JWT_SECRET` and `RESEND_API_KEY` bindings.
- Google OAuth requires a `GOOGLE_CLIENT_ID` Worker variable. It has been added to the version-controlled Wrangler configuration but is not live until deployment.
- Resend has an API key but no verified sending domain. `RESEND_FROM` and `CUSTOMER_APP_URL` are not configured; customer password-reset/verification emails cannot be considered production-ready.
- Customer email/password registration currently does not require email verification. Customer password-reset requests now fall back to a ticket in the Admin panel's Helpline & Feedback queue when Resend sender configuration is absent or email delivery fails; Admin must verify the customer and assist manually, so this is not an automatic reset link. Automated email reset still requires a verified sender domain and customer app URL.

## Cutover rules

1. Finish migrating every Firebase Auth/RTDB call site and test the equivalent Worker route.
2. Complete Store/Rider/Admin lifecycle compatibility against the same D1 schema.
3. Configure required Worker variables/secrets and notification strategy.
4. Run Worker syntax, SQL contract, TypeScript, Android build and live smoke tests.
5. Deploy the Worker only after those checks pass; then build and device-test the APK.
6. Never reset, drop or replace the existing production D1 database.
