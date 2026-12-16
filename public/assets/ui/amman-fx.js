/* AMMAN DELIVERY — cinematic layer (presentation only).
   Never touches accounting data: it only animates what the page already rendered. */
(function(){
  'use strict';
  var reduce=window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches;
  var touch=window.matchMedia&&matchMedia('(hover: none)').matches;
  var FX=window.AmmanFX={};

  /* ---------- 1. Intro curtain (once per browser session) ---------- */
  function intro(){
    var mode=document.body.getAttribute('data-intro');
    if(!mode||reduce)return;
    var key='amman_intro_'+mode;
    try{if(sessionStorage.getItem(key))return;sessionStorage.setItem(key,'1')}catch(e){}
    var word='AMMAN DELIVERY'.split('').map(function(ch,i){
      if(ch===' ')return '<i style="width:.4em"></i>';
      return '<i class="'+(i>5?'r':'')+'" style="animation-delay:'+(0.25+i*0.05).toFixed(2)+'s">'+ch+'</i>';
    }).join('');
    var el=document.createElement('div');el.id='fxIntro';el.setAttribute('role','status');el.setAttribute('aria-label','جاري فتح AMMAN DELIVERY');
    el.innerHTML='<div class="fi-grid"></div><div class="fi-core"><div class="fi-ring"><img src="/assets/amman-logo.jpeg" alt=""></div><div class="fi-word">'+word+'</div><div class="fi-sub">'+(document.body.getAttribute('data-intro-sub')||'MOVE • TRACK • SETTLE')+'</div><div class="fi-bar"></div></div><button class="fi-skip" type="button">تخطي</button>';
    document.body.appendChild(el);
    var done=false;
    function leave(){if(done)return;done=true;el.classList.add('leave');setTimeout(function(){el.remove()},850)}
    el.querySelector('.fi-skip').addEventListener('click',leave);
    setTimeout(leave,2300);
  }

  /* ---------- 2. Ambient stage: drifting embers + light streaks ---------- */
  function stage(){
    if(reduce||document.body.hasAttribute('data-no-stage'))return;
    var c=document.createElement('canvas');c.id='fxStage';c.setAttribute('aria-hidden','true');
    document.body.prepend(c);
    var ctx=c.getContext('2d'),W=0,H=0,dpr=Math.min(1.5,window.devicePixelRatio||1),parts=[],streaks=[],raf=0,last=0;
    var count=touch||innerWidth<760?22:46;
    function size(){W=innerWidth;H=innerHeight;c.width=W*dpr;c.height=H*dpr;c.style.width=W+'px';c.style.height=H+'px';ctx.setTransform(dpr,0,0,dpr,0,0)}
    function ember(){return {x:Math.random()*W,y:H+Math.random()*H*0.5,r:0.6+Math.random()*1.8,vy:0.12+Math.random()*0.35,vx:(Math.random()-.5)*0.15,a:0.15+Math.random()*0.5,t:Math.random()*6.28}}
    function streak(){return {x:-200,y:H*(0.15+Math.random()*0.7),len:120+Math.random()*220,v:2.2+Math.random()*3,a:0.06+Math.random()*0.1}}
    size();for(var i=0;i<count;i++){var p=ember();p.y=Math.random()*H;parts.push(p)}
    addEventListener('resize',size);
    function frame(t){
      raf=requestAnimationFrame(frame);
      if(t-last<33)return; // ~30fps is plenty for ambience
      last=t;ctx.clearRect(0,0,W,H);
      for(var i=0;i<parts.length;i++){var p=parts[i];p.y-=p.vy;p.x+=p.vx+Math.sin(p.t+=0.01)*0.12;
        if(p.y<-10){parts[i]=ember();continue}
        ctx.beginPath();ctx.fillStyle='rgba(255,'+(60+(i%3)*30)+',70,'+(p.a*(0.6+0.4*Math.sin(p.t*2)))+')';ctx.arc(p.x,p.y,p.r,0,6.283);ctx.fill()}
      if(Math.random()<0.006&&streaks.length<2)streaks.push(streak());
      for(var j=streaks.length-1;j>=0;j--){var s=streaks[j];s.x+=s.v;
        var g=ctx.createLinearGradient(s.x-s.len,s.y,s.x,s.y);g.addColorStop(0,'rgba(255,42,58,0)');g.addColorStop(1,'rgba(255,90,100,'+s.a+')');
        ctx.strokeStyle=g;ctx.lineWidth=1.2;ctx.beginPath();ctx.moveTo(s.x-s.len,s.y);ctx.lineTo(s.x,s.y);ctx.stroke();
        if(s.x-s.len>W)streaks.splice(j,1)}
    }
    raf=requestAnimationFrame(frame);
    document.addEventListener('visibilitychange',function(){if(document.hidden)cancelAnimationFrame(raf);else{last=0;raf=requestAnimationFrame(frame)}});
  }

  /* ---------- 3. Touch feedback: ripple + card spotlight ---------- */
  function pointer(){
    if(reduce)return;
    document.addEventListener('pointerdown',function(e){
      var b=e.target.closest&&e.target.closest('.btn,.chip,.cap-tabs button,.ux-nav button');if(!b)return;
      var r=b.getBoundingClientRect(),d=Math.max(r.width,r.height)*2.2,s=document.createElement('span');
      s.className='fx-ripple';s.style.width=s.style.height=d+'px';s.style.left=(e.clientX-r.left-d/2)+'px';s.style.top=(e.clientY-r.top-d/2)+'px';
      if(getComputedStyle(b).position==='static')b.style.position='relative';
      b.appendChild(s);setTimeout(function(){s.remove()},650);
    },{passive:true});
    if(touch)return;
    document.addEventListener('pointermove',function(e){
      var p=e.target.closest&&e.target.closest('.panel');if(!p)return;
      var r=p.getBoundingClientRect();p.style.setProperty('--mx',(e.clientX-r.left)+'px');p.style.setProperty('--my',(e.clientY-r.top)+'px');
    },{passive:true});
  }

  /* ---------- 4. Count-up for numbers that the page writes ---------- */
  var NUM=/^([^\d\-]*)(-?\d[\d,]*(?:\.\d+)?)(.*)$/;
  function countUp(el){
    if(!el||el.__fxCount)return;el.__fxCount=true;
    var busy=false,prev=null;
    function parse(t){var m=String(t||'').trim().match(NUM);if(!m)return null;return {pre:m[1],n:Number(m[2].replace(/,/g,'')),dec:(m[2].split('.')[1]||'').length,suf:m[3]}}
    var obs=new MutationObserver(function(){
      if(busy)return;var cur=parse(el.textContent);if(!cur){prev=null;return}
      var from=prev?prev.n:0;prev=cur;
      if(reduce||Math.abs(cur.n-from)<1e-9||!document.body.contains(el))return;
      var start=performance.now(),dur=from===0?900:650;
      el.classList.remove('fx-bump');void el.offsetWidth;el.classList.add('fx-bump');
      (function tick(t){var k=Math.min(1,(t-start)/dur),e=1-Math.pow(1-k,4),v=from+(cur.n-from)*e;
        busy=true;el.textContent=cur.pre+v.toFixed(cur.dec)+cur.suf;busy=false;
        if(k<1)requestAnimationFrame(tick);else{busy=true;el.textContent=cur.pre+cur.n.toFixed(cur.dec)+cur.suf;busy=false}})(start);
    });
    obs.observe(el,{childList:true,characterData:true,subtree:true});
  }
  FX.count=function(sel){document.querySelectorAll(sel).forEach(countUp)};

  /* ---------- 5. Real loading bar for slow API calls ---------- */
  function progress(){
    var bar=document.createElement('div');bar.className='fx-progress';document.body.appendChild(bar);
    var pending=0,timer=0,orig=window.fetch;
    if(!orig)return;
    window.fetch=function(input){
      var url=typeof input==='string'?input:(input&&input.url)||'';
      if(url.indexOf('/api/')===-1)return orig.apply(this,arguments);
      pending++;clearTimeout(timer);timer=setTimeout(function(){if(pending)bar.classList.add('on')},280);
      var done=function(){pending=Math.max(0,pending-1);if(!pending){clearTimeout(timer);bar.classList.remove('on')}};
      return orig.apply(this,arguments).then(function(r){done();return r},function(e){done();throw e});
    };
  }

  /* ---------- 6. Reveal on scroll ---------- */
  function reveal(){
    if(reduce||!('IntersectionObserver' in window))return;
    var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add('fx-in');io.unobserve(e.target)}})},{threshold:.08});
    FX.reveal=function(root){(root||document).querySelectorAll('[data-reveal]:not(.fx-reveal)').forEach(function(el){el.classList.add('fx-reveal');io.observe(el)})};
    FX.reveal();
  }

  var booted=false;
  function boot(){if(booted)return;booted=true;if(!progress.done){progress();progress.done=1}stage();if(!intro.done)intro();pointer();reveal()}
  if(document.body){progress();progress.done=1;intro();intro.done=1}
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
})();
