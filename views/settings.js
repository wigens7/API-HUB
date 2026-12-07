let accountSettings=null,settingsBusy=false,pinRequest=null,pinOpener=null,settingsRenderVersion=0;
const settingsOptions=[
 ['kyc','Identity & Profile','KYC Verification','Submit or review your identity verification status.','✓'],
 ['profile','Identity & Profile','Edit Profile','Update your personal and contact information.','♙'],
 ['auth','Security','Auth PIN','Manage your authentication and security PIN.','⌁'],
 ['transaction','Security','Transaction PIN','Change the PIN used to authorize transactions.','▣'],
 ['password','Security','Change Password','Update your account login password.','⌘'],
 ['webhook','Security','Webhook','Set webhook URL for transaction updates.','↗']
];
function accountMessage(text,error=false){const el=$('#accountSettingsMessage');el.textContent=text;el.classList.toggle('error',error);el.classList.toggle('hidden',!text);}
async function loadAccountSettings(){
 if(settingsBusy)return;
 const version=++settingsRenderVersion;
 accountSettings=null;$('#settingsDetail').classList.add('hidden');$('#settingsMenu').classList.remove('hidden');clearSettingsCredentials($('#settingsDetail'));$('#settingsDetail').replaceChildren();accountMessage('Loading your account settings…');
 $$('#settingsMenu button').forEach(b=>{b.disabled=true;});
 try{const data=await api('/api/account/settings');if(version!==settingsRenderVersion)return;accountSettings=data;accountMessage('');}
 catch(e){if(version===settingsRenderVersion)accountMessage(e.message,true);throw e;}
 finally{if(version===settingsRenderVersion)$$('#settingsMenu button').forEach(b=>{b.disabled=!accountSettings;});}
}
function authFields(){
 return '<label>Current Password *<input type="password" name="currentPassword" autocomplete="current-password" required maxlength="256"></label>'+
 (accountSettings?.profile.auth_pin_set?'<label>Current Auth PIN *<input type="password" name="authPin" inputmode="numeric" pattern="[0-9]{6}" minlength="6" maxlength="6" autocomplete="off" required></label>':'');
}
function field(name,label,value,type='text',extra=''){
 return '<label>'+esc(label)+'<input name="'+name+'" type="'+type+'" value="'+esc(value||'')+'" '+extra+' required></label>';
}
async function openAccountOption(kind){
 if(settingsBusy)return;
 if(!accountSettings){accountMessage('Your settings are not loaded yet. Refresh and try again.',true);return;}
 const version=++settingsRenderVersion;
 const entry=settingsOptions.find(x=>x[0]===kind),p=accountSettings.profile;let body='';
 if(kind==='kyc'){
  const i=accountSettings.identity;
  body='<p>Your identity verification uses your own cardholder record, matched to your verified account email. Business verification is separate under API Keys.</p><div class="detail-row"><span>Status</span><b>'+esc(i?.status?.replaceAll('_',' ')||'Not submitted')+'</b></div>'+
   (i?'<div class="detail-row"><span>Record name</span><b>'+esc(i.first_name+' '+i.last_name)+'</b></div>':'')+
   '<p class="muted">Updating your profile does not modify a previously verified identity record. Existing production-access requirements still apply.</p><button type="button" class="btn primary" id="settingsStartKyc">'+(i?'View verification records':'Submit verification')+'</button>';
 }else if(kind==='profile'){
  body=field('first_name','First Name *',p.first_name,'text','maxlength="80" pattern="[^\\s]+"')+
   field('last_name','Last Name *',p.last_name,'text','maxlength="80" pattern="[^\\s]+"')+
   field('username','Username *',p.username,'text','maxlength="30" pattern="[a-z0-9_-]{3,30}"')+
   field('date_of_birth','Date of Birth *',p.date_of_birth,'date','max="'+new Date().toISOString().slice(0,10)+'"')+
   '<label>Verified Email<input type="email" value="'+esc(p.email)+'" readonly><small>Contact support to change your verified email. It cannot be silently replaced here.</small></label>'+
   '<label>Country *<select name="country" id="settingsCountry" required><option value="">Loading countries…</option></select></label>'+
   field('mobile_number','Mobile Number *',p.mobile_number,'tel','maxlength="15" pattern="[0-9]{7,15}"')+
   '<p class="muted">Use international format without +, spaces or symbols. Country changes update the calling-code hint; an existing number is never silently rewritten.</p>'+
   field('residential_address','Residential Address *',p.residential_address,'text','maxlength="200"')+
   field('city','City *',p.city,'text','maxlength="100"')+field('state_region','State / Region *',p.state_region,'text','maxlength="100"')+
   field('postal_code','Postal Code *',p.postal_code,'text','maxlength="24"');
 }else if(kind==='transaction'){
  const length=p.transaction_pin_set&&p.transaction_pin_length===6?6:4;
  body='<div class="security-pin-notice"><span aria-hidden="true">✓</span><div><b>Keep your PIN private</b><p>Your PIN is used to authorize sensitive transactions. Never share your PIN with anyone.</p></div></div>'+
   (!p.transaction_pin_set?'<p class="muted">No Security PIN is set yet. Leave Current PIN blank and choose your first 4-digit PIN.</p>':length===6?'<p class="muted">Your existing PIN has 6 digits. Enter it once below to change to a new 4-digit Security PIN.</p>':'')+
   securityPinField('currentPin','Current PIN *','Enter current '+length+'-digit PIN',length,p.transaction_pin_set?'required':'disabled')+
   securityPinField('newPin','New PIN *','Enter new 4-digit PIN',4,'required','PIN must contain exactly 4 numbers.')+
   securityPinField('confirmPin','Confirm New PIN *','Re-enter new 4-digit PIN',4,'required','Re-enter your new PIN to confirm it.');
 }else if(kind==='auth'){
  body='<p class="muted">Auth PIN adds a check when changing profile, password, PINs or webhook settings; it never replaces email OTP.</p>'+
   '<label>New Auth PIN *<input type="password" name="newPin" inputmode="numeric" pattern="[0-9]{6}" minlength="6" maxlength="6" autocomplete="new-password" required></label>'+
   '<label>Confirm PIN *<input type="password" name="confirmPin" inputmode="numeric" pattern="[0-9]{6}" minlength="6" maxlength="6" autocomplete="new-password" required></label>'+
   '<small>Choose six digits. Repeated or sequential PINs are not accepted. If a PIN is lost, contact support; there is no insecure bypass.</small>';
 }else if(kind==='password'){
  body='<p class="muted">Changing your password signs out all browser sessions and cancels pending sign-in codes. Sign in again using your new password and email OTP. API keys are not revoked.</p>'+
   '<label>New Password *<input type="password" name="newPassword" autocomplete="new-password" minlength="12" maxlength="72" required></label>'+
   '<label>Confirm New Password *<input type="password" name="confirmPassword" autocomplete="new-password" minlength="12" maxlength="72" required></label><small>At least 12 characters; maximum 72 UTF-8 bytes.</small>';
 }else{
  const hook=accountSettings.webhook;
  body='<label class="settings-check"><input type="checkbox" name="enabled" id="accountWebhookEnabled" '+(hook?.active?'checked':'')+'> Enable transaction webhooks</label>'+
   field('url','Webhook URL *',hook?.url,'url','maxlength="500" placeholder="https://yourcompany.com/webhooks/zytrelix"')+
   '<p class="muted">Only public HTTPS endpoints on port 443 are allowed. Recorded wallet/card transaction changes are queued, signed and retried. Saving rotates the signing secret and cancels old queued deliveries.</p>'+
   '<p>Last delivery: <b>'+esc(hook?.lastDelivery?.status||'No deliveries yet')+'</b></p>';
 }
 $('#settingsMenu').classList.add('hidden');$('#settingsDetail').classList.remove('hidden');
 $('#settingsDetail').innerHTML='<button type="button" class="btn secondary" id="settingsBack">← Account Settings</button><article class="panel '+(kind==='transaction'?'security-pin-panel':'')+'"><h2>'+esc(kind==='transaction'?'Security PIN':entry[2])+'</h2><div id="settingsFormError" role="alert" class="form-error hidden"></div>'+
  (kind==='kyc'?body:'<form id="accountSettingsForm" class="form-stack" data-kind="'+kind+'"><div class="'+(kind==='transaction'?'security-pin-fields':'field-grid')+'">'+body+'</div><h3>Confirm your identity</h3><div class="field-grid">'+authFields()+'</div><button id="saveAccountSettings" class="btn primary" type="submit">'+(kind==='transaction'?'Update PIN':'Save changes')+'</button></form>')+
  '<div id="settingsSigningSecret" class="notice hidden" role="status"></div></article>';
 $('#settingsBack').onclick=()=>loadAccountSettings().catch(()=>{});
 if(kind==='kyc'){
  $('#settingsStartKyc').onclick=async()=>{
   const button=$('#settingsStartKyc');button.disabled=true;
   try{navigate('cards');await loadCards();if(!accountSettings.identity)await openCardholderForm({first_name:p.first_name,last_name:p.last_name,email:p.email,kyc_status:'not_submitted'});else{$('#cardholderSelect').value=accountSettings.identity.id;renderCardholderSelection();renderCardRecords();}}
   catch(e){toast(e.message);}finally{button.disabled=false;}
  };
 }else{
  $('#accountSettingsForm').onsubmit=saveAccountSettings;
  bindSecurityPinToggles($('#accountSettingsForm'));
  if(kind==='profile'){
   try{const d=await api('/api/auth/countries');if(version!==settingsRenderVersion)return;const select=$('#settingsCountry');if(!select)return;
    select.innerHTML='<option value="">Select country</option>'+d.countries.map(c=>'<option value="'+esc(c.code)+'" data-dial="'+esc(c.callingCode)+'">'+esc(c.name)+' (+'+esc(c.callingCode)+')</option>').join('');select.value=p.country||'';
    select.onchange=()=>{const input=$('#accountSettingsForm [name=mobile_number]');if(input)input.placeholder='International number starting with '+(select.selectedOptions[0]?.dataset.dial||'country code');};select.onchange();
   }catch{if(version!==settingsRenderVersion)return;const button=$('#saveAccountSettings');if(button)button.disabled=true;accountFormError('Countries could not load. Return to Account Settings and try again.');}
  }
  if(kind==='webhook'){
   const toggle=$('#accountWebhookEnabled'),url=$('#accountSettingsForm [name=url]');
   const update=()=>{url.required=toggle.checked;url.disabled=!toggle.checked;};toggle.onchange=update;update();
  }
 }
 if(version===settingsRenderVersion&&$('#settingsDetail h2')){$('#settingsDetail h2').setAttribute('tabindex','-1');$('#settingsDetail h2').focus();}
}
function accountFormError(text){const el=$('#settingsFormError');if(el){el.textContent=text;el.classList.remove('hidden');}}
function securityPinField(name,label,placeholder,digits,attributes='required',help=''){
 const id='security-pin-'+name;
 return '<div class="security-pin-field"><label for="'+id+'">'+label+'</label><div class="security-pin-control"><input id="'+id+'" name="'+name+'" type="password" inputmode="numeric" pattern="[0-9]{'+digits+'}" minlength="'+digits+'" maxlength="'+digits+'" autocomplete="'+(name==='currentPin'?'off':'new-password')+'" placeholder="'+placeholder+'" '+attributes+(help?' aria-describedby="'+id+'-help"':'')+'><button type="button" data-show-pin="'+id+'" aria-controls="'+id+'" aria-pressed="false" aria-label="Show '+label.replace(' *','').toLowerCase()+'" '+(attributes==='disabled'?'disabled':'')+'>Show</button></div>'+(help?'<small id="'+id+'-help">'+help+'</small>':'')+'</div>';
}
function bindSecurityPinToggles(root){
 root.querySelectorAll('[data-show-pin]').forEach(button=>{button.onclick=()=>{
  const input=document.getElementById(button.dataset.showPin),show=input.type==='password';input.type=show?'text':'password';button.textContent=show?'Hide':'Show';button.setAttribute('aria-pressed',String(show));button.setAttribute('aria-label',(show?'Hide ':'Show ')+input.labels[0].textContent.replace(' *','').toLowerCase());
 };});
}
function clearSettingsCredentials(form){
 form.querySelectorAll('input[type=password],input[data-pin-sensitive],.security-pin-control input').forEach(input=>{input.value='';if(input.closest('.security-pin-control'))input.type='password';});
 form.querySelectorAll('[data-show-pin]').forEach(button=>{button.textContent='Show';button.setAttribute('aria-pressed','false');const input=document.getElementById(button.dataset.showPin);if(input)button.setAttribute('aria-label','Show '+input.labels[0].textContent.replace(' *','').toLowerCase());});
}
async function saveAccountSettings(event){
 event.preventDefault();if(settingsBusy)return;
 const form=event.currentTarget,kind=form.dataset.kind,button=$('#saveAccountSettings'),body=Object.fromEntries(new FormData(form));
 if(kind==='transaction'&&(!/^\d{4}$/.test(body.newPin||'')||!/^\d{4}$/.test(body.confirmPin||''))){accountFormError('PIN must contain exactly 4 numbers.');return;}
 if((kind==='auth'||kind==='transaction')&&body.newPin!==body.confirmPin){accountFormError('PINs do not match.');return;}
 if(kind==='password'&&body.newPassword!==body.confirmPassword){accountFormError('Passwords do not match.');return;}
 if(kind==='webhook')body.enabled=$('#accountWebhookEnabled').checked;
 let reopen=false,saved=false,needsRefresh=false;settingsBusy=true;button.disabled=true;$('#settingsBack').disabled=true;$('#settingsFormError').classList.add('hidden');
 try{
  const path=kind==='profile'?'/api/account/profile':kind==='webhook'?'/api/account/webhook':kind==='password'?'/api/account/password':'/api/account/pin/'+kind;
  const d=await api(path,{method:kind==='profile'?'PATCH':kind==='webhook'?'PUT':'POST',body:JSON.stringify(body)});
  saved=true;
  clearSettingsCredentials(form);
  if(d.signInAgain){location.href='/login';return;}
  accountSettings=await api('/api/account/settings');toast('Account settings saved.');
  if(d.signingSecret){const box=$('#settingsSigningSecret');box.classList.remove('hidden');box.replaceChildren();
   const message=document.createElement('p');message.textContent='Save this signing secret now; it is shown only once. Use HMAC-SHA256 over timestamp + "." + the exact raw request body to verify X-Zytrelix-Signature (v1=hex).';const code=document.createElement('code');code.textContent=d.signingSecret;box.append(message,code);
  }else reopen=true;
 }catch(e){needsRefresh=saved;accountFormError((saved?'Changes saved. Refresh Account Settings before editing again. ':'')+e.message);}
 finally{clearSettingsCredentials(form);settingsBusy=false;if(button.isConnected)button.disabled=needsRefresh;const back=$('#settingsBack');if(back)back.disabled=false;}
 if(reopen)await openAccountOption(kind);
}
function requestTransactionPin(_url,_options,pinLength=4){
 if(pinRequest)return Promise.reject(new Error('Complete the open PIN confirmation first.'));
 const digits=pinLength===6?6:4,input=$('#transactionPinInput');input.pattern='[0-9]{'+digits+'}';input.minLength=digits;input.maxLength=digits;input.placeholder='Enter your '+digits+'-digit PIN';$('#transactionPinDescription').textContent='Enter your '+digits+'-digit Security PIN to continue. This does not replace email OTP.';input.type='password';$('#showTransactionPin').textContent='Show';$('#showTransactionPin').setAttribute('aria-pressed','false');$('#showTransactionPin').setAttribute('aria-label','Show security pin');
 pinOpener=document.activeElement;$('#transactionPinInput').value='';$('#appShell').inert=true;$('#transactionPinDialog').classList.remove('hidden');$('#transactionPinInput').focus();
 return new Promise(resolve=>{pinRequest=resolve;});
}
function closeTransactionPin(value=null){
 clearSettingsCredentials($('#transactionPinDialog'));$('#transactionPinInput').type='password';$('#appShell').inert=false;$('#transactionPinDialog').classList.add('hidden');const resolve=pinRequest;pinRequest=null;resolve?.(value);pinOpener?.focus();pinOpener=null;
}
function initAccountSettingsUI(){
 const shortcut=document.createElement('button');shortcut.id='accountSettingsShortcut';shortcut.type='button';shortcut.className='btn secondary settings-shortcut';shortcut.setAttribute('aria-label','Account Settings');shortcut.title='Account Settings';shortcut.innerHTML='<span aria-hidden="true">⚙</span>';$('.top-actions').prepend(shortcut);shortcut.onclick=()=>navigate('settings');
 const section=document.createElement('section');section.id='page-settings';section.className='page';section.innerHTML='<div class="page-head"><div><div class="eyebrow">ACCOUNT & SECURITY</div><h1>Account Settings</h1><p class="muted">Manage your identity, profile, security and account credentials.</p></div><button type="button" id="refreshAccountSettings" class="btn secondary">Refresh</button></div><div id="accountSettingsMessage" class="notice hidden" role="status"></div><div id="settingsMenu"></div><div id="settingsDetail" class="hidden"></div>';$('.content').append(section);
 for(const category of ['Identity & Profile','Security']){
  const title=document.createElement('h2');title.textContent=category;$('#settingsMenu').append(title);
  const grid=document.createElement('div');grid.className='account-settings-grid';
  for(const row of settingsOptions.filter(x=>x[1]===category)){
   const b=document.createElement('button');b.type='button';b.className='account-setting-option';b.dataset.setting=row[0];b.innerHTML='<span class="setting-icon" aria-hidden="true">'+row[4]+'</span><span><b>'+row[2]+'</b><small>'+row[3]+'</small></span><span aria-hidden="true">›</span>';b.onclick=()=>openAccountOption(row[0]).catch(e=>accountMessage(e.message,true));grid.append(b);
  }$('#settingsMenu').append(grid);
 }
 $('#refreshAccountSettings').onclick=()=>{if(!settingsBusy)loadAccountSettings().catch(()=>{});};
 $$('.nav-item').forEach(button=>button.addEventListener('click',()=>{if(button.dataset.page!=='settings'){settingsRenderVersion++;clearSettingsCredentials($('#settingsDetail'));$('#settingsSigningSecret')?.replaceChildren();}}));
 const dialog=document.createElement('div');dialog.id='transactionPinDialog';dialog.className='modal-backdrop hidden';dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.setAttribute('aria-labelledby','transactionPinTitle');
 dialog.innerHTML='<div class="modal"><h2 id="transactionPinTitle">Security PIN</h2><p id="transactionPinDescription">Enter your 4-digit Security PIN to continue. This does not replace email OTP.</p><form id="transactionPinForm" class="form-stack"><div class="security-pin-field"><label for="transactionPinInput">Security PIN</label><div class="security-pin-control"><input id="transactionPinInput" type="password" inputmode="numeric" pattern="[0-9]{4}" minlength="4" maxlength="4" autocomplete="off" required><button id="showTransactionPin" type="button" data-show-pin="transactionPinInput" aria-controls="transactionPinInput" aria-pressed="false" aria-label="Show security pin">Show</button></div></div><div class="actions"><button type="button" id="cancelTransactionPin" class="btn secondary">Cancel</button><button type="submit" class="btn primary">Authorize</button></div></form></div>';
 document.body.append(dialog);bindSecurityPinToggles(dialog);$('#cancelTransactionPin').onclick=()=>closeTransactionPin();$('#transactionPinForm').onsubmit=e=>{e.preventDefault();const input=$('#transactionPinInput'),value=input.value;if(/^\d+$/.test(value)&&value.length===input.maxLength)closeTransactionPin(value);};
 dialog.onclick=e=>{if(e.target===dialog)closeTransactionPin();};dialog.onkeydown=e=>{
  if(e.key==='Escape'){e.preventDefault();closeTransactionPin();}
  if(e.key==='Tab'){const items=[...dialog.querySelectorAll('input,button')],first=items[0],last=items.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}
 };
}
