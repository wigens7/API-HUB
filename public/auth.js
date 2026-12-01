const countrySelect = $('#countrySelect');
const phoneDialCode = $('#phoneDialCode');
const countryHelp = $('#countryHelp');
const captchaResponse = $('#captchaResponse');
const captchaStatus = $('#captchaStatus');
const registerSubmit = $('#registerSubmit');
let countriesLoaded = false;
let turnstileStarted = false;
let turnstileWidgetId = null;
let turnstileToken = '';
function updateRegisterButton(){ registerSubmit.disabled = !countriesLoaded || !turnstileToken; }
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
function setCaptchaStatus(message, error=false){ captchaStatus.textContent = message; captchaStatus.classList.toggle('error', error); }
function loadTurnstileScript(){
  if (window.turnstile) return Promise.resolve();
  return new Promise((resolve,reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; script.async = true; script.defer = true;
    script.onload = resolve; script.onerror = () => reject(new Error('Turnstile could not load'));
    document.head.appendChild(script);
  });
}
async function setupTurnstile(){
  if (turnstileStarted) return; turnstileStarted = true;
  try {
    const config = await api('/api/auth/config');
    if (!config.turnstileEnabled || !config.turnstileSiteKey) { setCaptchaStatus('Security verification is not configured yet. Registration is temporarily unavailable.', true); return; }
    await loadTurnstileScript();
    turnstileWidgetId = window.turnstile.render($('#turnstileWidget'), {
      sitekey: config.turnstileSiteKey, action: 'signup', theme: 'light',
      callback: token => { turnstileToken = token; captchaResponse.value = token; setCaptchaStatus('Verification complete.'); updateRegisterButton(); },
      'expired-callback': () => { turnstileToken = ''; captchaResponse.value = ''; setCaptchaStatus('The security check expired. Please complete it again.', true); updateRegisterButton(); },
      'error-callback': () => { turnstileToken = ''; captchaResponse.value = ''; setCaptchaStatus('The security check could not be verified. Try again.', true); updateRegisterButton(); }
    });
    setCaptchaStatus('Complete the check to enable registration.');
  } catch (_) { setCaptchaStatus('Security verification could not load. Refresh the page and try again.', true); }
}
function showAuth(register=false){
  $('#loginForm').classList.toggle('hidden',register); $('#registerForm').classList.toggle('hidden',!register); $('#authScreen').classList.toggle('register-mode',register);
  $('#authTitle').textContent=register?'Create your workspace':'Welcome back'; $('#authSubtitle').textContent=register?'Register your business to request API access.':'Sign in to manage your API integrations.';
  $('#authSwitchText').textContent=register?'Already have an account?':'New to Zytrelix?'; $('#authSwitch').textContent=register?'Sign in':'Create an account';
  if (register) { if (!countriesLoaded) loadCountries(); setupTurnstile(); }
}
$('#authSwitch').addEventListener('click',()=>showAuth($('#registerForm').classList.contains('hidden')));
async function submitAuth(e,url,transform){e.preventDefault();const form=new FormData(e.currentTarget);if(transform&&!transform(form))return;try{const d=await api(url,{method:'POST',body:JSON.stringify(Object.fromEntries(form))});location.href=d.redirect||'/dashboard'}catch(err){toast(err.message);if(url==='/api/auth/register'&&window.turnstile&&turnstileWidgetId!==null){turnstileToken='';captchaResponse.value='';window.turnstile.reset(turnstileWidgetId);setCaptchaStatus('Complete the check to try again.',true);updateRegisterButton()}}}
$('#loginForm').addEventListener('submit',e=>submitAuth(e,'/api/auth/login'));
const birthDate = $('[name="dateOfBirth"]'); birthDate.max = new Date().toISOString().slice(0,10);
countrySelect.addEventListener('change',updateDialCode);
$('#registerForm').addEventListener('submit',e=>submitAuth(e,'/api/auth/register',form=>{
  if(form.get('password')!==form.get('confirmPassword')){toast('Passwords do not match.');return false}
  if(!turnstileToken){toast('Complete the security check before registering.');return false}
  form.set('cf-turnstile-response',turnstileToken); form.set('username',String(form.get('username')||'').trim().toLowerCase());
  form.delete('confirmPassword');return true
}));
document.querySelectorAll('.auth-card input[type=password]').forEach(input=>{const wrap=document.createElement('span');wrap.className='pw-wrap';input.parentNode.insertBefore(wrap,input);wrap.appendChild(input);const b=document.createElement('button');b.type='button';b.className='pw-toggle';b.textContent='👁';b.setAttribute('aria-label','Show password');b.addEventListener('click',()=>{const show=input.type==='password';input.type=show?'text':'password';b.classList.toggle('on',show);b.setAttribute('aria-label',show?'Hide password':'Show password')});wrap.appendChild(b)});
