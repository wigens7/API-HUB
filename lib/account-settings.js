const bcrypt=require('bcryptjs');
const rateLimit=require('express-rate-limit');
const {pool}=require('./db');
const {parsePhoneNumberFromString,getCountries}=require('libphonenumber-js/max');
const Webhooks=require('./outbound-webhooks');
const fail=(status,message,extra={})=>Object.assign(new Error(message),{status,...extra});
const countries=new Set(getCountries());
const schema=`
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS account_credentials(
 user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 auth_pin_hash TEXT,transaction_pin_hash TEXT,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE account_credentials ADD COLUMN IF NOT EXISTS transaction_pin_length SMALLINT NOT NULL DEFAULT 6 CHECK(transaction_pin_length IN (4,6));
CREATE TABLE IF NOT EXISTS account_credential_attempts(
 user_id UUID REFERENCES users(id) ON DELETE CASCADE,kind TEXT CHECK(kind IN ('password','auth','transaction')),
 attempts INTEGER NOT NULL DEFAULT 0,locked_until TIMESTAMPTZ,PRIMARY KEY(user_id,kind)
);
ALTER TABLE account_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_credential_attempts ENABLE ROW LEVEL SECURITY;
`;
async function transaction(fn){
 const c=await pool.connect();let value;
 try{await c.query('BEGIN');value=await fn(c);await c.query('COMMIT');}
 catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 if(value?.denied)throw value.denied;return value;
}
async function credential(c,user,kind,value,hash){
 await c.query('INSERT INTO account_credential_attempts(user_id,kind) VALUES($1,$2) ON CONFLICT DO NOTHING',[user.id,kind]);
 const row=(await c.query('SELECT * FROM account_credential_attempts WHERE user_id=$1 AND kind=$2 FOR UPDATE',[user.id,kind])).rows[0];
 if(row.locked_until&&new Date(row.locked_until)>new Date())return fail(429,'Too many incorrect credentials. Wait 15 minutes before trying again.');
 const attempts=row.locked_until?0:row.attempts;
 const pinShape=kind==='password'||typeof value==='string'&&/^\d+$/.test(value)&&value.length===(kind==='auth'?6:user.transaction_pin_length||6);
 if(typeof value!=='string'||Buffer.byteLength(value)>256||!pinShape||!hash||!await bcrypt.compare(value,hash)){
  await c.query("UPDATE account_credential_attempts SET attempts=$3,locked_until=CASE WHEN $3>=5 THEN NOW()+INTERVAL '15 minutes' ELSE NULL END WHERE user_id=$1 AND kind=$2",[user.id,kind,attempts+1]);
  return fail(attempts+1>=5?429:400,attempts+1>=5?'Too many incorrect credentials. Wait 15 minutes before trying again.':'Incorrect '+(kind==='password'?'current password':kind==='auth'?'Auth PIN':'Transaction PIN')+'.');
 }
 await c.query('UPDATE account_credential_attempts SET attempts=0,locked_until=NULL WHERE user_id=$1 AND kind=$2',[user.id,kind]);
}
async function userForUpdate(c,auth){
 const q=await c.query("SELECT * FROM users WHERE id=$1 AND business_id=$2 AND role='business' FOR UPDATE",[auth.sub,auth.businessId]);
 if(!q.rowCount)throw fail(403,'Business account required.');
 await c.query('INSERT INTO account_credentials(user_id) VALUES($1) ON CONFLICT DO NOTHING',[auth.sub]);
 const credentials=(await c.query('SELECT * FROM account_credentials WHERE user_id=$1',[auth.sub])).rows[0];
 return {...q.rows[0],...credentials,id:auth.sub};
}
async function sensitive(auth,body,action,fn,checkAuth=true){
 return transaction(async c=>{
  const u=await userForUpdate(c,auth);
  let denied=await credential(c,u,'password',body.currentPassword,u.password_hash);
  if(!denied&&checkAuth&&u.auth_pin_hash)denied=await credential(c,u,'auth',body.authPin,u.auth_pin_hash);
  if(denied)return {denied};
  const value=await fn(c,u);
  if(value?.denied)return value;
  await c.query('INSERT INTO audit_logs(business_id,actor_user_id,action,details) VALUES($1,$2,$3,$4)',[auth.businessId,auth.sub,action,JSON.stringify({settings:true})]);
  return value||{ok:true};
 });
}
async function get(auth){
 const r=(await pool.query(`SELECT u.first_name,u.last_name,u.username,u.date_of_birth::text,u.email,
 b.country,b.mobile_number,b.residential_address,b.city,b.state_region,b.postal_code,
 (a.auth_pin_hash IS NOT NULL) AS auth_pin_set,(a.transaction_pin_hash IS NOT NULL) AS transaction_pin_set,
 CASE WHEN a.transaction_pin_hash IS NULL THEN 4 ELSE a.transaction_pin_length END AS transaction_pin_length
 FROM users u JOIN businesses b ON b.id=u.business_id LEFT JOIN account_credentials a ON a.user_id=u.id
 WHERE u.id=$1 AND b.id=$2`,[auth.sub,auth.businessId])).rows[0];
 if(!r)throw fail(404,'Account not found.');
 const identity=(await pool.query('SELECT public_id AS id,first_name,last_name,kyc_status AS status FROM end_users WHERE business_id=$1 AND LOWER(email)=LOWER($2) ORDER BY created_at LIMIT 1',[auth.businessId,r.email])).rows[0]||null;
 const webhook=await Webhooks.get(auth.businessId);
 return {profile:{...r,date_of_birth:r.date_of_birth||''},identity,webhook};
}
async function profile(auth,body){
 const v={};for(const k of ['first_name','last_name','username','date_of_birth','country','mobile_number','residential_address','city','state_region','postal_code'])v[k]=typeof body[k]==='string'?body[k].trim():'';
 const d=new Date(v.date_of_birth+'T00:00:00Z');const phone=/^\d{7,15}$/.test(v.mobile_number)?parsePhoneNumberFromString('+'+v.mobile_number):null;
 if(!v.first_name||/\s/.test(v.first_name)||v.first_name.length>80||!v.last_name||/\s/.test(v.last_name)||v.last_name.length>80||
 !/^[a-z0-9_-]{3,30}$/.test(v.username)||!/^\d{4}-\d{2}-\d{2}$/.test(v.date_of_birth)||isNaN(d)||d.toISOString().slice(0,10)!==v.date_of_birth||d>new Date()||
 !countries.has(v.country)||!phone?.isValid()||phone.country!==v.country||
 !v.residential_address||v.residential_address.length>200||!v.city||v.city.length>100||!v.state_region||v.state_region.length>100||!v.postal_code||v.postal_code.length>24)throw fail(400,'Check your personal and contact information; use a valid international phone number without +.');
 try{return await sensitive(auth,body,'account.profile.updated',async(c,u)=>{
  await c.query('UPDATE users SET first_name=$2,last_name=$3,username=$4,date_of_birth=$5,name=$6 WHERE id=$1',[u.id,v.first_name,v.last_name,v.username,v.date_of_birth,v.first_name+' '+v.last_name]);
  await c.query('UPDATE businesses SET country=$2,mobile_number=$3,residential_address=$4,city=$5,state_region=$6,postal_code=$7 WHERE id=$1',[auth.businessId,v.country,v.mobile_number,v.residential_address,v.city,v.state_region,v.postal_code]);
 });}catch(e){if(e.code==='23505')throw fail(409,'That username is unavailable.');throw e;}
}
async function pin(auth,body,kind){
 if(!['auth','transaction'].includes(kind))throw fail(404,'PIN option not found.');
 const digits=kind==='transaction'?4:6;
 if(typeof body.newPin!=='string'||!new RegExp('^\\d{'+digits+'}$').test(body.newPin)||/^(\d)\1+$/.test(body.newPin)||(kind==='transaction'?['1234','4321']:['123456','654321']).includes(body.newPin)||body.newPin!==body.confirmPin)throw fail(400,'Choose and confirm a '+digits+'-digit PIN; avoid repeated or sequential digits.');
 return sensitive(auth,body,'account.'+kind+'_pin.updated',async(c,u)=>{
  if(kind==='transaction'&&u.transaction_pin_hash){const denied=await credential(c,u,'transaction',body.currentPin,u.transaction_pin_hash);if(denied)return {denied};}
  const hash=await bcrypt.hash(body.newPin,12);
  await c.query(`UPDATE account_credentials SET ${kind==='auth'?'auth_pin_hash':'transaction_pin_hash'}=$2,updated_at=NOW() WHERE user_id=$1`,[u.id,hash]);
  if(kind==='transaction')await c.query('UPDATE account_credentials SET transaction_pin_length=4 WHERE user_id=$1',[u.id]);
 });
}
async function password(auth,body){
 if(typeof body.newPassword!=='string'||body.newPassword.length<12||Buffer.byteLength(body.newPassword)>72||body.newPassword!==body.confirmPassword||body.newPassword===body.currentPassword)throw fail(400,'Confirm a different password of at least 12 characters and at most 72 UTF-8 bytes.');
 return sensitive(auth,body,'account.password.updated',async(c,u)=>{
  await c.query('UPDATE users SET password_hash=$2,session_version=session_version+1 WHERE id=$1',[u.id,await bcrypt.hash(body.newPassword,12)]);
  await c.query('UPDATE auth_email_otps SET consumed_at=NOW() WHERE user_id=$1 AND consumed_at IS NULL',[u.id]);
  return {ok:true,signInAgain:true};
 });
}
async function transactionGuard(req,res,next){
 try{
  const u=(await pool.query('SELECT u.id,a.transaction_pin_hash,a.transaction_pin_length FROM users u LEFT JOIN account_credentials a ON a.user_id=u.id WHERE u.id=$1',[req.auth.sub])).rows[0];
  if(!u?.transaction_pin_hash)return next();
  if(!req.get('X-Transaction-PIN'))return res.status(428).json({error:'Enter your Security PIN to authorize this action.',code:'TRANSACTION_PIN_REQUIRED',pinLength:u.transaction_pin_length});
  await transaction(async c=>{
   const user=await userForUpdate(c,req.auth);
   const denied=await credential(c,user,'transaction',req.get('X-Transaction-PIN'),user.transaction_pin_hash);
   return denied?{denied}:{ok:true};
  });next();
 }catch(e){next(e);}
}
function register(app,biz){
 const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res)).catch(next);
 const writes=rateLimit({windowMs:3600000,limit:30,keyGenerator:req=>req.auth.sub,standardHeaders:true,legacyHeaders:false,message:{error:'Too many settings changes. Try again later.'}});
 const money=rateLimit({windowMs:60000,limit:30,keyGenerator:req=>req.auth.sub,standardHeaders:true,legacyHeaders:false,message:{error:'Too many transaction confirmations. Try again shortly.'}});
 app.get('/api/account/settings',biz,wrap(async(req,res)=>res.set('Cache-Control','no-store').json(await get(req.auth))));
 app.patch('/api/account/profile',biz,writes,wrap(async(req,res)=>res.json(await profile(req.auth,req.body))));
 app.post('/api/account/pin/:kind',biz,writes,wrap(async(req,res)=>res.json(await pin(req.auth,req.body,req.params.kind))));
 app.post('/api/account/password',biz,writes,wrap(async(req,res)=>{const value=await password(req.auth,req.body);res.clearCookie('zy_session',{path:'/'});res.json(value);}));
 app.put('/api/account/webhook',biz,writes,wrap(async(req,res)=>{
  const result=await sensitive(req.auth,req.body,'account.webhook.updated',async c=>{
   const url=req.body.enabled===false?null:await Webhooks.validateUrl(req.body.url);
   return Webhooks.save(c,req.auth.businessId,url);
  });
  res.set('Cache-Control','no-store').json(result);
 }));
 for(const path of ['/api/keys','/api/subscription/checkout','/api/cards/:id/fund','/api/cards/:id/withdraw','/api/cards/:id/funding'])app.post(path,biz,money,transactionGuard);
 app.patch('/api/subscription/renewal',biz,money,(req,res,next)=>req.body.enabled===true?transactionGuard(req,res,next):next());
}
module.exports={schema,register,get,profile,pin,password,transactionGuard};
