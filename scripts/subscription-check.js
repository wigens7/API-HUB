// Integration checks: ONLY a disposable local PostgreSQL database is accepted.
// TEST_DATABASE_URL=postgresql://.../zy_subscription_test npm run test:subscription
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const target=new URL(process.env.TEST_DATABASE_URL||'postgresql://localhost/missing');
if(!['127.0.0.1','localhost'].includes(target.hostname)||!target.pathname.endsWith('_subscription_test'))throw Error('Set TEST_DATABASE_URL to a disposable local *_subscription_test database.');
process.env.DATABASE_URL=target.href;
process.env.JWT_SECRET=crypto.randomBytes(48).toString('hex');
delete process.env.ADMIN_EMAIL;delete process.env.ADMIN_PASSWORD;
const jwt=require('jsonwebtoken');
const {app,initDb,pool}=require('../server');
const {scoped}=require('../lib/db');
const S=require('../lib/subscriptions'),F=require('../lib/finance');
let server,checks=0;
const ids=[];
const pass=name=>{checks++;console.log('PASS '+name);};
const key=()=>crypto.randomUUID();
async function account(balance=0){
 const id=crypto.randomUUID();ids.push(id);
 await pool.query("INSERT INTO businesses(id,name,email,status) VALUES($1,'Subscription test',$2,'pending')",[id,id+'@example.test']);
 const user=(await pool.query("INSERT INTO users(business_id,name,email,password_hash,role) VALUES($1,'Test',$2,'unused','business') RETURNING id",[id,id+'@example.test'])).rows[0];
 await pool.query('INSERT INTO subscriptions(business_id) VALUES($1)',[id]);
 await pool.query('INSERT INTO wallets(business_id) VALUES($1)',[id]);
 if(balance)await pool.query("INSERT INTO ledger_entries(business_id,entry_type,amount,ref_type,ref_id) VALUES($1,'deposit',$2,'test',$3)",[id,balance,id]);
 return {id,token:jwt.sign({sub:user.id,otp:true},process.env.JWT_SECRET,{issuer:'zytrelix'})};
}
async function req(account,method,path,body,requestKey){
 const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method,headers:{'Content-Type':'application/json',...(account?{Authorization:'Bearer '+account.token}:{}),...(requestKey?{'Idempotency-Key':requestKey}:{})},body:body?JSON.stringify(body):undefined,redirect:'manual'});
 const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data};
}
const choose=(a,plan,requestKey=key(),autoRenew=false,extra={})=>req(a,'POST','/api/subscription/checkout',{plan,acceptedTerms:true,autoRenew,...extra},requestKey);
const balance=id=>scoped({businessId:id},c=>F.balanceOf(c,id));
async function expire(id){await pool.query("UPDATE subscriptions SET period_start=NOW()-INTERVAL '1 month',period_end=NOW()-INTERVAL '1 second' WHERE business_id=$1",[id]);}
async function run(){
 await initDb();await initDb();pass('fresh schema and repeat migration');
 const migrationClient=await pool.connect();
 try{
  await migrationClient.query('BEGIN');
  await migrationClient.query('ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_plan_check');
  const legacyIds=[crypto.randomUUID(),crypto.randomUUID()];
  for(let i=0;i<2;i++){
   await migrationClient.query("INSERT INTO businesses(id,name,email) VALUES($1,'Migration fixture',$2)",[legacyIds[i],legacyIds[i]+'@example.test']);
   await migrationClient.query("INSERT INTO subscriptions(business_id,plan,status) VALUES($1,$2,'active')",[legacyIds[i],i?'enterprise':'free']);
  }
  await migrationClient.query(S.schema);
  const migrated=(await migrationClient.query('SELECT * FROM subscriptions WHERE business_id=ANY($1::uuid[])',[legacyIds])).rows;
  assert.deepEqual(migrated.map(r=>r.plan).sort(),['pro','starter']);assert.ok(migrated.every(r=>!r.auto_renew&&!S.isActive(r)));
  pass('legacy plan migration preserves records without charging or auto-enrolling users');
 }finally{await migrationClient.query('ROLLBACK');migrationClient.release();}
 server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const a=await account(200),b=await account(),c=await account();
 assert.equal((await req(null,'POST','/api/subscription/checkout',{})).status,401);pass('anonymous checkout blocked');
 assert.equal((await req(null,'GET','/dashboard/assets/subscription.js')).status,302);pass('subscription script remains session-protected');
 assert.equal((await req(a,'GET','/dashboard/assets/subscription.js')).status,200);pass('authenticated subscription script served');
 let r=await req(a,'GET','/api/subscription');
 assert.equal(r.data.subscription.active,false);assert.equal(r.data.plans.length,4);assert.deepEqual(r.data.plans.map(p=>p.priceCents),[0,5000,10000,50000]);pass('four server-priced plans and no automatic activation');
 assert.equal((await req(a,'POST','/api/business/verification',{})).status,402);pass('server blocks business submission before plan activation');
 assert.equal((await choose(a,'growth',key(),false,{acceptedTerms:false})).status,400);
 assert.equal((await choose(a,'growth','bad')).status,400);pass('terms and idempotency key are required');
 r=await choose(b,'pro');assert.equal(r.status,402);assert.equal(await balance(b.id),'0');
 assert.equal((await pool.query('SELECT * FROM subscription_payments WHERE business_id=$1',[b.id])).rowCount,0);pass('insufficient balance rolls back receipt and activation');
 r=await choose(b,'starter');assert.equal(r.status,201);assert.equal(r.data.subscription.active,true);assert.equal(await balance(b.id),'0');pass('Starter explicitly activates without a debit');
 assert.equal((await req(b,'POST','/api/business/verification',{})).status,400);pass('activated plan unlocks business-field validation');
 const requestKey=key();
 const concurrent=await Promise.all([choose(a,'growth',requestKey,true,{amount:0,businessId:b.id}),choose(a,'growth',requestKey,true)]);
 assert.ok(concurrent.every(r=>[200,201].includes(r.status)));assert.equal(await balance(a.id),'150.00');assert.equal(await balance(b.id),'0');
 assert.equal((await pool.query("SELECT * FROM ledger_entries WHERE business_id=$1 AND entry_type='subscription'",[a.id])).rowCount,1);pass('concurrent replay charges $50 once; client prices and tenant IDs ignored');
 r=await choose(a,'growth');assert.equal(r.data.alreadyActive,true);assert.equal(await balance(a.id),'150.00');pass('new request key cannot double-charge an active plan');
 assert.equal((await choose(a,'scale')).status,409);pass('mid-period switching cannot cause a second charge');
 assert.equal((await choose(a,'pro',requestKey)).status,409);pass('request key cannot be reused with a different plan');
 r=await req(a,'GET','/api/subscription');assert.equal(r.data.payments.length,1);assert.equal(r.data.payments[0].amount_cents,5000);
 r=await req(b,'GET','/api/subscription');assert.equal(r.data.payments.every(p=>p.amount_cents===0),true);
 const rows=await scoped({businessId:b.id},c=>c.query('SELECT * FROM subscription_payments WHERE business_id=$1',[a.id]));assert.equal(rows.rowCount,0);pass('receipt visibility and row-level tenant isolation');
 await assert.rejects(()=>scoped({businessId:b.id},c=>c.query("UPDATE subscriptions SET plan='pro' WHERE business_id=$1",[b.id])),e=>e.code==='42501');pass('ordinary tenant SQL role cannot grant itself a plan');
 const validBusiness={businessName:'Test Company',countryOfIncorporation:'HT',websiteUrl:'https://example.test',founderFullName:'Test Owner',founderEmail:'owner@example.test',certificate:{name:'certificate.pdf',base64:Buffer.from('%PDF-1.4 test document').toString('base64')}};
 r=await req(b,'POST','/api/business/verification',validBusiness);assert.equal(r.status,201);pass('subscribed business can persist its verification submission');
 // Test expiry and worker concurrency without waiting a month.
 await expire(a.id);assert.equal((await req(a,'POST','/api/business/verification',{})).status,402);
 await Promise.all([S.renewOne(a.id),S.renewOne(a.id)]);
 assert.equal(await balance(a.id),'100.00');pass('expired access is blocked; concurrent renewal bills exactly once');
 await req(a,'PATCH','/api/subscription/renewal',{enabled:false});await expire(a.id);await S.renewOne(a.id);
 assert.equal(await balance(a.id),'100.00');pass('turning off renewal prevents future wallet deductions');
 await pool.query("UPDATE subscriptions SET plan='pro',auto_renew=TRUE WHERE business_id=$1",[a.id]);await S.renewOne(a.id);
 const paused=(await pool.query('SELECT * FROM subscriptions WHERE business_id=$1',[a.id])).rows[0];assert.equal(paused.status,'paused');assert.equal(await balance(a.id),'100.00');pass('insufficient renewal balance pauses access without overdraft');
 await pool.query("UPDATE businesses SET status='suspended' WHERE id=$1",[a.id]);assert.equal((await S.renewOne(a.id)).skipped,true);pass('suspended business is not automatically charged');
 assert.equal(S.addMonth(new Date('2027-01-31T12:00:00Z')).toISOString(),'2027-02-28T12:00:00.000Z');pass('billing month clamps safely at month end');
 await pool.query("UPDATE subscriptions SET status='active',selected_at=NULL WHERE business_id=$1",[c.id]);const legacy=(await pool.query('SELECT * FROM subscriptions WHERE business_id=$1',[c.id])).rows[0];assert.equal(S.isActive(legacy),false);pass('legacy status alone never enrolls a customer or permits access');
 // Reserve 199 Starter slots, then race two requests for the final slot.
 await pool.query("INSERT INTO card_operations(business_id,op_type,idempotency_key,request_hash,amount,status) SELECT $1,'create','seed-'||i,'seed',1,'succeeded' FROM generate_series(1,199) i",[b.id]);
 let providerCalls=0;
 const operation=k=>F.runOperation({businessId:b.id,opType:'create',key:k,hash:'quota-race',amount:'1.00',hold:false,call:async()=>{providerCalls++;return {};},interpret:()=>({reference:'test'})});
 const race=await Promise.allSettled([operation('quota-race-1'),operation('quota-race-2')]);
 assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal(providerCalls,1);pass('Starter 200-card cap is atomic under concurrent creation');
 const successful=race.findIndex(r=>r.status==='fulfilled');
 const replay=await operation('quota-race-'+(successful+1));assert.equal(replay.replay,true);assert.equal(providerCalls,1);pass('replaying a successful card request still works at the quota limit');
 const growth=await account();await pool.query("UPDATE subscriptions SET plan='growth',status='active',selected_at=NOW(),period_start=NOW()-INTERVAL '1 day',period_end=NOW()+INTERVAL '1 month' WHERE business_id=$1",[growth.id]);
 await pool.query("INSERT INTO card_operations(business_id,op_type,idempotency_key,request_hash,amount,status) SELECT $1,'create','growth-'||i,'seed',1,'unknown' FROM generate_series(1,5000) i",[growth.id]);
 await assert.rejects(()=>scoped({businessId:growth.id},c=>S.assertCardQuota(c,growth.id)),e=>e.status===403);pass('Growth cap counts unresolved creations');
 await pool.query("UPDATE subscriptions SET plan='scale' WHERE business_id=$1",[growth.id]);await scoped({businessId:growth.id},c=>S.assertCardQuota(c,growth.id));pass('Scale has no numeric card-creation cap');
 console.log('Subscription integration checks passed: '+checks);
}
run().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(async()=>{
 if(server)await new Promise(resolve=>server.close(resolve));
 // Cleanup only records created by this invocation, never other test data.
 for(const id of ids)await pool.query('DELETE FROM businesses WHERE id=$1',[id]).catch(()=>{});
 await pool.end();
});
