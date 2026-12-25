'use strict';
// «فحص الطلبات»: rebuilds orders from recorded WhatsApp evidence (this system's own
// event queue + DropConnect's stored history), compares them with the ledger, and
// lists only what can be proven. Scanning never writes accounting rows.
const crypto=require('crypto');
const { REACTIONS, normalizePhone, getQuotedId, getReactionTarget, getReaction, getText } = require('./utils');
const { translate } = require('./dropcode-events');
const { wahaConfig, wahaRequest, resolveWahaJid, getWahaSessionStatus } = require('./waha');
const accounting = require('./accounting');

const LID=/@lid$/i;
const sec=v=>{const n=Number(v||0);return n>1e12?n/1000:n;};
const PAGE=1000,MAX_PAGES=60,DAY=86400000;

async function gatewayEvents(groupId,from,to){
  const cfg=wahaConfig(),seen=new Map();let cursor=to.getTime(),truncated=false;
  for(let page=0;;page++){
    if(page>=MAX_PAGES){truncated=true;break;}
    const q=new URLSearchParams({session:cfg.session,groupId,from:from.toISOString(),to:new Date(cursor).toISOString(),limit:String(PAGE)});
    const rows=(await wahaRequest('/api/search/messages?'+q,{timeout:45000}))?.results||[];
    let fresh=0;for(const r of rows)if(!seen.has(r.id)){seen.set(r.id,r);fresh++;}
    if(rows.length<PAGE||!fresh)break;
    // Gateway times lose microseconds in JSON; overlap 1 ms so no row is skipped.
    cursor=Math.min(...rows.map(r=>new Date(r.created_at).getTime()))+1;
  }
  return {rows:[...seen.values()].sort((a,b)=>Number(a.id)-Number(b.id)),truncated};
}

async function health(pool){
  const out={gateway:'unknown',groups:[]};
  const last=await pool.query("SELECT MAX(created_at) FILTER(WHERE event_type<>'reactionMessage') last_message,MAX(created_at) FILTER(WHERE event_type='reactionMessage') last_reaction FROM event_queue WHERE created_at>now()-interval '30 days'");
  Object.assign(out,last.rows[0]);
  out.worker=(await pool.query("SELECT updated_at>now()-interval '60 seconds' ok FROM runtime_status WHERE key='worker'")).rows[0]?.ok===true;
  try{
    const st=await getWahaSessionStatus();out.gateway=String(st?.status||'unknown');
    const key=v=>String(v||'').toLowerCase().replace(/:\d+@/,'@').replace(/@c\.us$/,'@s.whatsapp.net');
    const mine=new Set([st?.me?.id,st?.me?.lid,st?.me?.phoneNumber].map(key).filter(x=>x.includes('@')));
    for(const g of (await pool.query('SELECT group_id,name FROM groups WHERE active=true ORDER BY id')).rows){
      try{
        const meta=await wahaRequest(`/api/${encodeURIComponent(wahaConfig().session)}/groups/${encodeURIComponent(g.group_id)}`,{timeout:15000});
        const p=(meta?.participants||[]).find(x=>[x.id,x.jid,x.lid,x.phoneNumber].some(v=>mine.has(key(v))));
        out.groups.push({name:g.name||g.group_id,bot:!p?'unknown':(p.admin||p.isAdmin||p.isSuperAdmin)?'admin':'not_admin'});
      }catch(e){out.groups.push({name:g.name||g.group_id,bot:'error'});}
    }
  }catch(e){out.gateway='error: '+String(e.message).slice(0,120);}
  return out;
}

