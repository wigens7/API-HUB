# Administrator-approved USDT deposits

Manual deposits are the default. No production settings, chain transfers or
wallet credits were changed during implementation; local fixtures do not move
real funds.

## Customer flow

1. Open **Deposit → Add funds** and select **TRC20** or **BEP20**.
2. Click **Generate address**. The UI waits at least three seconds before showing
   the selected receiving wallet, even if the server responds sooner:
   - TRC20: `TMo8fkUp5ma5UhRAKLkF6dRbXYs9euq2sc`
   - BEP20: `0x8312a3f6cb9040ff61d154482a14649fe815a1ba`
3. Transfer only the specified USDT asset on that exact mainnet, then paste the
   complete TXID and confirm ownership. No repeated phone/address form is used.
4. A confirmed, verified transfer creates a **pending** request, not a credit.
   Only administrator approval creates the deposit receipt and USD ledger entry.

These are shared, fixed receiving wallets, **not newly generated or unique
per-customer wallets**. A per-business, per-network intent records the request
window. Generate before transferring and submit within the displayed 24-hour
window; unrelated earlier transfers are refused (five seconds of clock tolerance).
Older or legacy-address payments require administrator support, not a fabricated
TXID. Switching networks clears the previously shown wallet and claim form.
Late responses after closing the dialog cannot reveal the wrong address.

## Chain verification

TXIDs are required and normalized to 64 lowercase hex characters. The server,
not the browser, determines token, recipient, amount, decimals and finality.

- **TRC20:** mainnet Tether USDT contract
  `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`, six decimals. Reads the solidified
  `/walletsolidity/gettransactioninfobyid` receipt and requires successful
  execution and exactly one matching USDT `Transfer` to the configured wallet.
- **BEP20:** Binance-Peg USDT/BSC-USD contract
  `0x55d398326f99059ff775485246999027b3197955`, eighteen decimals.
  This is the Binance-Peg asset, not a claim that Tether natively issues USDT on
  BSC. Requires BSC mainnet chain ID 56, successful receipt, the exact token and
  recipient, a canonical block hash, and inclusion below the RPC's `finalized`
  block. Native BNB, lookalike tokens, removed logs and unfinalized receipts fail.

Self-transfers, zero/sub-cent amounts and ambiguous multiple incoming transfers
in a single transaction are refused. Verification service errors fail closed.
Public RPC availability is not a guarantee of future uptime.

USDT credits USD at 1:1 with no application fee. USD is rounded **down** to cents
using integer arithmetic, never rounded up from token dust. Full token precision
is preserved separately. Network fees are external to the credited transfer.

## Administrator review and attribution limitation

Open **Admin → Finance → Manual deposit approvals**. The queue shows customer,
network, TXID/explorer link, sender, recipient, on-chain amount and timestamp.
Approve/reject opens a review dialog. Approval requires:

- Independent payer-ownership evidence, not merely knowledge of a public TXID.
- An explicit ownership-review confirmation.
- A 10–500-character review note, visible to the customer.
- A fresh successful on-chain verification matching the stored transfer.

**Public blockchain data alone cannot prove which customer owns a transfer to a
shared wallet. This implementation does not add wallet-signature authentication.**
An attacker may copy a real public TXID; do not approve it solely because chain
verification passed, or from a screenshot alone. Establish ownership through
independently checked sender/payment evidence. An alternative future design is
unique customer wallets or a verified wallet-signature flow.

Pending/approved `(network, TXID)` pairs are globally unique. Approved transfers
can never be claimed again through this flow. If a false claimant reserves a
real TXID, an administrator can reject that uncredited claim; the actual payer
can then submit within their original valid intent window. Rejected records
remain auditable and cannot themselves be approved.

Approval locks the request and wallet, then atomically writes the deposit
receipt, ledger credit, review status and audit event. Concurrent approvals or
retries credit once. Rejection writes no credit. Customers cannot approve,
change amounts, choose another business, or update review rows through SQL roles.
Requests are row-level isolated; normal tenant/admin SQL roles have read-only
access to the manual-deposit tables. Application-admin review requires an
authenticated administrator, including the existing OTP session requirement.

## Rollout and existing provider paths

- `DEPOSIT_MODE` defaults to manual unless explicitly set to `provider`.
- Manual mode replaces provider address generation on dashboard **and** partner
  wallet APIs, and hides legacy provider addresses from the deposit view.
- In manual mode, legacy provider-history reconciliation, sync, scheduled jobs
  and deposit webhooks cannot automatically credit wallets.
- Historical receipts/ledger balances are preserved. Warn customers to use the
  new displayed wallets; previously sent/pending transfers to old provider
  addresses need a separate administrator migration/review process.
- The explicit `DEPOSIT_MODE=provider` setting exists for an operator-controlled
  legacy rollback and isolated legacy regression tests. It restores automatic
  provider reconciliation and is **not** the requested production manual mode.
- Manually crediting the app's USD ledger does not automatically replenish the
  card issuer's liquidity. Issuer funding/configuration remains a separate task.
- Startup creates the two manual tables and widens historical deposit
  `gross_amount`/`fee` precision to preserve eighteen token decimals. Existing
  amounts are preserved; repeat startup does not rewrite balances.

Default read-only verification endpoints:

- TRON: `https://api.trongrid.io`
- BSC: `https://bsc-rpc.publicnode.com`

Optional server-only settings: `TRON_RPC_URL`, `TRONGRID_API_KEY`, `BSC_RPC_URL`.
Only HTTPS URLs are accepted. Never collect provider keys in chat or put them
in frontend code. If public nodes throttle traffic, configure a production RPC
plan through the deployment's protected configuration; do not bypass validation.

## API and validation

- `POST /api/wallet/deposit-address`: `{token:"USDT",chain:"trc20"|"bep20"}`.
  Returns receiving wallet, intent ID, expiry and three-second display delay.
- `POST /api/wallet/deposit-requests`: `{intentId,txid,ownsTransfer:true}`.
- `GET /api/wallet/deposit-requests`: caller's own history.
- `GET /api/admin/deposit-requests`: administrator queue.
- `POST /api/admin/deposit-requests/:id/review`:
  `{decision:"approved"|"rejected",ownershipChecked:true,note}`.
- Equivalent partner `/v1/wallet/*` routes use the partner's authenticated
  business. The client cannot provide another business ID or credited amount.

Run `npm run check`, `npm run test:manual-chain`, `npm run test:manual-ui`,
and `TEST_DATABASE_URL=postgresql://localhost/zy_manual_deposit_test npm run test:manual`.
Integration tests reject non-local/non-test databases and use synthetic chain
proofs. Parser tests replace fetch in memory. UI tests use real DOMs in jsdom
with a controlled three-second timer. None execute real transfers.

Read-only health checks during implementation confirmed that both public mainnet
RPCs answered and BSC returned finalized-block state. This does **not** assert
that any customer deposit has been made, approved or credited.

References:

- [TRON confirmation semantics](https://developers.tron.network/docs/confirmation-semantics)
- [Tether supported protocols](https://tether.to/en/supported-protocols)
- [BNB Chain finalized-state RPC](https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/bsc-api-list/)
- [BEP20 token contract and decimals](https://bscscan.com/token/0x55d398326f99059ff775485246999027b3197955)
