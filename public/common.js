const $ = (s, root=document) => root.querySelector(s);
const $$ = (s, root=document) => [...root.querySelectorAll(s)];
function toast(message){const el=$('#toast');el.textContent=message;el.classList.add('show');clearTimeout(window.__toastTimer);window.__toastTimer=setTimeout(()=>el.classList.remove('show'),3000)}
function esc(value){return String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function date(value){return value?new Date(value).toLocaleString():'—'}
function setRows(id,html,cols){$(id).innerHTML=html||`<tr><td colspan="${cols}" class="empty">No records found.</td></tr>`}
function tagClass(status){const s=String(status||'').toLowerCase();return s.includes('approv')||s==='active'?'active':s.includes('reject')||s==='suspended'||s==='cancelled'||s==='revoked'?'revoked':'pending'}
// Session lives in an httpOnly cookie set by the server; the page never sees the token.
async function api(url, options={},pinRetry=false){const headers={'Content-Type':'application/json','X-Zytrelix-Client':'web',...(options.headers||{})};const res=await fetch(url,{...options,headers,credentials:'same-origin'});let data={};try{data=await res.json()}catch{}if(!res.ok){if(res.status===428&&data.code==='TRANSACTION_PIN_REQUIRED'&&!pinRetry&&typeof requestTransactionPin==='function'){const pin=await requestTransactionPin(url,options,data.pinLength);if(pin===null)throw new Error('Transaction cancelled.');return api(url,{...options,headers:{...headers,'X-Transaction-PIN':pin}},true)}if(res.status===401||(res.status===403&&/suspended/i.test(data.error||''))){location.href='/login';}throw new Error(data.error||`Request failed (${res.status})`)}return data}
async function logout(){try{await api('/api/auth/logout',{method:'POST'})}catch{}location.href='/login'}
function initShell(pageNames, loaders, allowed){
 const pages=Object.keys(pageNames);
 function navigate(page){if(!pages.includes(page))return;$$('.page').forEach(el=>el.classList.toggle('active',el.id===`page-${page}`));$$('.nav-item').forEach(el=>el.classList.toggle('active',el.dataset.page===page));$('#crumb').textContent=pageNames[page];$('#sidebar').classList.remove('open');history.replaceState(null,'','#'+page);if(loaders[page])loaders[page]().catch(e=>toast(e.message))}
 $$('.nav-item').forEach(b=>b.addEventListener('click',()=>navigate(b.dataset.page)));
 $('#logoutBtn').addEventListener('click',logout);$('#mobileMenu').addEventListener('click',()=>$('#sidebar').classList.toggle('open'));
 const start=location.hash.slice(1);if(pages.includes(start)&&start!=='overview')navigate(start);
 return navigate;
}

const CHAT_MAX=800;
function chatThreadHTML(msgs,me,labels){let day='',out='';for(const m of msgs){const d=new Date(m.created_at),dk=d.toLocaleDateString();if(dk!==day){day=dk;out+='<div class="chat-day">'+esc(dk)+'</div>';}const mine=m.author===me;out+='<div class="bubble '+(mine?'me':'them')+'">'+(mine?'':'<span class="who">'+esc(labels[m.author]||m.author)+'</span>')+esc(m.message)+'<time>'+d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})+'</time></div>';}return out||'<div class="chat-empty">No messages yet.</div>';}
function chatComposerHTML(){return '<form class="chat-composer"><textarea name="message" rows="1" maxlength="'+CHAT_MAX+'" placeholder="Type a message" required></textarea><span class="count">0/'+CHAT_MAX+'</span><button type="submit" aria-label="Send">➤</button></form>';}
function wireComposer(root,onSend){const f=root.querySelector('.chat-composer');if(!f)return;const ta=f.message,cnt=f.querySelector('.count');ta.addEventListener('input',()=>{ta.style.height='auto';ta.style.height=Math.min(ta.scrollHeight,120)+'px';cnt.textContent=ta.value.length+'/'+CHAT_MAX;});ta.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();f.requestSubmit();}});f.addEventListener('submit',async e=>{e.preventDefault();const v=ta.value.trim();if(!v)return;f.querySelector('button').disabled=true;try{await onSend(v);}catch(err){toast(err.message);}finally{const b=f.querySelector('button');if(b)b.disabled=false;}});}
function scrollChat(root){const t=root.querySelector('.chat-thread');if(t)t.scrollTop=t.scrollHeight;}