async function scan(pool,{from,to}){
  const lo=new Date(from.getTime()-3*DAY),hi=new Date(Math.min(Date.now(),to.getTime()+DAY));
  const groups=(await pool.query('SELECT group_id,name FROM groups WHERE active=true ORDER BY id')).rows;
  const session=wahaConfig().session,warnings=[],events=[],lids=new Map(),deleted=new Set(),local=new Map();
  let seq=0;
  const push=(payload,at,source,meta={})=>{
    const s=payload.senderData||{};
    if(LID.test(s.senderJid||'')&&!LID.test(s.sender||'')&&normalizePhone(s.sender))lids.set(s.senderJid.toLowerCase(),normalizePhone(s.sender));
    events.push({payload,at,source,seq:seq++,...meta});
  };
  // A) Everything the webhook ever queued here, whatever happened to it afterwards.
  const q=await pool.query("SELECT id,payload,status,last_error,created_at FROM event_queue WHERE created_at>=$1 AND created_at<=$2 ORDER BY id",[lo,hi]);
  const active=new Set(groups.map(g=>g.group_id));
  for(const r of q.rows){
    if(!active.has(r.payload?.senderData?.chatId))continue;
    push(r.payload,r.created_at,'local');
    const reaction=r.payload.messageData?.typeMessage==='reactionMessage';
    const k=(reaction?'r:'+getReactionTarget(r.payload):'m:'+r.payload.idMessage);
    const old=local.get(k);
    local.set(k,{status:r.status,error:r.last_error||'',lid:LID.test(r.payload.senderData?.sender||'')||old?.lid||false});
  }
  // B) DropConnect history also holds events whose webhook never arrived.
  let gatewayCount=0;
  for(const g of groups){
    try{
      const {rows,truncated}=await gatewayEvents(g.group_id,lo,hi);gatewayCount+=rows.length;
      if(truncated)warnings.push(`سجل البوابة أكبر من حد الفحص في «${g.name||g.group_id}» — اختر فترة أقصر.`);
      for(const r of rows){
        const u=r.unified;if(!u)continue;
        if(u.action==='message_deleted'||r.event_type==='message.delete'){const id=u.message?.id||r.payload?.keys?.[0]?.id;if(id)deleted.add(String(id));continue;}
        // History sync proves a message existed; it is never used as proof of a like.
        const env=u.rawEvent==='message.history'&&u.action==='message'?{...u,rawEvent:'message'}:u;
        for(const p of translate({...env,session},session))push(p,r.created_at,'gateway');
      }
    }catch(e){warnings.push(`تعذر قراءة سجل البوابة لقروب «${g.name||g.group_id}»: ${String(e.message).slice(0,140)}`);}
  }
  // Verified identities only. The digits of a LID are never treated as a phone number.
  for(const r of (await pool.query("SELECT lid,phone FROM whatsapp_identity_map WHERE session_name=$1",[session])).rows)if(!lids.has(r.lid))lids.set(r.lid,normalizePhone(r.phone));
  const unknown=[...new Set(events.map(e=>String(e.payload.senderData?.sender||'').toLowerCase()).filter(x=>LID.test(x)&&!lids.has(x)))];
  if(unknown.length>300)warnings.push(`يوجد ${unknown.length} معرف LID غير معروف؛ تم فحص أول 300.`);
  const work=unknown.slice(0,300);
  await Promise.all(Array.from({length:4},async()=>{for(let l;(l=work.pop());){const p=await resolveWahaJid(l,pool).catch(()=>'');if(p)lids.set(l,p);}}));
  const phoneOf=p=>{const s=String(p.senderData?.sender||'');return LID.test(s)?lids.get(s.toLowerCase())||'':normalizePhone(s);};

  const messages=new Map(),reactions=new Map(),unresolved=new Map();
  for(const e of events){
    const p=e.payload,phone=phoneOf(p),group=p.senderData?.chatId;
    if(!phone){const l=String(p.senderData?.sender||'');unresolved.set(l,{lid:l,name:p.senderData?.senderName||'',events:(unresolved.get(l)?.events||0)+1});}
    if(p.messageData?.typeMessage==='reactionMessage'){
      const t=getReactionTarget(p),k=group+'|'+t;if(!t)continue;
      if(!reactions.has(k))reactions.set(k,[]);
      reactions.get(k).push({phone,emoji:getReaction(p),ts:sec(p.timestamp)||new Date(e.at).getTime()/1000,seq:e.seq});
    }else{
      const k=group+'|'+p.idMessage,old=messages.get(k);
      if(!old||(!old.phone&&phone)||(!old.quoted&&getQuotedId(p)))messages.set(k,{id:String(p.idMessage),group,phone,name:p.senderData?.senderName||old?.name||'',text:getText(p)||old?.text||'',quoted:getQuotedId(p)||old?.quoted||'',ts:sec(p.timestamp)||new Date(e.at).getTime()/1000,payload:p});
    }
  }
  // Older originals may exist only in this system's message table.
  async function message(group,id){
    const k=group+'|'+id;if(messages.has(k)&&messages.get(k).phone)return messages.get(k);
    const m=(await pool.query('SELECT * FROM whatsapp_messages WHERE group_id=$1 AND message_id=$2',[group,id])).rows[0];
    if(m){const v={id:m.message_id,group,phone:normalizePhone(m.sender_phone),name:m.sender_name||'',text:m.text_body||'',quoted:m.quoted_message_id||'',ts:new Date(m.created_at).getTime()/1000,payload:m.raw};messages.set(k,v);return v;}
    return messages.get(k)||null;
  }
  const managers=new Set((await pool.query('SELECT phone FROM authorized_numbers WHERE active=true')).rows.map(r=>r.phone));
  const captains=new Map((await pool.query('SELECT phone,name FROM captains')).rows.map(r=>[r.phone,r.name]));
  const weeks=(await pool.query('SELECT id,starts_at,closed_at,status FROM accounting_weeks ORDER BY id')).rows;
  const weekAt=ts=>weeks.find(w=>new Date(w.starts_at)/1000<=ts&&(!w.closed_at||ts<new Date(w.closed_at)/1000))||null;
  const reminded=new Set((await pool.query("SELECT key FROM runtime_status WHERE key LIKE 'debt-reminder:%'")).rows.map(r=>r.key.split(':').slice(2).join(':')));

  const missing=[],counted=new Map();let proven=0,matched=0;
  for(const [k,all] of reactions){
    const [group,target]=[k.slice(0,k.indexOf('|')),k.slice(k.indexOf('|')+1)];
    const reply=await message(group,target);
    if(!reply||!reply.quoted)continue;                       // a like on ordinary chat
    const original=await message(group,reply.quoted);
    const list=[...all,...(original?(reactions.get(group+'|'+original.id)||[]).filter(r=>r.emoji==='🚫'):[])].sort((a,b)=>a.ts-b.ts||a.seq-b.seq);
    if(!original){
      const like=list.find(r=>REACTIONS[r.emoji]!=null);
      if(like&&like.ts*1000>=from&&like.ts*1000<to&&!(await pool.query('SELECT 1 FROM claims WHERE group_id=$1 AND reply_message_id=$2',[group,target])).rowCount)
        missing.push({id:target,group,reply,original:null,reaction:like.emoji,value:REACTIONS[like.emoji],ts:like.ts,state:'review',reason:'رسالة الطلب الأصلية غير موجودة بأي سجل'});
      continue;
    }
    if(original.phone&&original.phone===reply.phone)continue;
    // Final state: only the order owner's reaction counts; an authorized 🚫 cancels it.
    let state=null,anon=null;
    for(const r of list){
      if(!r.phone){if(REACTIONS[r.emoji]!=null)anon=r;continue;}
      if(r.emoji==='🚫'&&managers.has(r.phone))state=null;
      else if(original.phone&&r.phone===original.phone)state=REACTIONS[r.emoji]!=null?r:null;
    }
    const like=state||(!original.phone||!reply.phone?list.find(r=>REACTIONS[r.emoji]!=null):anon);
    if(!like||like.ts*1000<from.getTime()||like.ts*1000>=to.getTime())continue;
    const row={id:target,group,reply,original,reaction:like.emoji,value:REACTIONS[like.emoji],ts:like.ts};
    const claim=(await pool.query('SELECT id,status,current_reaction,week_id FROM claims WHERE reply_message_id=$1',[target])).rows[0];
    if(claim?.status==='active'){if(state){proven++;matched++;}continue;}
    if(claim?.status==='cancelled')continue;
    if((await pool.query('SELECT 1 FROM order_recoveries WHERE group_id=$1 AND reply_message_id=$2',[group,target])).rowCount)continue;
    if(!state||!original.phone||!reply.phone){missing.push({...row,state:'review',reason:'رقم أحد الأطراف مخفي (LID) ولم يمكن التحقق منه'});continue;}
    proven++;
    if(deleted.has(target)||reminded.has(target)){missing.push({...row,state:'review',reason:'الرد محذوف من القروب (مستحقات أو حذف يدوي)'});continue;}
    const twin=(await pool.query("SELECT id FROM claims WHERE group_id=$1 AND original_message_id=$2 AND producer_phone=$3 AND consumer_phone=$4 AND status='active' LIMIT 1",[group,original.id,original.phone,reply.phone])).rows[0];
    const tk=[group,original.id,reply.phone].join('|');
    if(twin||counted.has(tk))continue;                       // same order, same captain: already counted
    if(await accounting.isFrozenOrder(pool,{group,original,reply})){missing.push({...row,state:'review',reason:'أحد الطرفين مجمّد'});continue;}
    counted.set(tk,1);
    const L=[local.get('m:'+target),local.get('m:'+original.id),local.get('r:'+target)];
    const unregistered=[original,reply].filter(x=>!captains.has(x.phone));
    const cause=claim?.status==='waiting_registration'?'رقم غير مسجل — الحركة معلقة'
      :L.some(x=>x?.lid)?'واتساب أرسل معرفاً مخفياً (LID) والنظام تجاهله'
      :L.some(x=>x?.status==='failed')?'فشل المعالجة: '+(L.find(x=>x?.status==='failed').error||'').slice(0,80)
      :L.some(x=>!x)?'لم يصل الحدث من البوابة إلى النظام'
      :claim?'اللايك لم يُربط بالطلب':'لم يُنشأ الطلب';
    missing.push({...row,state:'ready',reason:cause,unregistered:unregistered.map(x=>x.phone)});
  }
  missing.sort((a,b)=>a.ts-b.ts);
  const ready=missing.filter(m=>m.state==='ready'),affected=new Map(),unreg=new Map();
  for(const m of ready)for(const [x,side] of [[m.original,'production'],[m.reply,'consumption']]){
    const a=affected.get(x.phone)||{phone:x.phone,name:captains.get(x.phone)||x.name,registered:captains.has(x.phone),production:0,consumption:0,orders:0};
    a[side]=Math.round((a[side]+m.value)*1000)/1000;a.orders++;affected.set(x.phone,a);
    if(!a.registered)unreg.set(x.phone,a);
  }
  const registered=(await pool.query("SELECT COUNT(*)::int n,COUNT(*) FILTER(WHERE status='active')::int counted FROM claims WHERE created_at>=$1 AND created_at<$2",[from,to])).rows[0];
  return {from,to,registered,proven,matched,ready,review:missing.filter(m=>m.state==='review'),affected:[...affected.values()].sort((a,b)=>b.orders-a.orders),unregistered:[...unreg.values()],
    unresolved:[...unresolved.values()].filter(u=>!lids.get(u.lid.toLowerCase())).slice(0,100),first_at:ready[0]?new Date(ready[0].ts*1000):null,
    sources:{local:q.rowCount,gateway:gatewayCount},warnings,weekOf:ts=>weekAt(ts)};
}

