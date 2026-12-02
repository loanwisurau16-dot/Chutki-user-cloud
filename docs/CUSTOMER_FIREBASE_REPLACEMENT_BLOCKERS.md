# Customer Firebase Removal — Remaining Work Audit

Branch: `customer-worker-api-migration`
Status checked: 2026-12-02

## Status

Firebase removal is **not complete**. The Customer branch has a substantial Cloudflare migration, but the UI still contains direct Firebase Realtime Database access. Keep the Firebase SDK/config until every remaining call site has a tested replacement.

## What is already migrated in this branch

- Email/password registration and login use Cloudflare JWT.
- Catalog, customer profile, order history, wallet ledger/requests, product favorites, refunds and feedback have typed Cloudflare API services.
- Multi-store checkout is calculated and committed by the Worker, not trusted to client totals.
- Card checkout is removed from the UI and rejected by the Worker.
- Firebase Messaging token acquisition/writes were removed. Current notifications are local/in-app only.

## Remaining Firebase call sites

### `src/App.tsx`

- Firebase imports remain: Auth `User` type and Realtime Database `get`, `onValue`, `push`, `ref`, `runTransaction`, `set`, `update`.
- Public listener remains for `deliveryPartners`.
- Customer writes remain for `favoriteStores`, wallet balance and wallet transaction ledger.
- Profile updates still write directly to `customers/{uid}`.
- Order cancellation/status/rating and related order writes still target Firebase.
- Refund requests still write to the legacy `refundRequests` node.
- Account deletion still deletes/schedules deletion in the Firebase customer node.

### Firebase files/dependencies

- `src/firebase.ts` is still present.
- `firebase` remains in `package.json`.
- Remove these only after the final source-tree scan shows zero Firebase imports or references.

### Notifications

- `usePushNotifications.ts` no longer acquires or writes Firebase Messaging tokens.
- Remote push delivery is not implemented; current notification behaviour is local/in-app only.

## Cloudflare routes available in the migration Worker source

- Auth: register, login, me, Google token exchange, forgot-password, customer verification/reset handlers.
- Public data: catalog and public settings.
- Customer: profile, wallet, wallet requests, product favorites, refunds, feedback.
- Orders: customer order history and atomic multi-store checkout.

The migration Worker source is in the Customer PR branch and has not yet been deployed to the production Worker. Do not switch the app to these routes in production until the shared Worker is deployed and smoke-tested.

## Remaining backend/API work

1. Add a customer-owned favorite-stores route/table.
2. Add server-authoritative customer order cancellation and rating/tip routes; migrate the remaining direct order writes.
3. Move referral lookup/reward credits into an idempotent Worker transaction.
4. Implement server-side account deletion scheduling, retention and related-record cleanup.
5. Choose and implement remote notification delivery without Firebase (or explicitly keep notifications local-only).
6. Verify all customer profile/location fields expected by the UI are persisted in D1.

## Environment blockers

- Production Worker has no live `GOOGLE_CLIENT_ID` variable yet; Google sign-in will fail until configured.
- Resend has no verified sending domain. `RESEND_FROM` and `CUSTOMER_APP_URL` are absent, so email reset/verification cannot be called production-ready.
- Email/password registration currently sets verification as not required, so ordinary password registration/login does not depend on Resend.

## Verified D1 status

The existing production D1 was inspected read-only. Customer profile/auth, favorites, refund, feedback, checkout, wallet and payout fields are present; migrations 0002–0007 were applied additively. Do not reapply them blindly and do not reset/drop the database.

## Final cutover checklist

- [ ] Replace all remaining RTDB reads/writes listed above with authenticated Worker APIs.
- [ ] Add automated tests for ownership, wallet invariants, checkout idempotency and order lifecycle.
- [ ] Confirm Store, Rider and Admin use the same deployed Worker and D1 contracts.
- [ ] Configure required Worker variables and notification delivery.
- [ ] Run complete source scan for Firebase imports/config/SDK usage.
- [ ] Run typecheck, Vite build, APK build and real-device/API smoke tests.
- [ ] Only then remove `src/firebase.ts`, Firebase packages/configuration and Firebase service-worker files.