// In-page dialogs replace the browser's native alert/confirm/prompt boxes.
// dialog({title,message,fields:[{name,label,value,placeholder,hint,multiline,required}],confirmText,cancelText,danger}) resolves to an object of values, or null when cancelled.
function dialog(o){
 return new Promise(resolve=>{
  const prev=document.activeElement;
  const wrap=document.createElement('div');wrap.className='zdlg-backdrop';
  const fields=(o.fields||[]).map((f,i)=>`<label class="zdlg-field"><span>${esc(f.label||'')}</span>${f.multiline?`<textarea name="${esc(f.name)}" rows="3" placeholder="${esc(f.placeholder||'')}" ${f.required?'required':''}>${esc(f.value||'')}</textarea>`:`<input name="${esc(f.name)}" type="${f.password?'password':'text'}" ${f.pin?'inputmode="numeric" pattern="[0-9]{6}" maxlength="6"':''} autocomplete="${f.password?'new-password':'off'}" placeholder="${esc(f.placeholder||'')}" value="${esc(f.value||'')}" ${f.required?'required':''}>`}${f.hint?`<small>${esc(f.hint)}</small>`:''}</label>`).join('');
  wrap.innerHTML=`<form class="zdlg" role="dialog" aria-modal="true" aria-label="${esc(o.title||'')}"><h3>${esc(o.title||'')}</h3>${o.message?`<p>${esc(o.message)}</p>`:''}${o.rows?`<dl class="zdlg-rows">${o.rows.map(r=>`<div class="${r[2]||''}"><dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd></div>`).join('')}</dl>`:''}${o.actions?`<div class="zdlg-acts">${o.actions.map(a=>`<button type="button" class="zdlg-act" data-act="${esc(a.id)}"><span class="ai">${esc(a.icon||'')}</span><span class="at"><b>${esc(a.title)}</b><small>${esc(a.sub||'')}</small></span><span class="ar">→</span></button>`).join('')}</div>`:''}${fields}${o.live?'<dl class="zdlg-rows" data-live></dl>':''}<div class="zdlg-actions"><button type="button" class="btn secondary" ${o.hideCancel?'hidden':''} data-x="cancel">${esc(o.cancelText||'Cancel')}</button><button type="submit" class="btn ${o.danger?'danger':'primary'}">${esc(o.confirmText||'Confirm')}</button></div></form>`;
  const form=wrap.firstElementChild;
  const liveBox=form.querySelector('[data-live]');const paint=()=>{if(!liveBox)return;const v={};for(const f of o.fields||[])v[f.name]=String(form.elements[f.name].value||'').trim();liveBox.innerHTML=o.live(v).map(r=>`<div class="${r[2]||''}"><dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd></div>`).join('')};if(liveBox){form.addEventListener('input',paint);paint()}
  const close=v=>{document.removeEventListener('keydown',onKey,true);wrap.remove();if(prev&&prev.focus)prev.focus();resolve(v)};
  const onKey=e=>{if(e.key==='Escape'){e.preventDefault();close(null)}};
  document.addEventListener('keydown',onKey,true);
  wrap.addEventListener('mousedown',e=>{if(e.target===wrap)close(null)});
  form.querySelector('[data-x="cancel"]').addEventListener('click',()=>close(null));form.querySelectorAll('[data-act]').forEach(b=>b.addEventListener('click',()=>close({action:b.dataset.act})));
  form.addEventListener('submit',e=>{e.preventDefault();const v={};for(const f of o.fields||[])v[f.name]=String(form.elements[f.name].value||'').trim();close(v)});
  document.body.appendChild(wrap);
  const first=form.querySelector('input,textarea')||form.querySelector('button[type="submit"]');first.focus();if(first.select)first.select();
 });
}
const confirmBox=(title,message,confirmText,danger)=>dialog({title,message,confirmText:confirmText||'Confirm',danger}).then(v=>!!v);
