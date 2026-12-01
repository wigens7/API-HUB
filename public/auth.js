const countryCodes = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');
const displayNames = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'region' }) : null;
const countrySelect = $('#countrySelect');
countryCodes.map(code => ({ code, name: displayNames ? displayNames.of(code) : code })).sort((a,b) => a.name.localeCompare(b.name)).forEach(country => {
  const option = document.createElement('option'); option.value = country.code; option.textContent = country.name; countrySelect.appendChild(option);
});
function showAuth(register=false){$('#loginForm').classList.toggle('hidden',register);$('#registerForm').classList.toggle('hidden',!register);$('#authScreen').classList.toggle('register-mode',register);$('#authTitle').textContent=register?'Create your workspace':'Welcome back';$('#authSubtitle').textContent=register?'Register your business to request API access.':'Sign in to manage your API integrations.';$('#authSwitchText').textContent=register?'Already have an account?':'New to Zytrelix?';$('#authSwitch').textContent=register?'Sign in':'Create an account'}
$('#authSwitch').addEventListener('click',()=>showAuth($('#registerForm').classList.contains('hidden')));
async function submitAuth(e,url,transform){e.preventDefault();const form=new FormData(e.currentTarget);if(transform&&!transform(form))return;try{const d=await api(url,{method:'POST',body:JSON.stringify(Object.fromEntries(form))});location.href=d.redirect||'/dashboard'}catch(err){toast(err.message)}}
$('#loginForm').addEventListener('submit',e=>submitAuth(e,'/api/auth/login'));
const birthDate = $('[name="dateOfBirth"]'); birthDate.max = new Date().toISOString().slice(0,10);
$('#registerForm').addEventListener('submit',e=>submitAuth(e,'/api/auth/register',form=>{
  if(form.get('password')!==form.get('confirmPassword')){toast('Passwords do not match.');return false}
  if(!/^[1-9][0-9]{7,14}$/.test(String(form.get('mobileNumber')||''))){toast('Enter your mobile number in international format, using digits only.');return false}
  if(String(form.get('securityAnswer')||'').trim()!=='18'){toast('The security-check answer is incorrect.');return false}
  form.set('username',String(form.get('username')||'').trim().toLowerCase());
  form.delete('confirmPassword');return true
}));
document.querySelectorAll('.auth-card input[type=password]').forEach(input=>{const wrap=document.createElement('span');wrap.className='pw-wrap';input.parentNode.insertBefore(wrap,input);wrap.appendChild(input);const b=document.createElement('button');b.type='button';b.className='pw-toggle';b.textContent='👁';b.setAttribute('aria-label','Show password');b.addEventListener('click',()=>{const show=input.type==='password';input.type=show?'text':'password';b.classList.toggle('on',show);b.setAttribute('aria-label',show?'Hide password':'Show password')});wrap.appendChild(b)});
