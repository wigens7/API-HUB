# Dashboard Account Settings

The top-bar gear and sidebar **Account Settings** open KYC status, profile
editing, Auth PIN, Transaction PIN, password changes and transaction webhook
configuration. See [Account Settings](docs/ACCOUNT_SETTINGS.md) for credential
protections, existing-KYC integration, PIN scope, signed webhook deliveries,
session revocation and tests.

# Manual USDT deposits

Deposits now use the configured TRC20/BEP20 shared wallets, mandatory verified
TXIDs, and administrator approval before any USD credit. See
[Manual deposits](docs/MANUAL_DEPOSITS.md) for the wallets, review workflow,
shared-wallet ownership limitation, migration precautions and tests.

# Email verification

Registration and sign-in now require email OTP through Resend before an
authenticated session is issued. See [Email OTP setup](docs/EMAIL_OTP.md) for
Railway variables, rollout behavior, security controls and local test commands.
The existing `RESEND_API` variable is supported without renaming.

# Subscription plans and USD-wallet activation

The dashboard offers Starter ($0/month, 200 card creations), Growth ($50/month,
5,000), Scale ($100/month, unlimited), and Pro ($500/month, unlimited).
These limits apply per subscription billing month to the currently supported card
creation API; pending/unknown operations reserve a slot, failed operations do not.

The onboarding order is **activate a plan → submit business verification →
admin approval → production credentials**. Even Starter must be explicitly
activated. Subscription and business approval are separate checks.

- `GET /api/subscription` returns the catalogue, current plan, period, wallet
  balance, card usage and the authenticated business's receipts.
- `POST /api/subscription/checkout` accepts `plan`, `acceptedTerms: true` and
  `autoRenew` (boolean), plus an `Idempotency-Key` header. Prices are server-owned;
  clients cannot select a different business, amount, or currency.
- Paid activation atomically debits the existing USD ledger and creates a
  receipt. A wallet lock serializes activation, card funding and renewal.
  An active plan cannot be charged again or changed mid-period.
- Auto-renew is **off by default** and requires explicit customer consent.
  `PATCH /api/subscription/renewal` with `{ "enabled": false }` stops future
  renewal but preserves access through the paid period. Customers can enable it
  for an active plan after confirming the monthly wallet deduction.
- The app checks renewals every minute. Insufficient balance pauses access and
  retries after funds arrive; suspended businesses are not charged. Restarts do
  not create duplicate payments and missed months are never billed retroactively.
- API credentials, business-submission endpoints and card creation enforce the
  active period server-side. The billing SQL role is separate from the ordinary
  tenant role; tenants retain read-only subscription/receipt access.

**Rollout:** startup migrates legacy `free`/`enterprise` names to `starter`/`pro`.
Legacy records are not opted into wallet charges. Accounts without an explicitly
activated billing period must choose a plan (including free Starter) before the
new access checks permit business submission or partner-API use. Admin grants
remain complimentary for one month and never enable auto-renew automatically.

The supplied per-card/funding fee schedule is displayed in the plan catalogue
and is **separate** from subscription debits. This change does not add a second
card-service fee debit, change provider transaction charges, implement new
non-reloadable card products, or invent unspecified rate-limit tiers. Those
services depend on the provider's supported API and commercial configuration.

Validation:

```sh
npm run check
npm run test:subscription-ui
node scripts/cardholder-ui-check.js
TEST_DATABASE_URL=postgresql://localhost/zy_subscription_test npm run test:subscription
```

The integration test refuses non-local or non-`*_subscription_test` databases.
It initializes the schema and must only run against a disposable test database.

# ZYTRELIX API Infrastructure

A multi-tenant Node.js + Express + PostgreSQL API Hub for businesses integrating with ZiiroPay card/KYC services. The frontend is plain HTML, CSS and JavaScript under `public/`.

## Features implemented

- Business registration and login with bcrypt password hashing and 12-hour JWT sessions.
- Admin account bootstrap from environment variables.
- Business approval/suspension workflow in the admin dashboard.
- Tenant-scoped API key creation and revocation. Raw keys are shown once and only SHA-256 hashes are stored.
- Partner API authentication with `X-API-Key`, tenant isolation and usage metering.
- KYC submission proxy and KYC status lookup through ZiiroPay's documented legacy card endpoints.
- Card creation restricted to a customer with an approved KYC record for that business.
- Card listing, details, transaction history, funding/withdrawal and freeze/activate routes.
- Admin business management and audit log.
- No KYC document images are stored in Zytrelix. The Base64 ID image is forwarded directly to ZiiroPay.
- Sandbox-first provider configuration.

## Project structure

```text
zytrelix-api-hub/
├── public/
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── server.js
├── package.json
├── .env.example
├── .gitignore
└── README.md
```

