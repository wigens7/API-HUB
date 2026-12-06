# Deposit dashboard

The current funding workflow is documented in [Manual USDT deposits](MANUAL_DEPOSITS.md).
It uses TRC20/BEP20 shared wallets, verified TXIDs and mandatory administrator
approval. Provider-profile/address behavior described below applies only to
the explicit legacy provider mode, not the default manual flow.

The Deposit navigation now shows Total Balance, Total Cards, Total Transactions,
Total Spent, Balance Overview, Balance by Currency, Recent Transactions, Your
Cards, Subscription and API Usage.

`GET /api/deposit-overview` requires a business session and runs read-only queries
in the authenticated business's tenant context. It does not contact the card
provider or generate an address. Responses use `Cache-Control: no-store`.

## Metric definitions

- Balance is the sum of the account's USD ledger, including outstanding holds.
- Balance change compares the current balance with the balance at the start of
  the current UTC calendar month. A zero opening balance with a positive current
  balance shows “New balance this month” instead of an invented percentage.
- Total Cards includes all account cards; the active count is shown separately.
- Total Transactions counts recorded card transactions plus confirmed deposits
  and subscription ledger charges during the current UTC calendar month.
- Total Spent means **settled USD wallet outflows** for card funding and
  subscriptions. Pending holds and failed operations are excluded. It is not a
  claim about merchant purchases, which are not stored in this app's ledger.
- Currency distribution reflects the USD-only wallet. USDT deposits credit USD;
  separate USDT, BTC and other holdings are not supported or fabricated.
- API usage counts this UTC calendar month's recorded authenticated requests.
  There is no configured monthly request quota, so no monthly “percent used”
  is invented. The displayed 120 requests/minute per-IP limit uses the same
  constant as the actual partner-API rate limiter.
- The subscription card uses the active plan and server-owned monthly price,
  not a hardcoded “No Plan” placeholder for subscribed accounts.

The original deposit-address and history tools remain behind **Add funds**.
Opening this dialog makes read-only requests; address generation still requires
an explicit click on **Get deposit address**. The dashboard no longer asks for
phone, country, state, city or address again. The backend retrieves those fields
from the authenticated business's saved registration, normalizes its stored
E.164 phone to the provider's international digits format, and ignores dashboard
request-body profile fields or business IDs. It never substitutes another
cardholder's profile. Existing provider accounts and deposit addresses are reused.
If a legacy account has no provider account and its saved profile is incomplete,
creation stops with a support message instead of inventing data or repeating
the personal-information form. Partner API profile fields remain supported for
backward compatibility; omitted fields fall back to that business's registration.
Escape, backdrop/close buttons and focus
return are supported. “View All” buttons open their actual destination pages;
API Usage is now a valid internal navigation destination without adding a
sidebar item.

The dashboard Transactions page uses the same feed of card transactions,
confirmed wallet deposits and subscription charges as Recent Transactions, so
“View All” does not omit wallet entries displayed on the overview.

## Validation

```sh
npm run check
npm run test:deposit-ui
npm run test:subscription-ui
node scripts/cardholder-ui-check.js
TEST_DATABASE_URL=postgresql://localhost/zy_deposit_test npm run test:deposit
```

The integration test refuses non-local databases or a database name not ending
in `_deposit_test`; use a disposable test database. DOM checks use jsdom and
mocked network responses, not a production browser session.
