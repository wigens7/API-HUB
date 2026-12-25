// USDT (TRC20) deposit verification through TronGrid. Nothing is credited from user input alone:
// a transfer must be returned by TronGrid as confirmed, for the USDT contract, sent to OUR deposit address.
const crypto = require('crypto');
const USDT_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const base = () => (process.env.TRONGRID_BASE_URL || 'https://api.trongrid.io').replace(/\/$/, '');
const depositAddress = () => process.env.TRON_DEPOSIT_ADDRESS || '';
const configured = () => Boolean(process.env.TRONGRID_API_KEY && depositAddress());

function isTronAddress(a) {
 if (typeof a !== 'string' || !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return false;
 let n = 0n; for (const ch of a) n = n * 58n + BigInt(ALPHA.indexOf(ch));
 const hex = n.toString(16).padStart(50, '0'); if (hex.length !== 50) return false;
 const body = Buffer.from(hex.slice(0, 42), 'hex'), chk = Buffer.from(hex.slice(42), 'hex');
 const h = crypto.createHash('sha256').update(crypto.createHash('sha256').update(body).digest()).digest();
 return body[0] === 0x41 && h.subarray(0, 4).equals(chk);
}
const err = (status, message) => Object.assign(new Error(message), { status });

/** Confirmed USDT transfers received by the platform deposit address (newest first). */
async function incomingTransfers() {
 if (!configured()) throw err(503, 'Deposits are not configured on the server.');
 const url = `${base()}/v1/accounts/${depositAddress()}/transactions/trc20?only_to=true&only_confirmed=true&limit=200&contract_address=${USDT_CONTRACT}`;
 let r;
 try { r = await fetch(url, { headers: { accept: 'application/json', 'TRON-PRO-API-KEY': process.env.TRONGRID_API_KEY }, signal: AbortSignal.timeout(Number(process.env.TRON_TIMEOUT_MS || 15000)) }); }
 catch { throw err(502, 'The blockchain service did not respond. Try again shortly.'); }
 if (!r.ok) throw err(502, 'The blockchain service is unavailable. Try again shortly.');
 const j = await r.json().catch(() => ({}));
 if (!Array.isArray(j.data)) throw err(502, 'Unexpected blockchain service response.');
 const out = [];
 for (const t of j.data) {
  if (String(t.type).toLowerCase() !== 'transfer' || t.to !== depositAddress() || t.token_info?.address !== USDT_CONTRACT) continue;
  const dec = Number(t.token_info?.decimals ?? 6); const raw = String(t.value || '');
  if (!/^\d{1,30}$/.test(raw) || !t.transaction_id || !t.from) continue;
  const amount = Number(BigInt(raw)) / 10 ** dec; if (!(amount > 0)) continue;
  out.push({ txid: String(t.transaction_id), from: String(t.from), amount });
 }
 return out;
}
module.exports = { incomingTransfers, isTronAddress, depositAddress, configured, USDT_CONTRACT };
