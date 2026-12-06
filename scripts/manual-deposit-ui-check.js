const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{JSDOM}=require('jsdom');
const TRON='TMo8fkUp5ma5UhRAKLkF6dRbXYs9euq2sc',BSC='0x8312a3f6cb9040ff61d154482a14649fe815a1ba',hash='a'.repeat(64);
const tick=()=>new Promise(r=>setTimeout(r,0)),read=path=>fs.readFileSync(path,'utf8');
const emptyOverview={balance:{amount:'0.00',changePercent:0},stats:{totalCards:0,activeCards:0,transactionsThisMonth:0,spentThisMonth:'0.00'},currencies:[],currencyNote:'USD wallet',recentTransactions:[],cards:[],subscription:{active:false,name:'No Plan',monthlyPrice:'0.00'},apiUsage:{requestsThisMonth:0,percentUsed:null,rateLimit:{requests:120,windowSeconds:60,scope:'IP'}}};
async function customer(){
 const dom=new JSDOM(read('views/dashboard.html'),{url:'https://example.test/dashboard',runScripts:'outside-only'}),w=dom.window,context=dom.getInternalVMContext(),evaluate=s=>vm.runInContext(s,context),$=s=>w.document.querySelector(s),calls=[],timers=[],requests=[];
 const nativeTimeout=w.setTimeout.bind(w);w.setTimeout=(fn,ms,...args)=>{if(ms===3000){timers.push(()=>fn(...args));return 123;}return nativeTimeout(fn,ms,...args);};
 const release=async()=>{while(timers.length)timers.shift()();await tick();await tick();};
 evaluate(read('public/common.js'));
 w.fetch=async(url,options={})=>{
  const body=options.body?JSON.parse(options.body):{};calls.push({url,method:options.method||'GET',body});
  let data={};
  if(url==='/api/auth/me')data={user:{name:'Test'}};
  if(url==='/api/dashboard')data={business:{status:'pending'},stats:{keys:0,kyc:{total:0,approved:0},cards:0,requests30d:0},providerMode:'production'};
  if(url==='/api/deposit-overview')data=emptyOverview;
  if(url==='/api/wallet/balance')data={balance:'0.00'};
  if(url==='/api/wallet/deposits')data={mode:'manual',addresses:[],deposits:[],requests};
  if(url==='/api/wallet/ledger')data={ledger:[]};
  if(url==='/api/wallet/deposit-address')data={deposit_address:{mode:'manual',chain:body.chain,token:'USDT',address:body.chain==='trc20'?TRON:BSC,intentId:body.chain+'-intent',expiresAt:new Date(Date.now()+86400000).toISOString(),readyAfterMs:3000,approvalRequired:true}};
  if(url==='/api/wallet/deposit-requests'){const row={id:'request',chain:'bep20',txid:body.txid,address:BSC,gross_amount:'20',credited_amount:'20.00',status:'pending',explorer_url:'https://bscscan.com/tx/0x'+body.txid};requests.push(row);data={request:row};}
  return {ok:true,status:200,json:async()=>data};
 };
 for(const file of ['views/subscription.js','views/deposit.js','views/dashboard.js'])evaluate(read(file));
 $('[data-page=wallet]').click();await tick();$('#openDepositFunding').click();await tick();
 assert.equal(calls.filter(x=>x.method!=='GET').length,0);assert.equal($('#depositNetwork').value,'trc20');
 assert.deepEqual([...$('#depositNetwork').options].map(x=>x.value),['trc20','bep20']);
 $('#addrForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));$('#addrForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();
 assert.equal(calls.filter(x=>x.url==='/api/wallet/deposit-address').length,1);assert.equal($('#addrBox code'),null);assert.match($('#addrBox').textContent,/3 seconds/);assert.equal($('#depositNetwork').disabled,true);assert.equal(timers.length,1);
 await release();assert.equal($('#addrBox code').textContent,TRON);assert.equal($('#manualTxForm').classList.contains('hidden'),false);
 $('#depositNetwork').value='bep20';$('#depositNetwork').dispatchEvent(new w.Event('change'));assert.equal($('#addrBox code'),null);assert.equal($('#manualTxForm').classList.contains('hidden'),true);
 $('#addrForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();$('#closeDepositFunding').click();await release();
 assert.equal($('#depositFundingModal').classList.contains('hidden'),true);assert.equal($('#addrBox code'),null,'A late response after close must not reveal a stale network address');
 $('#openDepositFunding').click();await tick();$('#addrForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();assert.equal($('#addrBox code'),null);await release();
 assert.equal($('#addrBox code').textContent,BSC);assert.equal($('#addrBox').textContent.includes(TRON),false);
 const before=calls.filter(x=>x.url==='/api/wallet/deposit-requests').length;
 $('#manualDepositTxid').value='bad';$('#manualTxForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();
 $('#manualDepositTxid').value=hash;$('#manualTxForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();
 assert.equal(calls.filter(x=>x.url==='/api/wallet/deposit-requests').length,before);
 $('#manualDepositOwner').checked=true;$('#manualTxForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));$('#manualTxForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();await tick();
 const submitted=calls.filter(x=>x.url==='/api/wallet/deposit-requests');assert.equal(submitted.length,before+1);assert.deepEqual(submitted.at(-1).body,{intentId:'bep20-intent',txid:hash,ownsTransfer:true});
 assert.match($('#manualDepositNotice').textContent,/pending administrator approval/);assert.equal($('#walletBalance').textContent,'$0.00');assert.equal($('#manualDepositRows td:nth-child(3)').textContent,'—');assert.equal($('#submitManualDeposit').disabled,false);
 dom.window.close();
 console.log('PASS Manual customer DOM: exact networks/wallets, three-second delay before address reveal, duplicate generation, network switching, cancelled response, required TXID/ownership, single submission, pending history and no premature credit');
}
async function admin(){
 const dom=new JSDOM(read('views/admin.html'),{url:'https://example.test/admin',runScripts:'outside-only'}),w=dom.window,context=dom.getInternalVMContext(),evaluate=s=>vm.runInContext(s,context),$=s=>w.document.querySelector(s),calls=[];
 const rows=[{id:'one',business_name:'<img src=x onerror=alert(1)>',business_email:'test@example.test',chain:'trc20',txid:hash,address:TRON,sender:'TVerifiedSender',gross_amount:'10.123456',credited_amount:'10.12',status:'pending',block_time:new Date().toISOString(),explorer_url:'https://tronscan.org/#/transaction/'+hash},{id:'two',business_name:'Other customer',business_email:'other@example.test',chain:'bep20',txid:'b'.repeat(64),address:BSC,sender:'0x'+'1'.repeat(40),gross_amount:'20',credited_amount:'20.00',status:'pending',block_time:new Date().toISOString(),explorer_url:'https://bscscan.com/tx/0x'+'b'.repeat(64)}];
 let fail=false;evaluate(read('public/common.js'));
 w.fetch=async(url,options={})=>{
  const body=options.body?JSON.parse(options.body):{};calls.push({url,method:options.method||'GET',body});let data={};
  if(url==='/api/auth/me')data={user:{name:'Admin'}};
  if(url==='/api/admin/dashboard')data={stats:{businesses:{total:0,active:0,pending:0,suspended:0},kyc:{total:0,pending:0},transactions:0,cards:0,requests30d:0,activeKeys:0},provider:{configured:false,mode:'production'}};
  if(url==='/api/admin/finance')data={providerBalance:null,ledgerTotal:'10.12',unresolvedOperations:0,productionEnabled:false,businesses:[]};
  if(url==='/api/admin/businesses')data={businesses:[]};
  if(url==='/api/admin/card-operations')data={operations:[]};
  if(url==='/api/admin/deposits')data={deposits:[]};
  if(url==='/api/admin/webhook-events')data={events:[]};
  if(url==='/api/admin/deposit-requests')data={requests:rows};
  if(url.endsWith('/review')){
   if(fail)return {ok:false,status:503,json:async()=>({error:'Blockchain verification unavailable.'})};
   const id=url.split('/').at(-2),row=rows.find(x=>x.id===id);row.status=body.decision;row.review_note=body.note;row.reviewed_at=new Date().toISOString();data={request:row};
  }
  return {ok:true,status:200,json:async()=>data};
 };
 evaluate(read('views/admin.js'));$('[data-page=finance]').click();await tick();await tick();
 assert.ok($('#manualAdminRows').textContent.includes('<img'));assert.equal($('#manualAdminRows img'),null);assert.equal(calls.filter(x=>x.method!=='GET').length,0);
 const open=$('[data-manual-id=one][data-decision=approved]');open.click();
 assert.equal($('#manualReviewModal').classList.contains('hidden'),false);assert.equal($('#manualReviewOwnership').checked,false);assert.match($('#manualReviewSummary').textContent,/\$10\.12 USD exactly once/);assert.equal(w.document.activeElement.id,'closeManualReview');
 w.document.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal($('#manualReviewModal').classList.contains('hidden'),true);assert.equal(w.document.activeElement,open);
 open.click();$('#manualReviewNote').value='Payment evidence has been checked.';$('#manualReviewForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();assert.equal(calls.filter(x=>x.method==='POST').length,0);
 $('#manualReviewOwnership').checked=true;$('#manualReviewForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));$('#manualReviewForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();await tick();
 assert.equal(calls.filter(x=>x.method==='POST').length,1);assert.deepEqual(calls.find(x=>x.method==='POST').body,{decision:'approved',note:'Payment evidence has been checked.',ownershipChecked:true});assert.equal($('#manualReviewModal').classList.contains('hidden'),true);assert.equal($('[data-manual-id=one]'),null);
 fail=true;$('[data-manual-id=two][data-decision=approved]').click();$('#manualReviewNote').value='Payment ownership evidence reviewed.';$('#manualReviewOwnership').checked=true;$('#manualReviewForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();
 assert.equal($('#manualReviewModal').classList.contains('hidden'),false);assert.match($('#manualReviewError').textContent,/Blockchain verification unavailable/);assert.equal($('#submitManualReview').disabled,false);assert.equal(rows[1].status,'pending');
 $('#closeManualReview').click();fail=false;$('[data-manual-id=two][data-decision=rejected]').click();assert.equal($('#manualOwnershipRow').classList.contains('hidden'),true);$('#manualReviewNote').value='Payment ownership was not established.';$('#manualReviewForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();await tick();
 assert.equal(rows[1].status,'rejected');assert.equal(calls.filter(x=>x.method==='POST').at(-1).body.decision,'rejected');assert.equal($('[data-manual-id=two]'),null);
 dom.window.close();
 console.log('PASS Manual admin DOM: shared-wallet warning, escaped records, amount/sender evidence, explicit ownership/note, no blind approvals, duplicate-submit guard, failed verification recovery, rejection, refresh, modal keyboard and focus');
}
customer().then(admin).catch(e=>{console.error('Manual DOM suite failed at '+((e.stack||'').match(/manual-deposit-ui-check\.js:\d+:\d+/)||['unknown assertion'])[0]);process.exitCode=1;});
