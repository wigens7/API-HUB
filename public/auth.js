const countrySelect = $('#countrySelect');
const phoneDialCode = $('#phoneDialCode');
const countryHelp = $('#countryHelp');
const challengeIdInput = $('#signupChallengeId');
const securityQuestion = $('#securityQuestion');
const securityAnswer = $('#securityAnswer');
const challengeStatus = $('#challengeStatus');
const registerSubmit = $('#registerSubmit');
let countriesLoaded = false;
let signupChallengeId = '';
function updateRegisterButton(){ registerSubmit.disabled = !countriesLoaded || !signupChallengeId; }
function updateDialCode(){ const option = countrySelect.selectedOptions[0]; phoneDialCode.textContent = option && option.dataset.callingCode ? '+' + option.dataset.callingCode : '+—'; }
async function loadCountries(){
  try {
    const data = await api('/api/auth/countries');
    const countries = data && Array.isArray(data.countries) ? data.countries : [];
    if (!countries.length) throw new Error('No countries returned');
    const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Select country';
    countrySelect.replaceChildren(placeholder);
    countries.forEach(country => {
      const option = document.createElement('option'); option.value = country.code;
      option.textContent = country.name + ' (+' + country.callingCode + ')'; option.dataset.callingCode = country.callingCode;
      countrySelect.appendChild(option);
    });
    countrySelect.disabled = false; countriesLoaded = true;
    const preferred = countries.find(country => country.code === 'HT');
    if (preferred) { countrySelect.value = preferred.code; }
    updateDialCode(); countryHelp.textContent = countries.length + ' countries and territories available; the calling code updates with your selection.';
    updateRegisterButton();
  } catch (_) {
    countryHelp.textContent = 'Could not load countries. Refresh the page and try again.';
  }
}
async function loadSignupChallenge(){
  signupChallengeId = ''; challengeIdInput.value = ''; securityAnswer.value = ''; updateRegisterButton();
  securityQuestion.textContent = 'Loading a new question…'; challengeStatus.textContent = '';
  challengeStatus.classList.remove('error');
  try {
    const data = await api('/api/auth/challenge');
    if (!data || !data.challengeId || !/^What is \d{2} \+ \d{2}\?$/.test(data.question)) throw new Error('Invalid challenge response');
    signupChallengeId = data.challengeId; challengeIdInput.value = data.challengeId;
    securityQuestion.textContent = data.question;
    challengeStatus.textContent = 'Answer the addition to continue.';
  } catch (_) {
    challengeStatus.textContent = 'Could not load a security question. Refresh and try again.';
    challengeStatus.classList.add('error');
  }
  updateRegisterButton();
}
function showAuth(register=false){
  clearOtp();
  $('#otpForm').classList.add('hidden'); $('#authSwitchRow').classList.remove('hidden');
  $('#loginForm').classList.toggle('hidden',register); $('#registerForm').classList.toggle('hidden',!register); $('#authScreen').classList.toggle('register-mode',register);
  $('#authTitle').textContent=register?'Create your workspace':'Welcome back'; $('#authSubtitle').textContent=register?'Register your business to request API access.':'Sign in to manage your API integrations.';
  $('#authSwitchText').textContent=register?'Already have an account?':'New to Zytrelix?'; $('#authSwitch').textContent=register?'Sign in':'Create an account';
  if (register) { if (!countriesLoaded) loadCountries(); loadSignupChallenge(); }
}
$('#authSwitch').addEventListener('click',()=>showAuth($('#registerForm').classList.contains('hidden')));
async function submitAuth(e,url,transform){
 e.preventDefault();const button=e.currentTarget.querySelector('button[type="submit"]');
 if(button.disabled)return;
 const form=new FormData(e.currentTarget);if(transform&&!transform(form))return;
 button.disabled=true;
 try{
  const d=await api(url,{method:'POST',body:JSON.stringify(Object.fromEntries(form))});
  if(d.otpRequired){showOtp(d);document.querySelectorAll('.auth-card input[type=password]').forEach(input=>{input.value='';});}
  else location.href=d.redirect||'/dashboard';
 }catch(err){toast(err.message);if(url==='/api/auth/register')await loadSignupChallenge();}
 finally{if(url==='/api/auth/register')updateRegisterButton();else button.disabled=false;}
}
let otpChallenge=null,otpTimer=null,otpBusy=false,otpRetryAt=0;
function clearOtp(){if(otpTimer)clearInterval(otpTimer);otpTimer=null;otpChallenge=null;otpBusy=false;$('#otpCode').value='';$('#otpError').classList.add('hidden');}
function updateOtpButtons(){
 const seconds=Math.max(0,Math.ceil((otpRetryAt-Date.now())/1000));
 $('#otpResend').disabled=otpBusy||seconds>0;
 $('#otpResend').textContent=seconds?'Resend code in '+seconds+'s':'Resend code';
 $('#otpVerify').disabled=otpBusy;$('#otpBack').disabled=otpBusy;
}
function showOtp(data){
 clearOtp();otpChallenge=data.challengeId;otpRetryAt=Date.now()+Number(data.retryAfter||0)*1000;
 $('#loginForm').classList.add('hidden');$('#registerForm').classList.add('hidden');$('#authSwitchRow').classList.add('hidden');
 $('#authScreen').classList.remove('register-mode');$('#otpForm').classList.remove('hidden');
 $('#authTitle').textContent='Check your email';$('#authSubtitle').textContent='Verify your email to continue securely.';
 $('#otpDestination').textContent='Enter the 6-digit code sent to '+data.maskedEmail+'.';
 updateOtpButtons();otpTimer=setInterval(updateOtpButtons,1000);$('#otpCode').focus();
}
function otpError(message){$('#otpError').textContent=message;$('#otpError').classList.remove('hidden');}
$('#otpForm').addEventListener('submit',async e=>{
 e.preventDefault();if(otpBusy||!otpChallenge)return;
 const code=$('#otpCode').value.trim();if(!/^\d{6}$/.test(code)){otpError('Enter the 6-digit verification code.');return;}
 otpBusy=true;updateOtpButtons();$('#otpError').classList.add('hidden');
 try{const d=await api('/api/auth/otp/verify',{method:'POST',body:JSON.stringify({challengeId:otpChallenge,code})});clearOtp();location.href=d.redirect||'/dashboard';}
 catch(err){otpError(err.message);$('#otpCode').value='';$('#otpCode').focus();}
 finally{otpBusy=false;updateOtpButtons();}
});
$('#otpResend').addEventListener('click',async()=>{
 if(otpBusy||!otpChallenge||Date.now()<otpRetryAt)return;
 otpBusy=true;updateOtpButtons();$('#otpError').classList.add('hidden');
 try{
  const d=await api('/api/auth/otp/resend',{method:'POST',body:JSON.stringify({challengeId:otpChallenge})});
  otpChallenge=d.challengeId;otpRetryAt=Date.now()+Number(d.retryAfter||60)*1000;$('#otpCode').value='';
  $('#otpDestination').textContent='A new code was sent to '+d.maskedEmail+'. Use the most recent code.';$('#otpCode').focus();
 }catch(err){otpError(err.message);}
 finally{otpBusy=false;updateOtpButtons();}
});
$('#otpBack').addEventListener('click',()=>{if(!otpBusy)showAuth(false);});
$('#loginForm').addEventListener('submit',e=>submitAuth(e,'/api/auth/login'));
const birthDate = $('[name="dateOfBirth"]'); birthDate.max = new Date().toISOString().slice(0,10);
countrySelect.addEventListener('change',updateDialCode);
$('#registerForm').addEventListener('submit',e=>submitAuth(e,'/api/auth/register',form=>{
  if(form.get('password')!==form.get('confirmPassword')){toast('Passwords do not match.');return false}
  if(!signupChallengeId){toast('Wait for the new security question to load.');return false}
  if(!/^\d{1,3}$/.test(String(form.get('securityAnswer')||'').trim())){toast('Enter the answer to the addition.');return false}
  form.set('challengeId',signupChallengeId); form.set('username',String(form.get('username')||'').trim().toLowerCase());
  form.delete('confirmPassword');return true
}));
document.querySelectorAll('.auth-card input[type=password]').forEach(input=>{const wrap=document.createElement('span');wrap.className='pw-wrap';input.parentNode.insertBefore(wrap,input);wrap.appendChild(input);const b=document.createElement('button');b.type='button';b.className='pw-toggle';b.textContent='👁';b.setAttribute('aria-label','Show password');b.addEventListener('click',()=>{const show=input.type==='password';input.type=show?'text':'password';b.classList.toggle('on',show);b.setAttribute('aria-label',show?'Hide password':'Show password')});wrap.appendChild(b)});
