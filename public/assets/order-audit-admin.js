// «فحص الطلبات» — uses the admin page helpers (api, esc, dt, tell, showModal).
(()=>{
 const el=id=>document.getElementById(id),m3=v=>Number(v||0).toFixed(2);
 const day=d=>new Date(Date.now()-d*864e5).toLocaleDateString('en-CA',{timeZone:'Asia/Amman'});
 const who=p=>`<b>${esc(p.name||'—')}</b><div class="muted" dir="ltr">${esc(p.phone||'غير معروف')}</div>`;
 let range=null,last=null,busy=false;
 const ERR={SCAN_RUNNING:'يوجد فحص شغال الآن، انتظر حتى ينتهي',INVALID_RANGE:'اختر أسبوعاً، أو فترة لا تزيد عن 31 يوماً',UNAUTHORIZED:'انتهت الجلسة — سجل دخولك من جديد'};
 const why=j=>ERR[j.error]||j.message||j.error||'تعذر الاتصال بالسيرفر';
 async function wait(job){for(;;){await new Promise(r=>setTimeout(r,1500));const j=await api('/api/admin/order-audit/job/'+job);if(!j.ok)throw new Error(why(j));if(j.status==='failed')throw new Error(j.error);if(j.status==='done')return j.result}}
 window.loadOrderAudit=async()=>{
  if(!el('oaFrom').value){el('oaFrom').value=day(7);el('oaTo').value=day(0)}
  if(el('oaWeek').options.length>1)return;
  const j=await api('/api/admin/order-audit/weeks');
  if(j.ok)el('oaWeek').insertAdjacentHTML('beforeend',j.rows.map(w=>`<option value="${w.id}">الأسبوع #${w.id}${w.status==='open'?' — الحالي':''} (${new Date(w.starts_at).toLocaleDateString('ar-JO',{timeZone:'Asia/Amman'})})</option>`).join(''));
 };
 window.runOrderAudit=async()=>{
  if(busy)return;busy=true;el('oaRun').disabled=true;
  range=el('oaWeek').value?{week:el('oaWeek').value}:{from:el('oaFrom').value,to:el('oaTo').value};
  el('oaOut').innerHTML='<div class="empty"><span class="spinner"></span> جاري مطابقة سجلات واتساب مع الطلبات المسجلة. الفحص لا يغيّر أي رصيد.</div>';
  try{const j=await api('/api/admin/order-audit/scan',{method:'POST',body:JSON.stringify(range)});if(!j.ok)throw new Error(why(j));last=await wait(j.job);render()}
  catch(e){el('oaOut').innerHTML=`<div class="callout dangerbox">❌ ${esc(e.message)}</div>`}
  busy=false;el('oaRun').disabled=false;
 };
 const BOT={admin:'✅ مشرف',not_admin:'❌ ليس مشرفاً — لن يستطيع حذف الرسائل',unknown:'⚠️ تعذر التحديد',error:'⚠️ تعذر القراءة'};
 function render(){
  const r=last,h=r.health,stat=(t,v,c='')=>`<div class="stat"><span>${t}</span><b class="${c}">${v}</b></div>`;
  el('oaOut').innerHTML=`<div class="stats">${stat('الطلبات المسجلة',r.registered.n)}${stat('المحسوبة منها',r.registered.counted)}${stat('طلبات ناقصة مثبتة',r.missing_count,'money minus')}${stat('قيمة العمولات الناقصة',m3(r.missing_value),'money minus')}${stat('كباتن متضررون',r.affected.length)}${stat('تحتاج مراجعة يدوية',r.review_count)}</div>
  ${r.first_at?`<div class="callout">أول طلب ناقص ضمن هذه الفترة: <b>${dt(r.first_at)}</b></div>`:''}${r.warnings.map(w=>`<div class="callout dangerbox" style="margin-top:8px">⚠️ ${esc(w)}</div>`).join('')}
  <div class="callout" style="margin-top:8px">واتساب: <b>${esc(h.gateway)}</b> — المعالج: <b>${h.worker?'شغال':'متوقف'}</b> — آخر رسالة: ${dt(h.last_message)} — آخر تفاعل: ${dt(h.last_reaction)}${h.groups.map(g=>`<br>البوت في «${esc(g.name)}»: <b>${BOT[g.bot]}</b>`).join('')}</div>
  <h4>الطلبات الناقصة القابلة للاستكمال</h4>
  ${r.ready.length?`<div class="filters" style="margin-bottom:8px"><button class="btn" onclick="oaPick(true)">تحديد الكل</button><button class="btn" onclick="oaPick(false)">إلغاء التحديد</button><button id="oaApply" class="btn btn-primary" onclick="applyOrderAudit()">استكمال الطلبات الناقصة</button></div>
  <div class="table"><table><thead><tr><th></th><th>وقت اللايك</th><th>الأسبوع</th><th>نص الطلب</th><th>المنتج</th><th>المستهلك</th><th>العمولة</th><th>سبب النقص</th></tr></thead><tbody>${r.ready.map(x=>`<tr><td><input type="checkbox" class="oa-pick" value="${esc(x.id)}" data-v="${x.value}" onchange="oaCount()" aria-label="اختيار الطلب"></td><td>${dt(x.at)}</td><td>${x.week_id?'#'+x.week_id:'—'}</td><td class="oa-text">${esc(x.order_text||'(بدون نص)')}</td><td>${who(x.producer)}</td><td>${who(x.consumer)}</td><td><b>${m3(x.value)}</b> ${esc(x.reaction)}</td><td class="oa-text">${esc(x.reason)}${x.unregistered.length?'<br><span class="badge wait">سيتم تسجيل: '+x.unregistered.map(esc).join('، ')+'</span>':''}</td></tr>`).join('')}</tbody></table></div>${r.missing_count>r.ready.length?`<p class="muted">يظهر أول ${r.ready.length} طلب. استكملها ثم أعد الفحص للباقي.</p>`:''}`:'<div class="empty">✅ لا توجد طلبات ناقصة مثبتة في هذه الفترة</div>'}
  ${r.affected.length?`<h4>الكباتن المتضررون</h4><div class="table"><table><thead><tr><th>الكابتن</th><th>الحالة</th><th>طلبات</th><th>إنتاج ناقص</th><th>استهلاك ناقص</th></tr></thead><tbody>${r.affected.map(a=>`<tr><td>${who(a)}</td><td>${a.registered?'<span class="badge ok">مسجل</span>':'<span class="badge off">غير مسجل</span>'}</td><td>${a.orders}</td><td class="money plus">${m3(a.production)}</td><td class="money minus">${m3(a.consumption)}</td></tr>`).join('')}</tbody></table></div>`:''}
  ${r.review.length?`<h4>لا يمكن استكمالها تلقائياً</h4><div class="table"><table><thead><tr><th>الوقت</th><th>نص الطلب</th><th>المنتج</th><th>المستهلك</th><th>القيمة</th><th>السبب</th></tr></thead><tbody>${r.review.map(x=>`<tr><td>${dt(x.at)}</td><td class="oa-text">${esc(x.order_text||'—')}</td><td>${who(x.producer)}</td><td>${who(x.consumer)}</td><td>${m3(x.value)}</td><td class="oa-text">${esc(x.reason)}</td></tr>`).join('')}</tbody></table></div>`:''}
  ${r.unresolved.length?`<h4>معرفات مخفية بدون رقم مؤكد</h4><div class="callout">${r.unresolved.map(u=>`${esc(u.name||'بدون اسم')} <span dir="ltr">${esc(u.lid)}</span> (${u.events})`).join('<br>')}</div>`:''}`;
  if(r.ready.length)oaPick(true);
 }
 window.oaPick=v=>{document.querySelectorAll('.oa-pick').forEach(x=>x.checked=v);oaCount()};
 window.oaCount=()=>{const c=[...document.querySelectorAll('.oa-pick:checked')],b=el('oaApply');if(!b)return;b.disabled=!c.length;b.textContent=`استكمال الطلبات الناقصة (${c.length} طلب — ${m3(c.reduce((a,x)=>a+Number(x.dataset.v),0))} د.أ)`};
 window.applyOrderAudit=async()=>{
  const ids=[...document.querySelectorAll('.oa-pick:checked')].map(x=>x.value);if(!ids.length||busy)return;
  if(!confirm(`احتساب ${ids.length} طلب ناقص للطرفين؟\nالطلبات من أسابيع مسكّرة تُحتسب في الأسبوع الحالي مع بقاء تاريخها الأصلي في السجل. لا يتم تغيير الأرشيف.`))return;
  busy=true;el('oaApply').disabled=true;el('oaApply').textContent='جاري الاستكمال...';
  try{const j=await api('/api/admin/order-audit/apply',{method:'POST',body:JSON.stringify({...range,ids})});if(!j.ok)throw new Error(why(j));const x=await wait(j.job);busy=false;
   showModal('نتيجة الاستكمال',`<div class="stats"><div class="stat"><span>طلبات مسترجعة</span><b>${x.applied}</b></div><div class="stat"><span>قيمة العمولات</span><b>${m3(x.value)}</b></div><div class="stat"><span>كباتن</span><b>${x.captains}</b></div><div class="stat"><span>لم تُسترجع</span><b>${x.skipped.length}</b></div></div>${x.skipped.map(s=>`<div class="callout" style="margin-top:6px"><span dir="ltr">${esc(s.id)}</span>: ${esc(s.reason)}</div>`).join('')}`);
   await runOrderAudit();if(window.loadAll)loadAll()}
  catch(e){busy=false;tell('❌ '+e.message);oaCount()}
 };

 // Restoring waived debts (only on systems that have the panel).
 let debts=null;
 window.loadDebtRestore=async()=>{
  const box=el('debtRestoreBox');if(!box)return;box.innerHTML='<div class="empty">جاري الفحص...</div>';
  const j=await api('/api/admin/debt-restore');if(!j.ok){box.innerHTML=`<div class="callout dangerbox">❌ ${esc(why(j))}</div>`;return}
  debts=j;const row=(x,p)=>`<tr>${p?`<td><input type="checkbox" class="dr-pick" value="${esc(x.key)}" data-v="${x.amount}" checked onchange="drCount()" aria-label="اختيار"></td>`:''}<td>${who(x)}</td><td>${x.week_id?'#'+x.week_id:'—'}</td><td class="money minus"><b>${m3(x.amount)}</b></td><td>${dt(x.at)}</td><td class="oa-text">${p?(x.kind==='waived'?'أسقطه النظام تلقائياً':'لم يُرحّل للأسبوع التالي'):esc(x.reason)}</td></tr>`;
  box.innerHTML=`<div class="stats"><div class="stat"><span>مبالغ قابلة للإرجاع</span><b class="money minus">${m3(j.total)}</b></div><div class="stat"><span>كباتن</span><b>${j.captains}</b></div><div class="stat"><span>تحتاج مراجعة</span><b>${m3(j.review_total)}</b></div><div class="stat"><span>تم إرجاعه سابقاً</span><b>${m3(j.restored.total)}</b></div></div>${j.first_at?`<div class="callout">بدأ إسقاط الديون: <b>${dt(j.first_at)}</b></div>`:''}
  ${j.ready.length?`<div class="filters" style="margin:10px 0"><button id="drApply" class="btn btn-primary" onclick="applyDebtRestore()"></button></div><div class="table"><table><thead><tr><th></th><th>الكابتن</th><th>الأسبوع</th><th>المبلغ</th><th>تاريخ الإسقاط</th><th>السبب</th></tr></thead><tbody>${j.ready.map(x=>row(x,1)).join('')}</tbody></table></div>`:'<div class="empty">✅ لا توجد ديون مفقودة قابلة للإرجاع</div>'}
  ${j.review.length?`<h4>لا تُرجع تلقائياً</h4><div class="table"><table><thead><tr><th>الكابتن</th><th>الأسبوع</th><th>المبلغ</th><th>تاريخ الإسقاط</th><th>السبب</th></tr></thead><tbody>${j.review.map(x=>row(x,0)).join('')}</tbody></table></div>`:''}`;
  drCount();
 };
 window.drCount=()=>{const c=[...document.querySelectorAll('.dr-pick:checked')],b=el('drApply');if(b){b.disabled=!c.length;b.textContent=`إرجاع المستحقات المحددة (${m3(c.reduce((a,x)=>a+Number(x.dataset.v),0))} د.أ)`}};
 window.applyDebtRestore=async()=>{
  const keys=[...document.querySelectorAll('.dr-pick:checked')].map(x=>x.value);if(!keys.length)return;
  if(!confirm('إرجاع هذه المستحقات على حسابات الكباتن؟ ألغِ تحديد أي كابتن دفع خارج النظام.'))return;
  el('drApply').disabled=true;const j=await api('/api/admin/debt-restore',{method:'POST',body:JSON.stringify({keys})});
  tell(j.ok?`✅ تم إرجاع ${m3(j.total)} د.أ لعدد ${j.captains} كابتن`:'❌ '+why(j));await loadDebtRestore();if(j.ok)loadAll();
 };
})();
