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

## Deposit fee

Every automatic deposit carries a flat fee of `TRON_DEPOSIT_FEE` USDT (default `2`, `0` turns it off). A 25.50 USDT transfer credits 23.50 USD; the `deposits` row stores gross 25.50, fee 2.00, credited 23.50. A transfer that is not larger than the fee is not credited. The minimum shown to users is `max(TRON_MIN_DEPOSIT, fee + 0.01)`.

The server holds no private keys, so the fee is accounted, not moved. The USDT stays on each business address. The admin Finance page shows the total of collected fees. When you sweep addresses offline with your 12 words, send the fee total to your own address. Set `TRON_FEE_ADDRESS` only to display that address in the admin Finance page.

Deposits credited before the fee was enabled are not changed.

## Admin notifications and address list

With `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` set, the admin chat gets a message when a business is given its deposit address (business, email, address, number) and another when a deposit is credited (address, number, received, fee, credited, TXID). The admin Finance page lists every client deposit address with its number, so you know which number to use in the sweep page.