## Deploy on Railway

1. Push this folder to a GitHub repository.
2. In Railway, create a project from that GitHub repository.
3. Add a Railway PostgreSQL service to the same project.
4. Add the variables below to the Node.js service. Set `DATABASE_URL` to Railway's PostgreSQL connection variable, usually `${{Postgres.DATABASE_URL}}` (select the actual database service name in Railway's variable picker).
5. Deploy. The app creates its tables automatically on first start.
6. Open the generated domain and sign in using `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
7. Review the deployment logs and `/api/health` endpoint.

## Required Railway variables

```env
NODE_ENV=production
DATABASE_URL=${{Postgres.DATABASE_URL}}
DATABASE_SSL=true
JWT_SECRET=<at-least-32-random-characters>
ADMIN_NAME=Platform Admin
ADMIN_EMAIL=<your-admin-email>
ADMIN_PASSWORD=<long-unique-password>
ZIIROPAY_API_KEY=<server-side-provider-key>
ZIIROPAY_MODE=sandbox
ZIIROPAY_BASE_URL=https://www.ziiropay.com/api
```

Signup uses a newly generated addition question each time the registration form opens. The answer is held and checked by the server; each challenge expires after five minutes and can be used only once. This is a basic anti-spam check, not a full CAPTCHA, so automated clients can solve the arithmetic.

Do not commit `.env`. Do not put ZiiroPay credentials in `public/`, browser JavaScript, GitHub source, or screenshots. Use Railway Variables.

## Local development

Requires Node.js 20+ and a PostgreSQL database.

```bash
cp .env.example .env
npm install
npm start
```

Open `http://localhost:3000`.

The end-to-end security and finance checks request and solve a fresh server-issued addition challenge for each test registration. No external CAPTCHA keys are needed.

## Partner API

Every approved business can create a Sandbox API key from the dashboard. Send it using:

```http
X-API-Key: zy_test_...
Content-Type: application/json
```

