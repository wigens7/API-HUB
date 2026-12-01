const { scoped } = require('./db');
const S = require('./subscriptions');
const PARTNER_RATE_LIMIT={requests:120,windowSeconds:60,scope:'IP'};
const ACTIVITY_SQL=`SELECT id::text AS id,type,amount,currency,status,created_at,provider_reference FROM transactions WHERE business_id=$1
 UNION ALL SELECT 'wallet:'||id::text AS id,entry_type AS type,ABS(amount) AS amount,currency,'succeeded' AS status,created_at,NULL::text AS provider_reference FROM ledger_entries WHERE business_id=$1 AND entry_type IN ('deposit','subscription')`;
const money=value=>Number(value||0).toFixed(2);
function monthWindow(now=new Date()){
 return {start:new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1)),end:new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+1,1))};
}
// Read only: never calls the provider, generates an address, or changes the ledger.
async function depositOverview(businessId,now=new Date()){
 const {start,end}=monthWindow(now);
 return scoped({businessId},async c=>{
  const wallet=(await c.query(`SELECT COALESCE(SUM(l.amount),0)::text AS balance,
   COALESCE(SUM(l.amount) FILTER(WHERE l.created_at<$2),0)::text AS opening,
   COALESCE(SUM(-l.amount) FILTER(WHERE l.amount<0 AND l.created_at>=$2 AND l.created_at<$3
    AND (l.ref_type='subscription_payment' OR o.status='succeeded')),0)::text AS spent
   FROM ledger_entries l LEFT JOIN card_operations o ON o.business_id=l.business_id AND o.id::text=l.ref_id AND l.ref_type='card_operation'
   WHERE l.business_id=$1`,[businessId,start,end])).rows[0];
  const cardStats=(await c.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE lower(status)='active')::int AS active FROM cards WHERE business_id=$1",[businessId])).rows[0];
  const transactionCount=(await c.query('SELECT COUNT(*)::int AS total FROM ('+ACTIVITY_SQL+') a WHERE created_at>=$2 AND created_at<$3',[businessId,start,end])).rows[0].total;
  const recent=(await c.query('SELECT * FROM ('+ACTIVITY_SQL+') a ORDER BY created_at DESC,id DESC LIMIT 5',[businessId])).rows;
  const cards=(await c.query('SELECT id,cardholder_name,last_four,brand,status,provider_balance AS balance,currency,created_at FROM cards WHERE business_id=$1 ORDER BY created_at DESC LIMIT 3',[businessId])).rows;
  const usage=(await c.query('SELECT COUNT(*)::int AS total FROM api_usage WHERE business_id=$1 AND created_at>=$2 AND created_at<$3',[businessId,start,end])).rows[0].total;
  const subscription=(await c.query('SELECT * FROM subscriptions WHERE business_id=$1',[businessId])).rows[0];
  const active=S.isActive(subscription),plan=active?S.planById(subscription.plan):null;
  const balance=Number(wallet.balance),opening=Number(wallet.opening);
  const percentage=opening===0?(balance===0?0:null):Math.round((balance-opening)/Math.abs(opening)*1000)/10;
  return {
   period:{start,end,label:'This Month',timezone:'UTC'},
   balance:{amount:money(balance),currency:'USD',opening:money(opening),changePercent:percentage},
   stats:{totalCards:cardStats.total,activeCards:cardStats.active,transactionsThisMonth:transactionCount,spentThisMonth:money(wallet.spent),
    spentDescription:'Settled USD wallet debits for card funding and subscriptions, not merchant card purchases.'},
   currencies:[{code:'USD',amount:money(balance),percent:balance===0?0:100,held:true},...['USDT','BTC','Others'].map(code=>({code,amount:'0.00',percent:0,held:false}))],
   currencyNote:'Balances are held in USD. USDT deposits are credited in USD after confirmation; separate USDT, BTC and other balances are not held.',
   recentTransactions:recent.map(t=>({...t,amount:money(t.amount)})),
   cards:cards.map(card=>({...card,balance:card.balance===null?null:money(card.balance)})),
   subscription:{...S.view(subscription),active,name:plan?plan.name:'No Plan',monthlyPrice:plan?money(plan.priceCents/100):'0.00'},
   apiUsage:{requestsThisMonth:usage,monthlyRequestLimit:null,percentUsed:null,rateLimit:PARTNER_RATE_LIMIT,enabled:active}
  };
 });
}
module.exports={depositOverview,monthWindow,PARTNER_RATE_LIMIT,ACTIVITY_SQL};
