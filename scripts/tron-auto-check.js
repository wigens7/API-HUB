// Automatic TRC20 deposit checks. Disposable local database only; TronGrid is mocked, no network is used.
//   TEST_DATABASE_URL=postgresql://postgres:pw@localhost:55432/x_tron_test node scripts/tron-auto-check.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const target = new URL(process.env.TEST_DATABASE_URL || 'postgresql://localhost/missing');
if (!['localhost', '127.0.0.1'].includes(target.hostname) || !target.pathname.endsWith('_tron_test')) throw Error('Set TEST_DATABASE_URL to a disposable local *_tron_test database.');
process.env.DATABASE_URL = target.href; process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
process.env.TRONGRID_BASE_URL = 'http://trongrid.test'; process.env.TRONGRID_API_KEY = 'test-key'; process.env.ZIIROPAY_MODE = 'sandbox'; process.env.TRON_DEPOSIT_FEE = '2';
process.env.TELEGRAM_BOT_TOKEN = 'x'; process.env.TELEGRAM_CHAT_ID = '1'; delete process.env.ADMIN_EMAIL; delete process.env.ADMIN_PASSWORD;
const jwt = require('jsonwebtoken');
let server, passes = 0; const ids = [];
const pass = n => { passes++; console.log('PASS ' + n); };
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
let chain = []; const calls = []; let failGrid = false;
const realFetch = global.fetch;
const tg = [];
global.fetch = async (url, opts) => {
  if (String(url).startsWith('https://api.telegram.org/')) { tg.push(JSON.parse(opts.body).text); return { ok: true, status: 200 }; }
  if (!String(url).startsWith('http://trongrid.test')) return realFetch(url, opts);
  calls.push({ url: String(url), headers: opts?.headers });
  if (failGrid) return { ok: false, status: 500, json: async () => ({}) };
  const addr = /accounts\/([^/]+)\/transactions/.exec(url)[1];
  return { ok: true, status: 200, json: async () => ({ success: true, data: chain.filter(t => t.to === addr || t.__any) }) };
};
(async () => {
  const bip39 = await import('@scure/bip39'), { wordlist } = await import('@scure/bip39/wordlists/english.js'), { HDKey } = await import('@scure/bip32');
  process.env.TRON_XPUB = HDKey.fromMasterSeed(bip39.mnemonicToSeedSync(bip39.generateMnemonic(wordlist, 128))).derive("m/44'/195'/0'").publicExtendedKey;
  const { app, initDb, pool } = require('../server'); const Tron = require('../lib/tron-auto');
  await initDb(); server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function account() {
    const id = crypto.randomUUID(); ids.push(id);
    await pool.query("INSERT INTO businesses(id,name,email) VALUES($1,'Tron fixture',$2)", [id, id + '@example.test']);
    const u = (await pool.query("INSERT INTO users(business_id,name,email,password_hash,role) VALUES($1,'F',$2,'x','business') RETURNING id", [id, id + '@e.test'])).rows[0];
    await pool.query('INSERT INTO subscriptions(business_id) VALUES($1)', [id]);
    return { id, token: jwt.sign({ sub: u.id, otp: true }, process.env.JWT_SECRET, { issuer: 'zytrelix' }) };
  }
  const call = async (a, method, path, body) => {
    const r = await realFetch(origin + path, { method, headers: { 'Content-Type': 'application/json', 'X-Zytrelix-Client': 'web', ...(a ? { Authorization: 'Bearer ' + a.token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; } return { status: r.status, data };
  };
  const balance = async a => (await call(a, 'GET', '/api/wallet/balance')).data.balance;
  const tx = () => crypto.randomBytes(32).toString('hex');
  const xfer = (to, id, units, over = {}) => ({ transaction_id: id, from: 'TSenderXXXXXXXXXXXXXXXXXXXXXXXXXXX', to, type: 'Transfer', value: String(units), block_timestamp: Date.now(), token_info: { address: USDT, decimals: 6, symbol: 'USDT' }, ...over });

  const good = process.env.TRON_XPUB;
  for (const bad of ['xpub', 'meadow tuition gesture harvest educate armed bacon noble kingdom jungle short injury', 'xprv' + 'a'.repeat(107)]) { process.env.TRON_XPUB = bad; assert.equal(Tron.enabled(), false); }
  process.env.TRON_XPUB = ' ' + good + ' \n'; assert.equal(Tron.enabled(), true); process.env.TRON_XPUB = good; pass('only a well-formed xpub enables automatic mode; words, a private key or a stub keep the manual flow');
  const a = await account(), b = await account();
  assert.equal((await call(null, 'POST', '/api/wallet/deposit-address', {})).status, 401); pass('anonymous address request is blocked');
  let r = await call(a, 'POST', '/api/wallet/deposit-address', { token: 'USDT', chain: 'trc20' });
  assert.equal(r.status, 200); assert.equal(r.data.deposit_address.mode, 'auto'); assert.match(r.data.deposit_address.address, /^T[1-9A-HJ-NP-Za-km-z]{33}$/);
  const addrA = r.data.deposit_address.address; pass('business gets its own TRC20 address, no TXID or approval');
  assert.equal((await call(a, 'POST', '/api/wallet/deposit-address', {})).data.deposit_address.address, addrA); pass('the same address is returned every time');
  const addrB = (await call(b, 'POST', '/api/wallet/deposit-address', {})).data.deposit_address.address; assert.notEqual(addrA, addrB); pass('each business has a different address');
  assert.equal((await call(a, 'POST', '/api/wallet/deposit-address', { chain: 'bep20' })).status, 400); pass('other networks are refused');
  assert.equal((await call(a, 'GET', '/api/wallet/deposits')).data.mode, 'auto'); pass('deposit list reports automatic mode');
  assert.equal((await call(a, 'POST', '/api/wallet/deposit-requests', { intentId: crypto.randomUUID(), txid: 'a'.repeat(64), ownsTransfer: true })).status, 409); pass('manual TXID submission is disabled in automatic mode');
  assert.equal(JSON.stringify(await Promise.all([call(a, 'POST', '/api/wallet/deposit-address', {}), call(a, 'POST', '/api/wallet/deposit-address', {})]).then(x => x.map(y => y.data.deposit_address.address))), JSON.stringify([addrA, addrA])); pass('concurrent requests cannot create two addresses');

  const t1 = tx();
  chain = [xfer(addrA, t1, 25_500_000), xfer(addrA, tx(), 9_000_000, { token_info: { address: 'TFakeTokenXXXXXXXXXXXXXXXXXXXXXXXXX', decimals: 6 } }), xfer(addrA, tx(), 400_000), xfer(addrA, tx(), 5_000_000, { type: 'Approval' }), xfer(addrB, tx(), 77_000_000, { __any: true }), xfer(addrA, 'not-a-hash', 3_000_000)];
  const out = await Tron.scanAll(); assert.equal(out.failed, 0);
  assert.equal(await balance(a), '23.50'); assert.equal(await balance(b), '75.00'); pass('each transfer is credited only to the business that owns the receiving address; fake tokens, dust, approvals and bad ids are ignored');
  assert.ok(calls.some(c => c.url.includes('only_confirmed=true') && c.url.includes(addrA) && c.url.includes(USDT)) && calls.every(c => c.headers['TRON-PRO-API-KEY'] === 'test-key')); pass('TronGrid is asked for confirmed USDT only, with the API key');
  const rowsBefore = (await pool.query('SELECT COUNT(*)::int n FROM deposits WHERE business_id=$1', [a.id])).rows[0].n;
  await pool.query("UPDATE tron_deposit_addresses SET last_scanned_at=NOW()-INTERVAL '1 hour'"); await Tron.scanAll();
  assert.equal(await balance(a), '23.50'); assert.equal((await pool.query('SELECT COUNT(*)::int n FROM deposits WHERE business_id=$1', [a.id])).rows[0].n, rowsBefore); pass('scanning again never double credits');
  const frow = (await pool.query("SELECT gross_amount,fee,credited_amount FROM deposits WHERE provider_trx=$1", ['trc20:' + t1])).rows[0];
  assert.equal(Number(frow.gross_amount), 25.5); assert.equal(Number(frow.fee), 2); assert.equal(Number(frow.credited_amount), 23.5); pass('25.5 USDT received: 2 fee recorded, 23.5 credited');
  const tSmall = tx(), tEq = tx(); chain.push(xfer(addrA, tSmall, 1_500_000), xfer(addrA, tEq, 2_000_000)); await pool.query("UPDATE tron_deposit_addresses SET last_scanned_at=NOW()-INTERVAL '1 hour'"); await Tron.scanAll();
  assert.equal(await balance(a), '23.50'); assert.equal((await pool.query("SELECT COUNT(*)::int n FROM deposits WHERE provider_trx IN ($1,$2)", ['trc20:' + tSmall, 'trc20:' + tEq])).rows[0].n, 0); pass('a deposit that is not larger than the fee is not credited');
  await new Promise(r => setTimeout(r, 100));
  assert.ok(tg.some(m => m.includes('New deposit address generated') && m.includes(addrA)), 'address notification');
  const dm = tg.find(m => m.includes('USDT deposit received') && m.includes(t1)); assert.ok(dm && dm.includes(addrA) && dm.includes('Fee: 2.00 USDT') && dm.includes('Credited: 23.50 USD') && dm.includes('Received: 25.5 USDT'), 'deposit notification: ' + dm);
  pass('admin gets Telegram messages for the new address and for the deposit, with address, fee and credit');
  const t2 = tx(); chain.push(xfer(addrA, t2, 4_000_000)); await pool.query("UPDATE tron_deposit_addresses SET last_scanned_at=NOW()-INTERVAL '1 hour'"); await Tron.scanAll();
  assert.equal(await balance(a), '25.50'); pass('a later deposit is credited on the next scan');
  const dep = (await call(a, 'GET', '/api/wallet/deposits')).data.deposits; assert.equal(dep.length, 2); assert.ok(dep.every(d => Number(d.fee) === 2)); pass('deposits are listed with the flat 2 USDT fee');
  assert.equal((await pool.query("SELECT COUNT(*)::int n FROM audit_logs WHERE business_id=$1 AND action='deposit.auto'", [a.id])).rows[0].n, 2); pass('each automatic credit is audit logged');
  failGrid = true; chain.push(xfer(addrA, tx(), 8_000_000)); await pool.query("UPDATE tron_deposit_addresses SET last_scanned_at=NOW()-INTERVAL '1 hour'");
  const bad = await Tron.scanAll(); assert.ok(bad.failed >= 1); assert.equal(await balance(a), '25.50'); failGrid = false; pass('a TronGrid outage credits nothing and does not crash');
  await pool.query("UPDATE tron_deposit_addresses SET last_scanned_at=NOW()-INTERVAL '1 hour'"); await Tron.scanAll(); assert.equal(await balance(a), '31.50'); pass('the missed deposit is credited once TronGrid recovers');
  await pool.query("UPDATE businesses SET status='suspended' WHERE id=$1", [b.id]); assert.equal((await call(b, 'POST', '/api/wallet/deposit-address', {})).status, 403); pass('suspended businesses cannot request addresses');
  const idx = (await pool.query('SELECT idx FROM tron_deposit_addresses WHERE business_id IN ($1,$2) ORDER BY idx', [a.id, b.id])).rows.map(x => Number(x.idx)); assert.equal(new Set(idx).size, 2); pass('address indexes are unique');
  const role = await pool.connect(); try { await role.query('BEGIN'); await role.query('SET LOCAL ROLE zytrelix_tenant'); await assert.rejects(role.query('SELECT * FROM tron_deposit_addresses')); } finally { await role.query('ROLLBACK').catch(() => {}); role.release(); } pass('tenant database role cannot read the address table directly');
  console.log('Automatic TRC20 deposit checks passed: ' + passes);
})().catch(e => { console.error(e.stack || e.message); process.exitCode = 1; }).finally(async () => {
  global.fetch = realFetch; if (server) await new Promise(r => server.close(r));
  try { const { pool } = require('../lib/db'); for (const id of ids) await pool.query('DELETE FROM businesses WHERE id=$1', [id]).catch(() => {}); await pool.end(); } catch {}
});
