# Email OTP with Resend

Email verification is **enabled by default** for registration and password-based
sign-in, including administrator sign-in. A correct password alone no longer
creates an authenticated session. Existing browser sessions without the signed
OTP claim must sign in again after rollout. Partner API keys are unchanged.

## Railway configuration

- `RESEND_API_KEY` is the standard server-side Resend key name. The deployment's
  existing `RESEND_API` name is also supported; it does not need renaming.
- `RESEND_FROM_EMAIL` optionally overrides `Zytrelix <no-reply@zytrelix.com>`.
  The sender must belong to a domain verified for sending in the same Resend
  account as the application's API key. The connected Resend account reported
  `zytrelix.com` verified and sending enabled during implementation.
- `JWT_SECRET` remains required and also protects stored OTP digests.
- `AUTH_EMAIL_OTP_ENABLED=false` is an explicit legacy-mode switch for isolated
  regression tests or an operator-controlled rollback. Do **not** disable it
  for the normal production OTP flow.

Keep keys in Railway's protected variable interface. Do not commit them, print
them, or put them in browser JavaScript. `USER_EMAIL`/`USER_PASSWORD` are not used
as SMTP credentials. Sending uses Resend's HTTPS API, without an extra SDK.

## Flow and endpoints

1. Valid registration or valid email/password returns HTTP 202, `otpRequired`,
   an opaque challenge ID, masked destination, expiry and resend delay. No
   authenticated cookie is issued. The browser shows the OTP screen.
2. `POST /api/auth/otp/verify` accepts `{challengeId, code}`. A valid, unexpired,
   single-use code marks email verified and issues the existing HttpOnly,
   SameSite=Strict session with a signed OTP claim.
3. `POST /api/auth/otp/resend` accepts `{challengeId}`. It replaces the old code,
   preserves failed-attempt counts, and enforces a 60-second delay and at most
   three deliveries on that challenge.

OTP requests require the normal `X-Zytrelix-Client: web` header and same-origin
requests. Challenges and codes are not stored in localStorage or sessionStorage.

## Security and failure handling

- Cryptographic six-digit codes expire after ten minutes.
- Database records contain a context-bound HMAC, **not plaintext codes**.
- Codes and provider credentials never appear in API responses, URLs, audit
  details or application logs. Mail delivery errors expose only a generic
  failure; the server may log the HTTP status, not the provider response.
- User-level row locks serialize issuance, verification and resend across
  replicas. A challenge succeeds once, even with simultaneous verification.
- Five wrong attempts lock verification; resend does not reset the count.
  Recent account-wide attempts and sends also limit challenge replacement.
  New challenges cannot bypass the recent attempt lockout.
- Repeated correct-password submissions reuse an unexpired pending challenge
  without sending another email or extending its expiry.
- Auth endpoints keep IP rate limits. Verify/resend share a separate 30-request
  per-15-minute IP limiter in addition to the database-backed account limits.
- Suspended/deleted accounts and changed email destinations cannot complete
  an earlier challenge. Tenants and application-admin DB roles cannot read
  the OTP table or change users' verification timestamps.
- If delivery fails, no session is granted. The email transaction rolls back;
  a failed resend leaves the previous code usable. If initial registration
  already created the account, the user can sign in with their password to
  request a code instead of registering again.
- The additive schema initializes with the existing startup migration path.
  No existing business data or balances are rewritten.

## Validation

`npm run test:otp` requires a disposable **local** database named `*_otp_test`.
It mocks the email transport in process; it cannot send real email.
`npm run test:otp-ui` runs real-DOM checks in jsdom.
Existing security/finance regression scripts can run against an isolated local
server with OTP explicitly disabled; the dedicated OTP suite tests it enabled.
Deposit/subscription suites use synthetic already-OTP-verified test sessions.

Local mocked delivery confirms application behavior, **not** inbox delivery or
the validity of the Railway key. After merge/deploy approval, complete a real
sign-in through the live site and confirm receipt and successful verification.
