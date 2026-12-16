/* AMMAN DELIVERY — captain shell: navigation, movement timeline, login polish.
   Presentation only; every number comes from the server responses already in `state`. */
(function(){
  'use strict';
  var q=function(s,r){return (r||document).querySelector(s)},qa=function(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))};
  var titles={home:'نظرة عامة',orders:'حركاتي وطلباتي',settlement:'التسويات',history:'كشوف الحساب',notifications:'الإشعارات',profile:'حسابي'};

  /* ---------- Navigation (desktop side links + mobile tabs) ---------- */
  function moveGlow(){
    var bar=q('.cap-tabs'),glow=q('.cap-tabs .tab-glow'),act=q('.cap-tabs button.active');
    if(!bar||!glow)return;
    if(!act){glow.style.opacity='0';return}
    glow.style.opacity='1';
    var br=bar.getBoundingClientRect(),ar=act.getBoundingClientRect();
    glow.style.width=ar.width+'px';
    glow.style.transform='translateX('+(ar.right-br.right+6)+'px)';
  }
  function reflectNav(n){
    qa('.ux-nav [data-am-nav]').forEach(function(btn){var on=btn.dataset.amNav===n;btn.classList.toggle('is-current',on);if(on)btn.setAttribute('aria-current','page');else btn.removeAttribute('aria-current')});
    qa('.cap-tabs [data-tab]').forEach(function(btn){btn.classList.toggle('active',btn.dataset.tab===n)});
    var t=q('#amPageTitle');if(t)t.textContent=titles[n]||'بوابة الكابتن';
    requestAnimationFrame(moveGlow);
  }
  var oldGo=window.go;
  window.go=function(n,b){reflectNav(n);return oldGo(n,b)};
  window.adNavigate=function(n){var tab=q('.cap-tabs [data-tab="'+n+'"]');window.go(n,tab||null)};
  addEventListener('resize',moveGlow);

  /* ---------- Password eye ---------- */
  window.adTogglePassword=function(button){
    var field=document.getElementById('password');if(!field||!button)return;
    var show=field.type==='password';field.type=show?'text':'password';
    button.textContent=show?'إخفاء':'إظهار';
    button.setAttribute('aria-label',show?'إخفاء كلمة المرور':'إظهار كلمة المرور');
    button.setAttribute('aria-pressed',String(show));
  };

  /* ---------- Movement timeline (replaces the plain order list) ---------- */
  function timeline(){
    var list=document.getElementById('ordersList');
    if(typeof state==='undefined'||!list||typeof counterpart!=='function')return;
    var qv=((window.orderSearch&&orderSearch.value)||'').trim().toLowerCase(),t=(window.orderType&&orderType.value)||'all',st=(window.orderStatus&&orderStatus.value)||'all';
    var rows=state.moves.filter(function(m){var c=counterpart(m),text=(typeof movementText==='function'?movementText(m):m.original_text)||'',hay=[text,m.reply_text,m.group_name,c.name,c.phone].join(' ').toLowerCase(),ms=movementState(m);return (t==='all'||m.direction===t)&&(st==='all'||st===ms)&&(!qv||hay.indexOf(qv)>-1)});
    list.innerHTML='<div class="cp-movement-timeline">'+(rows.map(function(m,i){
      var c=counterpart(m),ms=movementState(m),rx=m.reaction||m.current_reaction||'—',klass=ms==='cancelled'?'cancelled':m.direction;
      var text=(typeof movementText==='function'&&movementText(m))||((String(m.original_type||(m.original_raw&&m.original_raw.messageData&&m.original_raw.messageData.typeMessage)||'').toLowerCase().indexOf('audio')>-1||String(m.media_mime||'').indexOf('audio/')===0)?'🎙️ تسجيل صوتي':'حركة بدون نص');
      var hist=reactionHistory(m);
      return '<article class="cp-move '+klass+'"><div class="cp-move-card"><div class="cp-move-head"><span class="status '+(m.direction==='production'?'ok':'info')+'">'+(m.direction==='production'?'📤 إنتاج':'📥 استهلاك')+'</span>'+movementBadge(m)+'<span class="cp-reaction-chip '+(i<2?'hot':'')+'">'+esc(rx)+' <b>'+money(m.amount)+' د.أ</b></span><time>'+dt(m.created_at)+'</time></div>'+
        '<div class="cp-move-main">'+esc(text)+(typeof mediaHTML==='function'?mediaHTML(m.original_raw,m.media_proxy_url,m.media_mime):'')+'</div>'+
        '<div class="cp-move-sub"><span>'+c.label+': <b>'+esc(c.name||'—')+'</b></span><span>'+esc(m.group_name||'—')+'</span></div>'+
        (hist?'<div class="callout" style="margin-top:10px">↻ تعديل العمولة: '+hist+'</div>':'')+
        '<div class="cp-move-actions"><button class="btn btn-sm" onclick="orderDetails('+m.id+')">🔎 التفاصيل</button><button class="btn btn-sm btn-danger" onclick="openObjection('+m.id+')">⚠️ اعتراض</button></div></div></article>';
    }).join('')||'<div class="empty">ما في حركات مطابقة</div>')+'</div>';
  }
  window.renderOrders=timeline;
  var oldRenderAll=window.renderAll;
  window.renderAll=function(){var r=oldRenderAll.apply(this,arguments);timeline();return r};

  /* ---------- Sounds: one success/warning cue per message ---------- */
  var oldTell=window.tell;
  window.tell=function(m){oldTell(m);var s=String(m||'');if(/^✅|تم /.test(s))window.ammanPlaySound&&ammanPlaySound('success');else if(/^❌|⛔|⚠/.test(s))window.ammanPlaySound&&ammanPlaySound('warning')};
  document.addEventListener('pointerdown',function(e){if(e.target.closest&&e.target.closest('.btn,.chip,.cap-tabs button,.ux-nav button'))window.ammanPlaySound&&ammanPlaySound('click')},{passive:true});

  /* ---------- Login polish ---------- */
  function loginPolish(){
    var card=q('#login .ux-login-card'),phone=q('#phone'),pw=q('#password'),btn=q('#login .btn-primary'),msg=q('#loginMsg');
    if(!card||!phone||!pw||!btn||typeof window.loginCaptain!=='function')return;
    var hint=q('#phoneHint'),caps=q('#capsHint'),remember=q('#rememberPhone');
    var clean=function(){return String(phone.value||'').replace(/[٠-٩]/g,function(c){return String(c.charCodeAt(0)-1632)}).replace(/[۰-۹]/g,function(c){return String(c.charCodeAt(0)-1776)}).replace(/[\s-]/g,'').replace(/^\+/,'').replace(/^00/,'')};
    var valid=function(v){return /^(07\d{8}|7\d{8}|9627\d{8})$/.test(v)};
    try{var saved=localStorage.getItem('amman_remember_phone');if(saved&&valid(saved)){phone.value=saved;if(remember)remember.checked=true}}catch(e){}
    phone.addEventListener('input',function(){var v=clean();if(hint)hint.textContent=v&&!valid(v)&&v.length>=9?'اكتب رقم أردني بصيغة 07XXXXXXXX':''});
    phone.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();pw.focus()}});
    pw.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();window.loginCaptain()}});
    pw.addEventListener('keyup',function(e){if(caps)caps.classList.toggle('visible',!!(e.getModifierState&&e.getModifierState('CapsLock')))});
    window.__adLoginEnhanced=true;
    var original=window.loginCaptain,running=false;
    window.loginCaptain=async function(){
      if(running)return;
      try{if(remember&&remember.checked)localStorage.setItem('amman_remember_phone',clean());else localStorage.removeItem('amman_remember_phone')}catch(e){}
      running=true;btn.disabled=true;
      var wait=document.createElement('div');wait.className='ux-login-wait';wait.innerHTML='<div style="text-align:center"><span class="spinner"></span><b>جاري تجهيز حسابك</b><div class="muted" style="font-size:12px">نتحقق من البيانات ونحمّل لوحتك</div></div>';
      var slow=setTimeout(function(){card.appendChild(wait)},350);
      try{await original.apply(this,arguments)}
      finally{
        clearTimeout(slow);wait.remove();running=false;btn.disabled=false;
        if(!document.body.classList.contains('captain-app-ready')&&!document.body.classList.contains('captain-onboarding')&&msg&&msg.textContent&&!/جاري/.test(msg.textContent)){card.classList.remove('shake');void card.offsetWidth;card.classList.add('shake')}
      }
    };
  }

  reflectNav('home');
  loginPolish();
})();
