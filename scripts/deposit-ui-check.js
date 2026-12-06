const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {JSDOM}=require('jsdom');
const {PLANS}=require('../lib/subscriptions');
const empty={
 balance:{amount:'0.00',changePercent:0},stats:{totalCards:0,activeCards:0,transactionsThisMonth:0,spentThisMonth:'0.00'},
 currencies:['USD','USDT','BTC','Others'].map(code=>({code,amount:'0.00',percent:0})),currencyNote:'Balances are held in USD.',
 recentTransactions:[],cards:[],subscription:{active:false,name:'No Plan',monthlyPrice:'0.00'},
 apiUsage:{requestsThisMonth:0,percentUsed:null,rateLimit:{requests:120,windowSeconds:60,scope:'IP'}}
};
async function run(){
 const dom=new JSDOM(fs.readFileSync('views/dashboard.html','utf8'),{url:'https://example.test/dashboard',runScripts:'outside-only'});
 const w=dom.window,context=dom.getInternalVMContext(),evaluate=source=>vm.runInContext(source,context);
 const nativeTimeout=w.setTimeout.bind(w);w.setTimeout=(fn,ms,...args)=>nativeTimeout(fn,ms===3000?0:ms,...args);
 const $=s=>w.document.querySelector(s),tick=()=>new Promise(r=>setTimeout(r,0));
 let overview=empty,failOverview=false,depositAddress=null,failAddress=false;const calls=[];
 w.confirm=()=>true;evaluate(fs.readFileSync('public/common.js','utf8'));
 w.fetch=async(url,options={})=>{
  calls.push({url,method:options.method||'GET',body:options.body});let data={};
  if(url==='/api/wallet/deposit-address'){
   if(failAddress)return {ok:false,status:400,json:async()=>({error:'Your saved registration profile is incomplete. Please contact support.'})};
   depositAddress={token:'USDT',chain:'trc20',address:'Tfixture-address',mode:'manual',intentId:'fixture-intent',expiresAt:new Date(Date.now()+86400000).toISOString()};data={deposit_address:depositAddress};
  }
  if(url==='/api/deposit-overview'){if(failOverview)return {ok:false,status:500,json:async()=>({error:'Overview unavailable'})};data=overview;}
  if(url==='/api/auth/me')data={user:{name:'Test'}};
  if(url==='/api/dashboard')data={business:{status:'pending'},stats:{keys:0,kyc:{total:0,approved:0},cards:0,requests30d:0},providerMode:'sandbox'};
  if(url==='/api/subscription')data={subscription:null,plans:PLANS,walletBalance:'0.00',cardsUsed:0,payments:[]};
  if(url==='/api/activity')data={activity:[]};
  if(url==='/api/transactions')data={transactions:[]};
  if(url==='/api/cards')data={cards:[]};
  if(url==='/api/customers')data={customers:[]};
  if(url==='/api/wallet/balance')data={balance:overview.balance.amount};
  if(url==='/api/wallet/deposits')data={mode:'manual',requests:[],deposits:[],addresses:[]};
  if(url==='/api/wallet/ledger')data={ledger:[]};
  return {ok:true,status:200,json:async()=>data};
 };
 for(const path of ['views/subscription.js','views/deposit.js','views/dashboard.js'])evaluate(fs.readFileSync(path,'utf8'));
 $('[data-page="wallet"]').click();await tick();
 assert.equal($('#page-wallet').classList.contains('active'),true);
 for(const label of ['Total Balance','Total Cards','Total Transactions','Total Spent','Balance Overview','Balance by Currency','Recent Transactions','Your Cards','Subscription','API Usage'])assert.ok($('#page-wallet').textContent.includes(label),label);
 assert.equal($('#walletBalance').textContent,'$0.00');assert.equal($('#depositRecentTransactions').querySelector('b').textContent,'No transactions yet');
 assert.equal($('#depositRecentCards').querySelector('b').textContent,'No cards yet');assert.equal($('#depositSubscriptionTitle').textContent,'No Active Plan');
 assert.equal($('#depositFundingModal').classList.contains('hidden'),true);
 assert.equal($('#addrForm').closest('#depositFundingModal')!==null,true);
 assert.ok(!$('#depositBalanceTrend').textContent.includes('12.4'));assert.ok(!$('#depositCurrencyRows').textContent.includes('94.1'));
 assert.equal($('#depositApiPercent').textContent,'Monthly request quota not configured.');
 overview={...empty,balance:{amount:'115.00',changePercent:15},stats:{totalCards:3,activeCards:1,transactionsThisMonth:4,spentThisMonth:'30.00'},currencies:[{code:'USD',amount:'115.00',percent:100},...empty.currencies.slice(1)],subscription:{active:true,name:'Growth',monthlyPrice:'50.00',periodEnd:'2027-01-01T00:00:00Z'},cards:[{cardholder_name:'<img src=x onerror=alert(1)>',last_four:'4242',status:'active',currency:'USD',balance:'10.00'}],recentTransactions:[{type:'subscription',amount:'50.00',currency:'USD',status:'succeeded',created_at:'2026-12-01T12:00:00Z'}]};
 await evaluate('loadWallet()');
 assert.equal($('#walletBalance').textContent,'$115.00');assert.equal($('#depositBalanceTrend').textContent,'↑ 15.0% from last month');
 assert.equal($('#depositTotalSpent').textContent,'$30.00');assert.equal($('#depositSubscriptionTitle').textContent,'Growth Plan');assert.equal($('#depositSubscriptionPrice').textContent,'$50.00');
 assert.ok($('#depositRecentCards').textContent.includes('<img'));assert.equal($('#depositRecentCards img'),null);
 for(const page of ['transactions','cards','subscription','usage']){
  $('[data-deposit-page="'+page+'"]').click();await tick();
  assert.equal($('#page-'+page).classList.contains('active'),true,'View All navigates to '+page);
 }
 $('[data-page="wallet"]').click();await tick();$('#openDepositFunding').focus();$('#openDepositFunding').click();await tick();
 assert.equal($('#depositFundingModal').classList.contains('hidden'),false);assert.equal($('#addrForm').classList.contains('hidden'),false);
 assert.equal(w.document.activeElement.id,'closeDepositFunding');
 w.document.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
 assert.equal($('#depositFundingModal').classList.contains('hidden'),true);assert.equal(w.document.activeElement.id,'openDepositFunding');
 assert.equal(calls.filter(x=>x.method!=='GET').length,0,'Loading and opening funding do not initiate payments or address creation');
 $('#openDepositFunding').click();await tick();
 assert.equal($('#addrForm').querySelectorAll('[name=phone],[name=country],[name=state],[name=city],[name=address]').length,0,'Deposit never asks for existing personal details again');
 assert.equal($('#depositNetwork').options.length,2);
 const addressButton=$('#addrForm button[type="submit"]');
 $('#addrForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
 assert.equal(addressButton.disabled,true);
 $('#addrForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
 await tick();await tick();
 const submitted=calls.filter(x=>x.method==='POST');assert.equal(submitted.length,1,'A double click cannot send two concurrent requests');
 assert.equal(submitted[0].url,'/api/wallet/deposit-address');assert.deepEqual(JSON.parse(submitted[0].body),{token:'USDT',chain:'trc20'});
 assert.equal($('#manualTxForm').classList.contains('hidden'),false);assert.match($('#addrBox').textContent,/Tfixture-address/);assert.equal(addressButton.disabled,false);
 depositAddress=null;failAddress=true;await evaluate('loadWallet()');
 $('#addrForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();
 assert.equal($('#depositFundingError').classList.contains('hidden'),false);assert.match($('#depositFundingError').textContent,/contact support/i);assert.equal(addressButton.disabled,false);
 failOverview=true;await assert.rejects(()=>evaluate('loadWallet()'));assert.equal($('#depositOverviewError').textContent,'Overview unavailable');assert.equal($('#depositOverviewError').classList.contains('hidden'),false);
 assert.equal($('#page-wallet').getAttribute('aria-busy'),'false');
 dom.window.close();
 console.log('PASS Deposit DOM: sections, real metrics, escaped records, navigation, modal/keyboard/focus, read-only loading, no repeated personal fields, explicit address creation without PII, double-submit guard and error states');
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>require('../lib/db').pool.end());
