require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { getCountries, getCountryCallingCode, parsePhoneNumberFromString } = require('libphonenumber-js/max');
const isoCountries = require('i18n-iso-countries');
const { pool, scoped, UUID_RE } = require('./lib/db');
const { providerRequest, redactProvider, P, configured: providerConfigured, PROVIDER_MODE: providerModeFn } = require('./lib/provider');
const F = require('./lib/finance');
const { decryptDoc, encryptDoc } = require('./lib/doc-crypto');
const ManualDeposits = require('./lib/manual-deposits');
const S = require('./lib/subscriptions');
const Telegram = require('./lib/telegram');
const { depositOverview, PARTNER_RATE_LIMIT, ACTIVITY_SQL } = require('./lib/deposit-overview');
const { financeSchema, financeTenantRows, financeSecurityGrants } = require('./lib/schema');
const registerWallet = require('./routes/wallet');
const partnerRouter = require('./routes/partner');
const webhookHandler = require('./routes/webhooks');
const EmailOtp = require('./lib/email-otp');
const Account = require('./lib/account-settings');
const OutboundWebhooks = require('./lib/outbound-webhooks');
const Mail = require('./lib/email');
const emailOtp = EmailOtp.createService(pool);

const app = express();
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const PROVIDER_KEY = process.env.ZIIROPAY_API_KEY; // read via lib/provider; kept for status display only
const PROVIDER_MODE = process.env.ZIIROPAY_MODE || 'sandbox';
const COOKIE_NAME = 'zy_session';
const SESSION_HOURS = 12;
const SUPPORTED_PHONE_COUNTRIES = new Set(getCountries());
const COUNTRY_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });
const PLANS = S.PLANS.map(p=>p.id);
const SUBSCRIPTION_STATUSES = ['active', 'paused', 'cancelled'];

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"], formAction: ["'self'"], upgradeInsecureRequests: [] } } }));
const origins = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({ origin: (origin, cb) => !origin || origins.includes(origin) ? cb(null, true) : cb(null, false), methods: ['GET','POST','PATCH','DELETE'], allowedHeaders: ['Content-Type','Authorization','X-API-Key','X-Idempotency-Key','X-Zytrelix-Client'] }));
app.use(express.json({ limit: '12mb' }));
app.use('/api/', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use('/api/', rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: true, legacyHeaders: false, skip: req => req.path.startsWith('/webhooks/') }));
app.use('/v1/', rateLimit({ windowMs: PARTNER_RATE_LIMIT.windowSeconds*1000, limit: PARTNER_RATE_LIMIT.requests, standardHeaders: true, legacyHeaders: false }));
const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: Number(process.env.AUTH_RATE_LIMIT || 15), standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Try again later.' } });
const verificationSubmitLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many verification submissions. Try again later.' } });
// Only public, non-sensitive assets are served statically. Dashboard code lives in views/ behind role checks.
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

const schema = `
CREATE TABLE IF NOT EXISTS signup_challenges (id TEXT PRIMARY KEY, answer SMALLINT NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS signup_challenges_expires_at_idx ON signup_challenges(expires_at);
CREATE TABLE IF NOT EXISTS businesses (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','suspended')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS mobile_number TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS residential_address TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS state_region TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS postal_code TEXT;
CREATE TABLE IF NOT EXISTS business_verifications (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 business_id UUID NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
 business_name TEXT NOT NULL, country_of_incorporation CHAR(2) NOT NULL, website_url TEXT NOT NULL,
 founder_full_name TEXT NOT NULL, founder_email TEXT NOT NULL,
 certificate_name TEXT NOT NULL, certificate_mime TEXT NOT NULL CHECK (certificate_mime IN ('application/pdf','image/jpeg','image/png')),
 certificate_size INTEGER NOT NULL CHECK (certificate_size BETWEEN 1 AND 1048576), certificate_data BYTEA NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
 submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS business_verifications_status_idx ON business_verifications(status, submitted_at);
CREATE TABLE IF NOT EXISTS users (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID REFERENCES businesses(id) ON DELETE CASCADE,
 name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
 role TEXT NOT NULL CHECK (role IN ('admin','business')), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 CHECK ((role = 'admin' AND business_id IS NULL) OR (role = 'business' AND business_id IS NOT NULL))
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth DATE;
-- A business name comes only from an approved business application; signup no longer invents one from the username.
ALTER TABLE businesses ALTER COLUMN name DROP NOT NULL;
UPDATE businesses b SET name=NULL WHERE b.name IS NOT NULL AND NOT EXISTS (SELECT 1 FROM business_verifications v WHERE v.business_id=b.id AND v.status='approved') AND EXISTS (SELECT 1 FROM users u WHERE u.business_id=b.id AND u.username IS NOT NULL AND u.username=b.name);
UPDATE businesses b SET name=v.business_name FROM business_verifications v WHERE v.business_id=b.id AND v.status='approved' AND b.name IS DISTINCT FROM v.business_name;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique_idx ON users(LOWER(username)) WHERE username IS NOT NULL;
CREATE TABLE IF NOT EXISTS support_tickets (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id TEXT NOT NULL UNIQUE,
 business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 user_id UUID REFERENCES users(id) ON DELETE SET NULL,
 subject TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS ticket_replies (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), ticket_uuid UUID NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
 business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 author TEXT NOT NULL CHECK (author IN ('admin','client')), message TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $$ BEGIN
 CREATE UNIQUE INDEX IF NOT EXISTS support_tickets_one_open_idx ON support_tickets(business_id) WHERE status <> 'closed';
EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'one-open-ticket index skipped: existing business has several open tickets'; END $$;
${EmailOtp.schema}
${Account.schema}
CREATE TABLE IF NOT EXISTS api_keys (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 label TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
 environment TEXT NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox','production')),
 last_used_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS secret_enc BYTEA;
ALTER TABLE users ADD COLUMN IF NOT EXISTS key_pin_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS key_pin_failed INT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS key_pin_locked_until TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS kyc_submissions (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 provider_customer_id TEXT, customer_email TEXT NOT NULL, customer_name TEXT NOT NULL,
 country TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'submitted', provider_reference TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS admin_decision TEXT CHECK (admin_decision IN ('approved','rejected'));
ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS review_note TEXT;
ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS id_document BYTEA;
ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS id_document_mime TEXT;
CREATE INDEX IF NOT EXISTS kyc_business_idx ON kyc_submissions(business_id, created_at DESC);
CREATE TABLE IF NOT EXISTS cards (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 provider_card_id TEXT NOT NULL, provider_customer_id TEXT, cardholder_name TEXT,
 last_four TEXT, status TEXT, currency TEXT DEFAULT 'USD', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE (business_id, provider_card_id)
);
CREATE INDEX IF NOT EXISTS cards_business_idx ON cards(business_id, created_at DESC);
CREATE TABLE IF NOT EXISTS transactions (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 card_id UUID REFERENCES cards(id) ON DELETE SET NULL, provider_reference TEXT, type TEXT NOT NULL,
 amount NUMERIC(18,2), currency TEXT DEFAULT 'USD', status TEXT NOT NULL DEFAULT 'submitted',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS webhook_endpoints (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 url TEXT NOT NULL, events TEXT[] NOT NULL DEFAULT ARRAY['*'], secret_hash TEXT NOT NULL,
 active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS audit_logs (
 id BIGSERIAL PRIMARY KEY, business_id UUID REFERENCES businesses(id) ON DELETE SET NULL,
 actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL, action TEXT NOT NULL,
 details JSONB NOT NULL DEFAULT '{}'::jsonb, ip INET, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS api_usage (
 id BIGSERIAL PRIMARY KEY, business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 api_key_id UUID REFERENCES api_keys(id) ON DELETE SET NULL, method TEXT NOT NULL, path TEXT NOT NULL,
 status_code INTEGER NOT NULL, duration_ms INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS subscriptions (
 business_id UUID PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  plan TEXT NOT NULL DEFAULT 'starter' CHECK (plan IN ('starter','growth','scale','pro')),
  status TEXT NOT NULL DEFAULT 'paused' CHECK (status IN ('active','paused','cancelled')),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO subscriptions (business_id) SELECT id FROM businesses ON CONFLICT DO NOTHING;
`;

