// Subscription UI shares the authenticated API helper; no external checkout links.
let subscriptionData=null,subscriptionBusy=false,subscriptionCheckoutKeys={};
async function loadSubscriptionPlans(){
 const d=await api('/api/subscription');subscriptionData=d;
 const s=d.subscription,active=Boolean(s&&s.active),plan=d.plans.find(p=>s&&p.id===s.plan);
 $('#subscriptionPlan').textContent=active&&plan?plan.name:'—';
 $('#subscriptionStatus').textContent=active?'Active':(s&&s.selectedAt?s.status:'No Active Plan');
 $('#subscriptionPlanBadge').textContent=active?plan.name+' · Active':'No Active Plan';
 $('#subscriptionBalance').textContent='$'+d.walletBalance;
 $('#subscriptionUsage').textContent=active?d.cardsUsed+' / '+(plan.cardLimit===null?'Unlimited':plan.cardLimit):'—';
 $('#subscriptionPeriod').textContent=active?'Period ends '+date(s.periodEnd):'Activate a plan to start your billing month';
 $('#continueBusinessVerification').classList.toggle('hidden',!active);
 $('#subscriptionRenewalToggle').classList.toggle('hidden',!active);
 $('#subscriptionRenewalToggle').textContent=s&&s.autoRenew?'Turn off auto-renew':'Enable monthly auto-renew';
 $('#subscriptionAutoRenew').disabled=active;
 $('#subscriptionAutoRenew').checked=Boolean(active&&s.autoRenew);
 $('#subscriptionRenewalNote').textContent=active?(s.autoRenew?'Monthly renewal is enabled. If your balance is insufficient, access pauses until payment succeeds.':'Auto-renew is off. Access remains active until '+date(s.periodEnd)+'. Choose another plan or renew after that date.'):'Paid plans deduct the displayed monthly price from your USD balance only after confirmation. Starter is free but must be activated.';
 $('#subscriptionPlans').innerHTML=d.plans.map(p=>'<article class="panel subscription-plan"><h2>'+esc(p.name)+'</h2><p class="muted">'+esc(p.description)+'</p><div class="subscription-price">$'+esc(p.priceCents/100)+'<small> / month</small></div><p class="muted">'+(p.id==='pro'?'Negotiated commercial terms available':'Billed monthly')+'</p><p><b>Card creation limit</b><br>'+(p.cardLimit===null?'Unlimited cards':'Up to '+esc(p.cardLimit.toLocaleString('en-US'))+' cards per billing month')+'</p><ul>'+p.features.map(f=>'<li>✓ '+esc(f)+'</li>').join('')+'<li>✓ Card creation fee: '+esc(p.creationFee)+'</li><li>✓ Card funding fee: '+esc(p.fundingFee)+'</li><li>✓ Unlimited non-reloadable cards*</li><li>✓ Non-reloadable card creation fee: '+esc(p.nonReloadableFee)+'</li></ul><button type="button" data-subscribe-plan="'+esc(p.id)+'" class="btn primary"'+(active?' disabled':'')+'>'+(active&&s.plan===p.id?'Current plan':'Choose '+esc(p.name))+'</button></article>').join('')+'<p class="muted subscription-footnote">* Card products and advanced services depend on provider availability. Card-service charges are separate from the monthly subscription. Plan changes are available after the current period ends.</p>';
 setRows('#subscriptionPayments',d.payments.map(p=>'<tr><td>'+date(p.created_at)+'</td><td>'+esc(p.plan)+'</td><td>$'+esc((p.amount_cents/100).toFixed(2))+'</td><td>'+date(p.period_end)+'</td></tr>').join(''),4);
}
async function chooseSubscription(planId){
 if(subscriptionBusy||!subscriptionData)return;
 const plan=subscriptionData.plans.find(p=>p.id===planId);if(!plan)return;
 const autoRenew=$('#subscriptionAutoRenew').checked,price='$'+(plan.priceCents/100).toFixed(2);
 if(!await confirmBox('Confirm subscription','Activate '+plan.name+' for '+price+' USD per month? '+(plan.priceCents?'This deducts '+price+' from your USD wallet now. ':'No wallet deduction is required. ')+(autoRenew?'You authorize monthly renewal deductions.':'Auto-renew is OFF; access expires after one month unless renewed.'),'Activate'))return;
 subscriptionBusy=true;const buttons=$$('[data-subscribe-plan]');buttons.forEach(b=>b.disabled=true);$('#subscriptionFeedback').classList.add('hidden');
 const key=subscriptionCheckoutKeys[planId]||(subscriptionCheckoutKeys[planId]=crypto.randomUUID());
 try{
  const result=await api('/api/subscription/checkout',{method:'POST',headers:{'Idempotency-Key':key},body:JSON.stringify({plan:planId,acceptedTerms:true,autoRenew})});
  delete subscriptionCheckoutKeys[planId];await loadSubscriptionPlans();
  $('#subscriptionFeedback').textContent=result.alreadyActive?'Your plan is already active. Continue to Business Verification.':'Your '+plan.name+' plan is active. You can now submit Business Verification.';
  $('#subscriptionFeedback').classList.remove('hidden');toast('Subscription active.');loadDashboard().catch(()=>{});
 }catch(error){$('#subscriptionFeedback').textContent=error.message;$('#subscriptionFeedback').classList.remove('hidden');buttons.forEach(b=>b.disabled=false);}
 finally{subscriptionBusy=false;}
}
async function loadSubscriptionGatedKeys(verifiedLoader){
 // Hide stale forms/credentials before awaiting network responses.
 const gate=$('#businessVerificationGate'),content=$('#apiKeysContent'),notice=$('#businessVerificationNotice'),form=$('#businessVerificationForm');
 gate.classList.remove('hidden');content.classList.add('hidden');form.classList.add('hidden');
 const d=await api('/api/subscription');
 const priorButton=$('#chooseSubscriptionPlan');if(priorButton)priorButton.remove();
 if(!d.subscription?.active){
  notice.classList.remove('hidden');$('#businessVerificationNoticeTitle').textContent='Activate a subscription first';
  $('#businessVerificationNoticeText').textContent='Choose a plan before submitting your business information. Starter is free.';
  const button=document.createElement('button');button.id='chooseSubscriptionPlan';button.type='button';button.className='btn primary';button.textContent='Choose a plan →';button.addEventListener('click',()=>navigate('subscription'));
  notice.appendChild(button);return;
 }
 return verifiedLoader();
}
function initSubscriptionUI(){
 $('#subscriptionDeposit').addEventListener('click',()=>navigate('wallet'));
 $('#continueBusinessVerification').addEventListener('click',()=>navigate('keys'));
 $('#subscriptionPlans').addEventListener('click',event=>{const button=event.target.closest('[data-subscribe-plan]');if(button&&!button.disabled)chooseSubscription(button.dataset.subscribePlan);});
 $('#subscriptionRenewalToggle').addEventListener('click',async()=>{
  if(subscriptionBusy||!subscriptionData?.subscription?.active)return;
  const enabled=!subscriptionData.subscription.autoRenew;
  if(!await confirmBox(enabled?'Enable auto-renew?':'Stop monthly renewal?',enabled?'Monthly deductions will be taken from your USD wallet for this plan.':'Your plan stays active until its period ends.',enabled?'Enable':'Stop renewal',!enabled))return;
  subscriptionBusy=true;
  try{await api('/api/subscription/renewal',{method:'PATCH',body:JSON.stringify({enabled})});await loadSubscriptionPlans();toast(enabled?'Monthly renewal enabled.':'Monthly renewal turned off.');}
  catch(error){toast(error.message);}finally{subscriptionBusy=false;}
 });
}
