# Automatic USDT (TRC20) deposits

Each business gets its own TRON address. When USDT arrives and TronGrid reports it confirmed,
the wallet is credited automatically. No TXID, no administrator approval.

## How it works
1. The dashboard "Add funds" (or `POST /api/wallet/deposit-address`, `POST /v1/wallet/deposit-address`) assigns the business a permanent address.
   Addresses come from a **watch-only extended public key** (`TRON_XPUB`, path `m/44'/195'/0'` then `0/<index>`). The server never holds a private key.
2. A background scanner (every `TRON_SCAN_SECONDS`, default 15) asks TronGrid for confirmed USDT (contract `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`) transfers to each address.
   Addresses a user is waiting on (requested in the last 2 hours, or that received money in the last 7 days) are checked every cycle, others every 15 minutes.
3. Each transfer is credited once (`deposits.provider_trx = trc20:<txid>`), 1 USDT = 1 USD, no fee, plus a ledger entry and an audit log row (`deposit.auto`).
   Ignored: other tokens, approvals, transfers below `TRON_MIN_DEPOSIT` (default 1), transfers from the address to itself, unconfirmed transfers.

## Setup
1. On your own computer run `node scripts/tron-keygen.js`. It prints a 12-word recovery phrase and the `xpub`.
2. Write the 12 words down and keep them offline. They control every deposit address. Never put them on Railway or in chat.
3. In the Railway service Variables set `TRON_XPUB` (the xpub), and keep `TRONGRID_API_KEY`.
4. Never change `TRON_XPUB` after the first deposit address is issued: existing addresses would no longer match new ones.

Without `TRON_XPUB` the previous manual TXID review flow stays active.

## Moving the money
Deposits sit on the per-user addresses. Use the recovery phrase in a TRON wallet that supports multiple derived addresses
(or a sweep script run offline) to gather them. Each address needs a little TRX for the transfer fee.
`GET /api/wallet/deposits` lists credited deposits.
