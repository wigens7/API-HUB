// Prices and activation are server-owned. Wallet and subscription locks serialize all charges.
const crypto = require('node:crypto');
const { pool, UUID_RE } = require('./db');
const fail = (status, message) => Object.assign(new Error(message), { status });
const PLANS = [
 {id:'starter',name:'Starter',priceCents:0,cardLimit:200,description:'For startups and businesses beginning their card issuing integration.',features:['Production card API access after business approval','Sandbox environment','Card creation & management APIs','Webhook access','Standard support'],creationFee:'$2.50 + 2.00%',fundingFee:'$1.50 + 2.00%',nonReloadableFee:'$2.00 + 2.00%'},
 {id:'growth',name:'Growth',priceCents:5000,cardLimit:5000,description:'For growing fintechs and platforms with higher card issuing volume.',features:['Everything in Starter','Higher API usage allowance','Webhooks & transaction events','Priority support'],creationFee:'$2.50 + 1.50%',fundingFee:'$1.50 + 1.50%',nonReloadableFee:'$2.00 + 1.25%'},
 {id:'scale',name:'Scale',priceCents:10000,cardLimit:null,description:'For established platforms that need unrestricted card issuing volume.',features:['Everything in Growth','Unlimited card creation','Higher API rate limits','Advanced card controls','Priority technical support'],creationFee:'$2.50 + 1.25%',fundingFee:'$1.50 + 1.25%',nonReloadableFee:'$2.00 + 1.00%'},
 {id:'pro',name:'Pro',priceCents:50000,cardLimit:null,description:'Enterprise-grade infrastructure for high-volume businesses and strategic partners.',features:['Everything in Scale','Unlimited card creation','Custom API rate limits','Negotiated commercial pricing','Dedicated account support','Priority technical escalation'],creationFee:'$2.50 + 1.10%',fundingFee:'$1.50 + 1.10%',nonReloadableFee:'$2.00 + 0.75%'}
];
const schema = `
CREATE TABLE IF NOT EXISTS plan_prices (plan TEXT PRIMARY KEY CHECK(plan IN ('starter','growth','scale','pro')), price_cents INTEGER NOT NULL CHECK(price_cents>=0 AND price_cents<=100000000), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_plan_check;
UPDATE subscriptions SET plan=CASE WHEN plan='free' THEN 'starter' ELSE 'pro' END WHERE plan IN ('free','enterprise');
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_plan_check CHECK(plan IN ('starter','growth','scale','pro'));
ALTER TABLE subscriptions ALTER COLUMN plan SET DEFAULT 'starter';
ALTER TABLE subscriptions ALTER COLUMN status SET DEFAULT 'paused';
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS selected_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS period_start TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS period_end TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS auto_renew BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS subscription_payments (
 id UUID PRIMARY KEY, business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 idempotency_key TEXT NOT NULL, plan TEXT NOT NULL CHECK(plan IN ('starter','growth','scale','pro')),
 amount_cents INTEGER NOT NULL CHECK(amount_cents>=0), period_start TIMESTAMPTZ NOT NULL,period_end TIMESTAMPTZ NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(business_id,idempotency_key)
);
CREATE INDEX IF NOT EXISTS subscriptions_due_idx ON subscriptions(period_end) WHERE auto_renew;
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_entry_type_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_entry_type_check CHECK(entry_type IN ('deposit','card_fund','card_withdraw','refund','subscription','admin_adjustment'));
`;
// Billing writes are deliberately unavailable to the ordinary tenant SQL role.
const security = `
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='zytrelix_billing') THEN CREATE ROLE zytrelix_billing NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF;
END $$;
GRANT zytrelix_billing TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO zytrelix_billing;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM zytrelix_billing;
${['subscriptions','subscription_payments','wallets','ledger_entries','audit_logs'].map(t=>`
DROP POLICY IF EXISTS billing_isolation ON ${t};
CREATE POLICY billing_isolation ON ${t} FOR ALL TO zytrelix_billing USING(business_id=NULLIF(current_setting('app.business_id',true),'')::uuid) WITH CHECK(business_id=NULLIF(current_setting('app.business_id',true),'')::uuid);`).join('\n')}
DROP POLICY IF EXISTS billing_business ON businesses;
CREATE POLICY billing_business ON businesses FOR SELECT TO zytrelix_billing USING(id=NULLIF(current_setting('app.business_id',true),'')::uuid);
GRANT SELECT(id,status) ON businesses TO zytrelix_billing;
GRANT SELECT,INSERT,UPDATE ON subscriptions TO zytrelix_billing;
GRANT SELECT,INSERT ON subscription_payments,ledger_entries,audit_logs TO zytrelix_billing;
GRANT SELECT,INSERT,UPDATE(currency) ON wallets TO zytrelix_billing;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO zytrelix_billing;
`;
async function billingDb(businessId,fn){
 if(!UUID_RE.test(String(businessId||'')))throw fail(403,'Tenant context missing.');
 const c=await pool.connect();
 try{
  await c.query('BEGIN');await c.query('SET LOCAL ROLE zytrelix_billing');
  await c.query("SELECT set_config('app.business_id',$1,true)",[businessId]);
  const result=await fn(c);await c.query('COMMIT');return result;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
const planById = id => PLANS.find(p=>p.id===id);
const isActive = row => Boolean(row && planById(row.plan) && row.status==='active' && row.selected_at && row.period_end && new Date(row.period_end).getTime()>Date.now());
function addMonth(date) {
 const next=new Date(date),day=next.getUTCDate();next.setUTCDate(1);next.setUTCMonth(next.getUTCMonth()+1);
 const last=new Date(Date.UTC(next.getUTCFullYear(),next.getUTCMonth()+1,0)).getUTCDate();next.setUTCDate(Math.min(day,last));return next;
}
function view(row) {
 if(!row)return null;
 return {plan:row.plan,status:isActive(row)?'active':(row.status==='active'?'expired':row.status),active:isActive(row),selectedAt:row.selected_at,periodStart:row.period_start,periodEnd:row.period_end,autoRenew:row.auto_renew,updated_at:row.updated_at};
}
async function requireActive(c,businessId) {
 const row=(await c.query('SELECT * FROM subscriptions WHERE business_id=$1',[businessId])).rows[0];
 if(!isActive(row))throw fail(402,'Choose and activate a subscription plan before submitting business information or using the card API.');
 return row;
}
async function walletLock(c,businessId) {
 await c.query('INSERT INTO wallets(business_id) VALUES($1) ON CONFLICT DO NOTHING',[businessId]);
 await c.query('SELECT 1 FROM wallets WHERE business_id=$1 FOR UPDATE',[businessId]);
}
async function balanceCents(c,businessId) {
 const q=await c.query('SELECT (COALESCE(SUM(amount),0)*100)::bigint AS cents FROM ledger_entries WHERE business_id=$1',[businessId]);
 const n=Number(q.rows[0].cents);if(!Number.isSafeInteger(n))throw fail(409,'Wallet balance cannot be processed safely.');return n;
}
async function billPeriod(c,businessId,plan,{key,autoRenew,start=new Date()}) {
 const cents=await balanceCents(c,businessId);
 if(cents<plan.priceCents)throw fail(402,'Insufficient USD wallet balance. Deposit funds before choosing this plan.');
 const id=crypto.randomUUID(),end=addMonth(start);
 await c.query('INSERT INTO subscription_payments(id,business_id,idempotency_key,plan,amount_cents,period_start,period_end) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,businessId,key,plan.id,plan.priceCents,start,end]);
 if(plan.priceCents)await c.query("INSERT INTO ledger_entries(business_id,entry_type,amount,ref_type,ref_id) VALUES($1,'subscription',$2,'subscription_payment',$3)",[businessId,(-plan.priceCents/100).toFixed(2),id]);
 const q=await c.query("UPDATE subscriptions SET plan=$2,status='active',selected_at=COALESCE(selected_at,$3),period_start=$3,period_end=$4,auto_renew=$5,updated_at=NOW() WHERE business_id=$1 RETURNING *",[businessId,plan.id,start,end,autoRenew]);
 await c.query("INSERT INTO audit_logs(business_id,action,details) VALUES($1,'subscription.wallet_billed',$2)",[businessId,JSON.stringify({plan:plan.id,amountCents:plan.priceCents,paymentId:id,autoRenew})]);
 return {subscription:view(q.rows[0]),payment:{id,amountCents:plan.priceCents,plan:plan.id,periodStart:start,periodEnd:end},balance:((cents-plan.priceCents)/100).toFixed(2)};
}
async function checkout(businessId,{plan:planId,idempotencyKey,acceptedTerms,autoRenew}) {
 const plan=planById(planId);if(!plan)throw fail(400,'Select a valid subscription plan.');
 if(acceptedTerms!==true||typeof autoRenew!=='boolean')throw fail(400,'Confirm the subscription price and renewal preference.');
 if(typeof idempotencyKey!=='string'||!/^[A-Za-z0-9_.:-]{8,128}$/.test(idempotencyKey))throw fail(400,'A valid Idempotency-Key is required.');
 return billingDb(businessId,async c=>{
  await walletLock(c,businessId);
  await c.query('INSERT INTO subscriptions(business_id) VALUES($1) ON CONFLICT DO NOTHING',[businessId]);
  const row=(await c.query('SELECT * FROM subscriptions WHERE business_id=$1 FOR UPDATE',[businessId])).rows[0];
  const prior=(await c.query('SELECT * FROM subscription_payments WHERE business_id=$1 AND idempotency_key=$2',[businessId,idempotencyKey])).rows[0];
  if(prior){if(prior.plan!==planId)throw fail(409,'This request key was used for another plan.');return {subscription:view(row),payment:{id:prior.id,amountCents:prior.amount_cents,plan:prior.plan,periodStart:prior.period_start,periodEnd:prior.period_end},replay:true,balance:((await balanceCents(c,businessId))/100).toFixed(2)};}
  if(isActive(row)){if(row.plan!==planId)throw fail(409,'A plan is already active. Turn off auto-renew and choose another plan after the current period ends.');return {subscription:view(row),alreadyActive:true,balance:((await balanceCents(c,businessId))/100).toFixed(2)};}
  return billPeriod(c,businessId,plan,{key:idempotencyKey,autoRenew});
 });
}
async function setRenewal(businessId,enabled) {
 if(typeof enabled!=='boolean')throw fail(400,'enabled must be true or false.');
 return billingDb(businessId,async c=>{
  await walletLock(c,businessId);
  const row=(await c.query('SELECT * FROM subscriptions WHERE business_id=$1 FOR UPDATE',[businessId])).rows[0];
  if(!isActive(row))throw fail(409,'Activate a plan before updating renewal.');
  const q=await c.query('UPDATE subscriptions SET auto_renew=$2,updated_at=NOW() WHERE business_id=$1 RETURNING *',[businessId,enabled]);
  await c.query("INSERT INTO audit_logs(business_id,action,details) VALUES($1,'subscription.renewal_changed',$2)",[businessId,JSON.stringify({enabled})]);
  return view(q.rows[0]);
 });
}
async function renewOne(businessId) {
 return billingDb(businessId,async c=>{
  await walletLock(c,businessId);
  const row=(await c.query('SELECT * FROM subscriptions WHERE business_id=$1 FOR UPDATE',[businessId])).rows[0];
  if(!row||!row.auto_renew||!row.selected_at||!row.period_end||new Date(row.period_end)>new Date()||!['active','paused'].includes(row.status))return {skipped:true};
  // Suspended businesses are not charged by the background worker.
  const business=(await c.query('SELECT status FROM businesses WHERE id=$1',[businessId])).rows[0];
  if(!business||business.status==='suspended')return {skipped:true};
  const plan=planById(row.plan);if(!plan)return {skipped:true};
  if((await balanceCents(c,businessId))<plan.priceCents){await c.query("UPDATE subscriptions SET status='paused',updated_at=NOW() WHERE business_id=$1",[businessId]);return {paused:true};}
  // Start at actual renewal time; never charge missed months retroactively.
  return billPeriod(c,businessId,plan,{key:'renew:'+new Date(row.period_end).toISOString(),autoRenew:true});
 });
}
async function renewDue() {
 const q=await pool.query("SELECT s.business_id FROM subscriptions s JOIN businesses b ON b.id=s.business_id WHERE s.auto_renew AND s.selected_at IS NOT NULL AND s.period_end<=NOW() AND s.status IN ('active','paused') AND b.status<>'suspended' ORDER BY s.updated_at LIMIT 100");
 for(const row of q.rows){try{await renewOne(row.business_id);}catch(e){console.error('Subscription renewal failed:',e.status||'internal');}}
}
function startRenewals(){const timer=setInterval(()=>renewDue().catch(()=>console.error('Subscription renewal scan failed')),60000);timer.unref();renewDue().catch(()=>{});}
// Called under the SAME wallet lock as operation creation to reserve quota atomically.
async function assertCardQuota(c,businessId) {
 const sub=await requireActive(c,businessId),plan=planById(sub.plan);if(plan.cardLimit===null)return;
 const q=await c.query("SELECT COUNT(*)::int AS n FROM card_operations WHERE business_id=$1 AND op_type='create' AND status IN ('pending','unknown','succeeded') AND created_at>=$2 AND created_at<$3",[businessId,sub.period_start,sub.period_end]);
 if(q.rows[0].n>=plan.cardLimit)throw fail(403,'Your monthly card creation limit has been reached.');
}
// Admin-set prices override the defaults above; loaded at startup and after each change.
async function loadPrices(){const q=await pool.query('SELECT plan,price_cents FROM plan_prices');for(const r of q.rows){const p=planById(r.plan);if(p)p.priceCents=r.price_cents;}}
async function setPrice(plan,priceCents){
 const p=planById(plan);if(!p)throw fail(400,'Invalid plan.');
 if(!Number.isInteger(priceCents)||priceCents<0||priceCents>100000000)throw fail(400,'Price must be a whole number of cents between 0 and 1,000,000.00.');
 await pool.query('INSERT INTO plan_prices(plan,price_cents) VALUES($1,$2) ON CONFLICT(plan) DO UPDATE SET price_cents=$2,updated_at=NOW()',[plan,priceCents]);
 p.priceCents=priceCents;return p;
}
module.exports={loadPrices,setPrice,PLANS,schema,security,planById,isActive,addMonth,view,requireActive,checkout,setRenewal,renewOne,renewDue,startRenewals,assertCardQuota};
