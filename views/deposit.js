function depositTrend(percent,includePeriod=false){
 if(percent===null)return 'New balance this month';
 const n=Number(percent),text=(n>0?'↑ ':n<0?'↓ ':'')+Math.abs(n).toFixed(1)+'%';
 return text+(includePeriod?' from last month':'');
}
function depositEmpty(icon,title,message){
 return '<div class="deposit-empty"><span aria-hidden="true">'+icon+'</span><b>'+title+'</b><p>'+message+'</p></div>';
}
async function loadDepositOverview(){
 const page=$('#page-wallet');page.setAttribute('aria-busy','true');$('#depositOverviewError').classList.add('hidden');
 try{
  const d=await api('/api/deposit-overview');
  $('#walletBalance').textContent='$'+d.balance.amount;$('#depositBalanceTrend').textContent=depositTrend(d.balance.changePercent,true);
  $('#depositOverviewBalance').textContent='$'+d.balance.amount;$('#depositOverviewChange').textContent=depositTrend(d.balance.changePercent);
  $('#depositTotalCards').textContent=d.stats.totalCards;$('#depositActiveCards').textContent=d.stats.activeCards+' active cards';
  $('#depositTotalTransactions').textContent=d.stats.transactionsThisMonth;$('#depositTotalSpent').textContent='$'+d.stats.spentThisMonth;
  $('#depositCurrencyTotal').textContent='$'+d.balance.amount;
  $('#depositCurrencyRows').innerHTML=d.currencies.map(c=>'<div class="deposit-currency-row"><div><span class="deposit-currency-symbol" aria-hidden="true">'+esc(c.code==='USD'?'$':c.code==='BTC'?'₿':c.code==='USDT'?'₮':'⋯')+'</span><b>'+esc(c.code)+'</b></div><b>$'+esc(c.amount)+'</b><span class="muted">'+Number(c.percent).toFixed(1)+'%</span></div>').join('');
  $('#depositCurrencyNote').textContent=d.currencyNote;
  $('#depositRecentTransactions').innerHTML=d.recentTransactions.length?d.recentTransactions.map(t=>'<div class="deposit-activity-row"><span class="deposit-row-icon" aria-hidden="true">↔</span><div><b>'+esc(String(t.type).replace(/_/g,' '))+'</b><small>'+esc(date(t.created_at))+' · '+esc(t.status)+'</small></div><b>'+esc(t.currency)+' '+esc(t.amount)+'</b></div>').join(''):depositEmpty('↔','No transactions yet','Your recent transactions will appear here.');
  $('#depositRecentCards').innerHTML=d.cards.length?d.cards.map(c=>'<div class="deposit-activity-row"><span class="deposit-row-icon" aria-hidden="true">▭</span><div><b>'+esc(c.cardholder_name||'Card')+'</b><small>'+(c.last_four?'•••• '+esc(c.last_four):'Card details unavailable')+' · '+esc(c.status)+'</small></div><b>'+(c.balance===null?'—':esc(c.currency)+' '+esc(c.balance))+'</b></div>').join(''):depositEmpty('💳','No cards yet','Your recently created cards will appear here.');
  const s=d.subscription;
  $('#depositSubscriptionTitle').textContent=s.active?s.name+' Plan':'No Active Plan';
  $('#depositSubscriptionName').textContent=s.name;$('#depositSubscriptionPrice').textContent='$'+s.monthlyPrice;
  $('#depositSubscriptionHelp').textContent=s.active?'Active until '+date(s.periodEnd)+'. Production services require business approval.':'Subscribe to access production services';
  $('#depositApiRequests').textContent=d.apiUsage.requestsThisMonth;
  $('#depositApiPercent').textContent=d.apiUsage.percentUsed===null?'Monthly request quota not configured.':Number(d.apiUsage.percentUsed).toFixed(1)+'% used';
  const rate=d.apiUsage.rateLimit;
  $('#depositApiRate').textContent='Rate Limit: '+rate.requests+' req/'+(rate.windowSeconds===60?'min':rate.windowSeconds+'sec')+' (per '+rate.scope+')';
  if(!$('#depositFundingModal').classList.contains('hidden'))await loadDepositDetails();
 }catch(error){$('#depositOverviewError').textContent=error.message;$('#depositOverviewError').classList.remove('hidden');throw error;}
 finally{page.setAttribute('aria-busy','false');}
}
let depositFundingOpener=null;
function closeDepositFunding(){
 $('#depositFundingModal').classList.add('hidden');
 if(depositFundingOpener)depositFundingOpener.focus();
}
function initDepositUI(){
 $$('[data-deposit-page]').forEach(button=>button.addEventListener('click',()=>navigate(button.dataset.depositPage)));
 $('#openDepositFunding').addEventListener('click',async()=>{
  depositFundingOpener=document.activeElement;$('#depositFundingModal').classList.remove('hidden');$('#depositFundingError').classList.add('hidden');$('#closeDepositFunding').focus();
  try{await loadDepositDetails();}catch(error){$('#depositFundingError').textContent=error.message;$('#depositFundingError').classList.remove('hidden');}
 });
 $('#closeDepositFunding').addEventListener('click',closeDepositFunding);
 $('#depositFundingModal').addEventListener('click',event=>{if(event.target===$('#depositFundingModal'))closeDepositFunding();});
 document.addEventListener('keydown',event=>{
  const modal=$('#depositFundingModal');if(modal.classList.contains('hidden'))return;
  if(event.key==='Escape'){closeDepositFunding();return;}
  if(event.key==='Tab'){
   const focusable=[...modal.querySelectorAll('button,input,select,textarea,a[href],summary')].filter(el=>!el.disabled&&el.getClientRects().length);
   const first=focusable[0],last=focusable[focusable.length-1];if(!first)return;
   if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
   else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
  }
 });
}
