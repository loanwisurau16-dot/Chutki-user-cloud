# Customer Firebase Removal — Completion Audit

Branch: `customer-worker-api-migration`

## Status

This is an audit of the current customer frontend and the staged Cloudflare Worker migration. It is **not** a declaration that Firebase has been removed. The frontend still imports Firebase Auth and Realtime Database. Do not remove the Firebase dependency or `src/firebase.ts` until every item below has a tested Cloudflare replacement.

## Verified frontend Firebase dependencies

### Authentication — `src/components/AuthScreen.tsx` and `src/App.tsx`
- Email/password sign-in via Firebase Auth.
- Email/password account creation via Firebase Auth.
- Password reset email.
- Email verification and resend/check flow in the app shell.
- Google sign-in (native Capacitor plugin and web popup).
- Firebase auth state listener and Firebase sign-out.
- Customer profile creation during signup/Google sign-in.
- Referral lookup across all Firebase customer records.
- Referral bonus writes to referrer and new-customer wallets.

### Realtime data — `src/App.tsx`
- Public listeners: `admin/settings`, `restaurants`, `menus`, `deliveryPartners`.
- Customer listeners: `customers/{uid}`, `walletTransactions/{uid}`, `feedbacks`, and the global `orders` collection filtered client-side.
- Profile GPS and profile updates.
- Customer order create, cancellation, rating, and other order actions.
- Wallet and payment-related writes.
- Feedback writes.
- Account deletion schedule/cancel and automatic customer record deletion.
- Additional writes and transactions exist elsewhere in App.tsx and must be exhaustively mapped before removal.

### Notifications — `src/hooks/usePushNotifications.ts`
- Firebase Messaging token acquisition.
- FCM token and push-enabled flag writes to `customers/{uid}`.
- Existing inbox is partly localStorage, but live order/wallet/announcement notification triggers currently depend on Firebase RTDB listeners in App.tsx.

## Cloudflare replacement gaps that block safe cutover

1. Cloudflare auth must support equivalent customer identity/session lifecycle. The staged email/password login/register API is not enough to replace Google OAuth, email verification, password reset, and session refresh/revocation.
2. Customer data endpoints must cover every read/write currently made by App.tsx, with strict customer ownership checks.
3. Catalog API must supply the full settings, store, menu and rider data shapes expected by the existing UI. It must return only approved/active data; never bypass Admin approval.
4. Orders: current Worker API is one-store-per-order. The UI supports grouped/multi-store carts. Atomic multi-store checkout and server-side pricing, coupon, delivery, stock and payment validation must be designed before cutover.
5. Cancellation, rating, refunds, tips, wallet debit/credit, cashback, referral rewards and payment evidence must be server-authoritative and transactional. Client-side wallet or payment checks are not secure.
6. Notifications need a non-Firebase token registration and delivery design, plus server-side events or polling/SSE/WebSocket strategy. Do not keep a Firebase Messaging dependency hidden after claiming Firebase removal.
7. Account deletion must be implemented server-side with retention policy and cleanup of related records; a client-only delete of a profile row is not equivalent.
8. Production D1 migration `0002_customer_api.sql` has only been staged. It has not been applied. Review SQL and take a backup/confirm rollback plan before any production migration.
9. The staged Worker source is a snapshot of the deployed Worker plus new routes. It has not been deployed. Reconcile it against the current deployed Worker immediately before any deployment to avoid overwriting newer production changes.

## Safe cutover checklist

- [ ] Map every Firebase import and every RTDB/Auth call site across the complete source tree.
- [ ] Implement and test all Cloudflare API routes and data contracts.
- [ ] Implement Google OAuth verification, email verification, password reset, and session lifecycle or explicitly remove those UX options with product approval.
- [ ] Implement atomic multi-store order creation and server-authoritative payment/wallet logic.
- [ ] Replace live data subscriptions with a tested refresh/polling/event strategy.
- [ ] Replace FCM with the chosen notification delivery implementation.
- [ ] Implement server-side account deletion and retention.
- [ ] Apply additive D1 migration only after review, backup and explicit production approval.
- [ ] Deploy Worker only after staging tests and explicit production approval.
- [ ] Wire the frontend to Cloudflare and run typecheck, build, auth, catalog, profile, wallet, order, cancellation, refund, rating and notification tests.
- [ ] Remove Firebase SDK, Firebase config, Firebase messaging/service-worker configuration and unused Google Firebase auth dependencies only after zero Firebase references remain.
- [ ] Verify customer, rider, store and admin all continue using the same existing D1 database.
- [ ] Confirm production smoke tests and rollback plan.

## Safety note

No production D1 writes, schema migration, or Worker deployment were performed as part of this audit. The existing shared production D1 must not be dropped or reset.