function view(r){
  const row=m=>({id:m.id,at:new Date(m.ts*1000),reaction:m.reaction,value:m.value,reason:m.reason,week_id:r.weekOf(m.ts)?.id||null,
    order_text:m.original?.text||'',reply_text:m.reply?.text||'',unregistered:m.unregistered||[],
    producer:{phone:m.original?.phone||'',name:m.original?.name||''},consumer:{phone:m.reply?.phone||'',name:m.reply?.name||''}});
  const {weekOf,ready,review,...rest}=r;
  return {...rest,missing_count:ready.length,missing_value:Math.round(ready.reduce((a,m)=>a+m.value,0)*1000)/1000,ready:ready.slice(0,1000).map(row),review:review.slice(0,300).map(row),review_count:review.length};
}

function setup({app,pool,auth}){
  const jobs=new Map();let running=null;
  function start(kind,by,fn){
    if(running)return null;
    const id=crypto.randomUUID(),job={id,kind,status:'running',started_at:new Date()};
    for(const [k,j] of jobs)if(Date.now()-j.started_at>3600000)jobs.delete(k);
    jobs.set(id,job);running=id;
    fn().then(x=>{job.status='done';job.result=x;}).catch(e=>{job.status='failed';job.error=String(e.message||e).slice(0,300);console.error('ORDER AUDIT FAILED',kind,e);}).finally(()=>{running=null;});
    return id;
  }
  async function range(b={}){
    if(/^\d{1,18}$/.test(String(b.week||''))){
      const w=(await pool.query('SELECT starts_at,COALESCE(closed_at,now()) ends FROM accounting_weeks WHERE id=$1',[b.week])).rows[0];
      return w?{from:w.starts_at,to:w.ends}:null;
    }
    const d=/^\d{4}-\d{2}-\d{2}$/;
    if(!d.test(b.from||'')||!d.test(b.to||''))return null;
    const r=(await pool.query("SELECT ($1::date::timestamp AT TIME ZONE 'Asia/Amman') f,(($2::date+1)::timestamp AT TIME ZONE 'Asia/Amman') t",[b.from,b.to])).rows[0];
    return r.t>r.f&&r.t-r.f<=32*DAY?{from:r.f,to:r.t}:null;
  }
  const bad=res=>res.status(400).json({ok:false,error:'INVALID_RANGE'});
  app.get('/api/admin/order-audit/weeks',auth,async(_q,res)=>{
    try{res.json({ok:true,rows:(await pool.query('SELECT id,starts_at,closed_at,status FROM accounting_weeks ORDER BY id DESC LIMIT 60')).rows});}
    catch(e){res.status(500).json({ok:false,error:'WEEKS_FAILED'});}
  });
  app.post('/api/admin/order-audit/scan',auth,async(req,res)=>{
    try{
      const r=await range(req.body);if(!r)return bad(res);
      const id=start('scan',req.user?.username,async()=>({...view(await scan(pool,r)),health:await health(pool)}));
      return id?res.json({ok:true,job:id}):res.status(409).json({ok:false,error:'SCAN_RUNNING'});
    }catch(e){res.status(500).json({ok:false,error:'SCAN_FAILED'});}
  });
  app.get('/api/admin/order-audit/job/:id',auth,(req,res)=>{
    const j=jobs.get(req.params.id);
    res.set('Cache-Control','no-store');
    return j?res.json({ok:true,status:j.status,error:j.error,result:j.status==='done'?j.result:undefined}):res.status(404).json({ok:false,error:'JOB_NOT_FOUND'});
  });
  // The evidence is rebuilt on the server; the browser only names which orders were approved.
  app.post('/api/admin/order-audit/apply',auth,async(req,res)=>{
    try{
      const r=await range(req.body),ids=new Set((Array.isArray(req.body?.ids)?req.body.ids:[]).map(String));
      if(!r)return bad(res);
      if(!ids.size||ids.size>1000)return res.status(400).json({ok:false,error:'NO_ORDERS_SELECTED'});
      const by=String(req.body?.admin_name||req.user?.username||'admin').slice(0,80);
      const id=start('apply',by,async()=>{
        const s=await scan(pool,r),out={applied:0,value:0,skipped:[],captains:new Set()};
        const found=new Map(s.ready.map(m=>[m.id,m]));
        for(const x of ids){
          const m=found.get(x);
          if(!m){out.skipped.push({id:x,reason:'لم يعد ضمن الطلبات الناقصة المثبتة'});continue;}
          try{
            const y=await accounting.applyRecoveredOrder({...m,original_week_id:s.weekOf(m.ts)?.id||null,admin:by});
            if(y.applied){out.applied++;out.value+=m.value;out.captains.add(m.original.phone);out.captains.add(m.reply.phone);}
            else out.skipped.push({id:x,reason:y.reason});
          }catch(e){console.error('ORDER RECOVERY FAILED',x,e);out.skipped.push({id:x,reason:String(e.message).slice(0,160)});}
        }
        const result={applied:out.applied,value:Math.round(out.value*1000)/1000,captains:out.captains.size,skipped:out.skipped};
        await pool.query("INSERT INTO audit_log(action,details) VALUES('ORDERS_RECOVERED',$1)",[{...result,skipped:out.skipped.length,by,from:r.from,to:r.to}]);
        return result;
      });
      return id?res.json({ok:true,job:id}):res.status(409).json({ok:false,error:'SCAN_RUNNING'});
    }catch(e){res.status(500).json({ok:false,error:'APPLY_FAILED'});}
  });
}
module.exports={setup,scan,view,health};
