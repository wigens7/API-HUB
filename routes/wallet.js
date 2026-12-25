// Wallet routes shared by the partner API (/v1/wallet/*) and the dashboard API (/api/wallet/*).
const { scoped, pool } = require('../lib/db');
const F = require('../lib/finance');
const T = require('../lib/tron');
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const clean = v => (typeof v === 'string' && v.trim() && v.trim().length <= 120 ? v.trim() : undefined);

module.exports = function registerWallet(router, bizOf, { auditEvent }, prefix = '/wallet') {
 const db = (req, fn) => scoped({ businessId: bizOf(req) }, fn);
 router.get(prefix + '/balance', asyncRoute(async (req, res) => {
  const b = await db(req, async c => { await F.ensureWallet(c, bizOf(req)); return F.balanceOf(c, bizOf(req)); });
  res.json({ currency: 'USD', balance: Number(b).toFixed(2) });
 }));
 router.get(prefix + '/ledger', asyncRoute(async (req, res) => {
  const q = await db(req, c => c.query('SELECT id,entry_type,amount,currency,created_at FROM ledger_entries WHERE business_id=$1 ORDER BY id DESC LIMIT 200', [bizOf(req)]));
  res.json({ ledger: q.rows });
 }));
 router.get(prefix + '/deposits', asyncRoute(async (req, res) => {
  const q = await db(req, c => c.query('SELECT id,token,gross_amount,credited_amount,created_at FROM deposits WHERE business_id=$1 ORDER BY created_at DESC LIMIT 200', [bizOf(req)]));
  const a = await db(req, c => c.query('SELECT address,created_at FROM sender_addresses WHERE business_id=$1 ORDER BY created_at', [bizOf(req)]));
  res.json({ deposits: q.rows, deposit_address: T.depositAddress() || null, network: 'TRON (TRC20)', token: 'USDT', sender_addresses: a.rows });
 }));
 router.post(prefix + '/sender-addresses', asyncRoute(async (req, res) => {
  const address = typeof req.body.address === 'string' ? req.body.address.trim() : '';
  await F.addSenderAddress(bizOf(req), address);
  await auditEvent(pool, { businessId: bizOf(req) }, 'wallet.sender_address', { address }, req.ip).catch(() => {});
  res.status(201).json({ address });
 }));
 router.post(prefix + '/verify-deposit', asyncRoute(async (req, res) => {
  const out = await F.verifyDeposit(bizOf(req), req.body.txid);
  await auditEvent(pool, { businessId: bizOf(req) }, 'wallet.verify_deposit', { result: out.status }, req.ip).catch(() => {});
  res.json(out);
 }));
 router.post(prefix + '/sync', asyncRoute(async (req, res) => {
  try { res.json(await F.reconcileDeposits(bizOf(req))); }
  catch (e) { if (e.status) throw e; throw e; }
 }));
};
