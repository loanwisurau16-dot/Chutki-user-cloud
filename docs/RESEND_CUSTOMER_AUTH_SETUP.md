# Resend setup for Chutki customer authentication

This branch keeps customer password and Google authentication independent of email delivery. Email verification and email-based password reset are deferred because no verified sending domain is configured. These changes are staged only; they are not active in production until the D1 migration, Worker deployment, and frontend migration are completed and tested.

## Resend free plan

Resend currently lists a $0/month tier with 3,000 transactional emails/month and a 100-email daily limit. Limits and eligibility can change; check the live pricing page before launch:
https://resend.com/pricing/

## Required Cloudflare Worker configuration

Add these as Worker variables/secrets for the existing `chutki-api` Worker. Never put the API key in GitHub source, Vite environment variables, the Android APK, or a chat message.

- Secret: `RESEND_API_KEY` — Resend API key with sending permission.
- Variable: `RESEND_FROM` — sender identity, e.g. `Chutki <no-reply@your-verified-domain.example>`.
- Variable: `CUSTOMER_APP_URL` — HTTPS customer web-app origin where the app can process `emailVerificationToken` and `passwordResetToken` query parameters.

In Resend, add a domain you own and publish the exact SPF/DKIM DNS records shown in its dashboard. Verify the domain before using a branded sender. Do not use the example domain above literally.

## D1 migration order

Apply these additive migrations to the existing `chutki-production` D1 only after taking a backup and checking the live schema:

1. `0002_customer_api.sql`
2. `0003_customer_email_auth.sql`

The second migration adds `users.email_verified_at`, `users.email_verification_required`, and `customer_auth_tokens`. It does not drop or reset existing tables. Existing accounts retain `email_verification_required=0`; newly registered password accounts are required to verify.

## Added routes

- `POST /api/auth/customer/resend-verification` — accepts `{ "email": "..." }`; response does not disclose whether an account exists.
- `POST /api/auth/customer/verify-email` — accepts `{ "token": "..." }`; token is one-use and expires after 24 hours.
- `POST /api/auth/forgot-password` — customer reset email; preserves the existing rider-to-Admin support-ticket flow.
- `POST /api/auth/customer/reset-password` — accepts `{ "token": "...", "password": "..." }`; token is one-use and expires after one hour. Password reset increments `token_version` to revoke existing JWT sessions.
- `POST /api/auth/register` creates a customer without requiring email verification, returns a Cloudflare JWT, and stores their delivery address in `customer_profiles`.

## No-domain operating mode

- Customer password login and Google login are designed to work without Resend.
- Email verification and customer email-password reset must remain unavailable until a sending domain is verified and the app has a verified reset/verification screen.
- The current React auth screen and main app still use Firebase Auth and Firebase Realtime Database. Updating the API helper alone does **not** switch the live customer UI to Cloudflare. Do not deploy this as a completed Firebase replacement.

## Still required before production cutover

- Finish Google ID-token verification and Google sign-in exchange against the Worker.
- Migrate the React authentication screens and app session lifecycle from Firebase Auth to `src/customerApi.ts`, then migrate all Firebase Realtime Database reads/writes. The current UI still contains Firebase Auth calls.
- Complete customer frontend Firebase RTDB read/write migration and push-notification replacement.
- Complete server-authoritative atomic multi-store checkout, payment verification, wallet ledger and idempotency.
- Reconcile the branch Worker snapshot with the currently deployed Worker before any deployment.
- Back up D1, apply migrations, deploy Worker, and run customer/rider/store/admin end-to-end tests.

No production D1 migration or Worker deployment has been performed by this change.

## Google sign-in

Set the Worker variable `GOOGLE_CLIENT_ID` to the exact OAuth Web client ID used by the Android Google sign-in plugin. The staged `POST /api/auth/google` route validates the supplied ID token through Google's token validation endpoint, checks the audience and issuer, and requires `email_verified=true` before issuing a Chutki JWT. The React UI still needs to call this route; its current Google flow still uses Firebase.
