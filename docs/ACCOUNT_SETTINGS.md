# Account Settings

Business users can open the gear icon in the top bar or **Account → Account
Settings** in the sidebar. `#settings` is directly navigable. The responsive menu
contains **Identity & Profile** and **Security**, with all six requested actions.

## Identity & Profile

- **KYC Verification:** shows the existing cardholder identity record matching
  the signed-in user's verified email **within their own business**. Open that
  record or start the existing cardholder verification form prefilled with the
  user's name/email. This is not an invented account approval or a duplicate
  identity service. Business verification remains under API Keys, and existing
  subscription/production/KYC gates still apply.
- **Edit Profile:** updates first/last name, username, birth date, country,
  international phone number and residential address. Uses the complete
  existing country list and calling-code hints, including Haiti +509. A country
  switch never silently rewrites an existing saved phone number. Server
  validation requires a valid number matching the selected country.
- The verified login email is deliberately read-only. Contact support for an
  email-change/reverification process; profile updates cannot replace a verified
  email without proving ownership. Profile changes do not rewrite an already
  verified cardholder/provider identity or silently grant new KYC approval.

## Security

- **Auth PIN:** optional six-digit, bcrypt-hashed PIN. Once configured it adds a
  check to profile, password, PIN and webhook changes, alongside the current
  password. It does **not** replace login email OTP or claim to be a separate
  multifactor mechanism.
- **Transaction PIN → Security PIN:** optional four-digit, bcrypt-hashed PIN. Once configured it
  is checked server-side before dashboard subscription checkout and registered
  dashboard card fund/withdraw/funding paths. Creating a new API key or enabling
  renewal also requires the configured PIN, preventing a session-only bypass
  through freshly minted server credentials. Cancelling renewal needs no PIN.
  Existing API keys are not silently revoked when a PIN is configured.
  The browser opens an accessible
  masked PIN dialog, retries the same request/idempotency key once, and clears
  the input on submit/cancel. This does not introduce card-money routes that did
  not previously exist. Partner `/v1` API calls remain authorized by their
  server-side API keys; automatic renewals retain their explicit prior consent.
- PIN setup/change requires the current password and existing Auth PIN when
  configured. Changing a configured Transaction PIN also requires its current
  value. Repeated/sequential trivial PINs are rejected. Lost PIN recovery is a
  support process, not an insecure self-service bypass.

The Security PIN screen shows the private-PIN warning, Current PIN, New PIN and
Confirm New PIN, individual accessible Show/Hide buttons, the exact four-number
helper text, and **Update PIN**. All fields start masked. Shown PIN values are
cleared/remasked after a server submission attempt, authorization-dialog
cancellation, or navigation. For first-time setup there is
no fabricated current PIN: that field is disabled and the explanation says to
choose the first PIN. Current-password/configured Auth PIN checks are retained.

Existing six-digit transaction PINs are **not truncated or reset**. A small
metadata migration marks pre-existing hashes as length six. Their owners can
continue authorizing with the existing value, or enter it once as Current PIN
to switch to a new four-digit PIN. New transaction PINs must always be exactly
four ASCII numbers; leading zeroes are preserved. The authorization prompt uses
the server-provided length for compatibility. Auth PIN and email OTP remain six
digits. Repeated migrations preserve the chosen length and hash.
- Failed password/Auth PIN/Transaction PIN checks are tracked independently per
  user and credential in PostgreSQL. Five failures lock that credential for
  fifteen minutes, even across IP changes/server restarts. Successful checks of
  one credential do not reset another credential's failure counter.
- Settings writes are capped at 30/hour/user; dashboard money confirmations at
  30/minute/user, in addition to existing global limits.
- **Change Password:** requires current password and configured Auth PIN,
  confirms a different password (12+ characters, at most 72 UTF-8 bytes to avoid
  bcrypt truncation), revokes all older browser/bearer sessions via a database
  session version, and consumes outstanding email OTP challenges atomically.
  Sign in again with the new password and email OTP. API keys are not revoked.
  The login-to-OTP handoff also checks the password/session version, so a stale
  in-flight password check cannot issue a fresh challenge after rotation.

