// Dashboard metrics and mocked deposit-generation integration checks.
// Use only a disposable local database; no external provider is contacted.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const target=new URL(process.env.TEST_DATABASE_URL||'postgresql://localhost/missing');
if(!['localhost','127.0.0.1'].includes(target.hostname)||!target.pathname.endsWith('_deposit_test'))throw Error('Set TEST_DATABASE_URL to a disposable local *_deposit_test database.');
process.env.DATABASE_URL=target.href;process.env.JWT_SECRET=crypto.randomBytes(48).toString('hex');
process.env.ZIIROPAY_MODE='sandbox';
// Preserve provider-path regression coverage; manual deposits have a separate enabled-mode suite.
process.env.DEPOSIT_MODE='provider';
delete process.env.ADMIN_EMAIL;delete process.env.ADMIN_PASSWORD;
const jwt=require('jsonwebtoken');
const {app,initDb,pool}=require('../server');
const {monthWindow}=require('../lib/deposit-overview');
const {P}=require('../lib/provider');
const subAccounts=[],generated=[];
P.availCoins=async()=>({data:{USDT:['tron']}});
P.createSubAccount=async fields=>{subAccounts.push({...fields});return {data:{sub_id:'deposit-fixture-'+subAccounts.length}};};
P.generateCoin=async(sub,token,chain)=>{generated.push({sub,token,chain});return {data:{address:'Tfixture-'+sub}};};
let server,passes=0;const ids=[];
const pass=name=>{passes++;console.log('PASS '+name);};
async function account(){
 const id=crypto.randomUUID();ids.push(id);
 await pool.query("INSERT INTO businesses(id,name,email) VALUES($1,'Deposit fixture',$2)",[id,id+'@example.test']);
 const user=(await pool.query("INSERT INTO users(business_id,name,email,password_hash,role) VALUES($1,'Fixture',$2,'unused','business') RETURNING id",[id,id+'@example.test'])).rows[0];
 await pool.query('INSERT INTO subscriptions(business_id) VALUES($1)',[id]);
 return {id,token:jwt.sign({sub:user.id,otp:true},process.env.JWT_SECRET,{issuer:'zytrelix'})};
}
async function get(account,path='/api/deposit-overview'){
 const r=await fetch('http://127.0.0.1:'+server.address().port+path,{headers:account?{Authorization:'Bearer '+account.token}:{},redirect:'manual'});
 const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data,cache:r.headers.get('cache-control')};
}
async function post(account,body={}){
 const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/wallet/deposit-address',{method:'POST',headers:{'Content-Type':'application/json','X-Zytrelix-Client':'web',...(account?{Authorization:'Bearer '+account.token}:{})},body:JSON.stringify(body)});
 return {status:r.status,data:await r.json()};
}
async function ledger(bid,type,amount,when,refType='test',refId=crypto.randomUUID()){
 await pool.query('INSERT INTO ledger_entries(business_id,entry_type,amount,ref_type,ref_id,created_at) VALUES($1,$2,$3,$4,$5,$6)',[bid,type,amount,refType,refId,when]);
}
async function run(){
 await initDb();server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const a=await account(),b=await account(),c=await account();
 assert.equal((await get(null)).status,401);pass('anonymous overview is blocked');
 assert.equal((await get(null,'/dashboard/assets/deposit.js')).status,302);
 assert.equal((await get(a,'/dashboard/assets/deposit.js')).status,200);pass('deposit script is session-protected and served to business users');
 let r=await get(a);assert.equal(r.status,200);assert.equal(r.cache,'no-store');pass('authenticated read is not cached');
 assert.equal(r.data.balance.amount,'0.00');assert.equal(r.data.balance.changePercent,0);
 assert.equal(r.data.stats.transactionsThisMonth,0);assert.equal(r.data.stats.spentThisMonth,'0.00');assert.equal(r.data.stats.totalCards,0);
 assert.equal(r.data.recentTransactions.length,0);assert.equal(r.data.cards.length,0);pass('new account returns genuine empty balances and records');
 assert.equal(r.data.subscription.active,false);assert.equal(r.data.subscription.name,'No Plan');assert.equal(r.data.subscription.monthlyPrice,'0.00');pass('no active subscription has no invented price');
 assert.equal(r.data.apiUsage.percentUsed,null);assert.equal(r.data.apiUsage.monthlyRequestLimit,null);
 assert.deepEqual(r.data.apiUsage.rateLimit,{requests:120,windowSeconds:60,scope:'IP'});pass('API limits match the configured limiter without a fabricated monthly percentage');
 assert.ok(r.data.currencies.every(x=>x.amount==='0.00'&&x.percent===0));pass('empty currency shares are zero, not example percentages');
 const {start,end}=monthWindow(),now=new Date(),before=new Date(start.getTime()-1000);
 await ledger(a.id,'deposit',100,before);await ledger(a.id,'deposit',50,now);await ledger(a.id,'subscription',-10,now,'subscription_payment');
 for(const [status,amount] of [['succeeded',20],['failed',7],['pending',5]]){
  const op=(await pool.query("INSERT INTO card_operations(business_id,op_type,idempotency_key,request_hash,amount,status) VALUES($1,'fund',$2,'fixture',$3,$4) RETURNING id",[a.id,crypto.randomUUID(),amount,status])).rows[0];
  await ledger(a.id,'card_fund',-amount,now,'card_operation',op.id);
  if(status==='failed')await ledger(a.id,'refund',amount,now,'card_operation',op.id);
  if(status!=='pending')await pool.query('INSERT INTO transactions(business_id,type,amount,status,created_at) VALUES($1,$2,$3,$4,$5)',[a.id,'fund',amount,status,now]);
 }
 for(const status of ['active','frozen','cancelled'])await pool.query('INSERT INTO cards(business_id,provider_card_id,cardholder_name,last_four,status) VALUES($1,$2,$3,$4,$5)',[a.id,crypto.randomUUID(),'Fixture Holder','4242',status]);
 for(const date of [now,now,now,before,end])await pool.query("INSERT INTO api_usage(business_id,method,path,status_code,duration_ms,created_at) VALUES($1,'GET','/v1/status',200,1,$2)",[a.id,date]);
 await ledger(b.id,'deposit',999,now);await ledger(c.id,'deposit',5,now);
 r=await get(a,'/api/deposit-overview?businessId='+b.id);
 assert.equal(r.data.balance.amount,'115.00');assert.equal(r.data.balance.opening,'100.00');assert.equal(r.data.balance.changePercent,15);pass('ledger balance and month-over-month change use real account amounts');
 assert.equal(r.data.stats.spentThisMonth,'30.00');pass('spent counts settled wallet outflows but excludes pending holds and failed operations');
 assert.equal(r.data.stats.totalCards,3);assert.equal(r.data.stats.activeCards,1);assert.equal(r.data.cards.length,3);pass('total cards and active cards are calculated independently');
 assert.equal(r.data.stats.transactionsThisMonth,4);assert.equal(r.data.apiUsage.requestsThisMonth,3);pass('monthly activity uses UTC boundaries and excludes other months');
 assert.equal(r.data.currencies[0].percent,100);assert.ok(r.data.currencies.slice(1).every(x=>x.amount==='0.00'&&x.percent===0&&!x.held));pass('USD-only wallet distribution is accurate');
 assert.equal(r.data.recentTransactions.length,5);assert.ok(r.data.recentTransactions.every(x=>x.amount!=='999.00'));assert.equal((await get(b)).data.balance.amount,'999.00');pass('another business and a query-string tenant override cannot leak account data');
 const all=(await get(a,'/api/transactions')).data.transactions;assert.ok(r.data.recentTransactions.every(recent=>all.some(t=>t.id===recent.id)));pass('View All transactions uses the same activity feed as the overview');
 assert.equal((await get(c)).data.balance.changePercent,null);pass('zero opening balance does not invent a growth percentage');
 await pool.query("UPDATE subscriptions SET plan='growth',status='active',selected_at=NOW(),period_start=NOW(),period_end=NOW()+INTERVAL '1 month' WHERE business_id=$1",[a.id]);
 r=await get(a);assert.equal(r.data.subscription.active,true);assert.equal(r.data.subscription.name,'Growth');assert.equal(r.data.subscription.monthlyPrice,'50.00');pass('active plan card uses its actual catalogue price');
 await pool.query("UPDATE subscriptions SET period_end=NOW()-INTERVAL '1 second' WHERE business_id=$1",[a.id]);
 assert.equal((await get(a)).data.subscription.active,false);pass('expired subscription is not advertised as active');
 assert.equal((await post(null)).status,401);assert.equal(subAccounts.length,0);pass('anonymous address generation is blocked');
 await pool.query("UPDATE businesses SET mobile_number='+50934123456',country='HT',state_region='Ouest',city='Port-au-Prince',residential_address='Fixture street' WHERE id=$1",[a.id]);
 await pool.query("UPDATE businesses SET mobile_number='+33612345678',country='FR',state_region='Ile-de-France',city='Paris',residential_address='Other fixture street' WHERE id=$1",[b.id]);
 r=await post(a,{businessId:b.id,phone:'override',country:'US',state:'override',city:'override',address:'override',profile:{phone:'nested override'}});
 assert.equal(r.status,200);assert.equal(subAccounts.length,1);
 assert.deepEqual(subAccounts[0],{firstname:'Deposit',lastname:'fixture',email:a.id+'@example.test',phone:'50934123456',country:'HT',state:'Ouest',city:'Port-au-Prince',address:'Fixture street'});
 pass('deposit creation reuses saved registration and ignores body profile or business overrides');
 assert.equal(JSON.stringify(r.data).includes('50934123456'),false);assert.equal((await get(a)).data.balance.amount,'115.00');pass('address creation returns no saved personal data and does not debit the wallet');
 const firstAddress=r.data.deposit_address.address;
 const stored=(await pool.query('SELECT phone,country,state,city,address FROM provider_accounts WHERE business_id=$1',[a.id])).rows[0];
 assert.deepEqual(stored,{phone:'50934123456',country:'HT',state:'Ouest',city:'Port-au-Prince',address:'Fixture street'});pass('provider account records the reused registration fields');
 r=await post(b);assert.equal(r.status,200);assert.equal(subAccounts[1].country,'FR');assert.equal(subAccounts[1].phone,'33612345678');assert.notEqual(r.data.deposit_address.address,firstAddress);pass('a second business uses only its own saved profile and provider account');
 const subCount=subAccounts.length;r=await post(c,{phone:'50934123456',country:'HT',state:'Ouest',city:'Port-au-Prince'});assert.equal(r.status,400);assert.match(r.data.error,/saved registration profile is incomplete.*support/i);assert.equal(subAccounts.length,subCount);pass('incomplete saved profiles stop safely instead of accepting repeated dashboard fields');
 await pool.query("UPDATE businesses SET mobile_number=NULL,country=NULL,state_region=NULL,city=NULL,residential_address=NULL WHERE id=$1",[a.id]);
 r=await post(a);assert.equal(r.status,200);assert.equal(r.data.deposit_address.address,firstAddress);assert.equal(subAccounts.length,subCount);assert.equal(generated.length,2);pass('an existing address is reused without requesting registration details or calling the provider again');
 await pool.query("INSERT INTO provider_accounts(business_id,provider_sub_id) VALUES($1,'legacy-deposit-fixture')",[c.id]);
 r=await post(c);assert.equal(r.status,200);assert.equal(subAccounts.length,subCount);assert.equal(generated.length,3);pass('legacy provider accounts can generate an address without asking for personal details again');
 await pool.query("UPDATE businesses SET status='suspended' WHERE id=$1",[a.id]);assert.equal((await get(a)).status,403);pass('suspended account cannot read the deposit dashboard');
 assert.equal((await post(a)).status,403);assert.equal(generated.length,3);pass('suspended accounts cannot generate or retrieve deposit addresses');
 const leap=monthWindow(new Date('2028-02-29T23:59:59Z'));assert.equal(leap.start.toISOString(),'2028-02-01T00:00:00.000Z');assert.equal(leap.end.toISOString(),'2028-03-01T00:00:00.000Z');pass('calendar window handles leap years');
 console.log('Deposit integration checks passed: '+passes);
}
run().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(async()=>{
 if(server)await new Promise(r=>server.close(r));
 for(const id of ids)await pool.query('DELETE FROM businesses WHERE id=$1',[id]).catch(()=>{});
 await pool.end();
});
