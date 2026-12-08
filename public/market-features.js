(()=> {
  const $=s=>document.querySelector(s), safe=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const read=()=>{try{return JSON.parse(localStorage.getItem('bz_favorites')||'[]').map(String)}catch{return[]}};
  const write=ids=>localStorage.setItem('bz_favorites',JSON.stringify(ids));
  const threads=()=>{try{return JSON.parse(localStorage.getItem('bz_chats')||'[]')}catch{return[]}};
  const saveThreads=x=>localStorage.setItem('bz_chats',JSON.stringify(x));
  let favoritesOnly=false, activeChat=null, chatTimer=null;
  const modal=document.createElement('div');modal.className='bz-modal';modal.id='bzFeatureModal';
  modal.innerHTML='<div class="bz-modal-card"><button class="bz-close" type="button" aria-label="بستن">×</button><div id="bzModalContent"></div></div>';
  document.body.appendChild(modal);
  const content=$('#bzModalContent');
  function open(html){content.innerHTML=html;modal.classList.add('show');}
  function close(){modal.classList.remove('show');if(chatTimer)clearInterval(chatTimer);chatTimer=null;activeChat=null;}
  modal.addEventListener('click',e=>{if(e.target===modal||e.target.closest('.bz-close'))close();});
  const top=$('.topbar');
  if(top){const b=document.createElement('button');b.className='bz-fav-nav';b.textContent='♡ علاقه‌مندی‌ها';b.type='button';b.onclick=()=>{favoritesOnly=!favoritesOnly;b.classList.toggle('active',favoritesOnly);b.textContent=favoritesOnly?'♥ نمایش همه':'♡ علاقه‌مندی‌ها';document.querySelectorAll('.product-card').forEach(card=>{const id=card.querySelector('[data-add]')?.dataset.add;card.hidden=favoritesOnly&&!read().includes(String(id));});$('#products')?.scrollIntoView({behavior:'smooth'});};top.insertBefore(b,top.querySelector('#cartOpen'));const chats=document.createElement('button');chats.className='bz-fav-nav';chats.type='button';chats.textContent='گفت‌وگوهای من';chats.onclick=()=>{open('<h2>گفت‌وگوهای من</h2><div id="bzThreadList"></div>');renderThreadList();};top.insertBefore(chats,top.querySelector('#cartOpen'));}
  function decorate(){
    document.querySelectorAll('.product-card').forEach(card=>{
      const add=card.querySelector('[data-add]');if(!add)return;
      const id=String(add.dataset.add), ids=read();
      let tools=card.querySelector('.bz-product-actions');
      if(!tools){tools=document.createElement('div');tools.className='bz-product-actions';card.appendChild(tools);}
      tools.innerHTML='<button type="button" data-fav="'+safe(id)+'" aria-label="علاقه‌مندی">'+(ids.includes(id)?'♥ ذخیره‌شده':'♡ ذخیره')+'</button><button type="button" data-chat="'+safe(id)+'">گفت‌وگو با فروشنده</button>';
      tools.querySelector('[data-fav]').classList.toggle('saved',ids.includes(id));
      card.hidden=favoritesOnly&&!ids.includes(id);
    });
  }
  new MutationObserver(decorate).observe($('#productGrid'),{childList:true,subtree:true});
  decorate();
  document.addEventListener('click',e=>{
    const fav=e.target.closest('[data-fav]'), chat=e.target.closest('[data-chat]');
    if(fav){const id=String(fav.dataset.fav),ids=read(),next=ids.includes(id)?ids.filter(x=>x!==id):[...ids,id];write(next);decorate();return;}
    if(chat){const card=chat.closest('.product-card'),id=chat.dataset.chat,title=card?.querySelector('h3')?.textContent||'محصول بازارینو';open('<span class="eyebrow">BAZARINO / CHAT</span><h2>گفت‌وگو درباره '+safe(title)+'</h2><p class="bz-muted">نام و شماره تماس را وارد کن تا پاسخ فروشنده را در همین بخش دریافت کنی.</p><form id="bzNewChat"><input name="name" maxlength="80" placeholder="نام شما" required><input name="phone" maxlength="30" inputmode="tel" placeholder="شماره تماس" required><textarea name="message" maxlength="1500" placeholder="پیامت به فروشنده…" required></textarea><button class="primary-btn full">ارسال پیام</button></form><div class="bz-saved-chats"><h3>گفت‌وگوهای قبلی</h3><div id="bzThreadList"></div></div><div id="bzChatNotice" class="notice"></div>');
      renderThreadList();$('#bzNewChat').onsubmit=async ev=>{ev.preventDefault();const f=new FormData(ev.target),b=ev.target.querySelector('button');b.disabled=true;try{const r=await fetch('/api/conversations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({productId:id,productTitle:title,name:f.get('name'),phone:f.get('phone'),message:f.get('message')})}),d=await r.json();if(!r.ok)throw Error(d.error||'ارسال پیام ناموفق بود');const list=threads();list.unshift({id:d.id,token:d.token,title});saveThreads(list.slice(0,30));openThread(d.id,d.token,title);}catch(err){$('#bzChatNotice').textContent=err.message;}finally{b.disabled=false;}};return;}
    const thread=e.target.closest('[data-thread]');if(thread){const item=threads().find(x=>String(x.id)===thread.dataset.thread);if(item)openThread(item.id,item.token,item.title);}
    if(e.target.closest('[data-chat-back]')){if(chatTimer)clearInterval(chatTimer);chatTimer=null;activeChat=null;open('<h2>گفت‌وگوهای من</h2><div id="bzThreadList"></div>');renderThreadList();}
  });
  function renderThreadList(){const el=$('#bzThreadList');if(!el)return;const list=threads();el.innerHTML=list.length?list.map(x=>'<button class="bz-thread-link" data-thread="'+safe(x.id)+'"><b>گفت‌وگو #'+safe(x.id)+'</b><span>'+safe(x.title)+'</span></button>').join(''):'<p class="bz-muted">هنوز گفت‌وگویی ثبت نکرده‌ای.</p>';}
  async function openThread(id,token,title){if(chatTimer)clearInterval(chatTimer);activeChat={id,token,title};open('<button class="bz-back" type="button" data-chat-back>← فهرست گفت‌وگوها</button><h2>'+safe(title)+'</h2><div class="bz-messages" id="bzMessages">در حال دریافت پیام‌ها…</div><form id="bzReplyForm"><textarea name="message" maxlength="1500" placeholder="پیام جدید…" required></textarea><button class="primary-btn full" data-chat-send>ارسال</button></form><div id="bzChatNotice" class="notice"></div>');$('#bzReplyForm').onsubmit=e=>{e.preventDefault();sendBuyerMessage();};await refreshThread();chatTimer=setInterval(refreshThread,10000);}
  async function refreshThread(){if(!activeChat)return;try{const r=await fetch('/api/conversations/'+activeChat.id,{headers:{Authorization:'Bearer '+activeChat.token}}),d=await r.json();if(!r.ok)throw Error(d.error);const box=$('#bzMessages');if(!box)return;box.innerHTML=d.messages.map(m=>'<div class="bz-message '+(m.sender==='buyer'?'mine':'theirs')+'"><small>'+(m.sender==='buyer'?'شما':'فروشنده')+'</small><p>'+safe(m.body)+'</p><time>'+new Date(m.created_at).toLocaleString('fa-IR')+'</time></div>').join('')||'<p class="bz-muted">هنوز پیامی نیست.</p>';box.scrollTop=box.scrollHeight;if(d.conversation.status==='closed')$('#bzChatNotice').textContent='این گفت‌وگو بسته شده است.';}catch(err){const box=$('#bzMessages');if(box)box.textContent=err.message;}}
  async function sendBuyerMessage(){if(!activeChat)return;const f=$('#bzReplyForm'),input=f?.elements.message;if(!input||!input.value.trim())return;const b=f.querySelector('button');b.disabled=true;try{const r=await fetch('/api/conversations/'+activeChat.id+'/messages',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+activeChat.token},body:JSON.stringify({message:input.value})}),d=await r.json();if(!r.ok)throw Error(d.error);input.value='';await refreshThread();}catch(err){$('#bzChatNotice').textContent=err.message;}finally{b.disabled=false;}}
})();