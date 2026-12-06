const crypto = require('node:crypto');
const Mail = require('./email');
const enabled = () => process.env.AUTH_EMAIL_OTP_ENABLED !== 'false';
const TTL_SECONDS = 600, RESEND_SECONDS = 60, MAX_ATTEMPTS = 5, MAX_SENDS = 3;
const ID_RE = /^[A-Za-z0-9_-]{43}$/;
const schema = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS auth_email_otps (
 id TEXT PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 email TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('register','login')),
 code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 sends INTEGER NOT NULL DEFAULT 1, last_attempt_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL,
 consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS auth_email_otps_user_created ON auth_email_otps(user_id,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS auth_email_otps_one_pending ON auth_email_otps(user_id) WHERE consumed_at IS NULL;
ALTER TABLE auth_email_otps ENABLE ROW LEVEL SECURITY;
`;
const error = (status, message) => Object.assign(new Error(message), { status });
const invalid = () => error(400, 'Invalid or expired verification code. Request a new code or sign in again.');
function digest(id, userId, purpose, code) {
 if (!process.env.JWT_SECRET) throw error(503, 'Authentication is not configured.');
 return crypto.createHmac('sha256', process.env.JWT_SECRET).update(JSON.stringify([id,userId,purpose,code])).digest('hex');
}
const newCode = () => crypto.randomInt(0,1000000).toString().padStart(6,'0');
function response(row) {
 const [local, domain] = row.email.split('@');
 return { otpRequired: true, challengeId: row.id, maskedEmail: local.slice(0,1)+'***@'+domain,
  expiresAt: new Date(row.expires_at).toISOString(),
  retryAfter: Math.max(0, Math.ceil((new Date(row.last_sent_at).getTime()+RESEND_SECONDS*1000-Date.now())/1000)) };
}
function createService(pool) {
 async function transaction(fn) {
  const c=await pool.connect();
  try { await c.query('BEGIN'); const result=await fn(c); await c.query('COMMIT'); return result; }
  catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}
  finally{c.release();}
 }
 async function lockUser(c,id) {
  const q=await c.query('SELECT u.id,u.name,u.email,u.role,u.business_id,u.session_version,b.status AS business_status FROM users u LEFT JOIN businesses b ON b.id=u.business_id WHERE u.id=$1 FOR UPDATE OF u',[id]);
  const user=q.rows[0];
  if(!user)throw invalid();
  if(user.business_status==='suspended')throw error(403,'This business account is suspended. Contact support.');
  return user;
 }
 async function limits(c,userId) {
  const q=await c.query("SELECT COALESCE(SUM(CASE WHEN last_attempt_at>NOW()-INTERVAL '15 minutes' THEN attempts ELSE 0 END),0)::int AS attempts,COALESCE(SUM(sends),0)::int AS sends FROM auth_email_otps WHERE user_id=$1 AND (created_at>NOW()-INTERVAL '15 minutes' OR last_sent_at>NOW()-INTERVAL '15 minutes' OR last_attempt_at>NOW()-INTERVAL '15 minutes')",[userId]);
  if(q.rows[0].attempts>=MAX_ATTEMPTS)throw error(429,'Too many verification attempts. Wait 15 minutes before signing in again.');
  return q.rows[0];
 }
 async function issue(userId,purpose,expectedVersion) {
  Mail.assertConfigured();
  return transaction(async c=>{
   const user=await lockUser(c,userId);
   if(expectedVersion!==undefined&&user.session_version!==expectedVersion)throw error(401,'Your account changed. Sign in again.');
   const recent=await limits(c,userId);
   const pending=(await c.query('SELECT * FROM auth_email_otps WHERE user_id=$1 AND consumed_at IS NULL FOR UPDATE',[userId])).rows[0];
   if(pending&&pending.email===user.email&&new Date(pending.expires_at)>new Date()&&pending.attempts<MAX_ATTEMPTS)return response(pending);
   if(recent.sends>=5)throw error(429,'Too many verification emails. Wait 15 minutes before trying again.');
   await c.query("DELETE FROM auth_email_otps WHERE user_id=$1 AND created_at<NOW()-INTERVAL '1 day'",[userId]);
   await c.query('UPDATE auth_email_otps SET consumed_at=NOW() WHERE user_id=$1 AND consumed_at IS NULL',[userId]);
   const id=crypto.randomBytes(32).toString('base64url'),code=newCode();
   const row=(await c.query("INSERT INTO auth_email_otps(id,user_id,email,purpose,code_hash,expires_at) VALUES($1,$2,$3,$4,$5,NOW()+INTERVAL '10 minutes') RETURNING *",[id,userId,user.email,purpose,digest(id,userId,purpose,code)])).rows[0];
   await Mail.sendOtp({email:user.email,code,purpose,challengeId:id,sendNumber:1});
   return response(row);
  });
 }
 async function find(c,id) {
  if(typeof id!=='string'||!ID_RE.test(id))throw invalid();
  const ref=(await c.query('SELECT user_id FROM auth_email_otps WHERE id=$1',[id])).rows[0];
  if(!ref)throw invalid();
  const user=await lockUser(c,ref.user_id);
  const row=(await c.query('SELECT * FROM auth_email_otps WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!row||row.consumed_at||row.email!==user.email)throw invalid();
  return {user,row};
 }
 async function verify(id,code) {
  if(typeof code!=='string'||!/^\d{6}$/.test(code))throw invalid();
  const result=await transaction(async c=>{
   const {user,row}=await find(c,id);
   await limits(c,user.id);
   if(new Date(row.expires_at)<=new Date()||row.attempts>=MAX_ATTEMPTS)throw invalid();
   const expected=Buffer.from(row.code_hash,'hex'),actual=Buffer.from(digest(row.id,user.id,row.purpose,code),'hex');
   if(expected.length!==actual.length||!crypto.timingSafeEqual(expected,actual)){
    await c.query('UPDATE auth_email_otps SET attempts=attempts+1,last_attempt_at=NOW() WHERE id=$1',[id]);
    return {error:invalid()};
   }
   await c.query('UPDATE auth_email_otps SET consumed_at=NOW() WHERE id=$1',[id]);
   await c.query('UPDATE users SET email_verified_at=COALESCE(email_verified_at,NOW()) WHERE id=$1',[user.id]);
   return {user};
  });
  if(result.error)throw result.error;
  return result.user;
 }
 async function resend(id) {
  Mail.assertConfigured();
  return transaction(async c=>{
   const {user,row}=await find(c,id),recent=await limits(c,user.id);
   if(row.attempts>=MAX_ATTEMPTS||row.sends>=MAX_SENDS||recent.sends>=5)throw error(429,'The verification email limit was reached. Wait 15 minutes before signing in again.');
   if(Date.now()-new Date(row.last_sent_at).getTime()<RESEND_SECONDS*1000)throw error(429,'Please wait 60 seconds before requesting another verification email.');
   // Old challenges cannot be renewed indefinitely.
   if(Date.now()-new Date(row.created_at).getTime()>15*60*1000)throw invalid();
   let code;
   do { code=newCode(); } while(digest(id,user.id,row.purpose,code)===row.code_hash);
   const fresh=(await c.query("UPDATE auth_email_otps SET code_hash=$2,sends=sends+1,last_sent_at=NOW(),expires_at=NOW()+INTERVAL '10 minutes' WHERE id=$1 RETURNING *",[id,digest(id,user.id,row.purpose,code)])).rows[0];
   await Mail.sendOtp({email:row.email,code,purpose:row.purpose,challengeId:id,sendNumber:fresh.sends});
   return response(fresh);
  });
 }
 return {issue,verify,resend};
}
module.exports={schema,enabled,createService,TTL_SECONDS,RESEND_SECONDS};