// Database-level tenant isolation. Every tenant-scoped request runs inside a transaction that drops to a
// restricted, non-superuser role (SET LOCAL ROLE). PostgreSQL row-level security then limits that role to
// rows whose business_id equals app.business_id. The admin role has its own, narrower privilege set
// (no password hashes, no API key hashes). If the context is missing, the policies match no rows.
const tenantRows = ['kyc_submissions', 'cards', 'transactions', 'api_usage', 'api_keys', 'webhook_endpoints', 'subscriptions', 'audit_logs', 'business_verifications', 'support_tickets', 'ticket_replies'];
// finance tables get RLS and grants from lib/schema.js
const TENANT_PREDICATE = `business_id = NULLIF(current_setting('app.business_id', true), '')::uuid`;
const security = `
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zytrelix_tenant') THEN CREATE ROLE zytrelix_tenant NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zytrelix_admin') THEN CREATE ROLE zytrelix_admin NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF;
END $$;
GRANT zytrelix_tenant TO CURRENT_USER;
GRANT zytrelix_admin TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO zytrelix_tenant, zytrelix_admin;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM zytrelix_tenant, zytrelix_admin;
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
${tenantRows.map(t => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`).join('\n')}
DROP POLICY IF EXISTS tenant_isolation ON businesses;
CREATE POLICY tenant_isolation ON businesses AS PERMISSIVE FOR ALL TO zytrelix_tenant USING (id = NULLIF(current_setting('app.business_id', true), '')::uuid) WITH CHECK (false);
DROP POLICY IF EXISTS admin_all ON businesses;
CREATE POLICY admin_all ON businesses FOR ALL TO zytrelix_admin USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS tenant_isolation ON users;
CREATE POLICY tenant_isolation ON users FOR SELECT TO zytrelix_tenant USING (${TENANT_PREDICATE} AND role = 'business');
DROP POLICY IF EXISTS admin_all ON users;
CREATE POLICY admin_all ON users FOR SELECT TO zytrelix_admin USING (true);
${tenantRows.map(t => `DROP POLICY IF EXISTS tenant_isolation ON ${t};
CREATE POLICY tenant_isolation ON ${t} FOR ALL TO zytrelix_tenant USING (${TENANT_PREDICATE}) WITH CHECK (${TENANT_PREDICATE});
DROP POLICY IF EXISTS admin_all ON ${t};
CREATE POLICY admin_all ON ${t} FOR ALL TO zytrelix_admin USING (true) WITH CHECK (true);`).join('\n')}
-- tenant privileges
GRANT SELECT ON businesses TO zytrelix_tenant;
GRANT SELECT (id, business_id, name, email, role, created_at) ON users TO zytrelix_tenant;
GRANT SELECT (id, business_id, label, key_prefix, environment, last_used_at, revoked_at, created_at, secret_enc), INSERT, UPDATE (revoked_at, last_used_at) ON api_keys TO zytrelix_tenant;
GRANT SELECT, INSERT, UPDATE (status, provider_customer_id, updated_at) ON kyc_submissions TO zytrelix_tenant;
GRANT SELECT, INSERT, UPDATE (status) ON cards TO zytrelix_tenant;
GRANT SELECT, INSERT ON transactions TO zytrelix_tenant;
GRANT SELECT, INSERT ON api_usage TO zytrelix_tenant;
GRANT INSERT ON audit_logs TO zytrelix_tenant;
GRANT SELECT ON subscriptions TO zytrelix_tenant;
GRANT SELECT, INSERT ON support_tickets TO zytrelix_tenant;
GRANT SELECT, UPDATE (status) ON support_tickets TO zytrelix_admin;
GRANT SELECT ON ticket_replies TO zytrelix_tenant;
GRANT INSERT (ticket_uuid, business_id, author, message) ON ticket_replies TO zytrelix_tenant;
GRANT SELECT, INSERT ON ticket_replies TO zytrelix_admin;
GRANT SELECT (id, business_id, business_name, country_of_incorporation, website_url, founder_full_name, founder_email, certificate_name, certificate_mime, certificate_size, status, submitted_at, reviewed_at) ON business_verifications TO zytrelix_tenant;
GRANT INSERT (business_id, business_name, country_of_incorporation, website_url, founder_full_name, founder_email, certificate_name, certificate_mime, certificate_size, certificate_data, status, submitted_at) ON business_verifications TO zytrelix_tenant;
GRANT UPDATE (business_name, country_of_incorporation, website_url, founder_full_name, founder_email, certificate_name, certificate_mime, certificate_size, certificate_data, status, submitted_at, reviewed_at) ON business_verifications TO zytrelix_tenant;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO zytrelix_tenant, zytrelix_admin;
-- admin privileges
GRANT SELECT, UPDATE (status) ON businesses TO zytrelix_admin;
GRANT SELECT (id, business_id, name, email, role, created_at, first_name, last_name, username, date_of_birth) ON users TO zytrelix_admin;
GRANT SELECT (id, business_id, label, key_prefix, environment, last_used_at, revoked_at, created_at), UPDATE (revoked_at) ON api_keys TO zytrelix_admin;
GRANT SELECT, UPDATE (status, admin_decision, reviewed_by, reviewed_at, review_note, updated_at) ON kyc_submissions TO zytrelix_admin;
GRANT SELECT ON cards, transactions, api_usage TO zytrelix_admin;
GRANT SELECT, INSERT ON audit_logs TO zytrelix_admin;
GRANT SELECT, INSERT, UPDATE ON subscriptions TO zytrelix_admin;
GRANT SELECT ON business_verifications TO zytrelix_admin;
GRANT UPDATE (status, reviewed_at) ON business_verifications TO zytrelix_admin;
${financeSecurityGrants}
`;

function safeEqual(a, b) { const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b)); return aa.length === bb.length && crypto.timingSafeEqual(aa, bb); }
function hashKey(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function createToken(user, otpVerified = false) { return jwt.sign({ sub: user.id, otp: otpVerified,sv:user.session_version||0 }, JWT_SECRET, { algorithm: 'HS256', expiresIn: `${SESSION_HOURS}h`, issuer: 'zytrelix' }); }
function asyncRoute(fn) { return (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next); }
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function parseCookies(header) { const out = {}; for (const part of String(header || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } return out; }
function setSession(req, res, user, otpVerified = false) { res.cookie(COOKIE_NAME, createToken(user, otpVerified), { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: SESSION_HOURS * 3600_000, path: '/' }); }
function clearSession(res) { res.clearCookie(COOKIE_NAME, { path: '/' }); }
function auditEvent(db, actor, action, details = {}, ip = null) { return db.query('INSERT INTO audit_logs (business_id, actor_user_id, action, details, ip) VALUES ($1,$2,$3,$4,$5)', [actor?.businessId || null, actor?.sub || null, action, JSON.stringify(details), ip]); }
function audit(req, action, details = {}) { return auditEvent(pool, req.auth, action, details, req.ip).catch(err => console.error('audit log failed:', err.message)); }

/** Resolve the session to a user. Role, business and business status always come from the database, never from the token. */
async function loadSession(req) {
 const cookieToken = parseCookies(req.get('cookie'))[COOKIE_NAME];
 const header = req.get('authorization') || '';
 const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
 const token = cookieToken || bearer;
 if (!token || !JWT_SECRET) return null;
 let claims; try { claims = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'], issuer: 'zytrelix' }); } catch { return null; }
 if (EmailOtp.enabled() && claims.otp !== true) return null;
 if (!UUID_RE.test(String(claims.sub))) return null;
 const q = await pool.query(`SELECT u.id,u.name,u.email,u.role,u.business_id,u.session_version,b.status AS business_status FROM users u LEFT JOIN businesses b ON b.id=u.business_id WHERE u.id=$1`, [claims.sub]);
 if (!q.rowCount) return null;
 const u = q.rows[0];
 if((claims.sv||0)!==u.session_version)return null;
 return { sub: u.id, name: u.name, email: u.email, role: u.role, businessId: u.business_id, businessStatus: u.business_status, viaCookie: Boolean(cookieToken) };
}
function sameOrigin(req) { const origin = req.get('origin'); if (!origin) return true; try { return new URL(origin).host === req.get('host'); } catch { return false; } }
const requireAuth = asyncRoute(async (req, res, next) => {
 const session = await loadSession(req);
 if (!session) return res.status(401).json({ error: 'Authentication required.' });
 if (session.viaCookie && !['GET','HEAD','OPTIONS'].includes(req.method) && (req.get('x-zytrelix-client') !== 'web' || !sameOrigin(req))) return res.status(403).json({ error: 'Cross-site request blocked.' });
 if (session.role === 'business' && session.businessStatus === 'suspended') return res.status(403).json({ error: 'This business account is suspended. Contact support.' });
 req.auth = session; next();
});
function requireAdmin(req,res,next) { if (req.auth?.role !== 'admin') return res.status(403).json({ error: 'Admin access required.' }); next(); }
function requireBusiness(req,res,next) { if (req.auth?.role !== 'business' || !req.auth.businessId) return res.status(403).json({ error: 'Business account required.' }); next(); }
const adminDb = (req, fn) => scoped({ admin: true }, fn);
const tenantDb = (req, fn) => scoped({ businessId: req.auth.businessId }, fn);

// Role-guarded pages. The anonymous and wrong-role cases never receive dashboard code.
const pageSession = asyncRoute(async (req, _res, next) => { req.auth = await loadSession(req).catch(() => null); next(); });
const homeFor = s => s.role === 'admin' ? '/admin' : '/dashboard';
function guardPage(role) {
 return (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!req.auth) return res.redirect(302, '/login');
  if (req.auth.role === 'business' && req.auth.businessStatus === 'suspended') { clearSession(res); return res.redirect(302, '/login'); }
  if (req.auth.role !== role) return role === 'admin' ? res.status(403).type('html').send('<!doctype html><title>Forbidden</title><h1>403 Forbidden</h1><p>Administrator access is required.</p><p><a href="/dashboard">Back to your dashboard</a></p>') : res.redirect(302, homeFor(req.auth));
  next();
 };
}
async function requireApiKey(req,res,next) {
 const raw = req.get('x-api-key') || ''; if (!raw) return res.status(401).json({ error: 'X-API-Key header is required.' });
 try {
  const result = await pool.query(`SELECT k.id AS key_id,k.business_id,k.environment,b.status AS business_status,s.status AS subscription_status,s.plan AS subscription_plan,s.selected_at,s.period_end,v.status AS verification_status FROM api_keys k JOIN businesses b ON b.id=k.business_id LEFT JOIN subscriptions s ON s.business_id=k.business_id LEFT JOIN business_verifications v ON v.business_id=k.business_id WHERE k.key_hash=$1 AND k.revoked_at IS NULL`, [hashKey(raw)]);
  if (!result.rowCount) return res.status(401).json({ error: 'Invalid API key.' });
  const row = result.rows[0]; if (row.business_status !== 'active') return res.status(403).json({ error: 'Business account is not active.' });
  if (row.environment === 'production' && row.verification_status !== 'approved') return res.status(403).json({ error: 'Business verification is required before using production API keys.' });
  if (!S.isActive({plan:row.subscription_plan,status:row.subscription_status,selected_at:row.selected_at,period_end:row.period_end})) return res.status(403).json({ error: 'An active subscription is required. Choose or renew a plan in your dashboard.' });
  if (row.environment !== PROVIDER_MODE) return res.status(403).json({ error: `This API key is for ${row.environment}, but provider mode is ${PROVIDER_MODE}.` });
  req.partner = { businessId: row.business_id, apiKeyId: row.key_id, environment: row.environment };
  await scoped({ businessId: row.business_id }, c => c.query('UPDATE api_keys SET last_used_at=NOW() WHERE id=$1', [row.key_id])); next();
 } catch (e) { next(e); }
}
async function initDb() {
 if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required. Add a PostgreSQL database and set DATABASE_URL.');
 if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be at least 32 characters.');
 await pool.query(schema + financeSchema + S.schema + OutboundWebhooks.schema);
 await pool.query(security + S.security);
 await S.loadPrices();
 const adminEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
 if (adminEmail && process.env.ADMIN_PASSWORD) {
  if (process.env.ADMIN_PASSWORD.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters.');
  const exists = await pool.query('SELECT id, role FROM users WHERE email=$1', [adminEmail]);
  if (!exists.rowCount) {
   const passwordHash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
   await pool.query(`INSERT INTO users (name,email,password_hash,role) VALUES ($1,$2,$3,'admin')`, [process.env.ADMIN_NAME || 'Platform Admin', adminEmail, passwordHash]);
   console.log('Initial admin account created:', adminEmail);
  } else if (exists.rows[0].role !== 'admin') console.warn('ADMIN_EMAIL belongs to a non-admin account; it was not promoted.');
 } else if (!(await pool.query(`SELECT 1 FROM users WHERE role='admin' LIMIT 1`)).rowCount) console.warn('No admin account exists. Set ADMIN_EMAIL and ADMIN_PASSWORD.');
}

// ---------- pages ----------
const sendView = name => (_req, res) => res.sendFile(path.join(__dirname, 'views', name));
app.get('/docs', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'docs.html')));
app.get(['/', '/login'], pageSession, (req, res) => { res.set('Cache-Control', 'no-store'); if (req.auth && !(req.auth.role === 'business' && req.auth.businessStatus === 'suspended')) return res.redirect(302, homeFor(req.auth)); res.sendFile(path.join(__dirname, 'public', req.path === '/' ? 'home.html' : 'index.html')); });
// SEO: crawlers get the public pages only. Dashboard, admin and the APIs stay out of the index.
const SITE_URL = (process.env.SITE_URL || 'https://zytrelix.com').replace(/\/+$/, '');
app.get('/robots.txt', (_req, res) => res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /dashboard\nDisallow: /admin\nDisallow: /api/\nDisallow: /v1/\n\nSitemap: ${SITE_URL}/sitemap.xml\n`));
app.get('/sitemap.xml', (_req, res) => { const day = new Date().toISOString().slice(0, 10); res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${[['/', '1.0'], ['/docs', '0.8']].map(([p, pr]) => `  <url><loc>${SITE_URL}${p}</loc><lastmod>${day}</lastmod><priority>${pr}</priority></url>`).join('\n')}\n</urlset>\n`); });
app.get('/admin', pageSession, guardPage('admin'), sendView('admin.html'));
app.get('/admin/assets/:file', pageSession, guardPage('admin'), (req, res) => { const f = { 'admin.js': 'admin.js' }[req.params.file]; if (!f) return res.status(404).end(); res.sendFile(path.join(__dirname, 'views', f)); });
app.get('/dashboard', pageSession, guardPage('business'), sendView('dashboard.html'));
app.get('/dashboard/assets/:file', pageSession, guardPage('business'), (req, res) => { const f = { 'dashboard.js': 'dashboard.js', 'subscription.js':'subscription.js', 'deposit.js':'deposit.js','settings.js':'settings.js' }[req.params.file]; if (!f) return res.status(404).end(); res.sendFile(path.join(__dirname, 'views', f)); });

// ---------- public / auth ----------
app.get('/api/health', (_req,res) => res.json({ ok: true, service: 'Zytrelix API Hub' }));
const signupChallengeLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many security questions. Try again later.' } });
app.get('/api/auth/challenge', signupChallengeLimiter, asyncRoute(async (_req,res) => {
  const first = crypto.randomInt(10, 51);
  const second = crypto.randomInt(10, 51);
  const challengeId = crypto.randomBytes(24).toString('hex');
  await pool.query('DELETE FROM signup_challenges WHERE expires_at <= NOW()');
  await pool.query("INSERT INTO signup_challenges(id, answer, expires_at) VALUES($1,$2,NOW() + INTERVAL '5 minutes')", [challengeId, first + second]);
  res.set('Cache-Control', 'no-store');
  res.json({ challengeId, question: 'What is ' + first + ' + ' + second + '?' });
}));
app.get('/api/auth/countries', (_req,res) => {
  const countries = getCountries().map(code => ({ code, alpha3: isoCountries.alpha2ToAlpha3(code) || null, name: COUNTRY_NAMES.of(code) || code, callingCode: getCountryCallingCode(code) }))
    .sort((a,b) => a.name.localeCompare(b.name, 'en'));
  res.set('Cache-Control', 'public, max-age=86400');
  res.json({ countries });
});
app.post('/api/auth/register', authLimiter, asyncRoute(async (req,res) => {
  const firstName = String(req.body.firstName || '').trim();
  const lastName = String(req.body.lastName || '').trim();
  const username = String(req.body.username || '').trim().toLowerCase();
  const dateOfBirth = String(req.body.dateOfBirth || '').trim();
  const country = String(req.body.country || '').trim().toUpperCase();
  const mobileInput = String(req.body.mobileNumber || '').trim();
  const parsedPhone = mobileInput.length <= 40 && SUPPORTED_PHONE_COUNTRIES.has(country)
    ? parsePhoneNumberFromString(mobileInput, country) : undefined;
  const mobileNumber = parsedPhone && parsedPhone.isValid() && parsedPhone.country === country ? parsedPhone.number : '';
  const email = String(req.body.email || '').toLowerCase().trim();
  const residentialAddress = String(req.body.residentialAddress || '').trim();
  const city = String(req.body.city || '').trim();
  const stateRegion = String(req.body.stateRegion || '').trim();
  const postalCode = String(req.body.postalCode || '').trim();
  const password = String(req.body.password || '');
  const name = [firstName, lastName].join(' ');
  const businessName = username;
  const isValidBirthDate = value => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value > new Date().toISOString().slice(0,10)) return false;
    const parsed = new Date(value + 'T00:00:00.000Z');
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0,10) === value;
  };
  const valid = firstName && !/\s/.test(firstName) && firstName.length <= 80 &&
    lastName && !/\s/.test(lastName) && lastName.length <= 80 &&
    /^[a-z0-9_-]{3,30}$/.test(username) && isValidBirthDate(dateOfBirth) &&
    SUPPORTED_PHONE_COUNTRIES.has(country) && mobileInput.length <= 40 && mobileNumber &&
    /^\S+@\S+\.\S+$/.test(email) && email.length <= 254 &&
    residentialAddress.length > 0 && residentialAddress.length <= 200 &&
    city.length > 0 && city.length <= 100 && stateRegion.length > 0 && stateRegion.length <= 100 &&
    postalCode.length > 0 && postalCode.length <= 24 && password.length >= 12;
  if (!valid) return res.status(400).json({ error: 'Check the required registration fields. Passwords must be at least 12 characters, and the phone number must match the selected country.' });
  const challengeId = String(req.body.challengeId || '').trim();
  const securityAnswer = String(req.body.securityAnswer || '').trim();
  const challengeResult = await pool.query('DELETE FROM signup_challenges WHERE id=$1 RETURNING answer, expires_at', [challengeId]);
  const challenge = challengeResult.rows[0];
  if (!challenge || new Date(challenge.expires_at).getTime() <= Date.now() || !/^\d{1,3}$/.test(securityAnswer) || Number(securityAnswer) !== Number(challenge.answer)) {
    return res.status(400).json({ error: 'The security question expired or the answer was incorrect. Please try again.' });
  }
  if (EmailOtp.enabled()) Mail.assertConfigured();
  let registeredUser, registeredBusiness;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const b = await client.query('INSERT INTO businesses(name,email,country,mobile_number,residential_address,city,state_region,postal_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,status', [null,email,country,mobileNumber,residentialAddress,city,stateRegion,postalCode]);
    const passwordHash = await bcrypt.hash(password,12);
    const u = await client.query("INSERT INTO users(business_id,name,email,password_hash,role,first_name,last_name,username,date_of_birth) VALUES($1,$2,$3,$4,'business',$5,$6,$7,$8) RETURNING id,name,email,role,business_id", [b.rows[0].id,name,email,passwordHash,firstName,lastName,username,dateOfBirth]);
    await client.query('INSERT INTO subscriptions(business_id) VALUES($1)', [b.rows[0].id]);
    await client.query('INSERT INTO wallets(business_id) VALUES($1)', [b.rows[0].id]);
    await auditEvent(client, { businessId: b.rows[0].id, sub: u.rows[0].id }, 'business.registered', { businessName }, req.ip);
    await client.query('COMMIT');
    registeredUser=u.rows[0]; registeredBusiness={id:b.rows[0].id,status:b.rows[0].status};
  } catch(e) {
    await client.query('ROLLBACK').catch(()=>{});
    if (e.code==='23505') return res.status(409).json({error:e.constraint==='users_username_unique_idx'?'This username is already taken.':'An account with this email already exists.'});
    throw e;
  } finally { client.release(); }
  Telegram.notify('🆕 New client registered',{Name:name,Username:username,Email:email,Country:country,Business:businessName});
  if (EmailOtp.enabled()) { clearSession(res); return res.status(202).json(await emailOtp.issue(registeredUser.id,'register')); }
  setSession(req,res,registeredUser);
  res.status(201).json({user:registeredUser,business:registeredBusiness,redirect:'/dashboard'});
}));
const DUMMY_HASH = bcrypt.hashSync('timing-equalizer', 12);
app.post('/api/auth/login', authLimiter, asyncRoute(async (req,res) => {
 const email = String(req.body.email || '').toLowerCase().trim(), password = String(req.body.password || '');
 const q = await pool.query(`SELECT u.id,u.name,u.email,u.password_hash,u.role,u.business_id,u.session_version,b.status AS business_status FROM users u LEFT JOIN businesses b ON b.id=u.business_id WHERE u.email=$1`, [email]);
 const u = q.rows[0]; const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
 if (!u || !ok) return res.status(401).json({error:'Email or password is incorrect.'});
 if (u.role === 'business' && u.business_status === 'suspended') return res.status(403).json({error:'This business account is suspended. Contact support.'});
 if (EmailOtp.enabled()) { clearSession(res); return res.status(202).json(await emailOtp.issue(u.id,'login',u.session_version)); }
 setSession(req, res, u); await auditEvent(pool, { businessId: u.business_id, sub: u.id }, 'auth.login', { role: u.role }, req.ip).catch(()=>{});
 res.json({ user:{id:u.id,name:u.name,email:u.email,role:u.role,business_id:u.business_id,business_status:u.business_status}, redirect: homeFor({ role: u.role }) });
}));
const otpLimiter=rateLimit({windowMs:15*60_000,limit:30,standardHeaders:true,legacyHeaders:false,message:{error:'Too many verification requests. Wait 15 minutes and try again.'}});
function otpRequest(req,res,next) {
 if(!EmailOtp.enabled())return res.status(404).json({error:'Not found.'});
 if(!sameOrigin(req)||req.get('x-zytrelix-client')!=='web')return res.status(403).json({error:'Cross-site request blocked.'});
 next();
}
app.post('/api/auth/otp/verify',otpLimiter,otpRequest,asyncRoute(async(req,res)=>{
 const user=await emailOtp.verify(req.body.challengeId,req.body.code);
 setSession(req,res,user,true);
 await auditEvent(pool,{businessId:user.business_id,sub:user.id},'auth.otp_verified',{role:user.role},req.ip).catch(()=>{});
 await auditEvent(pool,{businessId:user.business_id,sub:user.id},'auth.login',{role:user.role,method:'password+email_otp'},req.ip).catch(()=>{});
 res.json({user:{id:user.id,name:user.name,email:user.email,role:user.role,business_id:user.business_id},redirect:homeFor({role:user.role})});
}));
app.post('/api/auth/otp/resend',otpLimiter,otpRequest,asyncRoute(async(req,res)=>{
 res.json(await emailOtp.resend(req.body.challengeId));
}));
app.post('/api/auth/logout', (req,res) => { clearSession(res); res.json({ ok: true }); });
app.get('/api/auth/me', requireAuth, asyncRoute(async (req,res) => {
 if (req.auth.role === 'admin') return res.json({ user: { id: req.auth.sub, name: req.auth.name, email: req.auth.email, role: 'admin', business_id: null } });
 const q = await tenantDb(req, c => c.query(`SELECT id,name,status FROM businesses WHERE id=$1`, [req.auth.businessId]));
 res.json({ user: { id: req.auth.sub, name: req.auth.name, email: req.auth.email, role: 'business', business_id: req.auth.businessId, business_name: q.rows[0]?.name, business_status: q.rows[0]?.status } });
}));

// ---------- business dashboard API (own tenant only, enforced again by row-level security) ----------
const biz = [requireAuth, requireBusiness];
Account.register(app,biz);
const requireSubscription = asyncRoute(async(req,res,next)=>{await tenantDb(req,c=>S.requireActive(c,req.auth.businessId));next();});
// Onboarding order: personal KYC -> active subscription -> business verification -> cardholders.
// A business owner's own identity record (same email as the login) may be verified before the business exists.
const ownIdentity = async req => (await tenantDb(req,c=>c.query('SELECT kyc_status FROM end_users WHERE business_id=$1 AND LOWER(email)=LOWER($2) ORDER BY created_at LIMIT 1',[req.auth.businessId,req.auth.email]))).rows[0]||null;
const requirePersonalKyc = asyncRoute(async(req,res,next)=>{const id=await ownIdentity(req);if(!id||id.kyc_status!=='approved')return res.status(403).json({error:'Step 1: verify your personal identity (KYC) first. Open Account Settings > KYC Verification. You can apply for a business account once it is approved.'});next();});
const requireActiveBusiness = asyncRoute(async(req,res,next)=>{
 let email=null;
 if(req.method==='POST'&&req.path==='/api/customers')email=String(req.body&&req.body.email||'').trim().toLowerCase();
 else if(req.params&&req.params.id){const c=(await tenantDb(req,x=>x.query('SELECT email FROM end_users WHERE business_id=$1 AND public_id=$2',[req.auth.businessId,String(req.params.id)]))).rows[0];if(c)email=String(c.email).toLowerCase();}
 if(email&&email===String(req.auth.email||'').toLowerCase())return next();
 const q=await tenantDb(req,c=>c.query('SELECT status FROM businesses WHERE id=$1',[req.auth.businessId]));
 if(!q.rowCount||q.rows[0].status!=='active'){
  const id=await ownIdentity(req);
  if(!id||id.kyc_status!=='approved')return res.status(403).json({error:'Step 1: verify your personal identity (KYC) first, then choose a subscription and apply for a business account.'});
  const v=(await tenantDb(req,c=>c.query('SELECT status FROM business_verifications WHERE business_id=$1',[req.auth.businessId]))).rows[0];
  if(!v)return res.status(403).json({error:'Your identity is verified. Next: choose a subscription and apply for your business account (API Keys > Business verification). You can add cardholders once it is approved.'});
  if(v.status==='rejected')return res.status(403).json({error:'Your business application was rejected. Update it under API Keys > Business verification and resubmit.'});
  return res.status(403).json({error:'Your business application is under review. You can add cardholders as soon as it is approved.'});
 }
 await tenantDb(req,c=>S.requireActive(c,req.auth.businessId));next();
});
app.get('/api/dashboard', biz, asyncRoute(async (req,res) => {
 const id = req.auth.businessId;
 const r = await tenantDb(req, async c => { const [b,keys,kyc,cards,tx,usage,sub] = await Promise.all([c.query('SELECT name,status FROM businesses WHERE id=$1',[id]),c.query('SELECT COUNT(*)::int AS total FROM api_keys WHERE business_id=$1 AND revoked_at IS NULL',[id]),c.query('SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE status ILIKE $2)::int AS approved FROM kyc_submissions WHERE business_id=$1',[id,'%approved%']),c.query('SELECT COUNT(*)::int AS total FROM cards WHERE business_id=$1',[id]),c.query('SELECT COUNT(*)::int AS total FROM transactions WHERE business_id=$1',[id]),c.query("SELECT COUNT(*)::int AS total FROM api_usage WHERE business_id=$1 AND created_at > NOW()-INTERVAL '30 days'",[id]),c.query('SELECT * FROM subscriptions WHERE business_id=$1',[id])]); return { b, keys, kyc, cards, tx, usage, sub }; });
 res.json({role:'business',business:r.b.rows[0],providerMode:PROVIDER_MODE,subscription:S.view(r.sub.rows[0]),stats:{keys:r.keys.rows[0].total,kyc:r.kyc.rows[0],cards:r.cards.rows[0].total,transactions:r.tx.rows[0].total,requests30d:r.usage.rows[0].total}});
}));
app.get('/api/keys', biz, asyncRoute(async(req,res)=>{const q=await tenantDb(req,c=>c.query('SELECT id,label,key_prefix,environment,last_used_at,created_at,revoked_at,(secret_enc IS NOT NULL) AS can_reveal FROM api_keys WHERE business_id=$1 ORDER BY created_at DESC',[req.auth.businessId]));const pin=await pool.query('SELECT key_pin_hash IS NOT NULL AS set FROM users WHERE id=$1',[req.auth.sub]);res.json({keys:q.rows,pinSet:!!(pin.rows[0]&&pin.rows[0].set)});}));
app.post('/api/keys', biz, requireSubscription, asyncRoute(async(req,res)=>{const label=String(req.body.label||'').trim().slice(0,80);const requestedEnvironment=req.body.environment||PROVIDER_MODE;const environment=requestedEnvironment==='production'?'production':'sandbox';if(!label)return res.status(400).json({error:'API key name is required.'});
 const raw=`zy_${environment==='sandbox'?'test':'live'}_${crypto.randomBytes(24).toString('hex')}`;
 const out=await tenantDb(req,async c=>{const b=await c.query('SELECT status FROM businesses WHERE id=$1',[req.auth.businessId]);if(!b.rowCount||b.rows[0].status!=='active')return {error:'Your business must be approved before creating API keys.'};await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',['api-key:'+req.auth.businessId]);const act=await c.query('SELECT 1 FROM api_keys WHERE business_id=$1 AND revoked_at IS NULL LIMIT 1',[req.auth.businessId]);if(act.rowCount)return {conflict:'You already have an active API key. Revoke it before creating a new one.'};if(environment==='production'){const v=await c.query('SELECT status FROM business_verifications WHERE business_id=$1',[req.auth.businessId]);if(!v.rowCount||v.rows[0].status!=='approved')return {error:'Business verification is required before creating production API keys.'};}if(environment!==PROVIDER_MODE)return {error:`${environment} API keys are unavailable while provider mode is ${PROVIDER_MODE}.`};const q=await c.query('INSERT INTO api_keys(business_id,label,key_prefix,key_hash,environment,secret_enc) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,label,key_prefix,environment,created_at',[req.auth.businessId,label,raw.slice(0,15),hashKey(raw),environment,encryptDoc(Buffer.from(raw))]);await auditEvent(c,req.auth,'api_key.created',{keyId:q.rows[0].id,environment},req.ip);return {key:q.rows[0]};});
 if(out.conflict)return res.status(409).json({error:out.conflict});if(out.error)return res.status(403).json({error:out.error});res.status(201).json({key:out.key,secret:raw,warning:'Keep this key on your server. You can show it again later with your PIN.'});}));
const PIN_MAX_FAILS=5,PIN_LOCK_MINUTES=15;
async function pinFailed(userId,previous){const f=(previous||0)+1,lock=f>=PIN_MAX_FAILS;await pool.query('UPDATE users SET key_pin_failed=$2,key_pin_locked_until=CASE WHEN $3::boolean THEN NOW()+make_interval(mins=>$4::int) ELSE NULL END WHERE id=$1',[userId,lock?0:f,lock,PIN_LOCK_MINUTES]);return f;}
const pinLimiter=rateLimit({windowMs:15*60_000,limit:30,standardHeaders:true,legacyHeaders:false,message:{error:'Too many PIN attempts. Try again later.'}});
const WEAK_PINS=new Set(['123456','654321','000000','111111','222222','333333','444444','555555','666666','777777','888888','999999','121212','112233','123123','012345','234567','345678','456789']);
// Set or change the 6-digit PIN that protects viewing API keys. First time needs the account password; later changes need the current PIN.
app.post('/api/keys/pin', biz, pinLimiter, asyncRoute(async(req,res)=>{
 const pin=String(req.body.pin||'');
 if(!/^\d{6}$/.test(pin))return res.status(400).json({error:'The PIN must be exactly 6 digits.'});
 if(WEAK_PINS.has(pin))return res.status(400).json({error:'Choose a PIN that is harder to guess.'});
 const u=(await pool.query('SELECT password_hash,key_pin_hash,key_pin_failed,key_pin_locked_until FROM users WHERE id=$1',[req.auth.sub])).rows[0];
 if(!u)return res.status(401).json({error:'Sign in again.'});
 if(u.key_pin_locked_until&&new Date(u.key_pin_locked_until)>new Date())return res.status(429).json({error:'Too many wrong PINs. Try again in a few minutes.'});
 if(u.key_pin_hash){
  const ok=await bcrypt.compare(String(req.body.currentPin||''),u.key_pin_hash);
  if(!ok){await pinFailed(req.auth.sub,u.key_pin_failed);return res.status(403).json({error:'Your current PIN is not correct.'});}
 }else if(!await bcrypt.compare(String(req.body.password||''),u.password_hash))return res.status(403).json({error:'Your account password is not correct.'});
 await pool.query('UPDATE users SET key_pin_hash=$2,key_pin_failed=0,key_pin_locked_until=NULL WHERE id=$1',[req.auth.sub,await bcrypt.hash(pin,12)]);
 await auditEvent(pool,req.auth,u.key_pin_hash?'api_key.pin_changed':'api_key.pin_set',{},req.ip);
 res.json({ok:true});
}));
app.post('/api/keys/:id/reveal', biz, pinLimiter, asyncRoute(async(req,res)=>{
 if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Active API key not found.'});
 const u=(await pool.query('SELECT key_pin_hash,key_pin_failed,key_pin_locked_until FROM users WHERE id=$1',[req.auth.sub])).rows[0];
 if(!u||!u.key_pin_hash)return res.status(409).json({error:'Set your 6-digit PIN first.',needsPin:true});
 if(u.key_pin_locked_until&&new Date(u.key_pin_locked_until)>new Date())return res.status(429).json({error:'Too many wrong PINs. Try again in a few minutes.'});
 if(!await bcrypt.compare(String(req.body.pin||''),u.key_pin_hash)){
  const f=await pinFailed(req.auth.sub,u.key_pin_failed);
  await auditEvent(pool,req.auth,'api_key.reveal_failed',{keyId:req.params.id},req.ip);
  return res.status(403).json({error:f>=PIN_MAX_FAILS?'Too many wrong PINs. Try again in 15 minutes.':`Wrong PIN. ${PIN_MAX_FAILS-f} attempt${PIN_MAX_FAILS-f===1?'':'s'} left.`});
 }
 await pool.query('UPDATE users SET key_pin_failed=0,key_pin_locked_until=NULL WHERE id=$1',[req.auth.sub]);
 const row=await tenantDb(req,async c=>{const r=await c.query('SELECT secret_enc FROM api_keys WHERE id=$1 AND business_id=$2 AND revoked_at IS NULL',[req.params.id,req.auth.businessId]);if(r.rowCount)await auditEvent(c,req.auth,'api_key.revealed',{keyId:req.params.id},req.ip);return r.rows[0];});
 if(!row)return res.status(404).json({error:'Active API key not found.'});
 if(!row.secret_enc)return res.status(409).json({error:'This key was created before viewing was available. Create a new key to use this feature.'});
 let secret;try{secret=decryptDoc(row.secret_enc).toString();}catch{return res.status(500).json({error:'The stored key could not be decrypted. Check KYC_DOCUMENT_KEY.'});}
 res.set('Cache-Control','no-store');res.json({secret});
}));
app.delete('/api/keys/:id', biz, asyncRoute(async(req,res)=>{if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Active API key not found.'});const q=await tenantDb(req,async c=>{const r=await c.query('UPDATE api_keys SET revoked_at=NOW() WHERE id=$1 AND business_id=$2 AND revoked_at IS NULL RETURNING id',[req.params.id,req.auth.businessId]);if(r.rowCount)await auditEvent(c,req.auth,'api_key.revoked',{keyId:req.params.id},req.ip);return r;});if(!q.rowCount)return res.status(404).json({error:'Active API key not found.'});res.json({ok:true});}));
app.get('/api/kyc', biz, asyncRoute(async(req,res)=>{const q=await tenantDb(req,c=>c.query(`SELECT k.id,k.customer_email,k.customer_name,k.country,k.status,k.provider_customer_id,k.provider_reference,e.public_id AS customer_id,k.created_at,k.updated_at FROM kyc_submissions k LEFT JOIN end_users e ON e.id=k.end_user_id WHERE k.business_id=$1 ORDER BY k.created_at DESC LIMIT 100`,[req.auth.businessId]));res.json({submissions:q.rows});}));
// Ticket ID = HHmmss + YYYY + DD + MM of creation (Haiti time), e.g. 01:20:43 on 07 Dec 2026 -> 01204320260712
function ticketIdFor(d){
 const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:'America/Port-au-Prince',hour12:false,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}).formatToParts(d).map(x=>[x.type,x.value]));
 return (p.hour==='24'?'00':p.hour)+p.minute+p.second+p.year+p.day+p.month;
}
app.get('/api/tickets', biz, asyncRoute(async(req,res)=>{const q=await tenantDb(req,c=>c.query(`SELECT t.ticket_id,t.subject,t.message,t.status,t.created_at,COALESCE((SELECT json_agg(json_build_object('author',r.author,'message',r.message,'created_at',r.created_at) ORDER BY r.created_at) FROM ticket_replies r WHERE r.ticket_uuid=t.id),'[]'::json) AS replies FROM support_tickets t WHERE t.business_id=$1 ORDER BY t.created_at DESC LIMIT 100`,[req.auth.businessId]));res.json({tickets:q.rows});}));
app.post('/api/tickets/:ticketId/reply', biz, asyncRoute(async(req,res)=>{
 const message=String(req.body.message||'').trim();
 if(!message||message.length>800)return res.status(400).json({error:'Enter a message (max 800 characters).'});
 const t=await tenantDb(req,async c=>{
  const q=await c.query('SELECT id,status,subject FROM support_tickets WHERE business_id=$1 AND ticket_id=$2',[req.auth.businessId,String(req.params.ticketId)]);
  if(!q.rowCount)return null;
  if(q.rows[0].status==='closed')return {closed:true};
  await c.query("INSERT INTO ticket_replies(ticket_uuid,business_id,author,message) VALUES($1,$2,'client',$3)",[q.rows[0].id,req.auth.businessId,message]);
  return q.rows[0];
 });
 if(!t)return res.status(404).json({error:'Ticket not found.'});
 if(t.closed)return res.status(409).json({error:'This ticket is closed. Open a new ticket.'});
 Telegram.notify('💬 Client replied on ticket',{Ticket:'#'+req.params.ticketId,Subject:t.subject,Message:message.slice(0,300)});
 res.status(201).json({ok:true});
}));
app.post('/api/tickets', biz, asyncRoute(async(req,res)=>{
 const subject=String(req.body.subject||'').trim(),message=String(req.body.message||'').trim();
 if(!subject||subject.length>150||!message||message.length>800)return res.status(400).json({error:'Enter a subject (max 150 characters) and a message (max 800 characters).'});
 const openT=await tenantDb(req,c=>c.query("SELECT 1 FROM support_tickets WHERE business_id=$1 AND status<>'closed' LIMIT 1",[req.auth.businessId]));
 if(openT.rowCount)return res.status(409).json({error:'You already have an open ticket. Wait for it to be closed before opening a new one.'});
 for(let i=0;i<5;i++){
  const now=new Date(Date.now()+i*1000),tid=ticketIdFor(now);
  try{
   const q=await tenantDb(req,c=>c.query('INSERT INTO support_tickets(ticket_id,business_id,user_id,subject,message,created_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING ticket_id,subject,message,status,created_at',[tid,req.auth.businessId,req.auth.sub||null,subject,message,now]));
   Telegram.notify('🎫 New ticket opened',{Ticket:'#'+tid,Subject:subject,From:req.auth.email,Message:message.slice(0,300)});
   return res.status(201).json({ticket:q.rows[0]});
  }catch(e){if(e.code==='23505'&&e.constraint==='support_tickets_one_open_idx')return res.status(409).json({error:'You already have an open ticket. Wait for it to be closed before opening a new one.'});if(e.code!=='23505')throw e;}
 }
 res.status(503).json({error:'Could not create the ticket. Please try again.'});
}));
app.get('/api/customers', biz, asyncRoute(async(req,res)=>{const q=await tenantDb(req,c=>c.query('SELECT * FROM end_users WHERE business_id=$1 ORDER BY created_at DESC LIMIT 200',[req.auth.businessId]));res.json({customers:q.rows.map(F.customerView)});}));
// Accepts DD/MM/YYYY or YYYY-MM-DD; returns YYYY-MM-DD (the format ZiiroPay documents) or null.
function normalizeBirthDate(value){
 const v=String(value||'').trim();
 let day,month,year,m;
 if((m=/^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v))){day=+m[1];month=+m[2];year=+m[3];}
 else if((m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(v))){year=+m[1];month=+m[2];day=+m[3];}
 else return null;
 const d=new Date(Date.UTC(year,month-1,day));
 if(!(d.getUTCFullYear()===year&&d.getUTCMonth()===month-1&&d.getUTCDate()===day&&d.getTime()<=Date.now()&&year>=1900))return null;
 return String(year).padStart(4,'0')+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0');
}
function validCardholderBirthDate(value){return normalizeBirthDate(value)!==null;}
function decodeCardholderIdImage(value){
 if(typeof value!=='string'||!value||value.length>9000000||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))return null;
 const data=Buffer.from(value,'base64');
 if(!data.length||data.length>6500000||data.toString('base64')!==value)return null;
 const isJpeg=data.length>=3&&data[0]===0xff&&data[1]===0xd8&&data[2]===0xff;
 const isPng=data.length>=8&&data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
 return isJpeg||isPng?data:null;
}
app.post('/api/customers', biz, requireActiveBusiness, asyncRoute(async(req,res)=>{
 const email=String(req.body.email||'').trim().toLowerCase();
 const firstName=String(req.body.first_name||'').trim();
 const lastName=String(req.body.last_name||'').trim();
 if(!/^\S+@\S+\.\S+$/.test(email)||email.length>254||!firstName||firstName.length>80||!lastName||lastName.length>80)return res.status(400).json({error:'First name, last name and a valid email address are required.'});
 const customer=await F.createEndUser(req.auth.businessId,{email,first_name:firstName,last_name:lastName});
 await auditEvent(pool,{businessId:req.auth.businessId},'customer.create',{customer:customer.public_id},req.ip).catch(()=>{});
 res.status(201).json({customer:F.customerView(customer)});
}));
app.get('/api/customers/:id/kyc', biz, requireActiveBusiness, asyncRoute(async(req,res)=>{
 const customerId=String(req.params.id||'');
 if(!/^cus_[0-9a-f]{24}$/.test(customerId))return res.status(404).json({error:'Customer not found.'});
 let customer=(await tenantDb(req,c=>c.query('SELECT * FROM end_users WHERE business_id=$1 AND public_id=$2',[req.auth.businessId,customerId]))).rows[0];
 if(!customer)return res.status(404).json({error:'Customer not found.'});
 if(customer.kyc_status==='pending'||customer.kyc_status==='rejected'){try{customer=await F.syncKyc(req.auth.businessId,customer);}catch(e){if(!e.status)throw e;}}
 res.json({customer_id:customer.public_id,kyc_status:customer.kyc_status});
}));
app.post('/api/customers/:id/kyc', biz, requireActiveBusiness, asyncRoute(async(req,res)=>{
 const customerId=String(req.params.id||'');
 if(!/^cus_[0-9a-f]{24}$/.test(customerId))return res.status(404).json({error:'Customer not found.'});
 const customer=(await tenantDb(req,c=>c.query('SELECT * FROM end_users WHERE business_id=$1 AND public_id=$2',[req.auth.businessId,customerId]))).rows[0];
 if(!customer)return res.status(404).json({error:'Customer not found.'});
 const body=req.body||{};
 if(body.accepted_terms!==true)return res.status(400).json({error:'Confirm the card service terms before submitting verification.'});
 const country=String(body.country||'').trim().toUpperCase();
 const country3=isoCountries.alpha2ToAlpha3(country);
 if(!SUPPORTED_PHONE_COUNTRIES.has(country)||!country3)return res.status(400).json({error:'Select a supported country.'});
 const phoneInput=String(body.phone_number||'').trim();
 if(!phoneInput||phoneInput.length>30||/^\+|^00/.test(phoneInput))return res.status(400).json({error:'Enter the local phone number without the international dial code.'});
 const phone=parsePhoneNumberFromString(phoneInput,country);
 if(!phone||!phone.isValid()||phone.country!==country)return res.status(400).json({error:'Enter a valid phone number for the selected country.'});
 const dateOfBirth=String(body.date_of_birth||'').trim();
 const idNumber=String(body.id_number||'').trim();
 const placeOfBirth=String(body.place_of_birth||'').trim();
 const idType=String(body.id_type||'').trim();
 const line1=String(body.line1||'').trim();
 const city=String(body.city||'').trim();
 const stateRegion=String(body.state||'').trim();
 const postalCode=String(body.postal_code||'').trim();
 const occupation=String(body.occupation||'').trim();
 const employmentStatus=String(body.employment_status||'').trim();
 const accountPurpose=String(body.account_purpose||'').trim();
 const annualSalary=String(body.annual_salary||'').trim();
 const expectedVolume=String(body.expected_monthly_volume||'').trim();
 const validMoney=value=>/^\d+(?:\.\d{1,2})?$/.test(value)&&Number.isFinite(Number(value))&&Number(value)>=0&&value.length<=20;
 const idImage=decodeCardholderIdImage(body.id_front_image);
 if(!validCardholderBirthDate(dateOfBirth)||!idNumber||idNumber.length>100||!placeOfBirth||placeOfBirth.length>120||!['national_id','passport','drivers_license','National ID','Passport',"Driver's License"].includes(idType)||!line1||line1.length>200||!city||city.length>100||!stateRegion||stateRegion.length>100||!postalCode||postalCode.length>24||!occupation||occupation.length>100||!['employed','self_employed','unemployed','student','retired','Employed','Self-employed','Unemployed','Student','Retired'].includes(employmentStatus)||!['personal_use','business_expenses','online_purchases','travel','savings','other','Personal','Business','Online purchases','Travel','Savings','Other'].includes(accountPurpose)||!validMoney(annualSalary)||!validMoney(expectedVolume)||!idImage)return res.status(400).json({error:'Check the required verification fields. Use a valid date, amounts, and a JPG or PNG image no larger than 6.5 MB.'});
 const providerBody={id_number:idNumber,phone_number:phone.nationalNumber,date_of_birth:normalizeBirthDate(dateOfBirth),dial_code:'+'+phone.countryCallingCode,id_front_image:body.id_front_image,line1,state:stateRegion,postal_code:postalCode,city,country:country3,id_type:idType,occupation,employment_status:employmentStatus,account_purpose:accountPurpose,annual_salary:annualSalary,expected_monthly_volume:expectedVolume,place_of_birth:placeOfBirth};
 await F.submitKyc(req.auth.businessId,customer,providerBody,req.ip);
 await auditEvent(pool,{businessId:req.auth.businessId},'kyc.submit',{customer:customer.public_id},req.ip).catch(()=>{});
 Telegram.notify('🪪 New KYC submitted',{Customer:customer.public_id,Name:customer.first_name+' '+customer.last_name,Email:customer.email,Business:req.auth.businessId});
 const fresh=(await tenantDb(req,c=>c.query('SELECT * FROM end_users WHERE business_id=$1 AND public_id=$2',[req.auth.businessId,customerId]))).rows[0];
 res.status(201).json({customer:F.customerView(fresh),notice:'Verification details were forwarded to the card provider. The identification image is kept encrypted for administrator review.'});
}));

const walletRouter = express.Router(); registerWallet(walletRouter, req => req.auth.businessId, { auditEvent, useRegisteredProfile: true }, '');
app.use('/api/wallet', biz, walletRouter);
app.get('/api/deposit-overview', biz, asyncRoute(async(req,res)=>{res.set('Cache-Control','no-store').json(await depositOverview(req.auth.businessId));}));
const dashboardPartner=partnerRouter({ auditEvent, providerMode: providerModeFn });
app.get('/api/cards/pricing', biz, (_req,res)=>res.json(F.cardPricing()));
app.get('/api/cards/:id/details', biz, requireActiveBusiness, (req,res,next)=>{req.partner={businessId:req.auth.businessId,environment:'dashboard'};req.url='/cards/'+encodeURIComponent(req.params.id)+'/details';dashboardPartner(req,res,next);});
app.post('/api/cards/:id/fund', biz, requireActiveBusiness, (req,res,next)=>{req.partner={businessId:req.auth.businessId,environment:'dashboard'};req.url='/cards/'+encodeURIComponent(req.params.id)+'/fund';dashboardPartner(req,res,next);});
app.post('/api/cards/:id/withdraw', biz, requireActiveBusiness, (req,res,next)=>{req.partner={businessId:req.auth.businessId,environment:'dashboard'};req.url='/cards/'+encodeURIComponent(req.params.id)+'/withdraw';dashboardPartner(req,res,next);});
app.get('/api/cards/:id/history', biz, requireActiveBusiness, (req,res,next)=>{req.partner={businessId:req.auth.businessId,environment:'dashboard'};req.url='/cards/'+encodeURIComponent(req.params.id)+'/history';dashboardPartner(req,res,next);});
app.post('/api/cards/:id/reveal', biz, requireActiveBusiness, (req,res,next)=>{req.partner={businessId:req.auth.businessId,environment:'dashboard'};req.url='/cards/'+encodeURIComponent(req.params.id)+'/reveal';dashboardPartner(req,res,next);});
app.get('/api/cards/funding-fee', biz, (req,res)=>res.json(F.fundingFee(F.parseAmount(req.query.amount)||0)));
app.post('/api/cards', biz, requireActiveBusiness, (req,res,next)=>{req.partner={businessId:req.auth.businessId,environment:'dashboard'};req.url='/cards';dashboardPartner(req,res,next);});
app.get('/api/cards', biz, asyncRoute(async(req,res)=>{const q=await tenantDb(req,c=>c.query('SELECT c.id,e.public_id AS customer_id,c.cardholder_name,c.last_four,c.brand,c.status,c.provider_balance AS balance,c.currency,c.created_at FROM cards c LEFT JOIN end_users e ON e.id=c.end_user_id WHERE c.business_id=$1 ORDER BY c.created_at DESC LIMIT 100',[req.auth.businessId]));res.json({cards:q.rows});}));
app.get('/api/transactions', biz, asyncRoute(async(req,res)=>{const q=await tenantDb(req,c=>c.query('SELECT * FROM ('+ACTIVITY_SQL+') a ORDER BY created_at DESC,id DESC LIMIT 100',[req.auth.businessId]));res.json({transactions:q.rows});}));
app.get('/api/activity', biz, asyncRoute(async(req,res)=>{const q=await tenantDb(req,c=>c.query('SELECT method,path,status_code,duration_ms,created_at FROM api_usage WHERE business_id=$1 ORDER BY created_at DESC LIMIT 100',[req.auth.businessId]));res.json({activity:q.rows});}));
app.get('/api/subscription', biz, asyncRoute(async(req,res)=>{
 const result=await tenantDb(req,async c=>{
  const row=(await c.query('SELECT * FROM subscriptions WHERE business_id=$1',[req.auth.businessId])).rows[0];
  const balance=await F.balanceOf(c,req.auth.businessId);
  const used=row&&row.period_start?(await c.query("SELECT COUNT(*)::int AS n FROM card_operations WHERE business_id=$1 AND op_type='create' AND status IN ('pending','unknown','succeeded') AND created_at>=$2 AND created_at<$3",[req.auth.businessId,row.period_start,row.period_end])).rows[0].n:0;
  const payments=(await c.query('SELECT id,plan,amount_cents,period_start,period_end,created_at FROM subscription_payments WHERE business_id=$1 ORDER BY created_at DESC LIMIT 12',[req.auth.businessId])).rows;
  return {subscription:S.view(row),walletBalance:Number(balance).toFixed(2),cardsUsed:used,payments};
 });res.set('Cache-Control','no-store').json({...result,plans:S.PLANS});
}));
app.post('/api/subscription/checkout', biz, asyncRoute(async(req,res)=>{
 const result=await S.checkout(req.auth.businessId,{plan:req.body.plan,idempotencyKey:req.get('Idempotency-Key'),acceptedTerms:req.body.acceptedTerms,autoRenew:req.body.autoRenew});
 res.status(result.replay||result.alreadyActive?200:201).json(result);
}));
app.patch('/api/subscription/renewal', biz, asyncRoute(async(req,res)=>{res.json({subscription:await S.setRenewal(req.auth.businessId,req.body.enabled)});}));

// ---------- admin API (admin role only; every route passes requireAuth then requireAdmin) ----------
app.get('/api/business/verification', biz, asyncRoute(async(req,res)=>{
 const q=await tenantDb(req,c=>c.query('SELECT id AS verification_id,status,business_name,country_of_incorporation,website_url,founder_full_name,founder_email,certificate_name,certificate_size,submitted_at,reviewed_at FROM business_verifications WHERE business_id=$1',[req.auth.businessId]));
 const row=q.rows[0];
 res.json({verification:row?{status:row.status,businessName:row.business_name,countryOfIncorporation:row.country_of_incorporation,websiteUrl:row.website_url,founderFullName:row.founder_full_name,founderEmail:row.founder_email,certificateName:row.certificate_name,certificateSize:row.certificate_size,submittedAt:row.submitted_at,reviewedAt:row.reviewed_at}:null});
}));
function parseBusinessCertificate(upload){
 if(!upload||typeof upload!=='object'||typeof upload.base64!=='string')return {error:'Upload your Certificate of Incorporation.'};
 const rawName=String(upload.name||'').replace(/\\/g,'/').split('/').pop().trim();
 const name=rawName.replace(/[^A-Za-z0-9._() -]/g,'_').slice(0,120);
 const ext=path.extname(name).toLowerCase();
 const extensions={'.pdf':'application/pdf','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png'};
 const encoded=upload.base64;
 const maxEncoded=Math.ceil(1048576/3)*4+4;
 if(!name||!extensions[ext]||!encoded||encoded.length>maxEncoded||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))return {error:'Use a PDF, JPG, JPEG, or PNG file no larger than 1MB.'};
 const data=Buffer.from(encoded,'base64');
 if(!data.length||data.length>1048576||data.toString('base64')!==encoded)return {error:'Use a PDF, JPG, JPEG, or PNG file no larger than 1MB.'};
 let mime=null;
 if(data.length>=5&&data.subarray(0,5).toString('ascii')==='%PDF-')mime='application/pdf';
 else if(data.length>=3&&data[0]===0xff&&data[1]===0xd8&&data[2]===0xff)mime='image/jpeg';
 else if(data.length>=8&&data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))mime='image/png';
 if(!mime||extensions[ext]!==mime)return {error:'The file contents do not match a supported PDF, JPG, JPEG, or PNG file.'};
 return {name,mime,size:data.length,data};
}
// Business website must be https on a real domain the business controls: no IPs, localhost, or shared project/platform hosts.
const SHARED_HOST_SUFFIXES=['railway.app','vercel.app','netlify.app','github.io','gitlab.io','herokuapp.com','onrender.com','pages.dev','workers.dev','web.app','firebaseapp.com','glitch.me','replit.app','replit.dev','repl.co','surge.sh','fly.dev','ngrok.io','ngrok.app','ngrok-free.app','trycloudflare.com','loca.lt','azurewebsites.net','amplifyapp.com','vercel.dev','now.sh','blogspot.com','wixsite.com','weebly.com','webflow.io','framer.app','framer.website','bubbleapps.io','carrd.co','wordpress.com','000webhostapp.com','herokuapp.com','up.railway.app'];
function isVerifiedDomainUrl(u){
 if(u.protocol!=='https:'||u.username||u.password||u.port)return false;
 const h=u.hostname.toLowerCase().replace(/\.$/,'');
 if(!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)||/^\d+(\.\d+)+$/.test(h)||!/[a-z]{2,}$/.test(h.split('.').pop()))return false;
 return !SHARED_HOST_SUFFIXES.some(x=>h===x||h.endsWith('.'+x));
}
app.post('/api/business/verification', biz, requirePersonalKyc, requireSubscription, verificationSubmitLimiter, asyncRoute(async(req,res)=>{
 const businessName=String(req.body.businessName||'').trim();
 const country=String(req.body.countryOfIncorporation||'').trim().toUpperCase();
 const websiteUrl=String(req.body.websiteUrl||'').trim();
 const founderFullName=String(req.body.founderFullName||'').trim();
 const founderEmail=String(req.body.founderEmail||'').trim().toLowerCase();
 let website=null;try{website=new URL(websiteUrl);}catch(_){}
 if(!website||!isVerifiedDomainUrl(website))return res.status(400).json({error:'Enter your own verified domain starting with https:// (for example https://yourcompany.com). Project or platform URLs such as railway.app, vercel.app or github.io are not accepted.'});
 if(!businessName||businessName.length>160||!SUPPORTED_PHONE_COUNTRIES.has(country)||!website||!isVerifiedDomainUrl(website)||website.username||website.password||websiteUrl.length>254||!founderFullName||founderFullName.length>160||!/^\S+@\S+\.\S+$/.test(founderEmail)||founderEmail.length>254)return res.status(400).json({error:'Check the required business verification fields.'});
 const certificate=parseBusinessCertificate(req.body.certificate);
 if(certificate.error)return res.status(400).json({error:certificate.error});
 const verification=await tenantDb(req,async c=>{
  await S.requireActive(c,req.auth.businessId);
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('business-verification:'||$1,0))",[req.auth.businessId]);
  const existing=await c.query('SELECT status FROM business_verifications WHERE business_id=$1 FOR UPDATE',[req.auth.businessId]);
  if(existing.rows[0]?.status==='approved')return null;
  const values=[req.auth.businessId,businessName,country,websiteUrl,founderFullName,founderEmail,certificate.name,certificate.mime,certificate.size,certificate.data];
  // Avoid ON CONFLICT ... EXCLUDED.certificate_data: it would require granting tenants
  // SELECT on the private certificate bytes. Only the admin role can read that column.
  const q=existing.rowCount
   ?await c.query("UPDATE business_verifications SET business_name=$2,country_of_incorporation=$3,website_url=$4,founder_full_name=$5,founder_email=$6,certificate_name=$7,certificate_mime=$8,certificate_size=$9,certificate_data=$10,status='pending',submitted_at=NOW(),reviewed_at=NULL WHERE business_id=$1 RETURNING status,submitted_at,certificate_name,certificate_size",values)
   :await c.query("INSERT INTO business_verifications(business_id,business_name,country_of_incorporation,website_url,founder_full_name,founder_email,certificate_name,certificate_mime,certificate_size,certificate_data,status,submitted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',NOW()) RETURNING status,submitted_at,certificate_name,certificate_size",values);
  if(q.rowCount)Telegram.notify('🏢 Business verification submitted',{Business:businessName||req.auth.businessId,Country:country,Email:req.auth.email});
  if(q.rowCount)await auditEvent(c,req.auth,'business.verification_submitted',{countryOfIncorporation:country,certificateSize:certificate.size},req.ip);
  return q.rows[0]||null;
 });
 if(!verification)return res.status(409).json({error:'This business is already verified.'});
 res.status(201).json({verification});
}));
const admin = express.Router();
admin.use(requireAuth, requireAdmin);
admin.get('/deposit-requests',asyncRoute(async(_req,res)=>res.json({requests:await ManualDeposits.listAdmin()})));
admin.post('/deposit-requests/:id/review',asyncRoute(async(req,res)=>{
 const request=await ManualDeposits.review(req.auth.sub,req.params.id,req.body);res.json({request});
}));
admin.get('/dashboard', asyncRoute(async (req,res) => {
 const r = await adminDb(req, async c => { const [biz,kyc,cards,tx,usage,keys] = await Promise.all([c.query(`SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE status='active')::int AS active,COUNT(*) FILTER (WHERE status='pending')::int AS pending,COUNT(*) FILTER (WHERE status='suspended')::int AS suspended FROM businesses`),c.query(`SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE status NOT ILIKE '%approved%' AND status NOT ILIKE '%reject%')::int AS pending FROM kyc_submissions`),c.query('SELECT COUNT(*)::int AS total FROM cards'),c.query('SELECT COUNT(*)::int AS total FROM transactions'),c.query("SELECT COUNT(*)::int AS total FROM api_usage WHERE created_at > NOW()-INTERVAL '30 days'"),c.query('SELECT COUNT(*)::int AS total FROM api_keys WHERE revoked_at IS NULL')]); return { biz, kyc, cards, tx, usage, keys }; });
 res.json({ role:'admin', provider:{ configured:Boolean(PROVIDER_KEY), mode:PROVIDER_MODE }, stats:{ businesses:r.biz.rows[0], kyc:r.kyc.rows[0], cards:r.cards.rows[0].total, transactions:r.tx.rows[0].total, requests30d:r.usage.rows[0].total, activeKeys:r.keys.rows[0].total } });
}));
admin.get('/businesses/:id/verification-document', asyncRoute(async(req,res)=>{
 if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Verification document not found.'});
 const file=await adminDb(req,async c=>{const q=await c.query('SELECT certificate_data,certificate_mime,certificate_name FROM business_verifications WHERE business_id=$1',[req.params.id]);if(q.rowCount)await auditEvent(c,{sub:req.auth.sub,businessId:req.params.id},'business.verification_document_downloaded',{certificateName:q.rows[0].certificate_name},req.ip);return q.rows[0];});
 if(!file)return res.status(404).json({error:'Verification document not found.'});
 res.set('Cache-Control','no-store');res.set('X-Content-Type-Options','nosniff');res.type(file.certificate_mime);res.attachment(file.certificate_name);res.send(file.certificate_data);
}));
admin.patch('/businesses/:id/verification', asyncRoute(async(req,res)=>{
 const status=req.body.status;
 if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Business verification not found.'});
 if(!['approved','rejected'].includes(status))return res.status(400).json({error:'status must be approved or rejected.'});
 const q=await adminDb(req,async c=>{const r=await c.query('UPDATE business_verifications SET status=$1,reviewed_at=NOW() WHERE business_id=$2 RETURNING business_id,status,reviewed_at',[status,req.params.id]);if(r.rowCount){if(status==='approved')await c.query("UPDATE businesses SET status='active' WHERE id=$1 AND status='pending'",[req.params.id]);await auditEvent(c,{sub:req.auth.sub,businessId:req.params.id},'business.verification_reviewed',{status},req.ip);}return r;});
 if(!q.rowCount)return res.status(404).json({error:'Business verification not found.'});
 if(status==='approved')await pool.query('UPDATE businesses SET name=v.business_name FROM business_verifications v WHERE v.business_id=businesses.id AND businesses.id=$1',[req.params.id]);
 res.json({verification:q.rows[0]});
}));
admin.get('/businesses', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query(`SELECT b.id,COALESCE(v.business_name,b.name) AS name,b.email,b.status,b.card_data_reveal,b.created_at,b.country,b.mobile_number,b.residential_address,b.city,b.state_region,b.postal_code,(SELECT u.kyc_status FROM end_users u WHERE u.business_id=b.id AND LOWER(u.email)=LOWER(b.email) LIMIT 1) AS owner_kyc_status,s.plan,s.status AS subscription_status,v.status AS verification_status,v.business_name AS verified_business_name,v.country_of_incorporation,v.website_url,v.founder_full_name,v.founder_email,v.certificate_name,v.certificate_size,v.submitted_at AS verification_submitted_at,(SELECT COUNT(*)::int FROM api_keys k WHERE k.business_id=b.id AND k.revoked_at IS NULL) AS api_keys FROM businesses b LEFT JOIN subscriptions s ON s.business_id=b.id LEFT JOIN business_verifications v ON v.business_id=b.id ORDER BY b.created_at DESC`));res.json({businesses:q.rows});}));
admin.patch('/businesses/:id', asyncRoute(async(req,res)=>{const status=req.body.status;if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Business not found.'});if(!['pending','active','suspended'].includes(status))return res.status(400).json({error:'Invalid business status.'});const q=await adminDb(req,async c=>{const r=await c.query('UPDATE businesses SET status=$1 WHERE id=$2 RETURNING id,name,email,status',[status,req.params.id]);if(r.rowCount)await auditEvent(c,{sub:req.auth.sub,businessId:req.params.id},'business.status_changed',{businessId:req.params.id,status},req.ip);return r;});if(!q.rowCount)return res.status(404).json({error:'Business not found.'});res.json({business:q.rows[0]});}));
admin.get('/kyc', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query(`SELECT k.id,k.business_id,COALESCE(b.name,'No business yet') AS business_name,k.customer_email,k.customer_name,k.country,k.status,k.admin_decision,k.review_note,k.provider_customer_id,k.created_at,k.reviewed_at,(LOWER(k.customer_email)=LOWER(b.email)) AS is_owner,(k.id_document IS NOT NULL) AS has_document FROM kyc_submissions k JOIN businesses b ON b.id=k.business_id ORDER BY k.created_at DESC LIMIT 300`));res.json({submissions:q.rows});}));
admin.get('/users', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query(`SELECT u.id,u.business_id,(SELECT COALESCE(SUM(l.amount),0)::text FROM ledger_entries l WHERE l.business_id=u.business_id) AS balance,u.first_name,u.last_name,u.username,u.name,u.email,u.date_of_birth::text AS date_of_birth,u.created_at,b.country,b.mobile_number,b.residential_address,b.city,b.state_region,b.postal_code,b.status AS account_status,v.status AS business_application_status,k.id AS submission_id,k.status AS kyc_status,k.admin_decision,k.reviewed_at,(k.id_document IS NOT NULL) AS has_document FROM users u JOIN businesses b ON b.id=u.business_id LEFT JOIN business_verifications v ON v.business_id=b.id LEFT JOIN LATERAL (SELECT id,status,admin_decision,reviewed_at,id_document FROM kyc_submissions k WHERE k.business_id=u.business_id AND LOWER(k.customer_email)=LOWER(u.email) ORDER BY created_at DESC LIMIT 1) k ON TRUE WHERE u.role='business' ORDER BY u.created_at DESC LIMIT 500`));res.json({users:q.rows});}));
admin.get('/kyc/:id/document', asyncRoute(async(req,res)=>{
 if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Document not found.'});
 const row=await adminDb(req,async c=>{const q=await c.query('SELECT id,business_id,customer_email,id_document,id_document_mime FROM kyc_submissions WHERE id=$1',[req.params.id]);if(q.rows[0]&&q.rows[0].id_document)await auditEvent(c,{sub:req.auth.sub,businessId:q.rows[0].business_id},'kyc.document_viewed',{submissionId:req.params.id},req.ip);return q.rows[0];});
 if(!row||!row.id_document)return res.status(404).json({error:'No identity document is stored for this record.'});
 let data;try{data=decryptDoc(row.id_document);}catch{return res.status(500).json({error:'The stored document could not be decrypted. Check KYC_DOCUMENT_KEY.'});}
 res.set('Cache-Control','no-store');res.set('X-Content-Type-Options','nosniff');res.set('Content-Security-Policy',"default-src 'none'");res.type(row.id_document_mime||'application/octet-stream');res.set('Content-Disposition','inline');res.send(data);
}));
admin.post('/kyc/:id/refresh', asyncRoute(async(req,res)=>{
 if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'KYC submission not found.'});
 const providerSync=await F.pullProviderKycRecord(req.params.id);
 res.json({providerSync});
}));
admin.post('/kyc/:id/customer-id', asyncRoute(async(req,res)=>{
 if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'KYC submission not found.'});
 const cid=String(req.body.customerId||'').trim();
 if(!/^[A-Za-z0-9_-]{6,80}$/.test(cid))return res.status(400).json({error:'Enter the customer id exactly as ZiiroPay shows it (letters, digits, - and _).'});
 const sub=(await pool.query('SELECT id,business_id,end_user_id,status FROM kyc_submissions WHERE id=$1',[req.params.id])).rows[0];
 if(!sub)return res.status(404).json({error:'KYC submission not found.'});
 if(sub.status!=='approved')return res.status(409).json({error:'Approve this KYC record first, then set the ZiiroPay customer id.'});
 const taken=await pool.query('SELECT 1 FROM end_users WHERE provider_customer_id=$1 AND id IS DISTINCT FROM $2',[cid,sub.end_user_id]);
 if(taken.rowCount)return res.status(409).json({error:'This customer id is already linked to another person.'});
 await pool.query('UPDATE kyc_submissions SET provider_customer_id=$1,updated_at=NOW() WHERE id=$2',[cid,sub.id]);
 if(sub.end_user_id)await pool.query('UPDATE end_users SET provider_customer_id=$1 WHERE id=$2',[cid,sub.end_user_id]);
 await auditEvent(pool,{sub:req.auth.sub,businessId:sub.business_id},'kyc.customer_id_set',{submissionId:sub.id},req.ip);
 res.json({ok:true,customerId:cid});
}));
admin.patch('/kyc/:id', asyncRoute(async(req,res)=>{const decision=req.body.decision;const note=String(req.body.note||'').trim().slice(0,500)||null;if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'KYC submission not found.'});if(!['approved','rejected'].includes(decision))return res.status(400).json({error:'decision must be approved or rejected.'});const q=await adminDb(req,async c=>{const r=await c.query('UPDATE kyc_submissions SET status=$1,admin_decision=$1,reviewed_by=$2,reviewed_at=NOW(),review_note=$3,updated_at=NOW() WHERE id=$4 RETURNING id,business_id,status',[decision,req.auth.sub,note,req.params.id]);if(r.rowCount)await c.query('UPDATE end_users SET kyc_status=$1,kyc_updated_at=NOW() WHERE id=(SELECT end_user_id FROM kyc_submissions WHERE id=$2)',[decision,req.params.id]);if(r.rowCount)await auditEvent(c,{sub:req.auth.sub,businessId:r.rows[0].business_id},'kyc.reviewed',{submissionId:req.params.id,decision},req.ip);return r;});if(!q.rowCount)return res.status(404).json({error:'KYC submission not found.'});const providerSync=decision==='approved'?await F.pullProviderKycRecord(req.params.id):null;res.json({submission:q.rows[0],providerSync});}));
admin.get('/api-keys', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query(`SELECT k.id,k.business_id,COALESCE(b.name,'No business yet') AS business_name,k.label,k.key_prefix,k.environment,k.last_used_at,k.created_at,k.revoked_at FROM api_keys k JOIN businesses b ON b.id=k.business_id ORDER BY k.created_at DESC LIMIT 300`));res.json({keys:q.rows});}));
admin.delete('/api-keys/:id', asyncRoute(async(req,res)=>{if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Active API key not found.'});const q=await adminDb(req,async c=>{const r=await c.query('UPDATE api_keys SET revoked_at=NOW() WHERE id=$1 AND revoked_at IS NULL RETURNING id,business_id',[req.params.id]);if(r.rowCount)await auditEvent(c,{sub:req.auth.sub,businessId:r.rows[0].business_id},'api_key.revoked_by_admin',{keyId:req.params.id},req.ip);return r;});if(!q.rowCount)return res.status(404).json({error:'Active API key not found.'});res.json({ok:true});}));
admin.get('/transactions', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query(`SELECT t.id,t.business_id,COALESCE(b.name,'No business yet') AS business_name,t.provider_reference,t.type,t.amount,t.currency,t.status,t.created_at FROM transactions t JOIN businesses b ON b.id=t.business_id ORDER BY t.created_at DESC LIMIT 300`));res.json({transactions:q.rows});}));
admin.get('/subscriptions', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query(`SELECT b.id AS business_id,COALESCE(b.name,'No business yet') AS business_name,b.status AS business_status,COALESCE(s.plan,'starter') AS plan,CASE WHEN s.status='active' AND (s.selected_at IS NULL OR s.period_end<=NOW()) THEN 'paused' ELSE COALESCE(s.status,'paused') END AS status,s.period_end,s.auto_renew,s.updated_at FROM businesses b LEFT JOIN subscriptions s ON s.business_id=b.id ORDER BY b.created_at DESC`));res.json({subscriptions:q.rows,plans:PLANS,statuses:SUBSCRIPTION_STATUSES});}));
admin.get('/plan-prices', asyncRoute(async(req,res)=>{await S.loadPrices();res.json({plans:S.PLANS.map(p=>({id:p.id,name:p.name,priceCents:p.priceCents}))});}));
admin.put('/plan-prices/:plan', asyncRoute(async(req,res)=>{
 const cents=Math.round(Number(req.body.price)*100);
 if(req.body.price===undefined||req.body.price===''||!Number.isFinite(cents))return res.status(400).json({error:'Enter a valid price in USD.'});
 const before=S.planById(req.params.plan);const old=before&&before.priceCents;
 const p=await S.setPrice(req.params.plan,cents);
 await auditEvent(pool,{sub:req.auth.sub},'plan_price.updated',{plan:p.id,from:old,to:p.priceCents},req.ip).catch(()=>{});
 res.json({plan:{id:p.id,name:p.name,priceCents:p.priceCents}});
}));
admin.patch('/subscriptions/:businessId', asyncRoute(async(req,res)=>{
 const {plan,status}=req.body;
 if(!UUID_RE.test(req.params.businessId))return res.status(404).json({error:'Business not found.'});
 if(plan!==undefined&&!PLANS.includes(plan))return res.status(400).json({error:'Invalid plan.'});
 if(status!==undefined&&!SUBSCRIPTION_STATUSES.includes(status))return res.status(400).json({error:'Invalid subscription status.'});
 if(plan===undefined&&status===undefined)return res.status(400).json({error:'plan or status is required.'});
 const row=await adminDb(req,async c=>{
  const business=await c.query('SELECT id FROM businesses WHERE id=$1',[req.params.businessId]);if(!business.rowCount)return null;
  // Same lock order as checkout/renewals. Admin grants are complimentary, never auto-charged.
  await c.query('SELECT 1 FROM wallets WHERE business_id=$1 FOR UPDATE',[req.params.businessId]);
  await c.query("INSERT INTO subscriptions(business_id) VALUES($1) ON CONFLICT DO NOTHING",[req.params.businessId]);
  const current=(await c.query('SELECT * FROM subscriptions WHERE business_id=$1 FOR UPDATE',[req.params.businessId])).rows[0];
  const granting=status==='active',now=new Date();
  const q=await c.query('UPDATE subscriptions SET plan=$2,status=$3,auto_renew=FALSE,selected_at=$4,period_start=$5,period_end=$6,updated_at=NOW() WHERE business_id=$1 RETURNING *',[req.params.businessId,plan??current.plan,status??current.status,granting?(current.selected_at||now):current.selected_at,granting?now:current.period_start,granting?S.addMonth(now):current.period_end]);
  await auditEvent(c,{sub:req.auth.sub,businessId:req.params.businessId},'subscription.updated',{plan,status,complimentary:granting},req.ip);return q.rows[0];
 });
 if(!row)return res.status(404).json({error:'Business not found.'});
 res.json({subscription:S.view(row)});
}));
admin.get('/tickets', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query(`SELECT t.ticket_id,t.subject,t.message,t.status,t.created_at,COALESCE(b.name,'No business yet') AS business_name,b.email AS business_email,COALESCE((SELECT json_agg(json_build_object('author',r.author,'message',r.message,'created_at',r.created_at) ORDER BY r.created_at) FROM ticket_replies r WHERE r.ticket_uuid=t.id),'[]'::json) AS replies FROM support_tickets t JOIN businesses b ON b.id=t.business_id ORDER BY (t.status='closed'),t.created_at DESC LIMIT 200`));res.json({tickets:q.rows});}));
admin.post('/tickets/:ticketId/reply', asyncRoute(async(req,res)=>{
 const message=String(req.body.message||'').trim();
 if(!message||message.length>800)return res.status(400).json({error:'Enter a reply (max 800 characters).'});
 const ok=await adminDb(req,async c=>{
  const q=await c.query('SELECT id,business_id FROM support_tickets WHERE ticket_id=$1',[String(req.params.ticketId)]);
  if(!q.rowCount)return false;
  await c.query("INSERT INTO ticket_replies(ticket_uuid,business_id,author,message) VALUES($1,$2,'admin',$3)",[q.rows[0].id,q.rows[0].business_id,message]);
  await c.query("UPDATE support_tickets SET status='answered' WHERE id=$1 AND status<>'closed'",[q.rows[0].id]);
  await auditEvent(c,{sub:req.auth.sub,businessId:q.rows[0].business_id},'ticket.replied',{ticket:req.params.ticketId},req.ip);
  return true;
 });
 if(!ok)return res.status(404).json({error:'Ticket not found.'});
 res.status(201).json({ok:true});
}));
admin.patch('/tickets/:ticketId', asyncRoute(async(req,res)=>{
 const status=req.body.status;if(!['open','closed'].includes(status))return res.status(400).json({error:'status must be open or closed.'});
 const q=await adminDb(req,c=>c.query('UPDATE support_tickets SET status=$1 WHERE ticket_id=$2 RETURNING ticket_id,status',[status,String(req.params.ticketId)]));
 if(!q.rowCount)return res.status(404).json({error:'Ticket not found.'});
 res.json({ticket:q.rows[0]});
}));
admin.get('/audit', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query('SELECT id,business_id,actor_user_id,action,details,ip,created_at FROM audit_logs ORDER BY created_at DESC LIMIT 150'));res.json({logs:q.rows});}));
// ---- finance admin (admin role only) ----
admin.get('/finance', asyncRoute(async (req,res) => {
 const r = await adminDb(req, async c => ({
  total: (await c.query('SELECT COALESCE(SUM(amount),0)::text AS t FROM ledger_entries')).rows[0].t,
  perBusiness: (await c.query(`SELECT b.id AS business_id,COALESCE(b.name,'No business yet') AS business_name,b.email AS user_email,COALESCE(SUM(l.amount),0)::text AS balance FROM businesses b LEFT JOIN ledger_entries l ON l.business_id=b.id GROUP BY b.id,b.name,b.email ORDER BY b.email LIMIT 200`)).rows,
  unknownOps: (await c.query("SELECT COUNT(*)::int AS n FROM card_operations WHERE status IN ('unknown','pending')")).rows[0].n,
 }));
 let providerBalance = null; try { providerBalance = (await P.mainBalance())?.balance ?? null; } catch { providerBalance = null; }
 res.json({ providerBalance, ledgerTotal: r.total, businesses: r.perBusiness, unresolvedOperations: r.unknownOps, productionEnabled: (process.env.ZIIROPAY_MODE||'sandbox')!=='production'||process.env.PROVIDER_PRODUCTION_ENABLED==='true' });
}));
admin.post('/finance/adjust-balance', asyncRoute(async (req,res) => {
 const businessId=String(req.body.businessId||'');
 if(!UUID_RE.test(businessId))return res.status(400).json({error:'Choose a user.'});
 const raw=String(req.body.amount??'').trim();
 if(!/^-?\d{1,9}(\.\d{1,2})?$/.test(raw)||Number(raw)===0)return res.status(400).json({error:'Enter a non-zero amount with at most 2 decimals. Use a minus sign to remove funds.'});
 const note=String(req.body.note||'').trim();
 if(note.length<10||note.length>300)return res.status(400).json({error:'Enter a reason of 10 to 300 characters. It is kept in the audit log.'});
 const amount=Number(raw).toFixed(2);
 const out=await adminDb(req,async c=>{
  const b=await c.query('SELECT 1 FROM businesses WHERE id=$1',[businessId]);if(!b.rowCount)return {status:404,body:{error:'User not found.'}};
  await c.query('SELECT 1 FROM wallets WHERE business_id=$1 FOR UPDATE',[businessId]);
  const before=Number((await c.query('SELECT COALESCE(SUM(amount),0)::text AS b FROM ledger_entries WHERE business_id=$1',[businessId])).rows[0].b);
  const after=Math.round((before+Number(amount))*100)/100;
  if(after<0)return {status:409,body:{error:`This would make the balance negative (current balance ${before.toFixed(2)}).`}};
  await c.query("INSERT INTO ledger_entries(business_id,entry_type,amount,ref_type,ref_id) VALUES($1,'admin_adjustment',$2,'admin',$3)",[businessId,amount,crypto.randomUUID()]);
  const em=(await c.query('SELECT email FROM businesses WHERE id=$1',[businessId])).rows[0];
  return {status:200,body:{ok:true,before:before.toFixed(2),after:after.toFixed(2)},email:em&&em.email};
 });
 if(out.status===200){
  await auditEvent(pool,{sub:req.auth.sub,businessId},'wallet.admin_adjustment',{amount,note,before:out.body.before,after:out.body.after},req.ip);
  out.body.notified=out.email?await Mail.sendBalanceUpdate({email:out.email,amount,before:out.body.before,after:out.body.after,reason:note,ref:crypto.randomUUID()}):false;
 }
 res.status(out.status).json(out.body);
}));
admin.get('/deposits', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query('SELECT d.id,d.business_id,COALESCE(b.name,$$No business yet$$) AS business_name,d.provider_trx,d.token,d.gross_amount,d.fee,d.credited_amount,d.created_at,ta.address,ta.idx FROM deposits d JOIN businesses b ON b.id=d.business_id LEFT JOIN tron_deposit_addresses ta ON ta.business_id=d.business_id ORDER BY d.created_at DESC LIMIT 200'));const tot=await adminDb(req,c=>c.query('SELECT ROUND(COALESCE(SUM(fee),0),2)::text AS fees,ROUND(COALESCE(SUM(gross_amount),0),2)::text AS gross,COUNT(*)::int AS n FROM deposits'));const ad=await adminDb(req,c=>c.query('SELECT ta.idx,ta.address,b.name,b.email,ta.created_at FROM tron_deposit_addresses ta JOIN businesses b ON b.id=ta.business_id ORDER BY ta.idx'));res.json({deposits:q.rows,addresses:ad.rows,totals:tot.rows[0],fee_address:process.env.TRON_FEE_ADDRESS||null});}));
admin.get('/card-operations', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query('SELECT o.id,o.business_id,COALESCE(b.name,$$No business yet$$) AS business_name,o.op_type,o.status,o.amount,o.card_id,o.error,o.created_at,o.updated_at FROM card_operations o JOIN businesses b ON b.id=o.business_id ORDER BY o.created_at DESC LIMIT 200'));res.json({operations:q.rows});}));
admin.patch('/card-operations/:id', asyncRoute(async(req,res)=>{
 if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Operation not found.'});
 const status=req.body.status;if(!['succeeded','failed'].includes(status))return res.status(400).json({error:'status must be succeeded or failed.'});
 const q=await adminDb(req,c=>c.query('SELECT * FROM card_operations WHERE id=$1',[req.params.id]));const op=q.rows[0];
 if(!op)return res.status(404).json({error:'Operation not found.'});
 if(!['unknown','pending'].includes(op.status))return res.status(409).json({error:'Only unknown or pending operations can be resolved.'});
 let hook;
 if(op.op_type==='create'&&status==='succeeded'){
  const pid=String(req.body.provider_card_id||'').trim();if(!pid||pid.length>120)return res.status(400).json({error:'provider_card_id is required to resolve a card creation as succeeded.'});
  const eu=(await pool.query('SELECT * FROM end_users WHERE id=$1',[op.end_user_id])).rows[0];if(!eu)return res.status(409).json({error:'The customer for this operation no longer exists.'});
  hook=async c=>({cardId:await F.insertCard(c,{businessId:op.business_id,endUser:eu,providerCardId:pid,name:`${eu.first_name} ${eu.last_name}`})});
 }
 const done=await F.completeOperation(op.business_id,op.id,{status,error:'Resolved by an administrator.'},hook);
 await auditEvent(pool,{sub:req.auth.sub,businessId:op.business_id},'card_operation.resolved',{operation:op.id,status},req.ip);
 res.json({operation:F.opView(done)});
}));
admin.get('/webhook-events', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query('SELECT id,event,business_id,outcome,error,received_at FROM webhook_events ORDER BY id DESC LIMIT 200'));res.json({events:q.rows});}));
admin.get('/customers', asyncRoute(async(req,res)=>{const q=await adminDb(req,c=>c.query('SELECT e.public_id AS id,e.business_id,COALESCE(b.name,$$No business yet$$) AS business_name,e.email,e.first_name,e.last_name,e.kyc_status,e.created_at FROM end_users e JOIN businesses b ON b.id=e.business_id ORDER BY e.created_at DESC LIMIT 200'));res.json({customers:q.rows});}));
admin.post('/reconcile', asyncRoute(async(req,res)=>{const out=await F.reconcileAll();await auditEvent(pool,{sub:req.auth.sub},'finance.reconcile',out,req.ip);res.json(out);}));
admin.patch('/businesses/:id/card-data-reveal', asyncRoute(async(req,res)=>{if(!UUID_RE.test(req.params.id))return res.status(404).json({error:'Business not found.'});if(typeof req.body.enabled!=='boolean')return res.status(400).json({error:'enabled must be true or false.'});const q=await adminDb(req,async c=>{const r=await c.query('UPDATE businesses SET card_data_reveal=$1 WHERE id=$2 RETURNING id,card_data_reveal',[req.body.enabled,req.params.id]);if(r.rowCount)await auditEvent(c,{sub:req.auth.sub,businessId:req.params.id},'business.card_data_reveal',{enabled:req.body.enabled},req.ip);return r;});if(!q.rowCount)return res.status(404).json({error:'Business not found.'});res.json({business:q.rows[0]});}));
app.use('/api/admin', admin);

// ---------- partner API: authenticated by API key, every query runs in that business's tenant context ----------
async function recordUsage(req,status,duration){ if(req.partner) scoped({businessId:req.partner.businessId},c=>c.query('INSERT INTO api_usage(business_id,api_key_id,method,path,status_code,duration_ms) VALUES($1,$2,$3,$4,$5,$6)',[req.partner.businessId,req.partner.apiKeyId,req.method,String(req.originalUrl).split('?')[0].slice(0,200),status,duration])).catch(()=>{}); }
app.use('/v1', requireApiKey, (req,res,next)=>{const start=Date.now();const original=res.json.bind(res);res.json=(body)=>{recordUsage(req,res.statusCode,Date.now()-start);return original(body);};next();}, partnerRouter({ auditEvent, providerMode: providerModeFn }));

// Provider webhooks: authenticated by shared secret (path token or header); own rate limit, not the generic /api one.
const webhookLimiter = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: true, legacyHeaders: false });
app.post('/api/webhooks/ziiropay/:token', webhookLimiter, webhookHandler());
app.post('/api/webhooks/ziiropay', webhookLimiter, webhookHandler());

app.all(['/api/*', '/v1/*'], (_req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((req, res) => res.status(404).type('text').send('Not found'));
app.use((err,req,res,_next)=>{console.error('Request failed:',err.message);if(res.headersSent)return;const extra={};if(err.status)for(const k of ['missing','balance','supported','operation_id'])if(err[k]!==undefined)extra[k]=err[k];res.status(err.status||500).json({error:err.status?err.message:'Internal server error.',...extra});});

if (require.main === module) initDb().then(()=>{F.startReconciler();require('./lib/tron-auto').start();S.startRenewals();OutboundWebhooks.start();return app.listen(PORT,()=>console.log(`Zytrelix API Hub listening on ${PORT}; provider mode=${PROVIDER_MODE}`))}).catch(err=>{console.error('Startup failed:',err);process.exit(1);});
module.exports = { app, initDb, pool };
