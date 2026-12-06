const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {JSDOM,VirtualConsole}=require('jsdom');
async function run(){
 const virtualConsole=new VirtualConsole();virtualConsole.on('jsdomError',e=>{if(!e.message.includes('Not implemented: navigation'))throw e;});
 const dom=new JSDOM(fs.readFileSync('public/index.html','utf8'),{url:'https://example.test/login',runScripts:'outside-only',virtualConsole});
 const w=dom.window,context=dom.getInternalVMContext(),evaluate=s=>vm.runInContext(s,context),$=s=>w.document.querySelector(s),tick=()=>new Promise(r=>setTimeout(r,0)),calls=[];
 let verifyFails=true,resendFails=false,loginFails=false;
 evaluate(fs.readFileSync('public/common.js','utf8'));
 w.fetch=async(url,options={})=>{
  const body=options.body?JSON.parse(options.body):{};calls.push({url,body});
  let data={};
  if(url==='/api/auth/countries')data={countries:[{code:'HT',name:'Haiti',callingCode:'509'}]};
  if(url==='/api/auth/challenge')data={challengeId:'arithmetic-fixture',question:'What is 15 + 13?'};
  if(url==='/api/auth/login'||url==='/api/auth/register'){
   if(loginFails)return {ok:false,status:503,json:async()=>({error:'Email temporarily unavailable.'})};
   data={otpRequired:true,challengeId:'otp-fixture',maskedEmail:'t***@example.test',retryAfter:60,expiresAt:new Date(Date.now()+600000).toISOString()};
  }
  if(url==='/api/auth/otp/verify')return {ok:!verifyFails,status:verifyFails?400:200,json:async()=>verifyFails?{error:'Invalid or expired verification code.'}:{redirect:'/dashboard'}};
  if(url==='/api/auth/otp/resend'){
   if(resendFails)return {ok:false,status:429,json:async()=>({error:'Please wait before requesting another code.'})};
   data={otpRequired:true,challengeId:'otp-fixture',maskedEmail:'t***@example.test',retryAfter:60};
  }
  return {ok:true,status:200,json:async()=>data};
 };
 evaluate(fs.readFileSync('public/auth.js','utf8'));
 $('#loginForm [name=email]').value='test@example.test';$('#loginForm [name=password]').value='fixture-password';
 $('#loginForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();
 assert.equal($('#otpForm').classList.contains('hidden'),false);assert.equal($('#loginForm').classList.contains('hidden'),true);assert.equal($('#registerForm').classList.contains('hidden'),true);assert.equal($('#authSwitchRow').classList.contains('hidden'),true);
 assert.match($('#otpDestination').textContent,/t\*\*\*@example\.test/);assert.equal(w.document.activeElement.id,'otpCode');assert.equal($('#loginForm [name=password]').value,'');assert.equal(w.location.pathname,'/login');
 assert.equal($('#otpResend').disabled,true);assert.equal(w.localStorage.length,0);assert.equal(w.sessionStorage.length,0);
 $('#otpCode').value='123';$('#otpForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();assert.equal(calls.filter(c=>c.url.endsWith('/verify')).length,0);assert.equal($('#otpError').classList.contains('hidden'),false);
 $('#otpCode').value='000001';$('#otpForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));$('#otpForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();
 const verifies=calls.filter(c=>c.url.endsWith('/verify'));assert.equal(verifies.length,1);assert.deepEqual(verifies[0].body,{challengeId:'otp-fixture',code:'000001'});assert.match($('#otpError').textContent,/Invalid or expired/);assert.equal($('#otpCode').value,'');assert.equal($('#otpVerify').disabled,false);assert.equal(w.location.pathname,'/login');
 evaluate('otpRetryAt=Date.now()-1;updateOtpButtons()');$('#otpResend').click();await tick();assert.equal(calls.filter(c=>c.url.endsWith('/resend')).length,1);assert.match($('#otpDestination').textContent,/most recent code/);assert.equal($('#otpResend').disabled,true);
 resendFails=true;evaluate('otpRetryAt=Date.now()-1;updateOtpButtons()');$('#otpResend').click();await tick();assert.match($('#otpError').textContent,/Please wait/);assert.equal($('#otpVerify').disabled,false);
 $('#otpBack').click();assert.equal($('#otpForm').classList.contains('hidden'),true);assert.equal($('#loginForm').classList.contains('hidden'),false);assert.equal(evaluate('otpChallenge'),null);
 $('#authSwitch').click();await tick();assert.equal($('#countrySelect').value,'HT');assert.equal($('#phoneDialCode').textContent,'+509');
 const fields={firstName:'Test',lastName:'Owner',username:'fixture',dateOfBirth:'1990-01-01',mobileNumber:'34567890',email:'test@example.test',residentialAddress:'Test street',city:'City',stateRegion:'State',postalCode:'HT6110',password:'fixture-password',confirmPassword:'fixture-password',securityAnswer:'28'};
 for(const [name,value]of Object.entries(fields))$('#registerForm [name="'+name+'"]').value=value;
 $('#registerForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();assert.equal($('#otpForm').classList.contains('hidden'),false);assert.equal($('#registerForm').classList.contains('hidden'),true);
 assert.equal(calls.filter(c=>c.url==='/api/auth/register').length,1);assert.equal(w.location.pathname,'/login');assert.equal($('#registerForm [name=password]').value,'');
 verifyFails=false;$('#otpCode').value='000001';$('#otpForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();assert.equal(evaluate('otpChallenge'),null);assert.equal(evaluate('otpTimer'),null);
 $('#otpBack').click();loginFails=true;$('#loginForm [name=email]').value='test@example.test';$('#loginForm [name=password]').value='fixture-password';$('#loginForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();assert.equal($('#otpForm').classList.contains('hidden'),true);assert.match($('#toast').textContent,/Email temporarily unavailable/);assert.equal($('#loginForm button[type=submit]').disabled,false);
 dom.window.close();
 console.log('PASS OTP DOM: registration/sign-in show verification before redirect, masked email, focus, leading zeros, validation, duplicate-submit protection, errors, resend cooldown/rotation messaging, back navigation, cleared passwords, Haiti dial code and no browser storage');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
