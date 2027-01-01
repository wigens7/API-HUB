// Automatic USDT (TRC20) deposits. Every business gets its own TRON address, derived from a
// watch-only extended public key (TRON_XPUB). The server never holds a private key. A background
// scanner asks TronGrid for confirmed USDT transfers to each address and credits the wallet once per transaction.
const crypto = require('node:crypto');
const { pool } = require('./db');
const Telegram = require('./telegram');
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const XPUB = /^xpub[1-9A-HJ-NP-Za-km-z]{100,115}$/;
let warned = false;
// Automatic mode needs a well-formed public key. Anything else (empty, a recovery phrase, a private key) keeps the manual flow.
const enabled = () => {
  const v = (process.env.TRON_XPUB || '').trim();
  if (!v) return false;
  if (XPUB.test(v)) return true;
  if (!warned) { warned = true; console.error('TRON_XPUB is set but is not a valid xpub; automatic deposits are OFF and the manual flow stays active.'); }
  return false;
};
const xpubValue = () => (process.env.TRON_XPUB || '').trim();
// Flat fee taken from every deposit, in USDT (TRON_DEPOSIT_FEE, default 2, 0 disables it). Whole cents only.
const feeCents = () => { const n = Number(process.env.TRON_DEPOSIT_FEE ?? '2'); return Number.isFinite(n) && n >= 0 && n <= 1000 ? Math.round(n * 100) : 200; };
const depositFee = () => (feeCents() / 100).toFixed(2);
// A deposit must leave something to credit after the fee.
const minDeposit = () => { const n = Number(process.env.TRON_MIN_DEPOSIT || '1'); const base = Number.isFinite(n) && n >= 0.01 ? n : 1; return Math.max(base, (feeCents() + 1) / 100); };
const cents2 = c => (c / 100n).toString() + '.' + (c % 100n).toString().padStart(2, '0');
const sha256 = b => crypto.createHash('sha256').update(b).digest();
function base58check(body) {
  const raw = Buffer.concat([body, sha256(sha256(body)).subarray(0, 4)]);
  let n = BigInt('0x' + raw.toString('hex')), out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const b of raw) { if (b === 0) out = '1' + out; else break; }
  return out;
}
let libs;
async function load() {
  if (!libs) {
    const [{ HDKey }, { keccak_256 }, { secp256k1 }] = await Promise.all([import('@scure/bip32'), import('@noble/hashes/sha3.js'), import('@noble/curves/secp256k1.js')]);
    libs = { HDKey, keccak_256, secp256k1 };
  }
  return libs;
}
/** Address number `index` under the account-level xpub (path 0/index). */
async function deriveAddress(xpub, index) {
  const { HDKey } = await load();
  const node = HDKey.fromExtendedKey(xpub);
  if (node.privateKey) throw new Error('TRON_XPUB must be a public key (xpub), never a private key.');
  return pubkeyToAddress(node.deriveChild(0).deriveChild(index).publicKey);
}
async function pubkeyToAddress(pub) {
  const { keccak_256, secp256k1 } = await load();
  const uncompressed = secp256k1.Point.fromBytes(pub).toBytes(false);
  const hash = keccak_256(uncompressed.subarray(1));
  return base58check(Buffer.concat([Buffer.from([0x41]), Buffer.from(hash.subarray(12))]));
}
/** The business's own address; assigned once, never reused for another business. */
async function addressFor(businessId) {
  if (!enabled()) throw Object.assign(new Error('Automatic deposits are not configured.'), { status: 503 });
  const biz = await pool.query('SELECT status FROM businesses WHERE id=$1', [businessId]);
  if (!biz.rowCount || biz.rows[0].status === 'suspended') throw Object.assign(new Error('This business account is unavailable or suspended.'), { status: 403 });
  await pool.query('UPDATE tron_deposit_addresses SET hot_until=NOW()+INTERVAL \'2 hours\' WHERE business_id=$1', [businessId]);
  const have = await pool.query('SELECT address FROM tron_deposit_addresses WHERE business_id=$1', [businessId]);
  if (have.rowCount) return have.rows[0].address;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(727002)');
    const again = await client.query('SELECT address FROM tron_deposit_addresses WHERE business_id=$1', [businessId]);
    if (again.rowCount) { await client.query('COMMIT'); return again.rows[0].address; }
    const idx = (await client.query('SELECT COALESCE(MAX(idx)+1,0) AS n FROM tron_deposit_addresses')).rows[0].n;
    const address = await deriveAddress(xpubValue(), Number(idx));
    await client.query("INSERT INTO tron_deposit_addresses(business_id,idx,address,hot_until) VALUES($1,$2,$3,NOW()+INTERVAL '2 hours')", [businessId, idx, address]);
    await client.query('COMMIT');
    const nm = await pool.query('SELECT name,email FROM businesses WHERE id=$1', [businessId]).catch(() => ({ rows: [] }));
    Telegram.notify('New deposit address generated', { Business: nm.rows[0]?.name, Email: nm.rows[0]?.email, Address: address, Number: idx });
    return address;
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}
async function fetchTransfers(address, sinceMs) {
  const base = (process.env.TRONGRID_BASE_URL || process.env.TRON_RPC_URL || 'https://api.trongrid.io').replace(/\/$/, '');
  const headers = process.env.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': process.env.TRONGRID_API_KEY } : {};
  const url = `${base}/v1/accounts/${address}/transactions/trc20?only_confirmed=true&only_to=true&limit=200&order_by=block_timestamp,asc&contract_address=${USDT}&min_timestamp=${Math.max(0, sinceMs)}`;
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('TronGrid answered HTTP ' + r.status);
  const j = await r.json();
  if (!Array.isArray(j.data)) throw new Error('TronGrid returned an unexpected response.');
  return j.data;
}
/** Credits every confirmed USDT transfer to this business's address. Idempotent per transaction id. */
async function scanAddress(row) {
  const started = Date.now();
  const since = row.last_ts ? Number(row.last_ts) - 15 * 60 * 1000 : 0;
  const list = await fetchTransfers(row.address, since);
  let credited = 0, newest = Number(row.last_ts || 0);
  for (const t of list) {
    if (t.type !== 'Transfer' || t.to !== row.address || t.token_info?.address !== USDT || Number(t.token_info?.decimals) !== 6) continue;
    if (!/^[0-9a-f]{64}$/i.test(String(t.transaction_id || '')) || !/^\d+$/.test(String(t.value || ''))) continue;
    if (t.from === row.address) continue;
    const units = BigInt(t.value), cents = units / 10000n;
    newest = Math.max(newest, Number(t.block_timestamp) || 0);
    const fee = BigInt(feeCents()), net = cents - fee;
    if (Number(units) / 1e6 < Number(process.env.TRON_MIN_DEPOSIT || '1') || net <= 0n) continue;
    const amount = cents2(net), feeText = cents2(fee);
    const gross = (units / 1000000n).toString() + '.' + (units % 1000000n).toString().padStart(6, '0');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('INSERT INTO wallets(business_id) VALUES($1) ON CONFLICT DO NOTHING', [row.business_id]);
      await c.query('SELECT 1 FROM wallets WHERE business_id=$1 FOR UPDATE', [row.business_id]);
      const ins = await c.query("INSERT INTO deposits(business_id,provider_trx,token,gross_amount,fee,credited_amount,details,provider_created_at) VALUES($1,$2,'USDT',$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id",
        [row.business_id, 'trc20:' + t.transaction_id.toLowerCase(), gross, feeText, amount, 'Automatic TRC20 deposit. TXID: ' + t.transaction_id, t.block_timestamp ? new Date(Number(t.block_timestamp)) : null]);
      if (ins.rowCount) {
        await c.query("INSERT INTO ledger_entries(business_id,entry_type,amount,ref_type,ref_id) VALUES($1,'deposit',$2,'deposit',$3)", [row.business_id, amount, ins.rows[0].id]);
        await c.query('INSERT INTO audit_logs(business_id,action,details) VALUES($1,$2,$3)', [row.business_id, 'deposit.auto', JSON.stringify({ chain: 'trc20', txid: t.transaction_id, gross, fee: feeText, amount })]);
        credited++;
      }
      await c.query('COMMIT');
      if (ins.rowCount) { const nm = await pool.query('SELECT name,email FROM businesses WHERE id=$1', [row.business_id]).catch(() => ({ rows: [] })); Telegram.notify('USDT deposit received', { Business: nm.rows[0]?.name, Email: nm.rows[0]?.email, Address: row.address, Number: row.idx, Received: gross.replace(/0+$/, '').replace(/\.$/, '') + ' USDT', Fee: feeText + ' USDT', Credited: amount + ' USD', TXID: t.transaction_id }); }
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
  await pool.query('UPDATE tron_deposit_addresses SET last_scanned_at=NOW(), last_ts=GREATEST(COALESCE(last_ts,0),$2), hot_until=CASE WHEN $3>0 THEN NOW()+INTERVAL \'7 days\' ELSE hot_until END WHERE business_id=$1', [row.business_id, newest, credited]);
  return credited;
}
/** Addresses a user is waiting on are checked every cycle; idle ones every 15 minutes. */
async function scanAll() {
  if (!enabled()) return { skipped: true };
  const lock = await pool.connect();
  try {
    if (!(await lock.query('SELECT pg_try_advisory_lock(727003) AS ok')).rows[0].ok) return { skipped: true };
    const due = await pool.query("SELECT * FROM tron_deposit_addresses WHERE (hot_until>NOW() AND (last_scanned_at IS NULL OR last_scanned_at<NOW()-INTERVAL '10 seconds')) OR last_scanned_at IS NULL OR last_scanned_at<NOW()-INTERVAL '15 minutes' ORDER BY last_scanned_at NULLS FIRST LIMIT 200");
    let credited = 0, failed = 0;
    for (const row of due.rows) {
      try { credited += await scanAddress(row); } catch (e) { failed++; console.error('tron deposit scan failed:', e.message); }
      await new Promise(r => setTimeout(r, 120));
    }
    return { scanned: due.rowCount, credited, failed };
  } finally { await lock.query('SELECT pg_advisory_unlock(727003)').catch(() => {}); lock.release(); }
}
let timer;
function start() {
  if (!enabled() || timer) return;
  const every = Math.max(5, Number(process.env.TRON_SCAN_SECONDS || 15)) * 1000;
  timer = setInterval(() => scanAll().catch(e => console.error('tron scan failed:', e.message)), every);
  timer.unref();
}
module.exports = { depositFee, minDeposit, enabled, pubkeyToAddress, addressFor, deriveAddress, scanAll, scanAddress, start, USDT };
