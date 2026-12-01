// End-to-end authorization and tenant-isolation checks. Run against a server started with ADMIN_EMAIL/ADMIN_PASSWORD:
//   BASE=http://localhost:8080 ADMIN_EMAIL=... ADMIN_PASSWORD=... DATABASE_URL=... node scripts/security-check.js
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const BASE = process.env.BASE || 'http://localhost:8080';
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let failures = 0, passes = 0;
let testClientNumber=0;
const check = (name, ok, extra = '') => { ok ? passes++ : failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + extra}`); };
class Client {
 constructor() { this.cookie = ''; this.testIp='192.0.2.'+(++testClientNumber); }
 async req(method, url, body, opts = {}) {
  // Simulate independent clients behind the configured trusted proxy, not one rate-limited IP.
  const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For':this.testIp, ...(opts.headers || {}) };
  if (this.cookie) headers.cookie = this.cookie;
  if (opts.csrf !== false && method !== 'GET' && !opts.apiKey) headers['X-Zytrelix-Client'] = 'web';
  const res = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const set = res.headers.get('set-cookie'); if (set && /zy_session=/.test(set)) { const m = set.match(/zy_session=([^;]*)/)[0]; this.cookie = m === 'zy_session=' ? '' : m; }
  let data = null; const text = await res.text(); try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, location: res.headers.get('location') };
 }
 get(u, o) { return this.req('GET', u, null, o); } post(u, b, o) { return this.req('POST', u, b, o); } patch(u, b, o) { return this.req('PATCH', u, b, o); } del(u, o) { return this.req('DELETE', u, null, o); }
}
const tag = Math.random().toString(36).slice(2, 8);
const PW = 'Str0ng-Password-' + tag;
async function newSignupChallenge(client=new Client()){ const r=await client.get('/api/auth/challenge'); const match=r.data&&/^What is (\d+) \+ (\d+)\?$/.exec(r.data.question||''); if(r.status!==200||!r.data.challengeId||!match) throw new Error('Could not load signup challenge '+JSON.stringify(r)); return {challengeId:r.data.challengeId,securityAnswer:String(Number(match[1])+Number(match[2]))}; }
async function registrationData(name, includeChallenge=true){ const slug=name.toLowerCase().replace(/[^a-z0-9_-]/g,'')+'-'+tag; const data={firstName:'Test',lastName:'Owner',username:slug,dateOfBirth:'1990-01-01',country:'HT',mobileNumber:'3456 7890',email:slug+'@example.com',residentialAddress:'1 Rue Test',city:'Port-au-Prince',stateRegion:'Ouest',postalCode:'HT6110',password:PW}; if(includeChallenge)Object.assign(data,await newSignupChallenge()); return data; }
async function register(name) { const c = new Client(); const data = await registrationData(name); const r = await c.post('/api/auth/register', data); if (r.status !== 201) throw new Error('register failed ' + JSON.stringify(r)); return { c, email: data.email, bizId: r.data.business.id, userId: r.data.user.id }; }

(async () => {
 const anon = new Client();
 console.log('--- anonymous');
 let r = await anon.get('/admin'); check('anonymous /admin redirects to /login', r.status === 302 && r.location === '/login', JSON.stringify(r));
 r = await anon.get('/admin/assets/admin.js'); check('anonymous admin.js blocked', r.status === 302);
 r = await anon.get('/dashboard'); check('anonymous /dashboard redirects', r.status === 302);
 for (const p of ['/api/admin/businesses', '/api/admin/kyc', '/api/admin/api-keys', '/api/admin/transactions', '/api/admin/subscriptions', '/api/admin/audit', '/api/admin/dashboard', '/api/keys', '/api/dashboard']) { r = await anon.get(p); check(`anonymous GET ${p} -> 401`, r.status === 401, r.status); }
 r = await anon.get('/api/health'); check('health does not leak provider/database config', r.status === 200 && Object.keys(r.data).sort().join() === 'ok,service', JSON.stringify(r.data));
 r = await anon.get('/api/auth/countries'); const haiti = r.data && r.data.countries && r.data.countries.find(country => country.code === 'HT'); check('country selector data includes Haiti +509 and provider code', r.status === 200 && r.data.countries.length >= 195 && haiti && haiti.callingCode === '509' && haiti.alpha3 === 'HTI');
 r = await anon.get('/api/auth/challenge'); const challengeMatch = r.data && /^What is (\d+) \+ (\d+)\?$/.exec(r.data.question || ''); const firstChallengeId = r.data && r.data.challengeId; check('signup returns an opaque random addition without the answer', r.status === 200 && /^[a-f0-9]{48}$/.test(firstChallengeId || '') && challengeMatch && !Object.hasOwn(r.data,'answer'));
 r = await anon.get('/api/auth/challenge'); check('opening signup issues a new challenge', r.status === 200 && r.data.challengeId !== firstChallengeId);
 const missingChallenge = await registrationData('NoChallenge',false); r = await anon.post('/api/auth/register', missingChallenge); check('registration rejects a missing addition challenge', r.status === 400);
 const replayPayload = await registrationData('Replay',true); const correctAnswer = replayPayload.securityAnswer; replayPayload.securityAnswer = String(Number(correctAnswer)+1); r = await anon.post('/api/auth/register', replayPayload); check('registration rejects an incorrect addition', r.status === 400); replayPayload.securityAnswer = correctAnswer; r = await anon.post('/api/auth/register', replayPayload); check('addition challenge cannot be reused', r.status === 400);
 r = await anon.get('/admin.html'); check('admin.html not served statically', r.status === 404, r.status);
 r = await anon.get('/views/admin.js'); check('views/ not served statically', r.status === 404, r.status);
 r = await anon.get('/server.js'); check('server source not served', r.status === 404, r.status);

 console.log('--- admin login');
 const admin = new Client();
 r = await admin.post('/api/auth/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }); check('admin login -> redirect /admin', r.status === 200 && r.data.redirect === '/admin', JSON.stringify(r));
 r = await admin.get('/admin'); check('admin can open /admin', r.status === 200 && /Admin overview/.test(r.data));
 r = await admin.get('/admin/assets/admin.js'); check('admin can load admin.js', r.status === 200);
 r = await admin.get('/dashboard'); check('admin visiting /dashboard is sent to /admin', r.status === 302 && r.location === '/admin');
 r = await admin.get('/api/keys'); check('admin blocked from business API /api/keys', r.status === 403);
 r = await admin.get('/api/dashboard'); check('admin blocked from business /api/dashboard', r.status === 403);
 r = await admin.get('/api/admin/dashboard'); check('admin dashboard API works', r.status === 200 && r.data.stats);

 console.log('--- business registration and login');
 const A = await register('Alpha'), B = await register('Bravo');
 r = await A.c.post('/api/business/verification', {}); check('business submission requires an active subscription', r.status === 402);
 for(const account of [A,B]){
  r = await account.c.post('/api/subscription/checkout',{plan:'starter',acceptedTerms:true,autoRenew:false},{headers:{'Idempotency-Key':'starter-'+account.bizId}});
  check('business activates Starter before verification',r.status===201&&r.data.subscription.active);
 }
 r = await A.c.get('/dashboard'); check('business user can open /dashboard', r.status === 200 && /Zytrelix/.test(r.data) && !/page-businesses/.test(r.data));
 r = await A.c.get('/admin'); check('business user /admin -> 403', r.status === 403 && !/Admin overview/.test(r.data), r.status);
 r = await A.c.get('/admin/assets/admin.js'); check('business user cannot download admin.js', r.status === 403 && !/loadBusinesses/.test(String(r.data)));
 const login = new Client(); r = await login.post('/api/auth/login', { email: A.email, password: PW }); check('business login -> redirect /dashboard', r.data.redirect === '/dashboard');
 r = await login.post('/api/auth/login', { email: A.email, password: 'wrong-password-123' }); check('wrong password -> 401', r.status === 401);
 r = await new Client().post('/api/auth/login', { email: 'nobody@example.com', password: PW }); check('unknown user -> 401', r.status === 401);

 console.log('--- business user hitting admin APIs directly');
 for (const p of ['/api/admin/businesses', '/api/admin/kyc', '/api/admin/api-keys', '/api/admin/transactions', '/api/admin/subscriptions', '/api/admin/audit', '/api/admin/dashboard']) { r = await A.c.get(p); check(`business GET ${p} -> 403`, r.status === 403, r.status); }
 r = await A.c.patch(`/api/admin/businesses/${A.bizId}`, { status: 'active' }); check('business cannot self-approve', r.status === 403);
 r = await A.c.patch(`/api/admin/subscriptions/${A.bizId}`, { plan: 'enterprise' }); check('business cannot change own plan', r.status === 403);
 r = await A.c.patch(`/api/admin/kyc/${A.bizId}`, { decision: 'approved' }); check('business cannot review KYC', r.status === 403);
 const forged = jwt.sign({ sub: A.userId, role: 'admin' }, 'x'.repeat(48), { issuer: 'zytrelix' });
 r = await anon.get('/api/admin/businesses', { headers: { authorization: 'Bearer ' + forged } }); check('forged admin JWT -> 401', r.status === 401);
 const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ sub: A.userId, role: 'admin', iss: 'zytrelix' })).toString('base64url') + '.';
 r = await anon.get('/api/admin/businesses', { headers: { authorization: 'Bearer ' + none } }); check('alg=none JWT -> 401', r.status === 401);
 const privEsc = new Client(); const rolePayload = await registrationData('Eve'); rolePayload.role = 'admin'; r = await privEsc.post('/api/auth/register', rolePayload); check('register ignores role=admin', r.status === 201 && r.data.user.role === 'business' && r.data.redirect === '/dashboard');
 r = await privEsc.get('/api/admin/businesses'); check('mass-assigned admin role gives no access', r.status === 403);
 r = await A.c.post('/api/keys', { label: 'x' }); check('pending business cannot create key', r.status === 403);
 r = await A.c.post('/api/customers', { first_name: 'Blocked', last_name: 'Holder', email: 'pending-holder-' + tag + '@example.com' }); check('pending business cannot create cardholders', r.status === 403);

 console.log('--- CSRF');
 r = await admin.patch(`/api/admin/businesses/${A.bizId}`, { status: 'pending' }, { csrf: false }); check('cookie write without client header blocked', r.status === 403);
 r = await admin.patch(`/api/admin/businesses/${A.bizId}`, { status: 'pending' }, { headers: { origin: 'https://evil.example' } }); check('cross-origin write blocked', r.status === 403);

 console.log('--- admin approves businesses');
 for (const t of [A, B]) { r = await admin.patch(`/api/admin/businesses/${t.bizId}`, { status: 'active' }); check('admin approves business', r.status === 200 && r.data.business.status === 'active'); }
 const newHolder = await A.c.post('/api/customers', { first_name: 'Card', last_name: 'Holder', email: 'holder-A-' + tag + '@example.com' }); const holderId = newHolder.data && newHolder.data.customer && newHolder.data.customer.id; check('business can create a cardholder record', newHolder.status === 201 && holderId && newHolder.data.customer.kyc_status === 'not_submitted');
 r = await A.c.get('/api/customers/' + holderId + '/kyc'); check('new cardholder starts not submitted', r.status === 200 && r.data.kyc_status === 'not_submitted');
 r = await B.c.get('/api/customers/' + holderId + '/kyc'); check('another business cannot read the cardholder KYC record', r.status === 404);
 r = await A.c.post('/api/customers/' + holderId + '/kyc', { accepted_terms: false }); check('KYC requires explicit terms acceptance', r.status === 400 && /terms/i.test(r.data.error || ''));
 r = await A.c.post('/api/customers/' + holderId + '/kyc', { accepted_terms: true, country: 'ZZ' }); check('KYC rejects unsupported countries before provider submission', r.status === 400 && /country/i.test(r.data.error || ''));

 r = await A.c.get('/api/auth/countries'); check('incorporation country selector includes Haiti and its calling code', r.status === 200 && r.data.countries.some(c => c.code === 'HT' && c.callingCode === '509'));
 r = await B.c.post('/api/keys', { label: 'blocked production key', environment: 'production' }); check('unverified business cannot create production key', r.status === 403 && /verification/i.test(r.data.error || ''));
 r = await A.c.get('/api/business/verification'); check('business starts without verification', r.status === 200 && r.data.verification === null);
 const verificationPdf = Buffer.from('%PDF-1.4\n% security test certificate\n%%EOF\n').toString('base64');
 r = await B.c.post('/api/business/verification', { businessName: 'Bravo Incorporated', countryOfIncorporation: 'HT', websiteUrl: 'https://bravo.example', founderFullName: 'Bravo Founder', founderEmail: 'founder@bravo.example', certificate: { name: 'fake.pdf', base64: Buffer.from('not a PDF document').toString('base64') } }); check('rejects certificate with mismatched file contents', r.status === 400);
 r = await B.c.post('/api/business/verification', { businessName: 'Bravo Incorporated', countryOfIncorporation: 'HT', websiteUrl: 'https://bravo.example', founderFullName: 'Bravo Founder', founderEmail: 'founder@bravo.example', certificate: { name: 'oversize.pdf', base64: Buffer.alloc(1048577, 65).toString('base64') } }); check('rejects certificate larger than 1MB', r.status === 400);
 r = await A.c.post('/api/business/verification', { businessName: 'Alpha Incorporated', countryOfIncorporation: 'HT', websiteUrl: 'https://alpha.example', founderFullName: 'Alpha Founder', founderEmail: 'founder@alpha.example', certificate: { name: 'certificate.pdf', base64: verificationPdf } }); check('business submits incorporation verification', r.status === 201 && r.data.verification.status === 'pending');
 r = await A.c.get('/api/business/verification'); check('business verification endpoint omits document bytes', r.status === 200 && r.data.verification.status === 'pending' && !Object.prototype.hasOwnProperty.call(r.data.verification, 'certificate_data'));
 r = await A.c.get('/api/admin/businesses/' + A.bizId + '/verification-document'); check('business cannot access admin certificate download', r.status === 403);
 r = await admin.get('/api/admin/businesses'); const alphaReview = r.data.businesses.find(b => b.id === A.bizId); check('admin sees submitted verification details', r.status === 200 && alphaReview && alphaReview.verification_status === 'pending' && alphaReview.certificate_name === 'certificate.pdf' && alphaReview.country_of_incorporation === 'HT');
 r = await admin.get('/api/admin/businesses/' + A.bizId + '/verification-document'); check('admin can download private certificate', r.status === 200);
 r = await admin.patch('/api/admin/businesses/' + A.bizId + '/verification', { status: 'approved' }); check('admin approval verifies business and activates pending account', r.status === 200 && r.data.verification.status === 'approved');
 r = await A.c.get('/api/business/verification'); check('approved verification unlocks API keys page', r.status === 200 && r.data.verification.status === 'approved');

 r = await admin.patch('/api/admin/businesses/not-a-uuid', { status: 'active' }); check('bad business id -> 404', r.status === 404);
 r = await admin.patch(`/api/admin/businesses/${A.bizId}`, { status: 'hacked' }); check('invalid status rejected', r.status === 400);
 const keys = {};
 for (const [n, t] of [['A', A], ['B', B]]) { r = await t.c.post('/api/keys', { label: n + ' key' }); check(`${n} creates API key`, r.status === 201 && r.data.secret); keys[n] = { secret: r.data.secret, id: r.data.key.id }; }

 console.log('--- tenant isolation (seed data directly, then read through the API)');
 const seed = async (t, label) => {
  const k = await pool.query(`INSERT INTO kyc_submissions(business_id,customer_email,customer_name,country,status,provider_customer_id) VALUES($1,$2,$3,'HTI','submitted',$4) RETURNING id`, [t.bizId, `cust-${label}-${tag}@example.com`, 'Cust ' + label, 'cid-' + label + tag]);
  const pub = 'cus_' + require('crypto').randomBytes(12).toString('hex');
  await pool.query(`INSERT INTO end_users(public_id,business_id,email,first_name,last_name,kyc_status,provider_customer_id) VALUES($1,$2,$3,'Cust',$4,'approved',$5)`, [pub, t.bizId, `cust-${label}-${tag}@example.com`, label, 'cid-' + label + tag]);
  const c = await pool.query(`INSERT INTO cards(business_id,provider_card_id,cardholder_name,status) VALUES($1,$2,$3,'active') RETURNING id`, [t.bizId, 'card-' + label + tag, 'Holder ' + label]);
  await pool.query(`INSERT INTO transactions(business_id,card_id,type,amount,status) VALUES($1,$2,'fund',10,'ok')`, [t.bizId, c.rows[0].id]);
  await pool.query(`INSERT INTO api_usage(business_id,method,path,status_code,duration_ms) VALUES($1,'GET','/seed-${label}',200,1)`, [t.bizId]);
  return { kyc: k.rows[0].id, card: c.rows[0].id, customer: pub };
 };
 const dA = await seed(A, 'A'), dB = await seed(B, 'B');
 const seesOnly = (rows, field, mine, theirs) => rows.some(x => String(x[field]).includes(mine)) && !rows.some(x => String(x[field]).includes(theirs));
 r = await A.c.get('/api/kyc'); check('A sees only A KYC', seesOnly(r.data.submissions, 'customer_name', 'Cust A', 'Cust B'));
 r = await A.c.get('/api/cards'); check('A sees only A cards', seesOnly(r.data.cards, 'cardholder_name', 'Holder A', 'Holder B'));
 r = await A.c.get('/api/transactions'); check('A sees only own transactions', r.data.transactions.length === 1);
 r = await A.c.get('/api/activity'); check('A sees only A usage', seesOnly(r.data.activity, 'path', 'seed-A', 'seed-B'));
 r = await A.c.get('/api/keys'); check('A sees only A keys', r.data.keys.length === 1 && r.data.keys[0].id === keys.A.id);
 r = await A.c.get('/api/keys'); check('API key list never exposes key_hash', !JSON.stringify(r.data).includes('key_hash'));
 r = await A.c.del(`/api/keys/${keys.B.id}`); check("A cannot revoke B's key -> 404", r.status === 404);
 r = await B.c.get('/api/keys'); check("B's key still active after A's attempt", r.data.keys[0].revoked_at === null);
 r = await anon.get('/v1/cards', { apiKey: true, headers: { 'x-api-key': keys.A.secret } }); check('A partner API lists only A cards', r.status === 200 && r.data.cards.length === 1 && r.data.cards[0].id === dA.card && !JSON.stringify(r.data).includes('provider_card_id'), JSON.stringify(r.data));
 r = await anon.get(`/v1/cards/${dB.card}`, { apiKey: true, headers: { 'x-api-key': keys.A.secret } }); check("A key cannot read B's card -> 404", r.status === 404, r.status);
 r = await anon.post(`/v1/cards/${dB.card}/funding`, { amount: '5' }, { apiKey: true, headers: { 'x-api-key': keys.A.secret, 'idempotency-key': 'sec-fund-' + tag + '-1' } }); check("A key cannot fund B's card -> 404", r.status === 404, r.status);
 r = await anon.post(`/v1/cards/${dB.card}/status`, { status: 'frozen' }, { apiKey: true, headers: { 'x-api-key': keys.A.secret } }); check("A key cannot freeze B's card -> 404", r.status === 404, r.status);
 r = await anon.get(`/v1/kyc/status?email=cust-B-${tag}@example.com`, { apiKey: true, headers: { 'x-api-key': keys.A.secret } }); check("A key cannot query B's KYC -> 404", r.status === 404, r.status);
 r = await anon.post('/v1/cards', { name: 'x', customer_id: dB.customer, amount: '5' }, { apiKey: true, headers: { 'x-api-key': keys.A.secret, 'idempotency-key': 'sec-card-' + tag + '-1' } }); check("A key cannot issue card for B's customer -> 404", r.status === 404, r.status);
 r = await anon.get('/v1/status', { apiKey: true, headers: { 'x-api-key': 'zy_test_nonsense' } }); check('invalid API key -> 401', r.status === 401);
 r = await anon.get('/v1/status'); check('missing API key -> 401', r.status === 401);
 r = await A.c.get('/v1/status'); check('session cookie is not accepted on partner API', r.status === 401);

 console.log('--- database-level isolation (row-level security)');
 const q = async (role, biz, sql, params = []) => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query(`SET LOCAL ROLE ${role}`); if (biz) await c.query(`SELECT set_config('app.business_id',$1,true)`, [biz]); const res = await c.query(sql, params); await c.query('ROLLBACK'); return { rows: res.rows, count: res.rowCount }; } catch (e) { await c.query('ROLLBACK').catch(() => {}); return { error: e.message }; } finally { c.release(); } };
 let x = await q('zytrelix_tenant', A.bizId, 'SELECT business_id FROM cards'); check('RLS: tenant A sees only its cards at DB level', !x.error && x.rows.length > 0 && x.rows.every(r => r.business_id === A.bizId), JSON.stringify(x));
 x = await q('zytrelix_tenant', null, 'SELECT * FROM cards'); check('RLS: no tenant context -> zero rows (fail closed)', !x.error && x.rows.length === 0, JSON.stringify(x));
 x = await q('zytrelix_tenant', A.bizId, 'SELECT * FROM kyc_submissions WHERE business_id=$1', [B.bizId]); check("RLS: tenant A cannot select B's KYC even by id", x.rows.length === 0);
 x = await q('zytrelix_tenant', A.bizId, 'UPDATE cards SET status=$1 WHERE business_id=$2', ['frozen', B.bizId]); check("RLS: tenant A cannot update B's cards", !x.error && x.count === 0, JSON.stringify(x));
 x = await q('zytrelix_tenant', A.bizId, `INSERT INTO cards(business_id,provider_card_id) VALUES($1,'evil')`, [B.bizId]); check("RLS: tenant A cannot insert rows into B's tenant", /row-level security/i.test(x.error || ''), JSON.stringify(x));
 x = await q('zytrelix_tenant', A.bizId, 'SELECT password_hash FROM users'); check('privileges: tenant cannot read password hashes', /permission denied/i.test(x.error || ''), JSON.stringify(x));
 x = await q('zytrelix_tenant', A.bizId, 'SELECT key_hash FROM api_keys'); check('privileges: tenant cannot read API key hashes', /permission denied/i.test(x.error || ''), JSON.stringify(x));
  x = await q('zytrelix_tenant', A.bizId, 'SELECT certificate_data FROM business_verifications'); check('privileges: tenant cannot read private business certificates', /permission denied/i.test(x.error || ''), JSON.stringify(x));
 x = await q('zytrelix_tenant', A.bizId, 'SELECT * FROM audit_logs'); check('privileges: tenant cannot read audit logs', /permission denied/i.test(x.error || ''), JSON.stringify(x));
 x = await q('zytrelix_tenant', A.bizId, 'UPDATE businesses SET status=$1', ['active']); check('privileges: tenant cannot modify businesses', /permission denied/i.test(x.error || ''), JSON.stringify(x));
 x = await q('zytrelix_tenant', A.bizId, 'UPDATE subscriptions SET plan=$1', ['enterprise']); check('privileges: tenant cannot modify subscription', /permission denied/i.test(x.error || ''), JSON.stringify(x));
 x = await q('zytrelix_tenant', A.bizId, 'SELECT id, email FROM businesses'); check('RLS: tenant sees only its own business row', x.rows.length === 1 && x.rows[0].id === A.bizId, JSON.stringify(x));
 x = await q('zytrelix_admin', null, 'SELECT password_hash FROM users'); check('privileges: admin role cannot read password hashes', /permission denied/i.test(x.error || ''), JSON.stringify(x));
 x = await q('zytrelix_admin', null, 'SELECT key_hash FROM api_keys'); check('privileges: admin role cannot read API key hashes', /permission denied/i.test(x.error || ''), JSON.stringify(x));
 x = await q('zytrelix_admin', null, 'DELETE FROM cards'); check('privileges: admin role cannot delete cards', /permission denied/i.test(x.error || ''), JSON.stringify(x));

 console.log('--- admin management features');
 r = await admin.get('/api/admin/businesses'); check('admin lists both businesses', [A.bizId, B.bizId].every(id => r.data.businesses.some(b => b.id === id)));
 r = await admin.get('/api/admin/kyc'); check('admin sees KYC from all businesses', r.data.submissions.some(s => s.id === dA.kyc) && r.data.submissions.some(s => s.id === dB.kyc));
 r = await admin.patch(`/api/admin/kyc/${dA.kyc}`, { decision: 'approved' }); check('admin approves KYC', r.status === 200 && r.data.submission.status === 'approved', JSON.stringify(r));
 r = await admin.patch(`/api/admin/kyc/${dB.kyc}`, { decision: 'rejected', note: 'blurry id' }); check('admin rejects KYC', r.status === 200 && r.data.submission.status === 'rejected');
 r = await A.c.get('/api/kyc'); check('business sees admin KYC decision', r.data.submissions[0].status === 'approved');
 r = await admin.patch(`/api/admin/kyc/${dA.kyc}`, { decision: 'maybe' }); check('invalid KYC decision rejected', r.status === 400);
 r = await admin.get('/api/admin/api-keys'); check('admin lists keys without hashes', r.data.keys.length >= 2 && !JSON.stringify(r.data).includes('key_hash'));
 r = await admin.get('/api/admin/transactions'); check('admin views transactions with business names', r.data.transactions.length >= 2 && r.data.transactions.every(t => t.business_name));
 r = await admin.patch(`/api/admin/subscriptions/${A.bizId}`, { plan: 'growth', status: 'paused' }); check('admin pauses subscription', r.status === 200 && r.data.subscription.status === 'paused');
 r = await anon.get('/v1/status', { apiKey: true, headers: { 'x-api-key': keys.A.secret } }); check('paused subscription blocks partner API', r.status === 403, r.status);
 r = await A.c.get('/api/subscription'); check('business reads its own subscription', r.data.subscription.plan === 'growth' && r.data.subscription.status === 'paused');
 r = await admin.patch(`/api/admin/subscriptions/${A.bizId}`, { plan: 'platinum' }); check('invalid plan rejected', r.status === 400);
 r = await admin.patch(`/api/admin/subscriptions/${A.bizId}`, { status: 'active' }); check('admin reactivates subscription', r.status === 200);
 r = await anon.get('/v1/status', { apiKey: true, headers: { 'x-api-key': keys.A.secret } }); check('partner API works again', r.status === 200);
 r = await admin.del(`/api/admin/api-keys/${keys.B.id}`); check("admin revokes B's key", r.status === 200);
 r = await anon.get('/v1/status', { apiKey: true, headers: { 'x-api-key': keys.B.secret } }); check('revoked key rejected', r.status === 401);
 r = await admin.patch(`/api/admin/businesses/${A.bizId}`, { status: 'suspended' }); check('admin suspends A', r.status === 200);
 r = await A.c.get('/api/dashboard'); check('suspended business session is cut off immediately', r.status === 403, r.status);
 r = await A.c.get('/dashboard'); check('suspended business cannot open /dashboard', r.status === 302 && r.location === '/login', r.status);
 r = await new Client().post('/api/auth/login', { email: A.email, password: PW }); check('suspended business cannot log in', r.status === 403);
 r = await anon.get('/v1/status', { apiKey: true, headers: { 'x-api-key': keys.A.secret } }); check('suspended business API key rejected', r.status === 403);
 r = await admin.get('/api/admin/audit'); check('audit log records admin actions', r.data.logs.some(l => l.action === 'business.status_changed') && r.data.logs.some(l => l.action === 'kyc.reviewed'));
 r = await A.c.post('/api/auth/logout'); check('logout clears cookie', A.c.cookie === '');
 console.log(`\n${passes} passed, ${failures} failed`);
 await pool.end(); process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
