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
let activeDepositIntent=null,depositGeneration=0;
function clearManualDeposit(){
 depositGeneration++;activeDepositIntent=null;$('#addrBox').textContent='';$('#manualTxForm').classList.add('hidden');
 $('#manualDepositTxid').value='';$('#manualDepositOwner').checked=false;$('#depositNetwork').disabled=false;
 const button=$('#addrForm button[type="submit"]');button.disabled=false;button.textContent='Generate address';
}
function renderManualDepositRows(rows){
 setRows('#manualDepositRows',rows.map(row=>'<tr><td>'+esc(row.chain.toUpperCase())+'<small><a href="'+esc(row.explorer_url)+'" target="_blank" rel="noopener noreferrer">'+esc(row.txid.slice(0,12))+'…</a></small></td><td>'+esc(row.gross_amount)+'</td><td>'+(row.status==='approved'?'$'+esc(row.credited_amount):'—')+'</td><td><span class="tag '+esc(row.status)+'">'+esc(row.status)+'</span><small>'+esc(row.review_note||'Awaiting administrator review')+'</small></td></tr>').join(''),4);
}
async function generateManualDepositAddress(event){
 event.preventDefault();const button=event.currentTarget.querySelector('button[type="submit"]');if(button.disabled)return;
 clearManualDeposit();const version=depositGeneration,chain=$('#depositNetwork').value;
 button.disabled=true;button.textContent='Generating address…';$('#depositNetwork').disabled=true;$('#addrBox').textContent='Your address will be ready in 3 seconds…';
 $('#depositFundingError').classList.add('hidden');$('#manualDepositNotice').classList.add('hidden');
 try{
  const [data]=await Promise.all([api('/api/wallet/deposit-address',{method:'POST',body:JSON.stringify({token:'USDT',chain})}),new Promise(resolve=>setTimeout(resolve,3000))]);
  if(version!==depositGeneration)return;
  const address=data.deposit_address;activeDepositIntent=address.mode==='manual'?address:null;
  $('#addrBox').innerHTML='<p><b>USDT · '+esc(address.chain.toUpperCase())+'</b></p><code>'+esc(address.address)+'</code><p>'+(activeDepositIntent?'<button type="button" class="btn small secondary" data-copy-deposit-address>Copy address</button>':'')+'</p><p class="muted">Send only USDT on this exact network. '+(activeDepositIntent?'TXID and administrator approval are required. Submit before '+esc(date(address.expiresAt))+'. Contact support about older payments.':'')+'</p>';
  $('#manualTxForm').classList.toggle('hidden',!activeDepositIntent);
 }catch(error){if(version!==depositGeneration)return;$('#addrBox').textContent='';$('#depositFundingError').textContent=error.message;$('#depositFundingError').classList.remove('hidden');}
 finally{if(version===depositGeneration){button.disabled=false;button.textContent='Generate address';$('#depositNetwork').disabled=false;}}
}
async function renderAutoDeposit(){
 $('#addrForm').classList.add('hidden');$('#manualTxForm').classList.add('hidden');
 const panel=$('#manualDepositRows').closest('article');if(panel)panel.classList.add('hidden');
 $('#depositFundingIntro').textContent='Send USDT on the TRON network (TRC20) to your personal address below. Your wallet is credited automatically once the network confirms the transfer. No TXID and no approval needed.';
 $('#addrHelp').textContent='This address belongs to your account.';const ah=$('#addrHelp').parentElement.querySelector('h3');if(ah)ah.textContent='Your USDT deposit address';
 if($('#depositFundingModal').classList.contains('hidden')||(activeDepositIntent&&activeDepositIntent.mode==='auto'&&$('#addrBox').textContent))return;
 const version=depositGeneration;
 const data=await api('/api/wallet/deposit-address',{method:'POST',body:JSON.stringify({token:'USDT',chain:'trc20'})});
 if(version!==depositGeneration)return;
 const address=data.deposit_address;activeDepositIntent=address;
 $('#addrBox').innerHTML='<p><b>USDT · TRC20 (TRON)</b></p><code>'+esc(address.address)+'</code><p><button type="button" class="btn small secondary" data-copy-deposit-address>Copy address</button></p><p class="muted">Send only USDT on TRC20. A flat fee of '+esc(address.fee||'0.00')+' USDT is deducted from each deposit. Minimum deposit '+esc(address.min_deposit||'1')+' USDT. Credit appears after the network confirms the transfer, usually within a few minutes. Other tokens or networks cannot be recovered.</p>';
}
function closeDepositFunding(){
 clearManualDeposit();
 $('#depositFundingModal').classList.add('hidden');
 if(depositFundingOpener)depositFundingOpener.focus();
}
function initDepositUI(){
 setInterval(()=>{if(!$('#depositFundingModal').classList.contains('hidden')&&activeDepositIntent&&activeDepositIntent.mode==='auto')loadDepositOverview().catch(()=>{});},20000);
 $('#depositNetwork').addEventListener('change',clearManualDeposit);
 $('#addrBox').addEventListener('click',event=>{if(event.target.closest('[data-copy-deposit-address]')&&activeDepositIntent){if(!navigator.clipboard?.writeText){toast('Select the address to copy it.');return;}navigator.clipboard.writeText(activeDepositIntent.address).then(()=>toast('Address copied.')).catch(()=>toast('Select the address to copy it.'));}});
 $('#manualTxForm').addEventListener('submit',async event=>{
  event.preventDefault();const button=$('#submitManualDeposit');if(button.disabled||!activeDepositIntent)return;
  const txid=$('#manualDepositTxid').value.trim();if(!/^(?:0x)?[a-fA-F0-9]{64}$/.test(txid)||!$('#manualDepositOwner').checked){toast('Enter the full TXID and confirm this transfer belongs to you.');return;}
  button.disabled=true;$('#depositFundingError').classList.add('hidden');
  try{await api('/api/wallet/deposit-requests',{method:'POST',body:JSON.stringify({intentId:activeDepositIntent.intentId,txid,ownsTransfer:true})});$('#manualDepositTxid').value='';$('#manualDepositOwner').checked=false;$('#manualDepositNotice').textContent='TXID verified. Your deposit is pending administrator approval; your wallet has not been credited.';$('#manualDepositNotice').classList.remove('hidden');await loadWallet();}
  catch(error){$('#depositFundingError').textContent=error.message;$('#depositFundingError').classList.remove('hidden');}
  finally{button.disabled=false;}
 });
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
