// Real DOM regression checks in jsdom; no production credentials or browser session required.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {JSDOM}=require('jsdom');
const {PLANS}=require('../lib/subscriptions');
async function run(){
 const dom=new JSDOM(fs.readFileSync('views/dashboard.html','utf8'),{url:'https://example.test/dashboard',runScripts:'outside-only'});
 const w=dom.window;let active=false,checkoutCount=0;const visited=[],posted=[];
 w.confirm=()=>true;w.console=console;
 // Common helpers run unchanged; only network responses are replaced.
 const context=dom.getInternalVMContext();
 const evaluate=source=>vm.runInContext(source,context);
 evaluate(fs.readFileSync('public/common.js','utf8'));
 w.fetch=async(url,options={})=>{
  const body=options.body?JSON.parse(options.body):null;
  if(url==='/api/subscription/checkout'){checkoutCount++;posted.push({body,headers:options.headers});active=true;}
  let data={};
  if(url==='/api/auth/me')data={user:{name:'Tester'}};
  if(url==='/api/dashboard')data={business:{status:'pending'},stats:{keys:0,kyc:{total:0,approved:0},cards:0,requests30d:0},providerMode:'sandbox'};
  if(url==='/api/subscription')data={subscription:active?{active:true,plan:'growth',autoRenew:false,periodEnd:'2027-01-01T00:00:00Z'}:null,plans:PLANS,walletBalance:active?'50.00':'100.00',cardsUsed:0,payments:[]};
  if(url==='/api/subscription/checkout')data={subscription:{active:true}};
  if(url==='/api/business/verification')data={verification:null};
  if(url==='/api/auth/countries')data={countries:[{code:'HT',name:'Haiti',alpha3:'HTI',callingCode:'509'}]};
  visited.push(url);return {ok:true,status:200,json:async()=>data};
 };
 evaluate(fs.readFileSync('views/subscription.js','utf8'));
 evaluate(fs.readFileSync('views/deposit.js','utf8'));
 evaluate(fs.readFileSync('views/dashboard.js','utf8'));
 const $=s=>w.document.querySelector(s);
 // Subscription is not nested within the hidden legacy docs page.
 assert.equal($('#page-subscription').parentElement.className,'content');
 await evaluate('loadSubscription()');
 assert.equal(w.document.querySelectorAll('[data-subscribe-plan]').length,4);
 assert.equal($('#subscriptionPlanBadge').textContent,'No Active Plan');
 assert.match($('#subscriptionPlans').textContent,/200 cards/);assert.match($('#subscriptionPlans').textContent,/5,000 cards/);
 await evaluate('loadKeys()');
 assert.equal($('#businessVerificationForm').classList.contains('hidden'),true);
 assert.ok($('#chooseSubscriptionPlan'));assert.equal(visited.includes('/api/business/verification'),false);
 $('#chooseSubscriptionPlan').click();await new Promise(resolve=>setTimeout(resolve,0));
 assert.equal($('#page-subscription').classList.contains('active'),true);
 assert.equal($('#subscriptionAutoRenew').checked,false);
 const clicked=evaluate("chooseSubscription('growth')");await clicked;
 assert.equal(checkoutCount,1);assert.equal(posted[0].body.acceptedTerms,true);assert.equal(posted[0].body.autoRenew,false);
 assert.ok(posted[0].headers['Idempotency-Key']);
 assert.equal($('#continueBusinessVerification').classList.contains('hidden'),false);
 await evaluate('loadKeys()');assert.equal($('#businessVerificationForm').classList.contains('hidden'),false);
 $('#createCardholderBtn').click();await new Promise(resolve=>setTimeout(resolve,0));
 assert.equal($('#cardholderFormView').classList.contains('hidden'),false);assert.equal($('#cardholderDialCode').textContent,'+509');
 $('#backToCardRecords').click();assert.equal($('#cardsRecordsView').classList.contains('hidden'),false);
 console.log('PASS subscription DOM: four plans, independent page visibility, pre-subscription gate, wallet checkout headers/consent, unlocked business form, and cardholder regression');
 dom.window.close();
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>require('../lib/db').pool.end());
