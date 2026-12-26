// Balance adjustment and captain orders. Uses admin.html helpers.
(()=>{
 const el=id=>document.getElementById(id);
 const readName=()=>{try{return localStorage.getItem('amman_admin_name')||''}catch(e){return ''}};
 const saveName=v=>{try{localStorage.setItem('amman_admin_name',v)}catch(e){}};
 const signed=v=>(Number(v)>0?'+':'')+money(v);
 const cls=v=>Number(v)<0?'minus':'plus';
 const ERR={INVALID_AMOUNT:'اكتب مبلغ صحيح أكبر من صفر',REASON_REQUIRED:'اكتب سبب التعديل',ADMIN_NAME_REQUIRED:'اكتب اسم المشرف',NO_OPEN_WEEK:'لا يوجد أسبوع مفتوح',CAPTAIN_NOT_FOUND:'الكابتن غير موجود',NO_ANSWER:'تعذر الاتصال بالسيرفر'};
 const why=j=>ERR[j.error]||j.error||'تعذر الاتصال بالسيرفر';

 // ---------- balance ----------
 let bal=null;
 const KIND={add:'➕ إضافة مبلغ',deduct:'➖ خصم مبلغ',target:'🎯 تحديد رصيد نهائي',adjustment_production:'تصحيح إنتاج',adjustment_consumption:'تصحيح استهلاك',manual_production:'أوردرات يدوية — إنتاج',manual_consumption:'أوردرات يدوية — استهلاك'};
 window.openBalanceAdjust=async phone=>{
  const j=await api('/api/admin/captains/'+encodeURIComponent(phone)+'/balance-history');
  if(!j.ok)return tell('❌ '+why(j));
  bal={phone,net:Number(j.captain.net),id:(crypto.randomUUID?crypto.randomUUID():Date.now()+'-'+Math.random().toString(36).slice(2)),busy:false};
  showModal('💰 تعديل الرصيد — '+j.captain.name,`<div class="ct-balance"><div><small>الرصيد الكلي الحالي (مع القديم)</small><b class="money ${cls(bal.net)}" dir="ltr">${money(bal.net)}</b></div><div><small>الرصيد بعد التعديل</small><b id="baAfter" dir="ltr">${money(bal.net)}</b></div></div>
  <div class="form-grid" style="margin-top:12px">
   <label>العملية<select id="baOp" class="select" onchange="previewBalance()"><option value="add">➕ إضافة مبلغ</option><option value="deduct">➖ خصم مبلغ</option></select></label>
   <label>المبلغ (د.أ)<input id="baAmount" class="input" type="number" inputmode="decimal" min="0.001" step="0.001" oninput="previewBalance()"></label>
   <label>سبب التعديل<input id="baNote" class="input" maxlength="500"></label>
   <label>اسم المشرف<input id="baAdmin" class="input" maxlength="80" value="${esc(readName())}"></label>
   <button id="baSave" class="btn btn-primary wide" onclick="saveBalanceAdjust()">حفظ التعديل</button></div>
  <h4 style="margin:18px 0 8px">سجل التعديلات المالية</h4>
  ${j.rows.length?`<div class="table"><table><thead><tr><th>التاريخ</th><th>العملية</th><th>المبلغ</th><th>قبل</th><th>بعد</th><th>السبب</th><th>المشرف</th><th>الأسبوع</th></tr></thead><tbody>${j.rows.map(x=>`<tr><td>${dt(x.created_at)}</td><td>${KIND[x.kind]||esc(x.kind)}</td><td class="money ${cls(x.delta)}" dir="ltr">${signed(x.delta)}</td><td dir="ltr">${x.previous_net===null?'—':money(x.previous_net)}</td><td dir="ltr">${x.target_net===null?'—':money(x.target_net)}</td><td class="ct-wrap">${esc(x.note||'—')}</td><td>${esc(x.admin_name||'—')}</td><td>#${x.week_id}</td></tr>`).join('')}</tbody></table></div>`:'<div class="empty">لا توجد تعديلات سابقة</div>'}`);
 };
 window.previewBalance=()=>{const a=Number(el('baAmount').value)||0,n=bal.net+(el('baOp').value==='add'?a:-a),o=el('baAfter');o.textContent=money(n);o.className='money '+cls(n)};
 window.saveBalanceAdjust=async()=>{
  if(!bal||bal.busy)return;
  const amount=Number(el('baAmount').value),note=el('baNote').value.trim(),admin_name=el('baAdmin').value.trim();
  if(!(amount>0))return tell('❌ '+ERR.INVALID_AMOUNT);if(note.length<2)return tell('❌ '+ERR.REASON_REQUIRED);if(admin_name.length<2)return tell('❌ '+ERR.ADMIN_NAME_REQUIRED);
  bal.busy=true;el('baSave').disabled=true;saveName(admin_name);
  const phone=bal.phone;let j;
  try{j=await api('/api/admin/captains/'+encodeURIComponent(phone)+'/balance-adjust',{method:'POST',body:JSON.stringify({operation:el('baOp').value,amount,note,admin_name,request_id:bal.id})})}catch(e){j={ok:false}}
  bal.busy=false;if(el('baSave'))el('baSave').disabled=false;
  if(!j.ok)return tell('❌ '+why(j));
  tell(`✅ الرصيد من ${money(j.row.previous_net)} إلى ${money(j.row.target_net)} د.أ`);
  await openBalanceAdjust(phone);loadAll();
 };

 // ---------- orders ----------
 let ord=null;
 const ST={active:['ok','✅ محسوب'],waiting:['wait','⏳ بانتظار اللايك'],waiting_registration:['wait','بانتظار تسجيل رقم'],cancelled:['off','🚫 ملغي']};
 const MEDIA=t=>/audio/i.test(t)?'🎙️ تسجيل صوتي':/image/i.test(t)?'🖼️ صورة':/video/i.test(t)?'🎬 فيديو':/document/i.test(t)?'📎 ملف':'';
 window.openCaptainOrders=async phone=>{
  ord={phone,page:1,seq:0};
  showModal('📦 أوردرات الكابتن',`<div class="ct-tabs">${[['all','الكل'],['current','الأسبوع الحالي'],['archive','المؤرشفة']].map((x,i)=>`<button class="btn ${i?'':'btn-primary'}" data-scope="${x[0]}">${x[1]}</button>`).join('')}</div>
  <div class="ct-filters"><input id="orQ" class="input ct-full" type="search" placeholder="🔎 نص الأوردر، اسم، أو رقم"><label>الأسبوع<select id="orWeek" class="select"><option value="">كل الأسابيع</option></select></label><label>الحالة<select id="orStatus" class="select"><option value="">كل الحالات</option>${Object.entries(ST).map(([k,v])=>`<option value="${k}">${v[1]}</option>`).join('')}</select></label><label>من تاريخ<input id="orFrom" class="input" type="date"></label><label>إلى تاريخ<input id="orTo" class="input" type="date"></label></div>
  <div id="orOut"><div class="empty">جاري التحميل...</div></div>`);
  ord.scope='all';
  modalBody.querySelectorAll('[data-scope]').forEach(b=>b.onclick=()=>{ord.scope=b.dataset.scope;el('orWeek').value='';modalBody.querySelectorAll('[data-scope]').forEach(x=>x.classList.toggle('btn-primary',x===b));loadCaptainOrders(1)});
  ['orWeek','orStatus','orFrom','orTo'].forEach(i=>el(i).onchange=()=>loadCaptainOrders(1));
  let t;el('orQ').oninput=()=>{clearTimeout(t);t=setTimeout(()=>loadCaptainOrders(1),350)};
  await loadCaptainOrders(1);
 };
 window.loadCaptainOrders=async page=>{
  const seq=++ord.seq,p=new URLSearchParams({scope:ord.scope,page,q:el('orQ').value.trim(),week:el('orWeek').value,status:el('orStatus').value,from:el('orFrom').value,to:el('orTo').value});
  const j=await api('/api/admin/captains/'+encodeURIComponent(ord.phone)+'/orders?'+p);
  if(seq!==ord.seq||!el('orOut'))return;
  if(!j.ok){el('orOut').innerHTML=`<div class="empty">❌ ${esc(why(j))}</div>`;return}
  modalTitle.textContent='📦 أوردرات — '+j.captain.name;
  if(el('orWeek').options.length===1)el('orWeek').insertAdjacentHTML('beforeend',j.weeks.map(w=>`<option value="${w.id}">#${w.id}${w.status==='open'?' — الحالي':' — '+new Date(w.starts_at).toLocaleDateString('ar-JO',{timeZone:'Asia/Amman'})}</option>`).join(''));
  const s=j.summary;
  el('orOut').innerHTML=`<div class="ct-sum"><div><small>عدد الأوردرات</small><b>${s.orders}</b></div><div><small>المحسوبة</small><b>${s.counted}</b></div><div><small>إجمالي العمولات</small><b>${money(s.commissions)}</b></div><div><small>إنتاج</small><b class="money plus">${money(s.production)}</b></div><div><small>استهلاك</small><b class="money minus">${money(s.consumption)}</b></div></div>`+
  (j.rows.map(x=>{const st=ST[x.status]||['info',esc(x.status)],m=MEDIA(x.message_type);return `<article class="ct-order"><header><b>#${x.id}</b><span class="badge ${st[0]}">${st[1]}</span><span class="badge info">${x.week_status==='open'?'الأسبوع الحالي':'مؤرشف'} #${x.week_id??'—'}</span><time>${dt(x.created_at)}</time></header>
   <p>${x.order_text?esc(x.order_text):m?'':'<span class="muted">نص الأوردر غير محفوظ</span>'}</p>${m?`<button class="btn" onclick="openOrderMedia(${x.id},this)">${m} — فتح</button>`:''}
   <dl><div><dt>المنتج</dt><dd>${esc(x.producer_name)}<br><span dir="ltr">${esc(x.producer_phone)}</span></dd></div><div><dt>المستهلك</dt><dd>${esc(x.consumer_name)}<br><span dir="ltr">${esc(x.consumer_phone)}</span></dd></div><div><dt>العمولة</dt><dd><b class="money ${x.captain_role==='producer'?'plus':'minus'}">${money(x.current_value)} د.أ</b> ${esc(x.current_reaction||'')}<br>${x.captain_role==='producer'?'إله — إنتاج':'عليه — استهلاك'}</dd></div></dl></article>`}).join('')||'<div class="empty">لا توجد أوردرات مطابقة</div>')+
  (j.pages>1?`<div class="ct-pages"><button class="btn" ${j.page<=1?'disabled':''} onclick="loadCaptainOrders(${j.page-1})">السابق</button><span>صفحة ${j.page} من ${j.pages}</span><button class="btn" ${j.page>=j.pages?'disabled':''} onclick="loadCaptainOrders(${j.page+1})">التالي</button></div>`:'');
  if(page>1)modalBody.scrollTop=0;
 };
 window.openOrderMedia=async(id,b)=>{
  b.disabled=true;
  try{const r=await fetch('/api/admin/orders/'+id+'/media',{headers:{authorization:'Bearer '+token}});if(!r.ok)throw 0;
   const f=await r.blob(),u=URL.createObjectURL(f),k=f.type.split('/')[0],n=document.createElement(k==='audio'?'audio':k==='video'?'video':k==='image'?'img':'a');
   if(n.tagName==='A'){n.href=u;n.download='order-'+id;n.textContent='تنزيل الملف';n.className='btn'}else{n.src=u;n.controls=true;n.style.width='100%'}b.replaceWith(n);
  }catch(e){b.disabled=false;tell('❌ الملف غير متوفر')}
 };
})();
