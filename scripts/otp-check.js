// Local-only OTP integration checks. Email is captured in memory, never delivered.
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const target=new URL(process.env.TEST_DATABASE_URL||'postgresql://localhost/missing');
if(!['localhost','127.0.0.1'].includes(target.hostname)||!target.pathname.endsWith('_otp_test'))throw Error('Use a disposable local *_otp_test database.');
process.env.DATABASE_URL=target.href;process.env.JWT_SECRET=crypto.randomBytes(48).toString('hex');
process.env.AUTH_EMAIL_OTP_ENABLED='true';process.env.RESEND_API=crypto.randomUUID();delete process.env.RESEND_API_KEY;
delete process.env.ADMIN_EMAIL;delete process.env.ADMIN_PASSWORD;
const Mail=require('../lib/email'),realSend=Mail.sendOtp,messages=[];
let failMail=false;
Mail.sendOtp=async fields=>{if(failMail)throw Object.assign(new Error('Email delivery unavailable.'),{status:503});messages.push({...fields});};
const {app,initDb,pool}=require('../server'),jwt=require('jsonwebtoken'),bcrypt=require('bcryptjs');
const password=crypto.randomBytes(20).toString('hex'),businesses=[],admins=[];
let server,checks=0,ip=1;
const pass=name=>{checks++;console.log('PASS '+name);};
const latest=id=>messages.filter(m=>m.challengeId===id).at(-1);
async function request(path,body,options={}){
 const headers={'Content-Type':'application/json','X-Zytrelix-Client':'web','X-Forwarded-For':options.ip||'203.0.113.'+(ip++),...(options.headers||{})};
 if(options.cookie)headers.Cookie=options.cookie;
 const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'manual'});
 const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}
 return {status:r.status,data,headers:r.headers,cookie:(r.headers.get('set-cookie')||'').split(';')[0]};
}
const login=(u,extra={})=>request('/api/auth/login',{email:u.email,password,...extra});
const verify=(id,code)=>request('/api/auth/otp/verify',{challengeId:id,code});
const resend=id=>request('/api/auth/otp/resend',{challengeId:id});
function noSession(r){assert.ok(!/^zy_session=.+/.test(r.cookie));}
async function seed(role='business'){
 const email=crypto.randomUUID()+'@example.test';let businessId=null;
 if(role==='business'){businessId=crypto.randomUUID();businesses.push(businessId);await pool.query("INSERT INTO businesses(id,name,email) VALUES($1,'OTP fixture',$2)",[businessId,email]);}
 const user=(await pool.query("INSERT INTO users(business_id,name,email,password_hash,role) VALUES($1,'OTP fixture',$2,$3,$4) RETURNING id,email,role",[businessId,email,await bcrypt.hash(password,4),role])).rows[0];
 if(role==='admin')admins.push(user.id);
 return {...user,businessId};
}
async function run(){
 const flag=process.env.AUTH_EMAIL_OTP_ENABLED;delete process.env.AUTH_EMAIL_OTP_ENABLED;assert.equal(require('../lib/email-otp').enabled(),true);process.env.AUTH_EMAIL_OTP_ENABLED=flag;pass('email OTP is enabled by default without an environment toggle');
 await initDb();server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const arithmetic=await request('/api/auth/challenge'),numbers=/What is (\d+) \+ (\d+)\?/.exec(arithmetic.data.question);
 const email=crypto.randomUUID()+'@example.test';
 let r=await request('/api/auth/register',{firstName:'Test',lastName:'Owner',username:'otp_'+crypto.randomBytes(6).toString('hex'),dateOfBirth:'1990-01-01',country:'HT',mobileNumber:'34567890',email,residentialAddress:'Test street',city:'Port-au-Prince',stateRegion:'Ouest',postalCode:'HT6110',password,challengeId:arithmetic.data.challengeId,securityAnswer:String(Number(numbers[1])+Number(numbers[2])),otp:false});
 assert.equal(r.status,202);assert.equal(r.data.otpRequired,true);noSession(r);
 const registered=(await pool.query('SELECT id,business_id,email,email_verified_at FROM users WHERE email=$1',[email])).rows[0];businesses.push(registered.business_id);
 assert.equal(registered.email_verified_at,null);pass('registration requires email OTP and does not issue an authenticated cookie');
 assert.ok(/^[A-Za-z0-9_-]{43}$/.test(r.data.challengeId));assert.ok(!('code'in r.data)&&!('code_hash'in r.data));assert.ok(!r.data.maskedEmail.includes(email));pass('pending response contains only an opaque challenge and masked destination');
 const registrationId=r.data.challengeId,firstCode=latest(registrationId).code;
 const row=(await pool.query('SELECT * FROM auth_email_otps WHERE id=$1',[registrationId])).rows[0];
 assert.equal(row.code_hash.length,64);assert.notEqual(row.code_hash,firstCode);assert.ok(Math.abs(new Date(row.expires_at)-Date.now()-600000)<5000);pass('database stores a protected digest and a ten-minute expiry, not plaintext');
 const legacy=jwt.sign({sub:registered.id},process.env.JWT_SECRET,{issuer:'zytrelix'});
 assert.equal((await request('/api/auth/me',undefined,{headers:{Authorization:'Bearer '+legacy}})).status,401);pass('old password-only sessions cannot bypass the OTP rollout');
 r=await verify(registrationId,firstCode);assert.equal(r.status,200);assert.equal(r.data.redirect,'/dashboard');assert.ok(/HttpOnly/i.test(r.headers.get('set-cookie')));assert.ok(/SameSite=Strict/i.test(r.headers.get('set-cookie')));assert.equal(jwt.verify(r.cookie.slice('zy_session='.length),process.env.JWT_SECRET).otp,true);
 assert.equal((await request('/api/auth/me',undefined,{cookie:r.cookie})).status,200);assert.ok((await pool.query('SELECT email_verified_at FROM users WHERE id=$1',[registered.id])).rows[0].email_verified_at);pass('successful registration OTP verifies email and issues the protected dashboard session');
 r=await verify(registrationId,firstCode);assert.equal(r.status,400);noSession(r);pass('a verified code cannot be replayed');
 const count=messages.length;r=await login(registered,{password:'incorrect-password'});assert.equal(r.status,401);assert.equal(messages.length,count);pass('wrong passwords never send OTP email');
 r=await login(registered);assert.equal(r.status,202);noSession(r);const signInId=r.data.challengeId;
 assert.equal(messages.length,count+1);assert.equal(latest(signInId).purpose,'login');pass('every new password sign-in requires a fresh email OTP');
 const repeat=await login(registered);assert.equal(repeat.data.challengeId,signInId);assert.equal(messages.length,count+1);pass('repeated password submissions reuse pending verification without email spam');
 r=await verify(signInId,latest(signInId).code);assert.equal(r.status,200);pass('existing accounts can complete OTP sign-in');
 const concurrentId=(await login(registered)).data.challengeId;
 const concurrent=await Promise.all([verify(concurrentId,latest(concurrentId).code),verify(concurrentId,latest(concurrentId).code)]);
 assert.deepEqual(concurrent.map(x=>x.status).sort(),[200,400]);pass('simultaneous verification issues only one session');
 const b=await seed(),bid=(await login(b)).data.challengeId,oldCode=latest(bid).code;
 assert.equal((await resend(bid)).status,429);pass('resend enforces its sixty-second cooldown');
 await pool.query("UPDATE auth_email_otps SET last_sent_at=NOW()-INTERVAL '61 seconds' WHERE id=$1",[bid]);
 r=await resend(bid);assert.equal(r.status,200);const newCode=latest(bid).code;assert.notEqual(newCode,oldCode);
 assert.equal((await verify(bid,oldCode)).status,400);assert.equal((await verify(bid,newCode)).status,200);pass('resend rotates the code and rejects the previous one');
 const c=await seed(),cid=(await login(c)).data.challengeId,correct=latest(cid).code,wrong=((Number(correct)+1)%1000000).toString().padStart(6,'0');
 for(let i=0;i<2;i++)assert.equal((await verify(cid,wrong)).status,400);
 await pool.query("UPDATE auth_email_otps SET last_sent_at=NOW()-INTERVAL '61 seconds' WHERE id=$1",[cid]);
 await resend(cid);assert.equal((await pool.query('SELECT attempts FROM auth_email_otps WHERE id=$1',[cid])).rows[0].attempts,2);pass('resend preserves previous failed attempts');
 const updated=latest(cid).code,stillWrong=((Number(updated)+1)%1000000).toString().padStart(6,'0');
 for(let i=0;i<3;i++)assert.equal((await verify(cid,stillWrong)).status,400);
 assert.equal((await verify(cid,updated)).status,429);assert.equal((await resend(cid)).status,429);assert.equal((await login(c)).status,429);pass('five failed attempts lock verification, resend and replacement challenges');
 const d=await seed(),did=(await login(d)).data.challengeId;
 await pool.query("UPDATE auth_email_otps SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1",[did]);
 assert.equal((await verify(did,latest(did).code)).status,400);const replacement=await login(d);assert.notEqual(replacement.data.challengeId,did);assert.equal((await verify(did,latest(did).code)).status,400);pass('expired and superseded challenges cannot authenticate');
 const e=await seed();failMail=true;r=await login(e);assert.equal(r.status,503);noSession(r);assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM auth_email_otps WHERE user_id=$1',[e.id])).rows[0].n,0);pass('failed initial delivery rolls back the challenge and grants no session');
 failMail=false;const eid=(await login(e)).data.challengeId,usable=latest(eid).code;
 await pool.query("UPDATE auth_email_otps SET last_sent_at=NOW()-INTERVAL '61 seconds' WHERE id=$1",[eid]);failMail=true;assert.equal((await resend(eid)).status,503);failMail=false;assert.equal((await verify(eid,usable)).status,200);pass('a failed resend leaves the previously delivered code usable');
 const f=await seed(),fid=(await login(f)).data.challengeId;
 await pool.query("UPDATE businesses SET status='suspended' WHERE id=$1",[f.businessId]);
 assert.equal((await verify(fid,latest(fid).code)).status,403);assert.equal((await resend(fid)).status,403);assert.equal((await login(f)).status,403);pass('suspension after issuance blocks OTP and new logins');
 const g=await seed(),gid=(await login(g)).data.challengeId;
 await pool.query('UPDATE users SET email=$2 WHERE id=$1',[g.id,crypto.randomUUID()+'@example.test']);
 assert.equal((await verify(gid,latest(gid).code)).status,400);pass('a changed email destination invalidates an earlier challenge');
 const admin=await seed('admin'),adminPending=await login(admin);assert.equal(adminPending.status,202);noSession(adminPending);
 r=await verify(adminPending.data.challengeId,latest(adminPending.data.challengeId).code);assert.equal(r.status,200);assert.equal(r.data.redirect,'/admin');pass('administrator login also requires OTP and keeps its proper redirect');
 const h=await seed(),hid=(await login(h)).data.challengeId;
 for(let i=0;i<2;i++){await pool.query("UPDATE auth_email_otps SET last_sent_at=NOW()-INTERVAL '61 seconds' WHERE id=$1",[hid]);assert.equal((await resend(hid)).status,200);}
 await pool.query("UPDATE auth_email_otps SET last_sent_at=NOW()-INTERVAL '61 seconds' WHERE id=$1",[hid]);
 assert.equal((await resend(hid)).status,429);pass('a challenge cannot send more than three verification emails');
 r=await request('/api/auth/otp/verify',{challengeId:hid,code:latest(hid).code},{headers:{Origin:'https://evil.example'}});assert.equal(r.status,403);pass('cross-origin OTP requests cannot set sessions');
 assert.equal((await verify('invalid-id','123456')).status,400);assert.equal((await verify(hid,123456)).status,400);pass('malformed challenges and non-string codes are rejected');
 const key=process.env.RESEND_API;delete process.env.RESEND_API;r=await login(h,{otpRequired:false});assert.equal(r.status,503);noSession(r);process.env.RESEND_API=key;pass('missing provider configuration fails closed and request flags cannot disable OTP');
 for(const role of ['zytrelix_tenant','zytrelix_admin']){
  const client=await pool.connect();try{await client.query('BEGIN');await client.query('SET LOCAL ROLE '+role);await assert.rejects(client.query('SELECT code_hash FROM auth_email_otps'),e=>e.code==='42501');}finally{await client.query('ROLLBACK');client.release();}
 }pass('tenant and application-admin roles cannot read OTP digests');
 const audit=await pool.query("SELECT details FROM audit_logs WHERE action='auth.otp_verified' AND actor_user_id=$1",[registered.id]);assert.ok(audit.rows.length>0&&audit.rows.every(x=>Object.keys(x.details).join(',')==='role'));pass('OTP audit records do not store codes, email bodies or credentials');
 let limited;for(let i=0;i<31;i++)limited=await request('/api/auth/otp/verify',{challengeId:'bad',code:'123456'},{ip:'198.51.100.77'});
 assert.equal(limited.status,429);pass('verify and resend endpoints enforce an IP request limit');
 const nativeFetch=global.fetch;let sent;
 global.fetch=async(url,options)=>{sent={url,options};return {ok:true,status:200};};
 try{
  await realSend({email:'delivered@example.test',code:'000001',purpose:'login',challengeId:crypto.randomBytes(32).toString('base64url'),sendNumber:1});
  const body=JSON.parse(sent.options.body);assert.equal(sent.url,'https://api.resend.com/emails');assert.equal(sent.options.headers.Authorization,'Bearer '+key);assert.equal(body.from,'Zytrelix <no-reply@zytrelix.com>');assert.ok(body.text.includes('000001')&&body.html.includes('000001'));assert.ok(sent.options.headers['Idempotency-Key']);pass('Resend transport uses the existing key alias, verified sender domain and idempotent HTTPS delivery');
  process.env.RESEND_API_KEY=crypto.randomUUID();
  await realSend({email:'delivered@example.test',code:'000001',purpose:'login',challengeId:'fixture',sendNumber:2});
  assert.equal(sent.options.headers.Authorization,'Bearer '+process.env.RESEND_API_KEY);delete process.env.RESEND_API_KEY;pass('the standard RESEND_API_KEY variable takes precedence when configured');
  global.fetch=async()=>({ok:false,status:401});await assert.rejects(realSend({email:'test@example.test',code:'000001',purpose:'login',challengeId:'fixture',sendNumber:1}),e=>e.status===503&&!/key|401/.test(e.message));pass('provider authentication errors never expose credentials or raw provider errors');
 }finally{global.fetch=nativeFetch;}
 const beforeMigration=(await pool.query('SELECT code_hash FROM auth_email_otps WHERE id=$1',[hid])).rows[0].code_hash;
 await initDb();assert.equal((await pool.query('SELECT code_hash FROM auth_email_otps WHERE id=$1',[hid])).rows[0].code_hash,beforeMigration);assert.equal((await verify(hid,latest(hid).code)).status,200);pass('repeat startup migration preserves pending codes and verification remains usable');
 console.log('OTP integration checks passed: '+checks);
}
run().catch(e=>{console.error('OTP suite failed at '+((e.stack||'').match(/otp-check\.js:\d+:\d+/)||['unknown assertion'])[0]);process.exitCode=1;}).finally(async()=>{
 if(server)await new Promise(r=>server.close(r));
 for(const id of businesses)await pool.query('DELETE FROM businesses WHERE id=$1',[id]).catch(()=>{});
 for(const id of admins)await pool.query('DELETE FROM users WHERE id=$1',[id]).catch(()=>{});
 await pool.end();
});