Credentials are masked in forms, never returned by settings reads, and never
saved in browser storage. Database tenant/admin application roles have no direct
access to the private credential/attempt/webhook tables. Profile/security writes
are audited without storing passwords, PINs or webhook secrets in the audit
payload. All routes use existing authenticated business guards and cookie CSRF
checks. Suspended users remain blocked.

## Transaction webhooks

**Webhook** accepts a public HTTPS URL and enable/disable switch, with the same
credential checks. A save rotates the signing secret and cancels older queued
deliveries; copy the new signing secret from the one-time in-app display. Reads
return only URL/state and last-delivery status. Losing the displayed secret
requires saving again to rotate it; it cannot be retrieved later.

The secret is encrypted with AES-256-GCM (fresh IV, authenticated ciphertext)
using a domain-separated key derived from the existing server `JWT_SECRET`.
Never put it in frontend source, logs or chat. Rotating `JWT_SECRET` invalidates
sessions and requires resaving webhook configuration to rotate signing material
for the new encryption key. No additional deployment credential is required.

PostgreSQL triggers enqueue `transaction.updated` after:

- A committed wallet ledger entry (deposit credit, hold/debit, refund,
  subscription charge, etc.).
- Creation or a meaningful status/amount/currency/type update to a recorded card
  transaction.

Payloads contain only a delivery ID and minimal transaction data: source, record
ID, entry/type, amount, currency, status and creation time. They contain no KYC
documents, email, PAN, CVV or login credentials. A wallet event describes the
ledger entry (including holds/refunds), not a claim that every provider event
was ingested or that a pending card authorization settled.

The durable outbox is part of the originating financial transaction: rollback
also removes its notification. The worker runs every 20 seconds in the normal
server process, claims rows with leases/`SKIP LOCKED`, and retries up to five
attempts. Only 2xx responses count as success. It recovers expired processing
leases, including a crashed final attempt. Events are at-least-once and may be
out of order; receivers should deduplicate delivery IDs and fetch current
transaction state before relying on an older notification.

Example body:

```json
{
  "id": "<delivery UUID>",
  "event": "transaction.updated",
  "data": {
    "source": "wallet",
    "id": "<ledger ID>",
    "type": "deposit",
    "amount": "10.00",
    "currency": "USD",
    "status": "posted",
    "createdAt": "<ISO timestamp>"
  }
}
```

Headers: `X-Zytrelix-Event`, `X-Zytrelix-Delivery`,
`X-Zytrelix-Timestamp` (Unix seconds), and
`X-Zytrelix-Signature: v1=<hex HMAC-SHA256>`.

Verify HMAC over `timestamp + "." + exact raw request body`, using the displayed
secret as a UTF-8 string (do not decode its base64url appearance). Compare in
constant time, enforce an appropriate timestamp tolerance, deduplicate delivery
IDs, and return 2xx only after safely accepting the event.

SSRF protections require HTTPS/443, reject URL userinfo/fragments/IP literals,
and reject any DNS answer containing private, loopback, link-local, mapped,
multicast or reserved addresses. DNS is revalidated at delivery, and the chosen
public IP is pinned to the HTTPS request while normal hostname/TLS validation
continues. Redirects are never followed. A configuration change cancels unsent
old deliveries; a network request already in flight cannot be recalled.

Notifications cover transactions **recorded in this app**, not a new provider
ingestion service. No notification is sent merely by opening Settings.

## API and validation

- `GET /api/account/settings`
- `PATCH /api/account/profile`
- `POST /api/account/pin/auth`
- `POST /api/account/pin/transaction`
- `POST /api/account/password`
- `PUT /api/account/webhook`

Sensitive writes require `currentPassword` and, once configured, `authPin`.
PIN writes require `newPin`/`confirmPin`, plus `currentPin` for an existing
Transaction PIN. Password writes require `newPassword`/`confirmPassword`.
Interactive money requests use `X-Transaction-PIN` only after the server returns
428/`TRANSACTION_PIN_REQUIRED`. PIN authorization never bypasses existing
business, subscription, provider-production or idempotency checks.

`npm run check`, `npm run test:settings-ui`, and
`TEST_DATABASE_URL=postgresql://localhost/zy_settings_test npm run test:settings`.
Integration checks reject non-local/non-test databases. Email, DNS and HTTPS
deliveries are mocked; they never send real notifications, call a card provider,
or change production accounts. Existing-feature regressions are separate suites.
