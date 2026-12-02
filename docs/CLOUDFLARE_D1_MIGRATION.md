# Customer Panel Cloudflare D1 Migration

## Repository and backend
- Customer app: `loanwisurau16-dot/Chutki-user-cloud`
- Imported UI/source baseline: `loanwisurau16-dot/Chutki-User-v1`
- Shared Worker URL verified from the Admin panel client: `https://chutki-api.nurhussainpramanik15.workers.dev`
- Shared database target: the existing `chutki-production` D1 database used by the Admin/Rider panels.
- No legacy Firebase records are to be imported.

## Import status
The customer app source, components, styles, utility modules, tests, PWA assets, package manifest, and build workflow were imported into this repository. Legacy Firebase rules, Firebase service-account/config JSON, and prebuilt APK ZIP archives were intentionally not copied. The current `src/firebase.ts` adapter is retained temporarily because existing UI modules still import it; removing it before all call sites are migrated would break the app build.

## Verified current customer Firebase dependencies
- `src/App.tsx`: Firebase Auth state listener and Realtime Database reads/writes for settings, stores, menus, delivery partners, customer profile, wallet, feedback, orders, favorites, used UTRs, stock, and checkout.
- `src/components/AuthScreen.tsx`: email/password signup/login, Google sign-in, password reset, customer profile creation, referral lookup and wallet credits.
- `src/hooks/usePushNotifications.ts`: Firebase Messaging token handling and writes to customer notification settings.
- `package.json`: `firebase` dependency remains until the last Firebase import is removed.

## Worker routes confirmed from Admin client source
- `POST /api/auth/login` with email/password; response includes `success`, `token`, and `user`.
- `GET /api/auth/me` with Bearer JWT; Admin client expects `success` and `user`.
- Admin API uses `/api/admin/documents` (GET/POST/DELETE) and `POST /api/admin/actions`.
- Rider client source confirms `GET /api/public/settings` and `GET /api/rider/sync`.

The Admin login client enforces `user.role === "admin"`; customer login must use the same auth route only if the Worker supports customer-role credentials. The exact customer route and payload/response contract are not yet confirmed. Do not assume Admin-only document/action endpoints are appropriate for customer access.

## Migration sequence
1. Add a typed Worker API client with a configurable base URL and Bearer JWT session handling.
2. Confirm/add customer-role auth routes and session verification, including signup, password reset, and Google OAuth exchange.
3. Add customer-scoped profile, catalog, favorites, orders, wallet ledger/requests, checkout, refund, feedback, and device-token routes.
4. Move all price, stock, coupon, delivery-fee, payment verification, wallet, referral and order-state decisions to the Worker. Never trust client-supplied totals or payment status.
5. Migrate each feature and its tests; then remove Firebase Auth, Realtime Database, Messaging, `src/firebase.ts`, and the `firebase` package.
6. Run TypeScript/lint/build and API integration checks before merging.

## Safety
- Use the same existing D1 binding/database; do not create a parallel database.
- Do not run D1 reset, destructive migrations, or import old Firebase data.
- Do not put Worker secrets, JWT signing secrets, D1 credentials, or payment secrets in browser environment variables.
- Keep the current customer UI and workflows intact.
- No production Worker deployment or D1 mutation is performed by this source import.


## Additional backend discovery (2026-12-02)
- The Admin client config identifies the current Admin Worker base as `https://chutki-api.nurhussainpramanik15.workers.dev`.
- The Admin client calls `POST /api/auth/login` and `GET /api/auth/me`, and explicitly rejects any returned user whose role is not `admin`. These routes therefore cannot be assumed to be customer auth.
- The Rider repository contains a separate Worker source at `chutki-rider-d1/cloudflare-backend/src/index.js`, with Wrangler name `chutki-rider-api` and D1 binding configured for `chutki-production`. Its `/api/auth/login` and `/api/auth/register` handlers query/insert the `riders` table; they are rider-only and must not be reused for customers.
- A transport-only client was added at `src/cloudflareApi.ts`. It supports configurable Worker base URL, JSON requests, Bearer JWT attachment, session-scoped token storage, and normalized errors. It intentionally contains no guessed feature endpoints.
- The source for the deployed `chutki-api` Worker and a customer-role route contract have not yet been found in the accessible repositories. Customer authentication and D1 feature migrations remain blocked on those verified contracts.


## Live Worker and D1 verification (2026-12-02)
The Cloudflare account connection was used to inspect the deployed `chutki-api` Worker and the existing `chutki-production` D1 database read-only. The Worker has the `DB` D1 binding to the same existing database UUID recorded in the Rider repository and a `JWT_SECRET` secret binding. No secret value was read.

Verified live customer routes:
- `POST /api/auth/register`: creates a `customer` role account; password minimum is 10 characters; returns `userId` but does not issue a token.
- `POST /api/auth/login`: returns `success`, `token`, `expiresIn`, and user details including role. The customer client must explicitly require `role === "customer"`.
- `GET /api/auth/me`: validates the Bearer JWT and returns the authenticated user.
- `POST /api/orders`: customer-only order creation; server reads product prices/stock from D1 and accepts one `store_id` per order.
- `GET /api/orders`: customer-only order history.
- `POST /api/orders/rider-rating`: customer-only rating of completed delivery.
- Admin/store/rider routes are role-guarded and must not be called from the customer app.

The live database was queried with SELECT/PRAGMA only. It contains the existing `users`, `stores`, `products`, `orders`, `order_items`, `wallet_accounts`, `wallet_transactions`, `wallet_requests`, and related tables. Current sample store/product rows are not approved, so the customer catalog correctly returns no unapproved inventory.

## Staged implementation on `customer-worker-api-migration`
- Captured the currently deployed Worker source into `backend/chutki-api/worker.js` for review and version-controlled changes.
- Added `GET /api/catalog`, exposing only active, approved, non-suspended stores and approved, available, in-stock products.
- Added customer-owned profile read/update, wallet ledger read, wallet deposit/withdrawal request submission, favorites, refund review requests, and customer feedback routes.
- Added `backend/chutki-api/migrations/0002_customer_api.sql` for additive customer profile, favorites, refund request, and feedback tables. This migration has NOT been applied to production.
- Added typed frontend API services in `src/cloudflareApi.ts` and `src/customerApi.ts`.
- Added a GitHub Actions validation workflow. Worker syntax validation passed; app dependency installation initially failed because the legacy Google Auth Capacitor package conflicts with Capacitor Core peer versions. The workflow now uses `--legacy-peer-deps` so typecheck/build can run; check the latest run before merging.

## Remaining integration gates
- The existing customer `App.tsx`, `AuthScreen.tsx`, and push-notification hook still contain Firebase imports and RTDB listeners/writes. They are not yet migrated; do not remove the Firebase dependency until every call site is converted.
- The existing Worker customer registration/login routes are verified, but Google OAuth and email-verification/reset email delivery are not implemented in the live Worker. Do not show those options as working in the customer UI until a supported provider/flow is added.
- Existing order creation is one-store-per-request. A truly atomic multi-store checkout needs a dedicated Worker transaction endpoint; the current route does not provide that guarantee.
- Refund routes added in the staging snapshot create review requests only; they do not credit wallets or mark payments refunded. Actual refunds remain Admin-controlled.
- Apply migration `0002_customer_api.sql` only after reviewing the Worker changes and running integration tests against a non-production database or an approved maintenance window. Do not run destructive SQL.
- No production Worker deployment and no production D1 writes were performed during this work.
