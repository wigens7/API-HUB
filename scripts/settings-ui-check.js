const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{JSDOM}=require('jsdom'),{getCountries,getCountryCallingCode}=require('libphonenumber-js/max');
const tick=()=>new Promise(r=>setTimeout(r,0)),read=path=>fs.readFileSync(path,'utf8');
async function run(){
 const dom=new JSDOM(read('views/dashboard.html'),{url:'https://example.test/dashboard',runScripts:'outside-only'}),w=dom.window,context=dom.getInternalVMContext(),evaluate=code=>vm.runInContext(code,context),$=s=>w.document.querySelector(s),calls=[];
 const account={profile:{first_name:'Jane',last_name:'Doe',username:'jane',date_of_birth:'2000-01-02',email:'jane@example.test',country:'HT',mobile_number:'50937234567',residential_address:'Street',city:'City',state_region:'West',postal_code:'HT6110',auth_pin_set:false,transaction_pin_set:false},identity:null,webhook:null};
 const countries=getCountries().map(code=>({code,name:new Intl.DisplayNames(['en'],{type:'region'}).of(code),callingCode:getCountryCallingCode(code)}));let countryFailure=false,requirePin=false,pinTries=0,savingFailure=false,holdCountries=null;
 w.fetch=async(url,options={})=>{
  const body=options.body?JSON.parse(options.body):{},method=options.method||'GET';calls.push({url,method,body,headers:options.headers});let data={};
  if(url==='/api/auth/me')data={user:{name:'Jane',role:'business'}};
  if(url==='/api/dashboard')data={business:{name:'Test',status:'pending'},stats:{keys:0,kyc:{total:0,approved:0},cards:0,requests30d:0},providerMode:'production'};
  if(url==='/api/account/settings')data=account;
  if(url==='/api/auth/countries'){
   if(holdCountries)await holdCountries;
   if(countryFailure)return {ok:false,status:503,json:async()=>({error:'Country lookup unavailable.'})};
   data={countries};
  }
  if(url==='/api/account/profile'){if(savingFailure)return {ok:false,status:400,json:async()=>({error:'Profile validation failed.'})};Object.assign(account.profile,{first_name:body.first_name});data={ok:true};}
  if(url==='/api/account/pin/auth'){account.profile.auth_pin_set=true;data={ok:true};}
  if(url==='/api/account/pin/transaction'){account.profile.transaction_pin_set=true;data={ok:true};}
  if(url==='/api/account/webhook'){account.webhook={url:body.url,active:body.enabled};data={ok:true,signingSecret:'fixture-signing-material-not-a-real-key'};}
  if(url==='/api/settings-test/transaction'&&requirePin){pinTries++;if(!options.headers['X-Transaction-PIN'])return {ok:false,status:428,json:async()=>({error:'PIN needed',code:'TRANSACTION_PIN_REQUIRED'})};data={ok:true};}
  if(url==='/api/cards')data={cards:[]};if(url==='/api/customers')data={customers:[]};
  return {ok:true,status:200,json:async()=>JSON.parse(JSON.stringify(data))};
 };
 for(const file of ['public/common.js','views/subscription.js','views/deposit.js','views/settings.js','views/dashboard.js'])evaluate(read(file));
 assert.ok($('#accountSettingsShortcut'));assert.equal($('#accountSettingsShortcut').getAttribute('aria-label'),'Account Settings');
 $('#accountSettingsShortcut').click();await tick();assert.equal($('#page-settings').classList.contains('active'),true);assert.equal($('#crumb').textContent,'Account Settings');assert.equal(w.location.hash,'#settings');
 assert.deepEqual([...w.document.querySelectorAll('[data-setting]')].map(x=>x.textContent.replace(/\s+/g,' ').trim().split('›')[0].trim()).map(x=>x.replace(/^[^\w]+/,'')),[
  'KYC VerificationSubmit or review your identity verification status.','Edit ProfileUpdate your personal and contact information.','Auth PINManage your authentication and security PIN.','Transaction PINChange the PIN used to authorize transactions.','Change PasswordUpdate your account login password.','WebhookSet webhook URL for transaction updates.'
 ]);
 assert.match($('#page-settings').textContent,/Manage your identity, profile, security and account credentials/);
 $('[data-setting=profile]').click();await tick();assert.equal($('#settingsCountry').options.length,countries.length+1);assert.equal($('#settingsCountry').value,'HT');assert.match($('#settingsCountry option[value=HT]').textContent,/\+509/);assert.equal($('#accountSettingsForm input[type=email]').readOnly,true);assert.equal(w.document.activeElement.tagName,'H2');
 assert.equal($('#accountSettingsForm [name=date_of_birth]').value,'2000-01-02');
 const originalPhone=$('#accountSettingsForm [name=mobile_number]').value;$('#settingsCountry').value='US';$('#settingsCountry').dispatchEvent(new w.Event('change'));assert.equal($('#accountSettingsForm [name=mobile_number]').value,originalPhone);assert.match($('#accountSettingsForm [name=mobile_number]').placeholder,/1/);$('#settingsCountry').value='HT';
 const submit=()=>$('#accountSettingsForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
 $('#accountSettingsForm [name=first_name]').value='Alice';$('#accountSettingsForm [name=currentPassword]').value='local-fixture-password';submit();submit();await tick();await tick();
 assert.equal(calls.filter(x=>x.url==='/api/account/profile').length,1);assert.equal(account.profile.first_name,'Alice');assert.equal($('#accountSettingsForm [name=currentPassword]').value,'');assert.equal(calls.find(x=>x.url==='/api/account/profile').body.email,undefined);
 savingFailure=true;$('#accountSettingsForm [name=currentPassword]').value='local-fixture-password';submit();await tick();assert.match($('#settingsFormError').textContent,/Profile validation failed/);assert.equal($('#accountSettingsForm [name=currentPassword]').value,'');assert.equal($('#saveAccountSettings').disabled,false);savingFailure=false;
 $('#settingsBack').click();await tick();countryFailure=true;$('[data-setting=profile]').click();await tick();assert.match($('#settingsFormError').textContent,/Countries could not load/);assert.equal($('#saveAccountSettings').disabled,true);countryFailure=false;$('#settingsBack').click();await tick();
 let release;holdCountries=new Promise(r=>{release=r;});$('[data-setting=profile]').click();await tick();$('#settingsBack').click();await tick();$('[data-setting=auth]').click();release();holdCountries=null;await tick();assert.match($('#settingsDetail h2').textContent,/Auth PIN/);assert.equal($('#settingsCountry'),null,'late country responses must not corrupt a different settings form');
 $('#accountSettingsForm [name=newPin]').value='246810';$('#accountSettingsForm [name=confirmPin]').value='246811';$('#accountSettingsForm [name=currentPassword]').value='local-fixture-password';submit();await tick();assert.equal(calls.filter(x=>x.url==='/api/account/pin/auth').length,0);assert.match($('#settingsFormError').textContent,/do not match/);
 $('#accountSettingsForm [name=confirmPin]').value='246810';submit();await tick();await tick();assert.equal(account.profile.auth_pin_set,true);assert.ok($('#accountSettingsForm [name=authPin]'));assert.equal($('#accountSettingsForm [name=newPin]').type,'password');
 $('#settingsBack').click();await tick();$('[data-setting=transaction]').click();await tick();assert.match($('#settingsDetail').textContent,/Server API keys and automatic renewals remain separately authorized/);assert.ok($('#accountSettingsForm [name=authPin]'));
 $('#settingsBack').click();await tick();$('[data-setting=password]').click();await tick();assert.match($('#settingsDetail').textContent,/signs out all browser sessions/);assert.equal($('#accountSettingsForm [name=newPassword]').type,'password');assert.equal($('#accountSettingsForm [name=newPassword]').getAttribute('autocomplete'),'new-password');
 $('#settingsBack').click();await tick();$('[data-setting=webhook]').click();await tick();assert.equal($('#accountSettingsForm [name=url]').disabled,true);$('#accountWebhookEnabled').checked=true;$('#accountWebhookEnabled').dispatchEvent(new w.Event('change'));assert.equal($('#accountSettingsForm [name=url]').required,true);
 $('#accountSettingsForm [name=url]').value='https://receiver.example.test/events';$('#accountSettingsForm [name=currentPassword]').value='local-fixture-password';$('#accountSettingsForm [name=authPin]').value='246810';submit();await tick();await tick();assert.match($('#settingsSigningSecret').textContent,/shown only once/);assert.ok($('#settingsSigningSecret code'));assert.equal($('#accountSettingsForm [name=currentPassword]').value,'');
 $('[data-page=overview]').click();assert.equal($('#settingsSigningSecret code'),null);
 $('#accountSettingsShortcut').click();await tick();$('[data-setting=kyc]').click();await tick();assert.match($('#settingsDetail').textContent,/Not submitted/);assert.match($('#settingsDetail').textContent,/Business verification is separate/);
 account.identity={id:'cus_fixture',first_name:'Jane',last_name:'Doe',status:'approved'};$('#settingsBack').click();await tick();$('[data-setting=kyc]').click();await tick();assert.match($('#settingsDetail').textContent,/approved/);assert.match($('#settingsStartKyc').textContent,/View verification records/);
 requirePin=true;
 const pending=evaluate("api('/api/settings-test/transaction',{method:'POST',headers:{'Idempotency-Key':'same-request'},body:JSON.stringify({amount:'10.00'})})");await tick();assert.equal($('#transactionPinDialog').classList.contains('hidden'),false);assert.equal(w.document.activeElement.id,'transactionPinInput');assert.equal($('#appShell').inert,true);
 $('#transactionPinInput').value='567890';$('#transactionPinForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));assert.equal((await pending).ok,true);assert.equal(pinTries,2);const retried=calls.filter(x=>x.url==='/api/settings-test/transaction');assert.equal(retried[1].headers['X-Transaction-PIN'],'567890');assert.equal(retried[1].headers['Idempotency-Key'],'same-request');assert.deepEqual(retried[1].body,retried[0].body);assert.equal($('#transactionPinInput').value,'');assert.equal($('#appShell').inert,false);
 const cancelled=evaluate("api('/api/settings-test/transaction',{method:'POST'})").catch(e=>e);await tick();$('#transactionPinInput').dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.match((await cancelled).message,/cancelled/);assert.equal($('#transactionPinDialog').classList.contains('hidden'),true);assert.equal($('#transactionPinInput').value,'');
 assert.equal(w.localStorage.length,0);assert.equal(w.sessionStorage.length,0);dom.window.close();
 console.log('PASS Account Settings DOM: gear/sidebar navigation, six options, real-country/Haiti calling codes, read-only email, safe profile submission, failure recovery, stale responses, PIN forms, password guidance, webhook enable/one-time secret clearing, KYC status, accessible transaction-PIN retry/cancellation, idempotency and no browser credential storage');
}
run().catch(e=>{console.error('Settings DOM failed at '+((e.stack||'').match(/settings-ui-check\.js:\d+:\d+/)||['unknown assertion'])[0]);process.exitCode=1;});