Base URL: `https://YOUR-DOMAIN/v1`

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/v1/status` | Check key and workspace |
| POST | `/v1/kyc` | Submit end-user KYC |
| GET | `/v1/kyc/status?email=...` | Retrieve KYC status for an email owned by that business |
| POST | `/v1/cards` | Create a card for an approved KYC customer |
| GET | `/v1/cards` | List this business's cards |
| GET | `/v1/cards/:cardId` | Get card details |
| GET | `/v1/cards/:cardId/transactions` | Get card transaction history |
| POST | `/v1/cards/:cardId/funding` | Fund or withdraw |
| POST | `/v1/cards/:cardId/status` | Freeze or activate |

### KYC required fields

`first_name`, `last_name`, `id_number`, `email`, `phone_number`, `date_of_birth`, `dial_code`, `id_front_image` (Base64), `line1`, `state`, `postal_code`, `city`, `country`, `id_type`, `occupation`, `employment_status`, `account_purpose`, `annual_salary`, `expected_monthly_volume`, `place_of_birth`.

ZiiroPay's public reference specifies the three-letter country code and uses `HTI` for Haiti. Its public card endpoints document `public_key` and query parameters, including `mode=sandbox` for test requests. This project implements that legacy reference format. ZiiroPay also presents newer API authentication examples elsewhere. Confirm the exact API version and credentials enabled for your merchant account before live use.

## Important provider/compliance dependencies

This application is deployable, but actual ZiiroPay processing requires valid merchant credentials and account permissions. Before accepting real customer data or issuing cards, obtain written confirmation from ZiiroPay covering:

- Permission to resell or provide API access to multiple third-party businesses.
- Whether one master account can submit KYC and issue cards for multiple businesses, or whether each business requires a provider subaccount.
- KYC/customer ownership, country eligibility, production limits and fees.
- The exact API version, authentication method, request fields and response formats for your account.
- Webhook signing/verification method and supported custom headers.

The current webhook receiver is disabled unless `ZIIROPAY_WEBHOOK_SECRET` is set. It only supports a shared `X-Zytrelix-Webhook-Secret` header if ZiiroPay can be configured to send it. The public webhook reference does not specify a signature algorithm, so do not assume this is ZiiroPay's native signing mechanism.

## Security notes and remaining production hardening

- KYC image content is not stored by this app. It is passed to the provider in the request. Ensure TLS is enabled and obtain the required privacy/legal approvals before collecting identity documents.
- Add encrypted object storage only if there is a documented business need and a retention/deletion policy.
- Add MFA, password reset/email verification, stronger admin role separation and account recovery before broad customer onboarding.
- Add billing, plan limits and partner webhook delivery/retry handling before charging customers for usage.
- Provider card-detail responses may contain PAN/CVV. The app redacts these values from API responses returned through the dashboard logs, but cardholder data display/storage and PCI DSS scope require a separate compliant design. Do not log or persist full card numbers or CVV.
- Funding and withdrawal routes call the provider directly. Add business-level balance/limits, idempotency and explicit transaction confirmation before allowing external partners to use them in production.
- API key creation is limited to the configured provider environment. Sandbox keys cannot call production and vice versa.
- This code is a deployable foundation, not a certification of regulatory compliance, PCI compliance or provider approval.

## Official provider references reviewed

- https://ziiropay.readme.io/reference/submit-card-kyc
- https://ziiropay.readme.io/reference/get-kyc-status
- https://ziiropay.readme.io/reference/create-dollar-card
- https://ziiropay.readme.io/reference/get-card-details
- https://ziiropay.readme.io/reference/get-card-history
- https://ziiropay.readme.io/reference/fund-withdraw-card
- https://ziiropay.readme.io/reference/freezeactivate-card
- https://ziiropay.readme.io/reference/create-subaccount
- https://ziiropay.readme.io/reference/webhook


## Access control (admin vs business)

- Pages: `/login` (public), `/dashboard` (business role only), `/admin` (admin role only). Dashboard code for each role is served only to that role; anonymous users are redirected to `/login`, wrong-role users get 403 or are sent to their own dashboard.
- Sessions are httpOnly, SameSite=Strict cookies. Role, business and business status are re-read from the database on every request, so a suspended business loses access immediately. State-changing cookie requests require the `X-Zytrelix-Client` header and a same-origin `Origin`.
- `/api/admin/*` requires the admin role. `/api/keys`, `/api/kyc`, `/api/cards`, `/api/transactions`, `/api/activity`, `/api/dashboard` and `/api/subscription` require a business user and only touch that business.
- Database isolation: tenant requests run as the non-superuser role `zytrelix_tenant` with PostgreSQL row-level security on `business_id = app.business_id`; admin requests run as `zytrelix_admin`. Neither role can read `users.password_hash` or `api_keys.key_hash`. Roles, grants and policies are created at startup.
- Admin features: approve/suspend businesses, approve/reject KYC (admin decisions are not overwritten by provider sync), revoke any API key, view all transactions, change plan or pause/cancel subscriptions (paused or cancelled subscriptions block the partner API), audit log.
- Create the first admin with `ADMIN_EMAIL` and `ADMIN_PASSWORD` (12+ characters).
- Verify: `BASE=... ADMIN_EMAIL=... ADMIN_PASSWORD=... DATABASE_URL=... node scripts/security-check.js`.


## White-label card issuing (multi-tenant)

ZYTRELIX is the only customer-facing platform; the card issuer is a server-side detail and its identifiers and credentials are never returned by any API.

Flow: business registers and creates an API key, then `POST /v1/customers`, `POST /v1/customers/:id/kyc`, `GET /v1/customers/:id/kyc` (synced from the provider), `POST /v1/wallet/deposit-address` (USDT, TRC20 or BEP20) then send USDT (TRC20) to the returned address: with `TRON_XPUB` set the address is personal to the business and the wallet is credited automatically after TronGrid confirms the transfer (docs/AUTO_TRC20_DEPOSITS.md); otherwise submit the TXID with `POST /v1/wallet/deposit-requests` for administrator approval, then `POST /v1/cards`, `/fund`, `/withdraw`, `/freeze`, `/activate`, `GET /v1/cards/:id`, `/history`.

- Card creation, funding and withdrawal require an `Idempotency-Key` header. Same key and body replays the stored result; a timeout leaves the operation `unknown` with funds held until the reconciler or an admin resolves it.
- Webhooks: register `https://<domain>/api/webhooks/ziiropay/<ZIIROPAY_WEBHOOK_SECRET>`. Payloads are never trusted for money: they only trigger re-verification.
- Env: `ZIIROPAY_API_KEY`, `ZIIROPAY_MODE` (sandbox or production), `ZIIROPAY_WEBHOOK_SECRET`, `PROVIDER_PRODUCTION_ENABLED` (must be `true` before live financial operations), `RECONCILE_INTERVAL_SECONDS`, `MAX_OPERATION_AMOUNT`.
- Tests: `node scripts/stub-provider.js` (local stand-in), start the server with `ZIIROPAY_BASE_URL=http://127.0.0.1:9099 ZIIROPAY_API_KEY=stub-public-key ZIIROPAY_WEBHOOK_SECRET=... PROVIDER_TIMEOUT_MS=1500`, then `node scripts/finance-check.js` and `node scripts/security-check.js`. These run against a stub, not the real provider.
- Open questions for the provider: `docs/ZIIROPAY_CLARIFICATIONS.md`.
